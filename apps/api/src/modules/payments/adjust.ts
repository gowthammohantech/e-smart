import { and, eq, gt, inArray, isNull, notInArray, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Schema } from '@esmart/api-contract';
import { PAYABLE_KINDS, RECEIVABLE_KINDS } from '@esmart/core/domain/documentStates';
import { fifoAllocate } from '@esmart/core/domain/receivables';
import { inclusiveTax } from '@esmart/core/lib/money';
import { schema } from '@esmart/db';
import { RawBody, defineHandlers, type Ctx } from '../../context';
import { creditReceiptHtml } from './receipt';
import { notFound, unprocessable, type Issue } from '../../http/errors';
import { recordChange, type DbOrTx } from '../../lib/audit';
import { newId } from '../../lib/ids';
import { money } from '../../lib/wire';
import { assertPeriodOpen, syncPaymentState } from '../documents/lifecycle';
import { excessOfLinkedNotes, NOTE_USED } from '../../lib/balances';
import { assertLinkedCreditCovered, writePayment } from './engine';
import { assignNumber } from '../../lib/numbering';
import { creditReceiptRows, groupCreditReceipts } from './creditReceipts';
import { requestInput } from './requests';
import { paymentsToWire } from './wire';

const PAY = schema.payments;
const D = schema.documents;
const L = schema.documentLines;
const CA = schema.creditApplications;
const CLOSED = ['draft', 'requested', 'cancelled', 'rejected'] as const;

type AnyCtx = Pick<Ctx<'listAdjustable'>, 'company' | 'user' | 'db' | 'now' | 'deps'>;
type Side = 'customer' | 'supplier';
type Allocation = Schema<'AdjustmentAllocation'>;
type Credit = Schema<'Adjustable'>['credits'][number];
type Open = Schema<'Adjustable'>['open'][number];

/**
 * What of an advance can be adjusted: all of what is left of it, GST included. Of ₹1,000 with ₹150 GST
 * in it, the whole ₹1,000 goes on the invoice; the GST already paid on it is taken back in the return
 * (GSTR-1 table 11B), so it is paid once. `gst` is the tax inside the advance, shown for information.
 */
function adjustableLeft(p: typeof PAY.$inferSelect, base: string): { left: number; gst?: number } {
  const rate = Number(p.advanceTaxRate ?? 0) + Number(p.advanceCessRate ?? 0);
  if (!p.advanceTaxCategoryId || p.advanceReverseCharge || !(rate > 0)) return { left: p.unallocatedMinor };
  return { left: p.unallocatedMinor, gst: inclusiveTax({ minor: p.amountMinor + p.tdsMinor, currency: base }, rate).minor };
}

/** A service advance: GST was taken on it when received, so it goes only on an invoice whose every line is a service. */
const isServiceAdvance = (c: { sourceType: string; advanceTax?: boolean }) => c.sourceType === 'payment' && !!c.advanceTax;

/** The party, and which side of it is read: a supplier as one, a party that is both as asked. */
async function partySide(ctx: AnyCtx, db: DbOrTx, partyId: string, asked?: Side): Promise<{ party: typeof schema.parties.$inferSelect; side: Side }> {
  const [party] = await db.select().from(schema.parties).where(and(eq(schema.parties.companyId, ctx.company.id), eq(schema.parties.id, partyId)));
  if (!party) throw notFound('Party');
  const side: Side = party.kind === 'supplier' ? 'supplier' : party.kind === 'both' ? (asked ?? 'customer') : 'customer';
  return { party, side };
}

/**
 * What the party holds and owes on one side, oldest first. Credit: the unallocated part of its
 * receipts (or payments made), refunds aside, and direct notes less what is applied or refunded of them. Owed:
 * invoices and debit notes (or bills and supplier debit notes) not settled. Base currency only.
 */
export async function adjustable(ctx: AnyCtx, db: DbOrTx, partyId: string, side: Side) {
  const base = ctx.company.baseCurrency.trim();
  const branches = ctx.user.branchIds;
  const direction = side === 'customer' ? 'received' : 'paid';
  const pays = await db
    .select()
    .from(PAY)
    .where(
      and(
        eq(PAY.companyId, ctx.company.id),
        eq(PAY.partyId, partyId),
        eq(PAY.direction, direction),
        gt(PAY.unallocatedMinor, 0),
        isNull(PAY.refundOfPaymentId),
        eq(PAY.currency, base),
        branches.length ? inArray(PAY.branchId, branches) : undefined,
      ),
    )
    .orderBy(PAY.date, PAY.id);
  // Applied to other documents or refunded to the party: what is no longer left on the note.
  const applied = sql<number>`${NOTE_USED}::bigint`;
  const notes = await db
    .select({ id: D.id, number: D.number, date: D.date, total: D.grandTotalMinor, tds: D.tdsAmountMinor, applied })
    .from(D)
    .where(
      and(
        eq(D.companyId, ctx.company.id),
        eq(D.partyId, partyId),
        eq(D.kind, side === 'customer' ? 'creditNote' : 'supplierCreditNote'),
        isNull(D.sourceDocumentId),
        notInArray(D.status, [...CLOSED]),
        eq(D.currency, base),
        branches.length ? inArray(D.branchId, branches) : undefined,
      ),
    )
    .orderBy(D.date, D.id);
  const linkedCredit = await excessOfLinkedNotes(db, ctx.company.id, partyId, side, base, branches);
  const kinds = PAYABLE_KINDS.filter((k) => RECEIVABLE_KINDS.includes(k) === (side === 'customer'));
  const docs = await db
    .select()
    .from(D)
    .where(
      and(
        eq(D.companyId, ctx.company.id),
        eq(D.partyId, partyId),
        inArray(D.kind, kinds),
        notInArray(D.status, [...CLOSED]),
        eq(D.currency, base),
        sql`${D.grandTotalMinor} > ${D.amountPaidMinor}`,
        branches.length ? inArray(D.branchId, branches) : undefined,
      ),
    )
    .orderBy(D.date, D.id);
  // A service line: an item that is a service, or a SAC (99…) on the line.
  const service = docs.length
    ? await db
        .selectDistinct({ documentId: L.documentId })
        .from(L)
        .leftJoin(schema.items, eq(schema.items.id, L.itemId))
        .where(and(inArray(L.documentId, docs.map((d) => d.id)), or(eq(schema.items.type, 'service'), sql`${L.hsnCode} like '99%'`)))
    : [];
  const withService = new Set(service.map((s) => s.documentId));
  // And a line that is not one: goods, which a service advance's GST must not come back on.
  const goods = docs.length
    ? await db
        .selectDistinct({ documentId: L.documentId })
        .from(L)
        .leftJoin(schema.items, eq(schema.items.id, L.itemId))
        .where(and(inArray(L.documentId, docs.map((d) => d.id)), sql`not coalesce(${schema.items.type} = 'service' or ${L.hsnCode} like '99%', false)`))
    : [];
  const withGoods = new Set(goods.map((g) => g.documentId));
  const credits: (Credit & { left: { minor: number; currency: string } })[] = [
    ...[...notes.map((n) => ({ n, left: n.total - n.tds - Number(n.applied) })), ...linkedCredit]
      .filter((x) => x.left > 0)
      .map(({ n, left }) => ({ sourceType: 'note' as const, id: n.id, number: n.number, date: n.date, total: money(n.total - n.tds, base), left: money(left, base) })),
    ...pays.flatMap((p) => {
      const { left, gst } = adjustableLeft(p, base);
      return left > 0 ? [{ sourceType: 'payment' as const, id: p.id, number: p.number, date: p.date, total: money(p.amountMinor + p.tdsMinor, base), left: money(left, base), advanceTax: !!p.advanceTaxCategoryId, ...(gst !== undefined && { gst: money(gst, base) }) }] : [];
    }),
  ].sort((a, b) => a.date.localeCompare(b.date));
  const open: (Open & { outstanding: { minor: number; currency: string } })[] = docs.map((d) => ({
    documentId: d.id,
    number: d.number,
    kind: d.kind as Open['kind'],
    date: d.date,
    total: money(d.grandTotalMinor, base),
    outstanding: money(d.grandTotalMinor - d.amountPaidMinor, base),
    hasServiceLines: withService.has(d.id),
    servicesOnly: withService.has(d.id) && !withGoods.has(d.id),
  }));
  return { credits, open, docs };
}

/**
 * Applies credit to documents. A payment's share joins its allocations (rewritten through
 * writePayment, so every payment rule holds and a service advance's tax comes back on the invoice's
 * date). A note's share is a credit application: no money, no GST on advance (RULES 8.13).
 */
export async function applyAdjustments(
  ctx: AnyCtx,
  tx: DbOrTx,
  partyId: string,
  side: Side,
  wanted?: Allocation[],
  opts: { asReceipt?: boolean } = {},
): Promise<{ plan: Allocation[]; receipt?: { id: string; number: string } }> {
  const base = ctx.company.baseCurrency.trim();
  const { credits, open, docs } = await adjustable(ctx, tx, partyId, side);
  // Without a list: oldest credit to the oldest document, notes before payments on the same day.
  const ordered = [...credits].sort((a, b) => a.date.localeCompare(b.date) || (a.sourceType === b.sourceType ? 0 : a.sourceType === 'note' ? -1 : 1));
  const plan: Allocation[] =
    wanted ??
    fifoAllocate(
      ordered.map((c) => ({ id: `${c.sourceType}:${c.id}`, date: c.date, left: c.left.minor, serviceAdvance: isServiceAdvance(c) })),
      open.map((o) => ({ id: o.documentId, date: o.date, outstanding: o.outstanding.minor, servicesOnly: o.servicesOnly })),
    ).map((m) => ({ sourceType: m.creditId.startsWith('note:') ? 'note' : 'payment', sourceId: m.creditId.split(':').slice(1).join(':'), documentId: m.documentId, amount: money(m.amount, base) }));

  const issues: Issue[] = [];
  const block = (field: string, message: string) => issues.push({ field, message, severity: 'blocking' });
  const leftOf = new Map(credits.map((c) => [`${c.sourceType}:${c.id}`, c.left.minor]));
  const owedOf = new Map(open.map((o) => [o.documentId, o.outstanding.minor]));
  const serviceAdvances = new Set(credits.filter(isServiceAdvance).map((c) => `${c.sourceType}:${c.id}`));
  const servicesOnly = new Set(open.filter((o) => o.servicesOnly).map((o) => o.documentId));
  plan.forEach((a, i) => {
    const field = `allocations[${i}]`;
    const key = `${a.sourceType}:${a.sourceId}`;
    if (!leftOf.has(key)) return block(`${field}.sourceId`, `The chosen ${a.sourceType === 'note' ? 'credit note' : 'advance'} has no balance left to adjust for this party. Reload and choose again.`);
    if (!owedOf.has(a.documentId)) return block(`${field}.documentId`, 'The chosen invoice is no longer open for this party. Reload and choose again.');
    if (a.amount.currency !== base) return block(`${field}.amount.currency`, `Adjustments are in ${base}`);
    if (serviceAdvances.has(key) && !servicesOnly.has(a.documentId)) return block(`${field}.documentId`, 'A service advance is adjusted only against an invoice whose every line is a service');
    if (!(a.amount.minor > 0)) return block(`${field}.amount.minor`, 'Must be more than zero');
    const left = leftOf.get(key)!;
    const owed = owedOf.get(a.documentId)!;
    if (a.amount.minor > left) block(`${field}.amount.minor`, `Only ${(left / 100).toFixed(2)} of it is left to adjust`);
    if (a.amount.minor > owed) block(`${field}.amount.minor`, `Only ${(owed / 100).toFixed(2)} is owed on it`);
    leftOf.set(key, left - a.amount.minor);
    owedOf.set(a.documentId, owed - a.amount.minor);
  });
  if (issues.length) throw unprocessable(issues);
  if (!plan.length) return { plan };

  // Payments: each rewritten once with its new allocations.
  const byPayment = new Map<string, Allocation[]>();
  for (const a of plan.filter((x) => x.sourceType === 'payment')) byPayment.set(a.sourceId, [...(byPayment.get(a.sourceId) ?? []), a]);
  for (const [paymentId, list] of byPayment) {
    const [row] = await tx.select().from(PAY).where(eq(PAY.id, paymentId)).for('update');
    const [wire] = await paymentsToWire(tx, [row], base);
    const allocations = (wire.allocations ?? []).map((x) => ({ ...x }));
    for (const a of list) {
      const existing = allocations.find((x) => x.documentId === a.documentId);
      if (existing) existing.amount = money(existing.amount.minor + a.amount.minor, row.currency.trim());
      else allocations.push({ documentId: a.documentId, amount: money(a.amount.minor, row.currency.trim()) });
    }
    await writePayment(tx, ctx.deps, ctx.company, ctx.user, requestInput({ ...wire, allocations }), { now: ctx.now, existing: row, notifyReceived: false });
  }

  // Notes: a credit application each, dated the later of the note and the document.
  const notes = plan.filter((x) => x.sourceType === 'note');
  let receipt: { id: string; number: string } | undefined;
  if (notes.length) {
    const noteRows = await tx.select().from(D).where(inArray(D.id, [...new Set(notes.map((n) => n.sourceId))]));
    const targets = [...new Set(notes.map((n) => n.documentId))].sort();
    await tx.select({ id: D.id }).from(D).where(inArray(D.id, targets)).orderBy(D.id).for('update');
    const dateOf = (a: Allocation) => {
      const note = noteRows.find((n) => n.id === a.sourceId)!;
      const doc = docs.find((d) => d.id === a.documentId)!;
      return note.date > doc.date ? note.date : doc.date;
    };
    // From the receipt entry, a customer's notes are one receipt: the next number in the payments series, at the
    // first invoice's branch, on the latest date among them (each note and invoice is there by then), which
    // every application in it takes. Each of its applications is a row of its own.
    let receiptDate: string | undefined;
    if (opts.asReceipt && side === 'customer') {
      receiptDate = notes.map(dateOf).sort().at(-1)!;
      assertPeriodOpen(ctx.company, receiptDate);
      const branchId = docs.find((d) => d.id === notes[0].documentId)!.branchId;
      receipt = { id: newId('crc'), number: await assignNumber(tx, { companyId: ctx.company.id, kind: 'payment', branchId, date: receiptDate }) };
    }
    for (const a of notes) {
      const note = noteRows.find((n) => n.id === a.sourceId)!;
      const doc = docs.find((d) => d.id === a.documentId)!;
      const date = receiptDate ?? dateOf(a);
      assertPeriodOpen(ctx.company, date);
      // Outside a receipt, more of a note on the same invoice joins the application made outside one.
      const [existing] = receipt ? [] : await tx.select().from(CA).where(and(eq(CA.noteId, note.id), eq(CA.documentId, doc.id), isNull(CA.receiptId)));
      if (existing) await tx.update(CA).set({ amountMinor: existing.amountMinor + a.amount.minor }).where(eq(CA.id, existing.id));
      else
        await tx.insert(CA).values({
          id: newId('cap'),
          companyId: ctx.company.id,
          noteId: note.id,
          documentId: doc.id,
          amountMinor: a.amount.minor,
          date,
          receiptId: receipt?.id ?? null,
          receiptNumber: receipt?.number ?? null,
          createdBy: ctx.user.id,
          createdAt: ctx.now,
        });
      await recordChange(tx, ctx.user, {
        companyId: ctx.company.id,
        action: 'credit applied',
        entityType: 'document',
        entityId: note.id,
        entityLabel: note.number,
        version: note.version,
        after: { documentId: doc.id, documentNumber: doc.number, amountMinor: a.amount.minor, ...(receipt && { receiptNumber: receipt.number }) },
      });
    }
    await syncPaymentState(tx, ctx.user, ctx.company.id, targets, ctx.now);
  }
  return { plan, receipt };
}

const strip = <T extends { left: unknown }>(x: { credits: T[]; open: unknown[] }) => ({ credits: x.credits, open: x.open });

/** The credit notes applied to a document, or (on a note) the documents it is applied to. */
export async function creditApplicationsOf(db: DbOrTx, companyId: string, documentId: string, currency: string): Promise<Schema<'CreditApplication'>[]> {
  const N = alias(D, 'note');
  const rows = await db
    .select({
      id: CA.id,
      noteId: CA.noteId,
      noteNumber: N.number,
      documentId: CA.documentId,
      documentNumber: D.number,
      documentKind: D.kind,
      amountMinor: CA.amountMinor,
      date: CA.date,
      receiptId: CA.receiptId,
      receiptNumber: CA.receiptNumber,
    })
    .from(CA)
    .innerJoin(N, eq(N.id, CA.noteId))
    .innerJoin(D, eq(D.id, CA.documentId))
    .where(and(eq(CA.companyId, companyId), or(eq(CA.noteId, documentId), eq(CA.documentId, documentId))))
    .orderBy(CA.date, CA.id);
  return rows.map((r) => ({
    id: r.id,
    noteId: r.noteId,
    noteNumber: r.noteNumber,
    documentId: r.documentId,
    documentNumber: r.documentNumber,
    documentKind: r.documentKind as Schema<'DocumentKind'>,
    amount: money(r.amountMinor, currency),
    date: r.date,
    ...(r.receiptId && { receiptId: r.receiptId, receiptNumber: r.receiptNumber ?? undefined }),
  }));
}

/** A receipt entry settled by credit notes, or not found (another company's, or a branch the user can't see). */
async function findCreditReceipt(ctx: Pick<AnyCtx, 'company' | 'user' | 'db'>, receiptId: string): Promise<Schema<'CreditNoteReceipt'>> {
  const rows = await creditReceiptRows(ctx.db).where(and(eq(CA.companyId, ctx.company.id), eq(CA.receiptId, receiptId)));
  const branches = ctx.user.branchIds;
  if (!rows.length || (branches.length && rows.some((r) => !branches.includes(r.branchId)))) throw notFound('Receipt');
  return groupCreditReceipts(rows, ctx.company.baseCurrency.trim())[0];
}

/** A receipt entry's applications, locked, or not found (another company's, or a branch the user can't see). */
async function receiptApplications(ctx: Pick<AnyCtx, 'company' | 'user'>, tx: DbOrTx, receiptId: string) {
  const apps = await tx.select().from(CA).where(and(eq(CA.companyId, ctx.company.id), eq(CA.receiptId, receiptId))).orderBy(CA.id).for('update');
  if (!apps.length) throw notFound('Receipt');
  const ids = [...new Set(apps.flatMap((a) => [a.noteId, a.documentId]))].sort();
  const docs = await tx.select().from(D).where(inArray(D.id, ids)).orderBy(D.id).for('update');
  const branches = ctx.user.branchIds;
  if (branches.length && docs.some((d) => !branches.includes(d.branchId))) throw notFound('Receipt');
  return { apps, docs };
}

/** Payments: listAdjustable, adjustAdvances, removeCreditApplication, and receipt entries settled by credit notes. */
export const adjustHandlers = defineHandlers({
  async listAdjustable(ctx) {
    const { side } = await partySide(ctx, ctx.db, ctx.query.partyId, ctx.query.side);
    return strip(await adjustable(ctx, ctx.db, ctx.query.partyId, side)) as Schema<'Adjustable'>;
  },

  async adjustAdvances(ctx) {
    const { side } = await partySide(ctx, ctx.db, ctx.body.partyId, ctx.body.side);
    const { plan, receipt } = await ctx.db.transaction((tx) => applyAdjustments(ctx, tx, ctx.body.partyId, side, ctx.body.allocations, { asReceipt: ctx.body.asReceipt }));
    return { ...(strip(await adjustable(ctx, ctx.db, ctx.body.partyId, side)) as Schema<'Adjustable'>), applied: plan, ...(receipt && { receipt }) };
  },

  async getCreditReceipt(ctx) {
    return findCreditReceipt(ctx, ctx.params.id);
  },

  async getCreditReceiptPdf(ctx) {
    const receipt = await findCreditReceipt(ctx, ctx.params.id);
    const pdf = await ctx.deps.providers.pdf.render(await creditReceiptHtml(ctx.db, ctx.company, receipt));
    return new RawBody(pdf, 'application/pdf', `${receipt.number.replace(/[^A-Za-z0-9._-]+/g, '-')}.pdf`);
  },

  async deleteCreditReceipt(ctx) {
    await ctx.db.transaction(async (tx) => {
      const { apps, docs } = await receiptApplications(ctx, tx, ctx.params.id);
      // The credit is gone from the books on the date it was applied: that period must be open.
      for (const a of apps) assertPeriodOpen(ctx.company, a.date);
      await tx.delete(CA).where(and(eq(CA.companyId, ctx.company.id), eq(CA.receiptId, ctx.params.id)));
      for (const a of apps) {
        const note = docs.find((d) => d.id === a.noteId);
        const doc = docs.find((d) => d.id === a.documentId);
        await recordChange(tx, ctx.user, {
          companyId: ctx.company.id,
          action: 'credit unapplied',
          entityType: 'document',
          entityId: a.noteId,
          entityLabel: note?.number ?? a.noteId,
          version: note?.version ?? 1,
          before: { documentId: a.documentId, documentNumber: doc?.number, amountMinor: a.amountMinor, date: a.date, receiptNumber: a.receiptNumber },
        });
      }
      const targets = [...new Set(apps.map((a) => a.documentId))].sort();
      await syncPaymentState(tx, ctx.user, ctx.company.id, targets, ctx.now);
      // Taking notes off invoices they helped pay can leave those invoices' own credit notes short.
      await assertLinkedCreditCovered(tx, targets);
    });
    return undefined;
  },

  async removeCreditApplication(ctx) {
    await ctx.db.transaction(async (tx) => {
      const [app] = await tx.select().from(CA).where(and(eq(CA.companyId, ctx.company.id), eq(CA.id, ctx.params.applicationId))).for('update');
      if (!app) throw notFound('Credit application');
      // The credit is gone from the books on the date it was applied: that period must be open.
      assertPeriodOpen(ctx.company, app.date);
      const docs = await tx.select().from(D).where(inArray(D.id, [app.noteId, app.documentId].sort())).orderBy(D.id).for('update');
      const branches = ctx.user.branchIds;
      if (branches.length && docs.some((d) => !branches.includes(d.branchId))) throw notFound('Credit application');
      await tx.delete(CA).where(eq(CA.id, app.id));
      const note = docs.find((d) => d.id === app.noteId);
      const doc = docs.find((d) => d.id === app.documentId);
      await recordChange(tx, ctx.user, {
        companyId: ctx.company.id,
        action: 'credit unapplied',
        entityType: 'document',
        entityId: app.noteId,
        entityLabel: note?.number ?? app.noteId,
        version: note?.version ?? 1,
        before: { documentId: app.documentId, documentNumber: doc?.number, amountMinor: app.amountMinor, date: app.date },
      });
      await syncPaymentState(tx, ctx.user, ctx.company.id, [app.documentId], ctx.now);
      // Taking a note off an invoice it helped pay can leave that invoice's own credit notes short.
      await assertLinkedCreditCovered(tx, [app.documentId]);
    });
    return undefined;
  },
});
