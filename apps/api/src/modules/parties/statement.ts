import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { PURCHASE_KINDS, SALES_KINDS, isPayableDocument } from '@esmart/core/domain/documentStates';
import { buysFrom, openingDebit, sellsTo } from '@esmart/core/domain/partyKinds';
import type { Schema } from '@esmart/api-contract';
import { formatDate } from '@esmart/core/lib/date';
import { formatMoney } from '@esmart/core/lib/format';
import { schema } from '@esmart/db';
import type { CompanyRow } from '../../context';
import type { DbOrTx } from '../../lib/audit';
import { iso, money } from '../../lib/wire';
import { esc, printablePage } from '../payments/receipt';
import { partyToWire } from './wire';

type PartyRow = typeof schema.parties.$inferSelect;
type Statement = Schema<'PartyStatement'>;
type Entry = {
  date: string;
  at: string;
  entityType: 'document' | 'payment' | 'voucher';
  entityId: string;
  number: string;
  debit: number;
  credit: number;
  /** What the line is, for the statement's type column and summary: a document's kind, tds, receipt, advanceReceipt, payment, refund, journal. */
  kind: string;
  taxable?: number;
  tax?: number;
  method?: string;
  reference?: string;
  /** A receipt settled by credit notes: its amount (outside debit and credit), the invoices it went on and the notes used. */
  amount?: number;
  appliedTo?: string;
  notesUsed?: string;
  receiptId?: string;
};

/**
 * A party's running ledger, in the party's currency.
 *
 * Customers: invoices are debits, credit notes (sales returns) and money
 * received are credits, refunds paid are debits; the balance is what they
 * owe. Suppliers mirror that: bills are credits, debit notes and money paid
 * are debits, and the balance is what the company owes them. A positive
 * opening balance means the same thing for each (as on the party record).
 *
 * Drafts, unapproved returns and cancelled documents are not on the ledger.
 * Entries before `from` roll into the opening balance.
 */
export async function partyStatement(db: DbOrTx, company: CompanyRow, party: PartyRow, range: { from?: string; to?: string }): Promise<Statement> {
  const currency = party.currency.trim();
  const baseCurrency = company.baseCurrency.trim();
  // Read as a supplier's account (positive: we owe them) only for a supplier; a party that is both
  // reads like a customer's, as its one ledger sits in Sundry Debtors.
  const supplier = party.kind === 'supplier';
  const D = schema.documents;
  const kinds = [
    // What was owed when the books began (RULES 6.12) stands on the statement like any invoice or bill.
    ...(sellsTo(party.kind) ? (['invoice', 'salesReturn', 'creditNote', 'debitNote', 'openingInvoice'] as const) : []),
    ...(buysFrom(party.kind) ? (['purchaseBill', 'purchaseReturn', 'supplierCreditNote', 'supplierDebitNote', 'openingBill'] as const) : []),
  ];
  const docs = await db
    .select()
    .from(D)
    // A stock-only return changes nothing owed: its credit note stands on the statement instead.
    .where(and(eq(D.companyId, company.id), eq(D.partyId, party.id), kinds.length ? inArray(D.kind, [...kinds]) : sql`false`, eq(D.stockOnly, false), notInArray(D.status, ['draft', 'requested', 'cancelled', 'rejected'])));
  const PAY = schema.payments;
  const pays = await db.select().from(PAY).where(and(eq(PAY.companyId, company.id), eq(PAY.partyId, party.id)));
  // TDS deducted, discounts and write-offs settle the party's documents along with the cash.
  const A = schema.paymentAllocations;
  const adjustments = pays.length
    ? await db
        .select({ paymentId: A.paymentId, total: sql<number>`coalesce(sum(${A.tdsMinor} + ${A.discountMinor} + ${A.writeOffMinor}), 0)::bigint` })
        .from(A)
        .where(inArray(A.paymentId, pays.map((p) => p.id)))
        .groupBy(A.paymentId)
    : [];
  const adjustedOf = new Map(adjustments.map((a) => [a.paymentId, Number(a.total)]));
  // A customer's credit note used on an invoice from the receipt entry: a receipt line, at no amount on the
  // ledger, since the note credited the account when it was issued.
  const CA = schema.creditApplications;
  const N = alias(D, 'note');
  const noteReceipts = sellsTo(party.kind)
    ? await db
        .select({
          id: CA.id,
          receiptId: CA.receiptId,
          receiptNumber: CA.receiptNumber,
          noteId: N.id,
          noteNumber: N.number,
          invoiceNumber: D.number,
          amountMinor: CA.amountMinor,
          date: CA.date,
          createdAt: CA.createdAt,
        })
        .from(CA)
        .innerJoin(N, eq(N.id, CA.noteId))
        .innerJoin(D, eq(D.id, CA.documentId))
        .where(and(eq(CA.companyId, company.id), eq(N.partyId, party.id), eq(N.kind, 'creditNote')))
    : [];
  const V = schema.vouchers;
  const vouchers = await db
    .select()
    .from(V)
    .where(and(eq(V.companyId, company.id), eq(V.status, 'posted'), sql`${V.lines} @> ${JSON.stringify([{ account: `party:${party.id}` }])}::jsonb`));

  // In the party's currency: as booked when they match, via base when the party is billed in base.
  const inPartyCurrency = (minor: number, cur: string, baseMinor: number) => (cur.trim() === currency ? minor : currency === baseCurrency ? baseMinor : minor);

  // Debit raises what a customer owes; credit raises what we owe a supplier.
  const entries: Entry[] = [
    ...docs.flatMap((d) => {
      const amount = inPartyCurrency(d.grandTotalMinor, d.currency, d.grandTotalBaseMinor);
      // A sale that raises what is owed is a debit, a purchase that does is a credit; whichever way the account reads.
      const raises = isPayableDocument(d.kind);
      const debit = SALES_KINDS.includes(d.kind) ? raises : PURCHASE_KINDS.includes(d.kind) ? !raises : raises;
      const at = iso(d.finalizedAt ?? d.createdAt)!;
      const rate = Number(d.exchangeRate) || 1;
      const taxable = inPartyCurrency(d.taxableAmountMinor, d.currency, Math.round(d.taxableAmountMinor * rate));
      const tax = inPartyCurrency(d.totalTaxMinor, d.currency, Math.round(d.totalTaxMinor * rate));
      const entry = { date: d.date, at, entityType: 'document' as const, entityId: d.id, number: d.number, debit: debit ? amount : 0, credit: debit ? 0 : amount, kind: d.kind as string, taxable, tax };
      // An invoice's TDS is only what the customer is expected to deduct: the receipt records it.
      if (!d.tdsAmountMinor || d.kind === 'invoice') return [entry];
      // TDS kept back goes to the government: it lowers what the supplier is owed (or a credit note gives it back).
      const tds = inPartyCurrency(d.tdsAmountMinor, d.currency, Math.round(d.tdsAmountMinor * Number(d.exchangeRate)));
      return [entry, { date: d.date, at, entityType: 'document' as const, entityId: d.id, number: `${d.number} TDS`, debit: debit ? 0 : tds, credit: debit ? tds : 0, kind: 'tds' }];
    }),
    ...pays.map((p) => {
      const settled = p.amountMinor + (adjustedOf.get(p.id) ?? 0);
      const amount = inPartyCurrency(settled, p.currency, Math.round(settled * Number(p.exchangeRate)));
      const debit = p.direction === 'paid';
      const kind = p.refundOfPaymentId || p.refundOfNoteId ? 'refund' : p.advanceTaxCategoryId ? 'advanceReceipt' : p.direction === 'received' ? 'receipt' : 'payment';
      return { date: p.date, at: iso(p.createdAt)!, entityType: 'payment' as const, entityId: p.id, number: p.number, debit: debit ? amount : 0, credit: debit ? 0 : amount, kind, method: p.method as string, reference: p.reference ?? undefined };
    }),
    // A journal on the party: a refund paid out, a balance written off, a transfer between ledgers.
    ...vouchers.flatMap((v) =>
      (v.lines as { account: string; debitMinor: number; creditMinor: number }[])
        .filter((l) => l.account === `party:${party.id}`)
        .map((l) => ({ date: v.date, at: iso(v.createdAt)!, entityType: 'voucher' as const, entityId: v.id, number: v.number, debit: l.debitMinor, credit: l.creditMinor, kind: 'journal' })),
    ),
    // One line per receipt entry (PAY/…), with the notes it used and the invoices it settled; a note applied
    // outside one is a line of its own, under the note's number.
    ...[
      ...noteReceipts
        .reduce((m, r) => m.set(r.receiptId ?? r.id, [...(m.get(r.receiptId ?? r.id) ?? []), r]), new Map<string, typeof noteReceipts>())
        .values(),
    ].map((list) => {
      const r = list[0];
      const distinct = (xs: string[]) => [...new Set(xs)].join(', ');
      const total = list.reduce((s, x) => s + x.amountMinor, 0);
      return {
        date: r.date,
        at: iso(r.createdAt)!,
        entityType: r.receiptId ? ('payment' as const) : ('document' as const),
        entityId: r.receiptId ?? r.noteId,
        number: r.receiptNumber ?? r.noteNumber,
        debit: 0,
        credit: 0,
        kind: 'creditNoteReceipt',
        amount: inPartyCurrency(total, baseCurrency, total),
        appliedTo: distinct(list.map((x) => x.invoiceNumber)),
        notesUsed: distinct(list.map((x) => x.noteNumber)),
        ...(r.receiptId && { receiptId: r.receiptId }),
      };
    }),
  ].sort((a, b) => a.date.localeCompare(b.date) || a.at.localeCompare(b.at));

  const net = (e: Entry) => (supplier ? e.credit - e.debit : e.debit - e.credit);
  const openingDr = openingDebit({ kind: party.kind, openingBalance: { minor: party.openingBalanceMinor }, openingBalanceSide: party.openingBalanceSide ?? undefined });
  let balance = supplier ? -openingDr : openingDr;
  for (const e of entries) if (range.from && e.date < range.from) balance += net(e);
  const opening = balance;

  const rows: NonNullable<Statement['entries']> = [
    {
      date: range.from ?? entries[0]?.date ?? iso(party.createdAt)!.slice(0, 10),
      entityType: 'opening',
      entityId: party.id,
      number: 'Opening balance',
      debit: money(!supplier && opening > 0 ? opening : supplier && opening < 0 ? -opening : 0, currency),
      credit: money(supplier && opening > 0 ? opening : !supplier && opening < 0 ? -opening : 0, currency),
      balance: money(opening, currency),
    },
  ];
  for (const e of entries) {
    if ((range.from && e.date < range.from) || (range.to && e.date > range.to)) continue;
    balance += net(e);
    rows.push({
      date: e.date,
      entityType: e.entityType,
      entityId: e.entityId,
      number: e.number,
      kind: e.kind,
      ...(e.taxable !== undefined && { taxable: money(e.taxable, currency) }),
      ...(e.tax !== undefined && { tax: money(e.tax, currency) }),
      ...(e.method && { method: e.method as Schema<'PaymentMethod'> }),
      ...(e.reference && { reference: e.reference }),
      ...(e.amount !== undefined && { amount: money(e.amount, currency) }),
      ...(e.appliedTo && { appliedTo: e.appliedTo }),
      ...(e.notesUsed && { notesUsed: e.notesUsed }),
      ...(e.receiptId && { receiptId: e.receiptId }),
      debit: money(e.debit, currency),
      credit: money(e.credit, currency),
      balance: money(balance, currency),
    });
  }
  return { party: partyToWire(party), openingBalance: money(opening, currency), closingBalance: money(balance, currency), entries: rows };
}

export function statementHtml(company: CompanyRow, s: Statement, range: { from?: string; to?: string }): string {
  const cell = (m: Schema<'Money'> | undefined) => (m && m.minor !== 0 ? formatMoney(m) : '');
  const rows = (s.entries ?? [])
    // The printed account is the ledger: a credit note used as a receipt moved nothing on it.
    .filter((e) => e.kind !== 'creditNoteReceipt')
    .map((e) => `<tr><td>${formatDate(e.date ?? '')}</td><td>${esc(e.number)}</td><td class="num">${cell(e.debit)}</td><td class="num">${cell(e.credit)}</td><td class="num">${e.balance ? formatMoney(e.balance) : ''}</td></tr>`)
    .join('');
  const period = range.from || range.to ? `${range.from ? formatDate(range.from) : '…'} to ${range.to ? formatDate(range.to) : '…'}` : 'All dates';
  return printablePage(
    `Statement ${s.party?.name ?? ''}`,
    company,
    `<h1>STATEMENT OF ACCOUNT</h1>
     <div><span class="strong">${esc(s.party?.name)}</span> · ${esc(period)}</div>
     <table><thead><tr><th>Date</th><th>Particulars</th><th class="num">Debit</th><th class="num">Credit</th><th class="num">Balance</th></tr></thead><tbody>${rows}</tbody></table>
     <p class="strong" style="text-align:right">Closing balance: ${s.closingBalance ? formatMoney(s.closingBalance) : ''}</p>`,
  );
}
