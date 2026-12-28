import { and, eq, exists, gte, ilike, inArray, isNotNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { schema } from '@esmart/db';
import type { Schema } from '@esmart/api-contract';
import { RawBody, defineHandlers, type Ctx } from '../../context';
import { money } from '../../lib/wire';
import { checkIfMatch, setEtag } from '../../http/etag';
import { ApiError, invalid, notFound, type Issue } from '../../http/errors';
import { keyset } from '../../http/pagination';
import { track } from '../../analytics/track';
import type { DbOrTx } from '../../lib/audit';
import { refKey, Seen } from '../../lib/sameRecord';
import { deletePayment, assertDirectionAllowed, linkPaymentAttachments, writePayment } from './engine';
import { assertEditWithinLimit, holdIfOverLimit, requestInput } from './requests';
import { receiptHtml } from './receipt';
import { paymentsToWire, type PaymentRow } from './wire';

const PAY = schema.payments;

type PaymentLike = { direction: string; date: string; partyId: string; amount: { minor: number }; reference?: string | null };
/** What makes two payments the same one: the way it went, the day, the contact, the amount and the reference. */
const paymentKey = (p: PaymentLike) => `${p.direction}|${p.date}|${p.amount.minor}|${p.partyId}|${refKey(p.reference)}`;

/** How many payments the books hold under each key, among the contacts and days of an import batch. */
async function paymentsHeld(db: DbOrTx, companyId: string, batch: PaymentLike[]): Promise<Seen> {
  const held = new Seen();
  if (!batch.length) return held;
  const dates = batch.map((p) => p.date).sort();
  const rows = await db
    .select({ direction: PAY.direction, date: PAY.date, partyId: PAY.partyId, amountMinor: PAY.amountMinor, reference: PAY.reference })
    .from(PAY)
    .where(and(eq(PAY.companyId, companyId), inArray(PAY.partyId, [...new Set(batch.map((p) => p.partyId))]), gte(PAY.date, dates[0]), lte(PAY.date, dates[dates.length - 1])));
  for (const r of rows) held.add(paymentKey({ ...r, amount: { minor: r.amountMinor } }));
  return held;
}
type AnyCtx = Pick<Ctx<'getPayment'>, 'company' | 'user' | 'db' | 'now' | 'deps'>;

/** A payment in the caller's company, or 404. Payments made need the payables module. */
async function findPayment(ctx: AnyCtx, db: DbOrTx, id: string, opts: { lock?: boolean } = {}): Promise<PaymentRow> {
  const q = db.select().from(PAY).where(and(eq(PAY.companyId, ctx.company.id), eq(PAY.id, id)));
  const [row] = opts.lock ? await q.for('update') : await q;
  if (!row || (ctx.user.branchIds.length && !ctx.user.branchIds.includes(row.branchId))) throw notFound('Payment');
  assertDirectionAllowed(ctx.company, row.direction, !!row.refundOfPaymentId || !!row.refundOfNoteId);
  return row;
}

async function toWire(ctx: AnyCtx, row: PaymentRow) {
  const [p] = await paymentsToWire(ctx.db, [row], ctx.company.baseCurrency.trim());
  return p;
}

const inputOf = requestInput;

/**
 * A receipt against invoices goes to them in full: no more than they owe, nothing left over as an
 * advance. Money taken before an invoice is an advance receipt, raised with no invoices. Checked
 * here, for what a person records; Adjust advance and gateway payments apply advances through the
 * engine as before. An edit of a receipt that already holds an advance keeps it.
 */
function assertReceiptApplied(input: ReturnType<typeof requestInput>, existingAdvance = 0) {
  if (input.direction !== 'received' || input.refundOf || !input.allocations.length || existingAdvance > 0) return;
  const applied = input.allocations.reduce((s, a) => s + a.amountMinor, 0);
  const received = input.amountMinor + (input.advanceTdsMinor ?? 0);
  if (applied < received) {
    throw invalid(
      'allocations',
      `${input.currency} ${((received - applied) / 100).toFixed(2)} is not applied to an invoice; a receipt goes in full to its invoices. Money taken before an invoice is an advance receipt.`,
      'RECEIPT_NOT_APPLIED',
    );
  }
}

/**
 * Payments: listPayments, createPayment, getPayment, savePayment,
 * removePayment, getPaymentReceiptPdf.
 */
type PaymentQuery = Pick<Ctx<'listPayments'>['query'], 'direction' | 'partyId' | 'method' | 'accountId' | 'branchId' | 'from' | 'to' | 'q'> & Partial<Pick<Ctx<'listPayments'>['query'], 'documentId' | 'advance'>>;

/** The WHERE of a payment list, shared by the list and its summary so the two never disagree. */
export function paymentFilters(ctx: Pick<Ctx<'listPayments'>, 'company' | 'user' | 'db'>, q: PaymentQuery): (SQL | undefined)[] {
  if (q.direction) assertDirectionAllowed(ctx.company, q.direction);
  const filters: (SQL | undefined)[] = [eq(PAY.companyId, ctx.company.id)];
  if (q.direction) filters.push(eq(PAY.direction, q.direction));
  if (q.partyId) filters.push(eq(PAY.partyId, q.partyId));
  if (q.method) filters.push(eq(PAY.method, q.method));
  if (q.accountId) filters.push(eq(PAY.accountId, q.accountId));
  if (q.branchId) filters.push(eq(PAY.branchId, q.branchId));
  if (ctx.user.branchIds.length) filters.push(inArray(PAY.branchId, ctx.user.branchIds));
  // Advance receipts: received for services, with GST taken on them when the money came.
  if (q.advance) filters.push(isNotNull(PAY.advanceTaxCategoryId));
  if (q.from) filters.push(gte(PAY.date, q.from));
  if (q.to) filters.push(lte(PAY.date, q.to));
  if (q.documentId) {
    const A = schema.paymentAllocations;
    filters.push(exists(ctx.db.select({ one: sql`1` }).from(A).where(and(eq(A.paymentId, PAY.id), eq(A.documentId, q.documentId)))));
  }
  if (q.q) {
    const like = `%${q.q.trim()}%`;
    const P = schema.parties;
    filters.push(or(ilike(PAY.number, like), ilike(PAY.reference, like), exists(ctx.db.select({ one: sql`1` }).from(P).where(and(eq(P.id, PAY.partyId), ilike(P.name, like))))));
  }
  return filters;
}

export const paymentsHandlers = defineHandlers({
  async listPayments(ctx) {
    const q = ctx.query;
    const filters = paymentFilters(ctx, q);
    const k = keyset({ cursor: q.cursor, limit: q.limit, sort: PAY.date, id: PAY.id, order: 'desc' });
    const rows = await ctx.db
      .select()
      .from(PAY)
      .where(and(...filters, k.where))
      .orderBy(...k.orderBy)
      .limit(k.take);
    return k.page(await paymentsToWire(ctx.db, rows.slice(0, k.take - 1), ctx.company.baseCurrency.trim()), rows);
  },

  async summarizePaymentList(ctx) {
    const [row] = await ctx.db
      .select({ count: sql<number>`count(*)::int`, total: sql<number>`coalesce(sum(round(${PAY.amountMinor} * ${PAY.exchangeRate})), 0)::bigint` })
      .from(PAY)
      .where(and(...paymentFilters(ctx, ctx.query)));
    return { count: row.count, total: money(Number(row.total), ctx.company.baseCurrency.trim()) };
  },

  async createPayment(ctx) {
    assertDirectionAllowed(ctx.company, ctx.body.direction, !!ctx.body.refundOf || !!ctx.body.refundOfNote);
    assertReceiptApplied(inputOf(ctx.body));
    // Over the company's payment rule, from someone who isn't an approver: kept for an owner or admin (RULES 6.14).
    await holdIfOverLimit(ctx.db, ctx.deps, ctx.company, ctx.user, ctx.body, ctx.now);
    const row = await ctx.db.transaction(async (tx) => {
      const created = await writePayment(tx, ctx.deps, ctx.company, ctx.user, inputOf(ctx.body), { now: ctx.now });
      await linkPaymentAttachments(tx, ctx.company.id, created.id, ctx.body.attachmentIds);
      return created;
    });
    track(ctx, 'payment_recorded', { direction: row.direction, mode: row.method, fromBankLine: false, allocations: ctx.body.allocations?.length ?? 0 });
    setEtag(ctx.reply, row.version);
    return toWire(ctx, row);
  },

  /**
   * Many payments at once, as a migration brings them. Each goes through the same steps as `createPayment`
   * (direction allowed by the plan, period open, the account that cannot go below zero, numbering, approval rule),
   * in one transaction with a savepoint for each, so one refused payment costs only itself. Money in is written before
   * money out, so an account holds what it needs by the time it is paid from. A payment the approval rule holds is
   * reported as refused, with why.
   */
  async importPayments(ctx) {
    const { payments, dryRun } = ctx.body;
    type Result = { index: number; status: 'created' | 'duplicate' | 'invalid'; id?: string; number?: string; issues?: Issue[] };
    const results: Result[] = [];
    const issuesOf = (err: unknown): Issue[] =>
      err instanceof ApiError ? ((err.extra.issues as Issue[] | undefined) ?? [{ field: '', message: err.message, severity: 'blocking' as const }]) : [{ field: '', message: 'This payment couldn’t be saved. Check its values and try again.', severity: 'blocking' as const }];
    class DryRun extends Error {}
    const order = payments.map((body, index) => ({ body, index })).sort((a, b) => Number(a.body.direction === 'paid') - Number(b.body.direction === 'paid') || a.index - b.index);
    // One the books already hold is skipped, so a batch sent again after its answer was lost saves nothing twice.
    const held = await paymentsHeld(ctx.db, ctx.company.id, payments);
    try {
      await ctx.db.transaction(async (tx) => {
        for (const { body, index } of order) {
          if (held.take(paymentKey(body))) {
            results.push({ index, status: 'duplicate', issues: [{ field: '', message: 'A payment like this (same day, contact, amount and reference) is already in the books.', severity: 'warning' }] });
            continue;
          }
          try {
            assertDirectionAllowed(ctx.company, body.direction, !!body.refundOf);
            assertReceiptApplied(inputOf(body));
            await holdIfOverLimit(tx, ctx.deps, ctx.company, ctx.user, body, ctx.now);
            const row = await tx.transaction(async (sp) => {
              const created = await writePayment(sp, ctx.deps, ctx.company, ctx.user, inputOf(body), { now: ctx.now });
              await linkPaymentAttachments(sp, ctx.company.id, created.id, body.attachmentIds);
              return created;
            });
            results.push({ index, status: 'created', id: row.id, number: row.number });
          } catch (err) {
            results.push({ index, status: 'invalid', issues: issuesOf(err) });
          }
        }
        // A dry run did all of it, to be told what would happen, and takes none of it back.
        if (dryRun) throw new DryRun();
      });
    } catch (err) {
      if (!(err instanceof DryRun)) throw err;
    }
    results.sort((a, b) => a.index - b.index);
    const count = (s: Result['status']) => results.filter((r) => r.status === s).length;
    return { created: count('created'), skipped: count('duplicate'), invalid: count('invalid'), results };
  },

  async getPayment(ctx) {
    const row = await findPayment(ctx, ctx.db, ctx.params.id);
    setEtag(ctx.reply, row.version);
    return toWire(ctx, row);
  },

  async savePayment(ctx) {
    assertDirectionAllowed(ctx.company, ctx.body.direction, !!ctx.body.refundOf || !!ctx.body.refundOfNote);
    const row = await ctx.db.transaction(async (tx) => {
      const current = await findPayment(ctx, tx, ctx.params.id, { lock: true });
      checkIfMatch(ctx.req, current.version);
      assertReceiptApplied(inputOf(ctx.body), current.unallocatedMinor);
      await assertEditWithinLimit(tx, ctx.company, ctx.user, ctx.body, current);
      const saved = await writePayment(tx, ctx.deps, ctx.company, ctx.user, inputOf(ctx.body), { now: ctx.now, existing: current });
      await linkPaymentAttachments(tx, ctx.company.id, saved.id, ctx.body.attachmentIds);
      return saved;
    });
    setEtag(ctx.reply, row.version);
    return toWire(ctx, row);
  },

  async removePayment(ctx) {
    await ctx.db.transaction(async (tx) => {
      const current = await findPayment(ctx, tx, ctx.params.id, { lock: true });
      checkIfMatch(ctx.req, current.version);
      await deletePayment(tx, ctx.company, ctx.user, current, ctx.now);
    });
    return undefined;
  },

  async getPaymentReceiptPdf(ctx) {
    const row = await findPayment(ctx, ctx.db, ctx.params.id);
    const html = await receiptHtml(ctx.db, ctx.company, await toWire(ctx, row));
    const pdf = await ctx.deps.providers.pdf.render(html);
    return new RawBody(pdf, 'application/pdf', `${row.number.replace(/[^A-Za-z0-9._-]+/g, '-')}.pdf`);
  },
});
