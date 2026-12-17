import { and, eq, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import type { CustomValues } from '@esmart/core/domain/customFields';
import { cleanCustomValues, cleanCustomValuesWith, loadCustomFields } from '../settings/customFields';
import { buysFrom, hasLedger, sellsTo } from '@esmart/core/domain/partyKinds';
import { tcsSection } from '@esmart/core/data/tcsSections';
import { FULL_PLAN, hasModule, tcsOnPlan } from '@esmart/core/domain/plan';
import { isValidGstin } from '@esmart/core/domain/gstin';
import { schema } from '@esmart/db';
import type { Schema } from '@esmart/api-contract';
import { RawBody, defineHandlers, type Ctx } from '../../context';
import { checkIfMatch, setEtag } from '../../http/etag';
import { ApiError, conflict, notFound, planUpgradeRequired, preconditionFailed, unprocessable, type Issue } from '../../http/errors';
import { nameSearchKeyset } from '../../http/pagination';
import { recordChange, recordChanges, type DbOrTx } from '../../lib/audit';
import { partyBalances } from '../../lib/balances';
import { newId } from '../../lib/ids';
import { partyStatement, statementHtml } from './statement';
import { partyColumns, partyToWire, partyWithBalance } from './wire';
import { money } from '../../lib/wire';
import { rateToBase } from '../documents/engine';
import { assertOpeningOpen, ledgerKeyUse } from '../books/usage';
import { businessDate } from '@esmart/core/lib/date';
import { formatMoney } from '@esmart/core/lib/format';

const P = schema.parties;
type PartyRow = typeof P.$inferSelect;

const today = (d: Date) => businessDate(d);

async function findParty(db: DbOrTx, companyId: string, id: string): Promise<PartyRow> {
  const [row] = await db.select().from(P).where(and(eq(P.companyId, companyId), eq(P.id, id)));
  if (!row) throw notFound('Party');
  return row;
}

/** Suppliers, and parties that are both, belong to the buying side, which the Sales plans don't include. */
function assertKindAllowed(ctx: { company: { plan: Schema<'PlanTier'> } }, kind: Schema<'PartyKind'>) {
  if (buysFrom(kind) && !hasModule(ctx.company.plan, 'purchases')) throw planUpgradeRequired(FULL_PLAN, 'purchases');
}

/** Free collects no TCS (s.206C): a customer's TCS section is not kept on that plan. */
function dropTcsOnFree(ctx: { company: { plan: Schema<'PlanTier'> } }, body: Schema<'Party'>) {
  if (tcsOnPlan(ctx.company.plan)) return;
  body.tcsApplicable = false;
  body.tcsSection = undefined;
}

/** The longest each text may be, as the database keeps it: a longer one is turned away here, not met as a crash on save. */
const MAX_TEXT: [string, (b: Schema<'Party'>) => string | undefined, number][] = [
  ['name', (b) => b.name, 200],
  ['displayName', (b) => b.displayName, 200],
  ['code', (b) => b.code, 20],
  ['email', (b) => b.email, 254],
  ['phone', (b) => b.phone, 20],
  ['taxId', (b) => b.taxId, 20],
  ['billingAddress.line1', (b) => b.billingAddress?.line1, 200],
  ['billingAddress.line2', (b) => b.billingAddress?.line2, 200],
  ['billingAddress.city', (b) => b.billingAddress?.city, 100],
  ['billingAddress.state', (b) => b.billingAddress?.state, 100],
  ['shippingAddress.line1', (b) => b.shippingAddress?.line1, 200],
  ['shippingAddress.line2', (b) => b.shippingAddress?.line2, 200],
  ['shippingAddress.city', (b) => b.shippingAddress?.city, 100],
  ['shippingAddress.state', (b) => b.shippingAddress?.state, 100],
];

async function validate(db: DbOrTx, body: Schema<'Party'>, today: string, knownCurrencies?: Map<string, boolean>) {
  const issues: Issue[] = [];
  for (const [field, read, max] of MAX_TEXT) {
    const text = read(body);
    if (text && text.length > max) issues.push({ field, message: `Keep this to ${max} characters or fewer (it is ${text.length})`, severity: 'blocking' });
  }
  if (body.taxId && body.billingAddress.country === 'IN' && !isValidGstin(body.taxId)) {
    issues.push({ field: 'taxId', message: 'This GSTIN doesn’t look right. Check each character for a typing mistake.', severity: 'blocking' });
  }
  if (body.taxId && body.billingAddress.stateCode && body.billingAddress.country === 'IN' && body.taxId.slice(0, 2) !== body.billingAddress.stateCode) {
    issues.push({ field: 'billingAddress.stateCode', message: "The billing state doesn't match the GSTIN's state code", severity: 'blocking' });
  }
  for (const [field, m] of [
    ['openingBalance', body.openingBalance],
    ['creditLimit', body.creditLimit],
  ] as const) {
    if (m && m.currency !== body.currency) issues.push({ field: `${field}.currency`, message: `Must be in the party's currency (${body.currency})`, severity: 'blocking' });
  }
  // A general contact keeps no account with the business.
  if (!hasLedger(body.kind) && body.openingBalance.minor !== 0) issues.push({ field: 'openingBalance', message: 'A general contact has no opening balance; make them a customer, supplier or both', severity: 'blocking' });
  if (body.openingBalanceDate && body.openingBalanceDate > today) {
    issues.push({ field: 'openingBalanceDate', message: 'The opening balance date cannot be in the future', severity: 'blocking' });
  }
  // TCS is collected on sales, so only from someone we sell to, and always under a section.
  if (body.tcsApplicable) {
    if (!sellsTo(body.kind)) issues.push({ field: 'tcsApplicable', message: 'TCS is collected on sales; only a customer or a party that is both can have it', severity: 'blocking' });
    if (!body.tcsSection) issues.push({ field: 'tcsSection', message: 'Choose the TCS section their sales fall under', severity: 'blocking' });
  }
  if (body.tcsSection && !tcsSection(body.tcsSection)) issues.push({ field: 'tcsSection', message: `Unknown TCS section ${body.tcsSection}`, severity: 'blocking' });
  // An import checks many rows in one currency: ask once per code, not once a row.
  let known = knownCurrencies?.get(body.currency);
  if (known === undefined) {
    known = !!(await db.select({ code: schema.currencies.code }).from(schema.currencies).where(eq(schema.currencies.code, body.currency)))[0];
    knownCurrencies?.set(body.currency, known);
  }
  if (!known) issues.push({ field: 'currency', message: 'Choose a currency from the list', severity: 'blocking' });
  if (issues.length) throw unprocessable(issues);
}

const CODE_PREFIX: Record<Schema<'PartyKind'>, string> = { customer: 'C-', supplier: 'S-', both: 'B-', general: 'G-' };

/** C-001, C-002… for customers; S-001… for suppliers, B- for both, G- for general contacts. Follows the highest so far. */
async function nextCode(db: DbOrTx, companyId: string, kind: Schema<'PartyKind'>): Promise<string> {
  const prefix = CODE_PREFIX[kind];
  const [row] = await db
    .select({ max: sql<number | null>`max(nullif(regexp_replace(${P.code}, '\\D', '', 'g'), '')::int)` })
    .from(P)
    .where(and(eq(P.companyId, companyId), eq(P.kind, kind), ilike(P.code, `${prefix}%`)));
  return `${prefix}${String((row?.max ?? 0) + 1).padStart(3, '0')}`;
}

async function withBalance(ctx: Ctx<'getParty'>, row: PartyRow) {
  const balances = await partyBalances(ctx.db, row.companyId, [row], today(ctx.now));
  const payable = row.kind === 'both' ? (await partyBalances(ctx.db, row.companyId, [row], today(ctx.now), 'supplier')).get(row.id) : undefined;
  return partyWithBalance(row, balances.get(row.id), payable);
}

/** Documents, payments, expenses, e-way bills or vouchers that point at the party. */
/**
 * A party is made inactive only with nothing left open on it: no dues either way (its opening balance
 * included), no advance or credit not yet adjusted, and no unfinished document (a draft or request, a
 * quote or proforma awaiting an answer, a confirmed order, goods received but not billed). Inactive, it
 * leaves the pickers, so what is still open on it would be out of reach.
 */
async function assertCanDeactivate(db: DbOrTx, companyId: string, party: PartyRow, day: string) {
  const D = schema.documents;
  const sides: ('customer' | 'supplier')[] = party.kind === 'both' ? ['customer', 'supplier'] : [party.kind === 'supplier' ? 'supplier' : 'customer'];
  // What is due on each side: from them as a customer, to them as a supplier.
  const due = new Map<'customer' | 'supplier', number>();
  for (const side of sides) due.set(side, (await partyBalances(db, companyId, [party], day, side)).get(party.id)?.outstanding ?? 0);
  const [holds] = await db
    .select({ id: P.id })
    .from(P)
    .where(and(...partyFilters(companyId, { holding: 'credit' }), eq(P.id, party.id)));
  const [open] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(D)
    .where(
      and(
        eq(D.companyId, companyId),
        eq(D.partyId, party.id),
        or(
          inArray(D.status, ['draft', 'requested']),
          and(inArray(D.kind, ['quote', 'proforma']), eq(D.status, 'sent')),
          and(inArray(D.kind, ['salesOrder', 'purchaseOrder']), eq(D.status, 'confirmed')),
          and(eq(D.kind, 'goodsReceipt'), eq(D.status, 'received')),
        ),
      ),
    );
  const openCount = open?.n ?? 0;
  // Said the way a person would: what is left on them, then what to do.
  const amount = (minor: number) => formatMoney({ minor, currency: party.currency.trim() });
  const fromThem = due.get('customer') ?? 0;
  const toThem = due.get('supplier') ?? 0;
  const left = [
    fromThem > 0 ? `${amount(fromThem)} still to collect` : null,
    toThem > 0 ? `${amount(toThem)} still to pay them` : null,
    holds ? 'an advance or credit not yet adjusted' : null,
    openCount ? `${openCount === 1 ? 'an open document' : `${openCount} open documents`} (a draft, quote or order)` : null,
  ].filter((r): r is string => !!r);
  if (left.length) {
    const list = left.length === 1 ? left[0] : `${left.slice(0, -1).join(', ')} and ${left[left.length - 1]}`;
    throw conflict('PARTY_HAS_OPEN_ITEMS', `${party.name.trim()} has ${list}. Clear ${left.length === 1 ? 'it' : 'these'} first, then make them inactive.`);
  }
}

async function usage(db: DbOrTx, companyId: string, partyId: string): Promise<string | null> {
  const checks: [string, SQL][] = [
    ['documents', sql`select 1 from documents where company_id = ${companyId} and party_id = ${partyId} limit 1`],
    ['payments', sql`select 1 from payments where company_id = ${companyId} and party_id = ${partyId} limit 1`],
    ['expenses', sql`select 1 from expenses where company_id = ${companyId} and supplier_id = ${partyId} limit 1`],
    ['e-way bills', sql`select 1 from eway_bills where company_id = ${companyId} and party_id = ${partyId} limit 1`],
    ['vouchers', sql`select 1 from vouchers where company_id = ${companyId} and party_id = ${partyId} limit 1`],
  ];
  for (const [what, q] of checks) {
    const res = await db.execute(q);
    if (res.rows.length) return what;
  }
  // A journal names the party on its lines by key, with no foreign key.
  const named = await ledgerKeyUse(db, companyId, `party:${partyId}`, ['voucher']);
  return named ? `a ${named}` : null;
}

/** Opening invoices or bills (RULES 6.12) not cancelled: they are the party's opening balance. */
async function hasOpeningDocuments(db: DbOrTx, companyId: string, partyId: string): Promise<boolean> {
  const res = await db.execute(sql`select 1 from documents where company_id = ${companyId} and party_id = ${partyId} and kind in ('openingInvoice', 'openingBill') and status <> 'cancelled' limit 1`);
  return res.rows.length > 0;
}

/**
 * Parties: listParties, createParty, getParty, saveParty, removeParty,
 * getPartyStatement.
 */
/** The WHERE of a party list, shared by the list and its summary. */
function partyFilters(companyId: string, q: { kind?: Schema<'PartyKind'>; status?: 'active' | 'inactive'; q?: string; holding?: 'credit' | 'advance' }): SQL[] {
  const filters: SQL[] = [eq(P.companyId, companyId)];
  // A party that is both is among the customers and among the suppliers.
  if (q.kind === 'customer' || q.kind === 'supplier') filters.push(inArray(P.kind, [q.kind, 'both']));
  else if (q.kind) filters.push(eq(P.kind, q.kind));
  if (q.status) filters.push(eq(P.status, q.status));
  // Who holds something to adjust (Receipt adjustment's picker): money received or paid not yet put on a
  // document, a direct credit note not yet applied in full, or a credit note that took its invoice past what
  // it was for. Whatever their opening balance: the advance is there to adjust. In SQL, so a party far down
  // the name order is found, not only the first page.
  // Advance alone (Adjust Advance's picker): only money received or paid not yet put on a document.
  if (q.holding === 'advance') {
    filters.push(sql`exists (select 1 from payments pay where pay.party_id = "parties"."id" and pay.unallocated_minor > 0 and pay.refund_of_payment_id is null)`);
  }
  if (q.holding === 'credit') {
    filters.push(
      sql`(exists (select 1 from payments pay where pay.party_id = "parties"."id" and pay.unallocated_minor > 0 and pay.refund_of_payment_id is null)
        or exists (select 1 from documents nd where nd.party_id = "parties"."id" and nd.kind in ('creditNote', 'supplierCreditNote') and nd.source_document_id is null
          and nd.status not in ('draft', 'requested', 'cancelled', 'rejected')
          and nd.grand_total_minor - coalesce(nd.tds_amount_minor, 0) > coalesce((select sum(ca.amount_minor) from credit_applications ca where ca.note_id = nd.id), 0)
            + coalesce((select sum(rp.amount_minor) from payments rp where rp.refund_of_note_id = nd.id), 0))
        or exists (select 1 from documents src where src.party_id = "parties"."id" and src.status not in ('draft', 'requested', 'cancelled', 'rejected')
          and exists (select 1 from documents n where n.source_document_id = src.id and n.kind in ('creditNote', 'supplierCreditNote') and n.status not in ('draft', 'requested', 'cancelled', 'rejected'))
          -- What settled the invoice (money, TDS, discount, write-off, notes applied) and its own notes, past its total,
          -- is more than those notes have been applied elsewhere or refunded: as excessOfLinkedNotes reads it. Not amount_paid,
          -- which is kept at the total and so never shows the excess.
          and coalesce((select sum(a.amount_minor + a.tds_minor + a.discount_minor + a.write_off_minor) from payment_allocations a where a.document_id = src.id), 0)
            + coalesce((select sum(ca.amount_minor) from credit_applications ca where ca.document_id = src.id), 0)
            + coalesce((select sum(n.grand_total_minor - coalesce(n.tds_amount_minor, 0)) from documents n where n.source_document_id = src.id and n.kind in ('creditNote', 'supplierCreditNote') and n.status not in ('draft', 'requested', 'cancelled', 'rejected')), 0)
            - src.grand_total_minor
            > coalesce((select sum(ca.amount_minor) from credit_applications ca join documents n on n.id = ca.note_id where n.source_document_id = src.id and n.status not in ('draft', 'requested', 'cancelled', 'rejected')), 0)
              + coalesce((select sum(rp.amount_minor) from payments rp join documents n on n.id = rp.refund_of_note_id where n.source_document_id = src.id and n.status not in ('draft', 'requested', 'cancelled', 'rejected')), 0)))`,
    );
  }
  if (q.q) {
    const like = `%${q.q.trim()}%`;
    filters.push(or(ilike(P.name, like), ilike(P.code, like), ilike(P.displayName, like), ilike(P.email, like), ilike(P.phone, like), ilike(P.taxId, like))!);
  }
  return filters;
}

export const partiesHandlers = defineHandlers({
  async summarizePartyList(ctx) {
    const base = ctx.company.baseCurrency.trim();
    const rows = await ctx.db.select().from(P).where(and(...partyFilters(ctx.company.id, ctx.query)));
    const balances = await partyBalances(ctx.db, ctx.company.id, rows, today(ctx.now), ctx.query.kind === 'supplier' ? 'supplier' : 'customer');
    const day = today(ctx.now);
    const rates = new Map<string, number>();
    for (const c of new Set(rows.map((r) => r.currency.trim()))) rates.set(c, (await rateToBase(ctx.db, ctx.company.id, c, base, day)) ?? 1);
    const sum = (k: 'outstanding' | 'overdue' | 'advance') => money(Math.round(rows.reduce((a, r) => a + (balances.get(r.id)?.[k] ?? 0) * rates.get(r.currency.trim())!, 0)), base);
    return { count: rows.length, outstanding: sum('outstanding'), overdue: sum('overdue'), advance: sum('advance') };
  },

  async listParties(ctx) {
    const { limit, cursor } = ctx.query;
    // A search lists the names that start with it first, then the rest that hold it.
    const k = nameSearchKeyset({ cursor, limit, q: ctx.query.q, name: P.name, id: P.id });
    const filters = partyFilters(ctx.company.id, ctx.query);
    const rows = await ctx.db
      .select()
      .from(P)
      .where(and(...filters, k.where))
      .orderBy(...k.orderBy)
      .limit(k.take);
    const page = rows.slice(0, k.take - 1);
    const balances = await partyBalances(ctx.db, ctx.company.id, page, today(ctx.now), ctx.query.kind === 'supplier' ? 'supplier' : 'customer');
    return k.page(
      page.map((r) => partyWithBalance(r, balances.get(r.id))),
      rows,
    );
  },

  async createParty(ctx) {
    assertKindAllowed(ctx, ctx.body.kind);
    dropTcsOnFree(ctx, ctx.body);
    await validate(ctx.db, ctx.body, today(ctx.now));
    if (ctx.body.openingBalance.minor) assertOpeningOpen(ctx.company, ctx.body.openingBalanceDate);
    const customFields = await cleanCustomValues(ctx.db, ctx.company.id, 'party', ctx.body.customFields as CustomValues | undefined);
    const row = await ctx.db.transaction(async (tx) => {
      const code = ctx.body.code?.trim() || (await nextCode(tx, ctx.company.id, ctx.body.kind));
      const [dupe] = await tx.select({ id: P.id }).from(P).where(and(eq(P.companyId, ctx.company.id), eq(P.code, code)));
      if (dupe) throw conflict('PARTY_CODE_TAKEN', `Another party already uses the code ${code}`);
      const [created] = await tx
        .insert(P)
        .values({ id: newId('pty'), companyId: ctx.company.id, code, ...partyColumns(ctx.body), customFields })
        .returning();
      await recordChange(tx, ctx.user, { companyId: ctx.company.id, action: 'created', entityType: 'party', entityId: created.id, entityLabel: created.name, version: created.version, after: partyToWire(created) });
      return created;
    });
    setEtag(ctx.reply, row.version);
    return partyToWire(row);
  },

  async importParties(ctx) {
    const { rows, dryRun } = ctx.body;
    const day = today(ctx.now);
    // What is already there, to tell duplicates by GSTIN or by name in any case.
    const existing = await ctx.db.select({ taxId: P.taxId, name: P.name, code: P.code }).from(P).where(eq(P.companyId, ctx.company.id));
    const gstins = new Set(existing.map((e) => e.taxId).filter(Boolean));
    const names = new Set(existing.map((e) => e.name.trim().toLowerCase()));
    // Codes taken, by the business or by earlier rows: a row naming one would fail the whole import.
    const codes = new Set(existing.map((e) => e.code.trim().toLowerCase()));
    type Result = { index: number; status: 'created' | 'duplicate' | 'invalid'; id?: string; issues?: Issue[] };
    const results: Result[] = [];
    const good: { index: number; body: Schema<'Party'> }[] = [];
    const knownCurrencies = new Map<string, boolean>();
    const customFieldDefs = await loadCustomFields(ctx.db, ctx.company.id, 'party');
    for (const [index, body] of rows.entries()) {
      let customFields: CustomValues = {};
      try {
        assertKindAllowed(ctx, body.kind);
        dropTcsOnFree(ctx, body);
        // Free imports customers only (others are added one at a time from the contact form).
        if (ctx.company.plan === 'free' && body.kind !== 'customer') {
          throw new ApiError(422, 'validation_failed', 'The Free plan imports customers only', { issues: [{ field: 'kind', message: 'The Free plan imports customers only', severity: 'blocking' }] });
        }
        await validate(ctx.db, body, day, knownCurrencies);
        customFields = cleanCustomValuesWith(customFieldDefs, 'party', body.customFields as CustomValues | undefined);
        // Building what is saved is where a bad PIN code is refused: do it now, so the check and the import agree.
        partyColumns(body);
      } catch (err) {
        const issues = err instanceof ApiError ? ((err.extra.issues as Issue[] | undefined) ?? [{ field: 'kind', message: err.message, severity: 'blocking' as const }]) : [{ field: '', message: 'This row couldn’t be read. Check its values and try again.', severity: 'blocking' as const }];
        results.push({ index, status: 'invalid', issues });
        continue;
      }
      const name = body.name.trim().toLowerCase();
      if ((body.taxId && gstins.has(body.taxId)) || names.has(name)) {
        results.push({ index, status: 'duplicate' });
        continue;
      }
      const code = body.code?.trim().toLowerCase();
      if (code && codes.has(code)) {
        results.push({ index, status: 'invalid', issues: [{ field: 'code', message: `Another party already uses the code ${body.code!.trim()}`, severity: 'blocking' }] });
        continue;
      }
      if (code) codes.add(code);
      if (body.taxId) gstins.add(body.taxId);
      names.add(name);
      good.push({ index, body: { ...body, customFields } });
    }
    if (!dryRun && good.length) {
      await ctx.db.transaction(async (tx) => {
        // Codes follow each kind's series, counted on within the batch.
        const next = new Map<string, number>();
        const prepared: { index: number; body: Schema<'Party'>; code: string }[] = [];
        for (const { index, body } of good) {
          let code = body.code?.trim();
          if (!code) {
            // Past any code a row in the sheet named itself.
            let n = next.get(body.kind) ?? Number((await nextCode(tx, ctx.company.id, body.kind)).replace(/\D/g, ''));
            while (codes.has(`${CODE_PREFIX[body.kind]}${String(n).padStart(3, '0')}`.toLowerCase())) n += 1;
            code = `${CODE_PREFIX[body.kind]}${String(n).padStart(3, '0')}`;
            next.set(body.kind, n + 1);
          }
          prepared.push({ index, body, code });
        }
        const save = async (db: DbOrTx, rows: typeof prepared) => {
          const made = await db.insert(P).values(rows.map((r) => ({ id: newId('pty'), companyId: ctx.company.id, code: r.code, ...partyColumns(r.body), customFields: (r.body.customFields as CustomValues) ?? {} }))).returning();
          await recordChanges(
            db,
            ctx.user,
            made.map((m) => ({ companyId: ctx.company.id, action: 'created' as const, entityType: 'party', entityId: m.id, entityLabel: m.name, version: m.version, after: partyToWire(m) })),
          );
          return made;
        };
        // The usual case: the whole batch in one go. If the database refuses any row, the batch is undone and each row is
        // saved on its own, so one bad row costs only itself.
        try {
          const made = await tx.transaction((sp) => save(sp, prepared));
          made.forEach((m, i) => results.push({ index: prepared[i].index, status: 'created', id: m.id }));
        } catch {
          for (const row of prepared) {
            try {
              const [m] = await tx.transaction((sp) => save(sp, [row]));
              results.push({ index: row.index, status: 'created', id: m.id });
            } catch (err) {
              const issues = err instanceof ApiError ? ((err.extra.issues as Issue[] | undefined) ?? [{ field: '', message: err.message, severity: 'blocking' as const }]) : [{ field: '', message: 'This row couldn’t be saved. Check its values and try again.', severity: 'blocking' as const }];
              results.push({ index: row.index, status: 'invalid', issues });
            }
          }
        }
      });
    } else for (const { index } of good) results.push({ index, status: 'created' });
    results.sort((a, b) => a.index - b.index);
    const count = (s: Result['status']) => results.filter((r) => r.status === s).length;
    return { created: count('created'), skipped: count('duplicate'), invalid: count('invalid'), results };
  },

  async getParty(ctx) {
    const row = await findParty(ctx.db, ctx.company.id, ctx.params.id);
    setEtag(ctx.reply, row.version);
    return withBalance(ctx, row);
  },

  async saveParty(ctx) {
    const current = await findParty(ctx.db, ctx.company.id, ctx.params.id);
    checkIfMatch(ctx.req, current.version);
    assertKindAllowed(ctx, ctx.body.kind);
    dropTcsOnFree(ctx, ctx.body);
    await validate(ctx.db, ctx.body, today(ctx.now));
    // A customer or supplier who starts trading the other way too becomes both and keeps its one ledger (RULES 6.11).
    const widening = ctx.body.kind === 'both' && (current.kind === 'customer' || current.kind === 'supplier');
    if (ctx.body.kind !== current.kind && !widening && (await usage(ctx.db, ctx.company.id, current.id))) {
      throw conflict('PARTY_KIND_LOCKED', 'A party with transactions cannot switch between customer and supplier; make it both instead');
    }
    const opening = ctx.body.openingBalance.minor;
    const openingChanged = opening !== current.openingBalanceMinor || (ctx.body.openingBalanceDate ?? null) !== current.openingBalanceDate || (ctx.body.openingBalanceSide ?? null) !== current.openingBalanceSide;
    if (openingChanged) {
      // An opening is in the books from the day before its date: a closed period holds it, before and after.
      if (current.openingBalanceMinor) assertOpeningOpen(ctx.company, current.openingBalanceDate);
      if (opening) assertOpeningOpen(ctx.company, ctx.body.openingBalanceDate);
      // Opening invoices or bills already are its opening balance; both would count the debt twice.
      if (opening && (await hasOpeningDocuments(ctx.db, ctx.company.id, current.id))) {
        throw unprocessable([{ field: 'openingBalance', message: 'This party’s opening balance comes from its opening invoices or bills; cancel those, or leave this at zero', severity: 'blocking' }], 'OPENING_DOCUMENTS_EXIST');
      }
    }
    if (ctx.body.status === 'inactive' && current.status !== 'inactive') await assertCanDeactivate(ctx.db, ctx.company.id, current, today(ctx.now));
    const code = ctx.body.code?.trim() || current.code;
    const row = await ctx.db.transaction(async (tx) => {
      if (code !== current.code) {
        const [dupe] = await tx.select({ id: P.id }).from(P).where(and(eq(P.companyId, ctx.company.id), eq(P.code, code)));
        if (dupe) throw conflict('PARTY_CODE_TAKEN', `Another party already uses the code ${code}`);
      }
      const [updated] = await tx
        .update(P)
        .set({ ...partyColumns(ctx.body), code, customFields: await cleanCustomValues(tx, ctx.company.id, 'party', ctx.body.customFields as CustomValues | undefined, current.customFields), version: current.version + 1, updatedAt: ctx.now })
        .where(and(eq(P.id, current.id), eq(P.version, current.version)))
        .returning();
      if (!updated) throw preconditionFailed();
      await recordChange(tx, ctx.user, {
        companyId: ctx.company.id,
        action: 'updated',
        entityType: 'party',
        entityId: updated.id,
        entityLabel: updated.name,
        version: updated.version,
        before: partyToWire(current),
        after: partyToWire(updated),
      });
      return updated;
    });
    setEtag(ctx.reply, row.version);
    return partyToWire(row);
  },

  async removeParty(ctx) {
    const current = await findParty(ctx.db, ctx.company.id, ctx.params.id);
    checkIfMatch(ctx.req, current.version);
    const used = (await usage(ctx.db, ctx.company.id, current.id)) ?? (current.openingBalanceMinor ? 'an opening balance' : null);
    if (used) throw conflict('PARTY_IN_USE', `This party has ${used}; mark it inactive instead`);
    await ctx.db.transaction(async (tx) => {
      await tx.delete(P).where(eq(P.id, current.id));
      await recordChange(tx, ctx.user, {
        companyId: ctx.company.id,
        action: 'deleted',
        entityType: 'party',
        entityId: current.id,
        entityLabel: current.name,
        version: current.version + 1,
        deleted: true,
        before: partyToWire(current),
      });
    });
    return undefined;
  },

  /** JSON by default; a PDF when the client asks for one in `Accept`. */
  async getPartyStatement(ctx) {
    const party = await findParty(ctx.db, ctx.company.id, ctx.params.id);
    const range = { from: ctx.query.from, to: ctx.query.to };
    const statement = await partyStatement(ctx.db, ctx.company, party, range);
    const accept = String(ctx.req.headers.accept ?? '');
    if (accept.includes('application/pdf') && !accept.includes('application/json')) {
      const pdf = await ctx.deps.providers.pdf.render(statementHtml(ctx.company, statement, range));
      return new RawBody(pdf, 'application/pdf', `statement-${party.code}.pdf`);
    }
    return statement;
  },
});

