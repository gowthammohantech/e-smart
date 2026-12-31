import { and, arrayOverlaps, eq, gt, gte, inArray, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { businessDate, creditNoteDeadline, financialYearOf } from '@esmart/core/lib/date';
import { INVOICE_LIMITS, hasModule, nextInvoicePlan } from '@esmart/core/domain/plan';
import { CREDIT_KINDS, EDITABLE_AFTER_ISSUE, NOTE_KINDS, NOTE_SOURCE, PAYABLE_KINDS, UNPOSTED_KINDS, debitNoteNewSupply, isFinalized, isPayableDocument, noteSourceKinds } from '@esmart/core/domain/documentStates';
import { CREDIT_HOLD_KINDS, onCreditHold, statusForOutstanding } from '@esmart/core/domain/receivables';
import { MOVEMENT_SIGN, signedQuantity, stockMapOn } from '@esmart/core/domain/stockLedger';
import { calculateLine, lineTreatment } from '@esmart/core/domain/lineCalc';
import type { BusinessDocument, DocStatus, DocumentKind, DocumentLine, StockMovement, StockMovementType } from '@esmart/core/types';
import { schema } from '@esmart/db';
import type { AuthUser, CompanyRow } from '../../context';
import { conflict, invoiceLimitReached, preconditionFailed, unprocessable } from '../../http/errors';
import { recordChange, type DbOrTx } from '../../lib/audit';
import { partyBalances } from '../../lib/balances';
import { newId } from '../../lib/ids';
import { kindName, monthName } from '../../lib/names';
import { assignNumber } from '../../lib/numbering';
import { assignBranchNumber, usesBranchNumbering } from '../../lib/branchNumbering';
import { replayQueuedAt } from '../../lib/replay';
import { gstFlagsFrom } from '../../lib/wire';
import { factorOf } from '@esmart/core/lib/money';
import type { DocRow } from './engine';
import { branchDefault, warehouseSnapshot } from '../inventory/warehouses';
import { closedForIncoming, isIncoming, warehouseRole, type WarehouseType } from '@esmart/core/domain/warehouses';

const D = schema.documents;
const M = schema.stockMovements;

/** Statuses the server derives from payments and the due date; clients never set them. */
export const DERIVED: DocStatus[] = ['paid', 'partiallyPaid', 'overdue'];
const SETTLEMENT: DocStatus[] = ['issued', 'partiallyPaid', 'paid', 'overdue'];

/** Where `finalizeDocument` takes each kind (FRD 9). */
export const FINAL_STATUS: Record<DocumentKind, DocStatus> = {
  quote: 'sent',
  proforma: 'sent',
  salesOrder: 'confirmed',
  purchaseOrder: 'confirmed',
  delivery: 'delivered',
  goodsReceipt: 'received',
  salesReturn: 'approved',
  purchaseReturn: 'approved',
  invoice: 'issued',
  purchaseBill: 'issued',
  creditNote: 'issued',
  debitNote: 'issued',
  supplierCreditNote: 'issued',
  supplierDebitNote: 'issued',
  // Imported already issued; never finalised from a draft.
  openingInvoice: 'issued',
  openingBill: 'issued',
};

/** Which kinds each kind converts into (quote → proforma → order → delivery → invoice, PO → receipt → bill, invoice/bill → return). */
export const CONVERSIONS: Record<DocumentKind, DocumentKind[]> = {
  quote: ['proforma', 'salesOrder', 'invoice'],
  proforma: ['salesOrder', 'invoice'],
  salesOrder: ['delivery', 'invoice'],
  delivery: ['invoice'],
  invoice: ['salesReturn', 'creditNote', 'debitNote'],
  // A stock-only return's money and GST go through the credit note made from it (one live one per return).
  salesReturn: ['creditNote'],
  purchaseOrder: ['goodsReceipt', 'purchaseBill'],
  goodsReceipt: ['purchaseBill'],
  purchaseBill: ['purchaseReturn', 'supplierCreditNote', 'supplierDebitNote'],
  purchaseReturn: [],
  creditNote: [],
  // A credit note against a debit note reverses what it added (a rate difference, or new supply), moving no stock.
  debitNote: ['creditNote'],
  supplierCreditNote: [],
  supplierDebitNote: [],
  openingInvoice: [],
  openingBill: [],
};

export const today = (d: Date) => businessDate(d);

/**
 * The status a document is in right now. Invoices and bills past issue take
 * theirs from `@esmart/core` receivables (paid / partly paid / overdue from
 * `amount_paid_minor` and the due date), so an invoice becomes overdue the
 * day after it falls due without anything being written.
 */
export function effectiveStatus(row: Pick<DocRow, 'kind' | 'status' | 'grandTotalMinor' | 'amountPaidMinor' | 'dueDate'>, asOf: string): DocStatus {
  if (!isPayableDocument(row.kind) || !SETTLEMENT.includes(row.status)) return row.status;
  const doc = { status: 'issued', totals: { grandTotal: { minor: row.grandTotalMinor } }, dueDate: row.dueDate ?? undefined } as BusinessDocument;
  return statusForOutstanding(doc, { minor: row.grandTotalMinor - row.amountPaidMinor, currency: '' }, asOf);
}

/** `effectiveStatus` in SQL, for filtering lists by status. Keep the two in step. */
export function effectiveStatusSql(asOf: string): SQL<string> {
  return sql<string>`(case when ${D.kind} in (${sql.join(PAYABLE_KINDS.map((k) => sql`${k}`), sql`, `)}) and ${D.status} in ('issued', 'partiallyPaid', 'paid', 'overdue') then
    case when ${D.grandTotalMinor} - ${D.amountPaidMinor} <= 0 then 'paid'
         when ${D.dueDate} is not null and ${D.dueDate} < ${asOf} then 'overdue'
         when ${D.amountPaidMinor} > 0 then 'partiallyPaid'
         else 'issued' end
    else ${D.status}::text end)`;
}

// ------------------------------------------------------------ stock

/** The movement a finalised document writes, per `@esmart/core` stockLedger types. */
function movementTypeFor(kind: DocumentKind): StockMovementType | null {
  switch (kind) {
    case 'invoice':
    case 'delivery':
      return 'salesIssue';
    case 'goodsReceipt':
    case 'purchaseBill':
      return 'purchaseReceipt';
    case 'salesReturn':
      return 'salesReturn';
    case 'purchaseReturn':
      return 'purchaseReturn';
    default:
      return null;
  }
}

/** Net quantity per reference that is still on the books (posted minus reversed). */
async function netPosted(tx: DbOrTx, referenceIds: string[]) {
  if (!referenceIds.length) return [];
  return tx
    .select({ referenceId: M.referenceId, itemId: M.itemId, branchId: M.branchId, warehouseId: M.warehouseId, net: sql<string>`sum(${M.quantity})` })
    .from(M)
    .where(inArray(M.referenceId, referenceIds))
    .groupBy(M.referenceId, M.itemId, M.branchId, M.warehouseId);
}

/**
 * Has the stock for this invoice (bill) already moved on a delivery note
 * (goods receipt) in its chain? Either one it was converted from (or merged
 * from, with others), or one raised from the same order. Then the invoice
 * must not move it again.
 */
async function movedUpstream(tx: DbOrTx, row: DocRow): Promise<boolean> {
  const pair = row.kind === 'invoice' ? { via: 'delivery', order: 'salesOrder' } : row.kind === 'purchaseBill' ? { via: 'goodsReceipt', order: 'purchaseOrder' } : null;
  if (!pair) return false;
  const via: string[] = [];
  const orders: string[] = [];
  // Back through every source, level by level: a merged document has several.
  const seen = new Set<string>();
  let frontier = [row.sourceDocumentId, ...(row.mergedSourceIds ?? [])].filter((id): id is string => !!id);
  for (let depth = 0; frontier.length && depth < 10; depth++) {
    frontier.forEach((id) => seen.add(id));
    const sources = await tx.select({ id: D.id, kind: D.kind, sourceDocumentId: D.sourceDocumentId, mergedSourceIds: D.mergedSourceIds }).from(D).where(inArray(D.id, frontier));
    for (const src of sources) {
      if (src.kind === pair.via) via.push(src.id);
      if (src.kind === pair.order) orders.push(src.id);
    }
    frontier = [...new Set(sources.flatMap((s) => [s.sourceDocumentId, ...s.mergedSourceIds]))].filter((id): id is string => !!id && !seen.has(id));
  }
  if (orders.length) {
    const siblings = await tx
      .select({ id: D.id })
      .from(D)
      .where(and(or(inArray(D.sourceDocumentId, orders), arrayOverlaps(D.mergedSourceIds, orders)), eq(D.kind, pair.via as DocumentKind)));
    via.push(...siblings.map((s) => s.id));
  }
  return (await netPosted(tx, via)).some((r) => Number(r.net) !== 0);
}

/**
 * Writes the stock movements for a document that has just been finalised:
 * one per line whose item tracks inventory. Quantities are signed (the
 * ledger's convention), with the sign from `@esmart/core` MOVEMENT_SIGN.
 *
 * Unless the company allows negative stock, a document that takes stock out
 * (a sale, a delivery, a purchase return) may not take a tracked item below
 * zero at its branch: that is 422 INSUFFICIENT_STOCK and the whole
 * finalisation rolls back.
 */
/**
 * What one unit on a bought line cost, in the document's currency: its taxable value (after the line's
 * discount, GST inside a tax-inclusive price taken out) over its quantity, the figure the bill puts in
 * Purchases. GST whose credit is blocked (s.17(5)) or ineligible can't be recovered, so it is part of
 * what the goods cost (AS 2 para 10, 11): it is added, as the bill adds it to Purchases (`itcOfDocument`).
 * The document's discount after tax is posted to Discount received on its own.
 */
function receiptUnitCost(row: DocRow, l: typeof schema.documentLines.$inferSelect): number {
  const quantity = Number(l.quantity);
  if (!(quantity > 0)) return l.unitPriceMinor;
  const currency = row.currency.trim();
  const line: DocumentLine = {
    id: l.id,
    name: l.name,
    quantity,
    unit: l.unit,
    unitPrice: { minor: l.unitPriceMinor, currency },
    discountMode: l.discountMode,
    discountValue: Number(l.discountValue),
    taxCategoryId: l.taxCategoryId,
    taxRate: Number(l.taxRate),
    taxInclusive: l.taxInclusive,
    gst: gstFlagsFrom(l) ?? {},
  };
  // Tax comes out of an inclusive price only when the document charged some.
  const charged = row.totalTaxMinor > 0 || row.reverseChargeTaxMinor > 0;
  const ctx = { regime: 'GST' as const, registered: charged, reverseCharge: row.reverseCharge };
  const { taxable, taxAmount } = calculateLine(line, currency, ctx);
  const eligibility = line.gst?.itcEligibility ?? 'eligible';
  const t = lineTreatment(line, ctx);
  const lost = (eligibility === 'blocked' || eligibility === 'ineligible') && t.rate + t.cessRate > 0 ? taxAmount.minor : 0;
  return (taxable.minor + lost) / quantity;
}

/**
 * Whether stock may not go below zero: unless the business allows it, on a plan that keeps stock.
 * A plan without stock (Free, Basic) has no such setting to turn off, so it never refuses a sale.
 */
function checksStock(company: CompanyRow): boolean {
  return !company.allowNegativeStock && hasModule(company.plan, 'inventory');
}

export async function postStock(tx: DbOrTx, company: CompanyRow, row: DocRow, actorId: string): Promise<number> {
  // A debit note raised on an invoice supplies goods on top of it: those leave stock as a sale does (a sales
  // return can take them back). Its rate difference on what was billed moves nothing.
  const newSupply = row.kind === 'debitNote' && !!row.sourceDocumentId;
  const type = newSupply ? 'salesIssue' : movementTypeFor(row.kind);
  if (!type) return 0;
  if ((await netPosted(tx, [row.id])).some((r) => Number(r.net) !== 0)) return 0;
  if (await movedUpstream(tx, row)) return 0;

  const all = await tx.select().from(schema.documentLines).where(eq(schema.documentLines.documentId, row.id));
  const lines = newSupply
    ? debitNoteNewSupply(
        all.map((l) => ({ ...l, quantity: Number(l.quantity) })),
        (await tx.select({ itemId: schema.documentLines.itemId, quantity: schema.documentLines.quantity }).from(schema.documentLines).where(eq(schema.documentLines.documentId, row.sourceDocumentId!))).map((l) => ({
          itemId: l.itemId,
          quantity: Number(l.quantity),
        })),
      ).map(({ row: l, quantity }) => ({ ...l, quantity: String(quantity) }))
    : all;
  const itemIds = [...new Set(lines.map((l) => l.itemId).filter((x): x is string => !!x))];
  if (!itemIds.length) return 0;
  // Locked so two sales finalised at once cannot both spend the same stock.
  const items = await tx
    .select()
    .from(schema.items)
    .where(and(eq(schema.items.companyId, row.companyId), inArray(schema.items.id, itemIds)))
    .orderBy(schema.items.id)
    .for('update');
  const tracked = new Map(items.filter((i) => i.trackInventory && i.type === 'goods').map((i) => [i.id, i]));
  const baseCurrency = company.baseCurrency.trim();
  const rate = Number(row.exchangeRate) || 1;

  // Where each line's goods go (WH-03): its own warehouse, else the document's, else the branch's default
  // for the direction.
  const incoming = MOVEMENT_SIGN[type] > 0;
  const fallback = row.warehouseId ?? (await branchDefault(tx, row.companyId, row.branchId, incoming));
  const whereOf = (l: { warehouseId: string | null }) => l.warehouseId ?? fallback;
  const placeIds = [...new Set(lines.map(whereOf).filter((x): x is string => !!x))];
  const places = new Map(placeIds.length ? (await tx.select().from(schema.warehouses).where(inArray(schema.warehouses.id, placeIds))).map((w) => [w.id, w]) : []);
  // No goods come into a temporary place after its Valid Till (WH-02).
  if (incoming) {
    const closed = [...places.values()].filter((w) => closedForIncoming(w, row.date));
    if (closed.length) throw unprocessable(closed.map((w) => ({ field: 'warehouseId', message: `${w.code} takes no goods in after ${w.validTill}`, severity: 'blocking' as const })), 'WAREHOUSE_CLOSED');
  }
  // Damaged goods kept apart, in a warehouse for goods that can't be sold (WH-01), are stock all the same.
  const holdsDamaged: WarehouseType[] = ['reject', 'quarantine', 'service'];
  const keptApart = (l: { warehouseId: string | null }) => holdsDamaged.includes(places.get(whereOf(l) ?? '')?.type as WarehouseType);

  const values = lines
    .filter((l) => l.itemId && tracked.has(l.itemId))
    // Only good goods go back into normal stock on a sales return; damaged and rejected stay recorded on it,
    // unless they went into a warehouse that keeps them apart.
    .filter((l) => !(type === 'salesReturn' && (l.stockCondition === 'damaged' || l.stockCondition === 'rejected') && !keptApart(l)))
    .map((l) => {
      const item = tracked.get(l.itemId!)!;
      const quantity = Number(l.quantity);
      const signed = signedQuantity({ type, quantity } as Parameters<typeof signedQuantity>[0]);
      // Receipts are valued at what was paid; issues and returns at the item's cost.
      const cost = type === 'purchaseReceipt' ? { minor: Math.round(receiptUnitCost(row, l) * rate), currency: baseCurrency } : { minor: item.purchasePriceMinor, currency: item.currency.trim() };
      return {
        id: newId('stk'),
        companyId: row.companyId,
        branchId: row.branchId,
        warehouseId: whereOf(l) ?? undefined,
        itemId: item.id,
        type,
        quantity: String(signed),
        currency: cost.currency,
        unitCostMinor: cost.minor,
        date: row.date,
        referenceType: 'document',
        referenceId: row.id,
        referenceNumber: row.number,
        createdBy: actorId,
      };
    });
  if (values.length && MOVEMENT_SIGN[type] < 0 && checksStock(company)) {
    // What each item needs from each warehouse (WH-05).
    const need = new Map<string, { itemId: string; warehouseId: string | undefined; qty: number }>();
    for (const v of values) {
      const key = `${v.itemId}|${v.warehouseId ?? ''}`;
      const n = need.get(key) ?? { itemId: v.itemId, warehouseId: v.warehouseId, qty: 0 };
      n.qty += Math.abs(Number(v.quantity));
      need.set(key, n);
    }
    // Only stock there on the document date counts, and never more than the lowest it
    // gets on a later day: the same rule the app checks before finalising. A shared warehouse has one
    // stock for every branch using it.
    const itemIds = [...new Set([...need.values()].map((n) => n.itemId))];
    const ledger = (
      await tx
        .select({ itemId: M.itemId, branchId: M.branchId, warehouseId: M.warehouseId, type: M.type, quantity: M.quantity, date: M.date })
        .from(M)
        .where(and(eq(M.companyId, row.companyId), inArray(M.itemId, itemIds)))
    ).map((m) => ({ ...m, quantity: Number(m.quantity) }) as StockMovement);
    const availableAt = (n: { itemId: string; warehouseId: string | undefined }) =>
      (n.warehouseId ? stockMapOn(ledger.filter((m) => m.warehouseId === n.warehouseId), row.date) : stockMapOn(ledger, row.date, row.branchId))[n.itemId] ?? 0;
    const short = [...need.values()].filter((n) => availableAt(n) < n.qty);
    if (short.length) {
      // Where else in the branch the item is (WH-05): the branch's own warehouses and those shared with it.
      const usable = await tx
        .select({ id: schema.warehouses.id, code: schema.warehouses.code })
        .from(schema.warehouses)
        .where(
          and(
            eq(schema.warehouses.companyId, row.companyId),
            eq(schema.warehouses.active, true),
            ne(schema.warehouses.type, 'transit'),
            or(eq(schema.warehouses.branchId, row.branchId), sql`exists (select 1 from warehouse_branches wb where wb.warehouse_id = ${schema.warehouses.id} and wb.branch_id = ${row.branchId})`),
          ),
        );
      throw unprocessable(
        short.map((n) => {
          const item = tracked.get(n.itemId)!;
          const line = lines.find((l) => l.itemId === n.itemId && (whereOf(l) ?? undefined) === n.warehouseId) ?? lines.find((l) => l.itemId === n.itemId)!;
          const here = availableAt(n);
          // With one warehouse the branch is the place; with more, the warehouse is named.
          const place = usable.length > 1 ? places.get(n.warehouseId ?? '')?.code : undefined;
          const elsewhere = usable
            .filter((w) => w.id !== n.warehouseId)
            .map((w) => [w.code, availableAt({ itemId: n.itemId, warehouseId: w.id })] as const)
            .filter(([, q]) => q > 0)
            .map(([code, q]) => `${code} has ${q}`);
          return {
            field: `lines[${line.position - 1}].quantity`,
            message: `${item.name}: ${here} ${item.unit} in stock at ${place ?? 'this branch'} on ${row.date}, ${n.qty} needed${elsewhere.length ? ` (${elsewhere.join(', ')})` : ''}`,
            severity: 'blocking' as const,
          };
        }),
        'INSUFFICIENT_STOCK',
      );
    }
  }
  if (values.length) await tx.insert(M).values(values);
  return values.length;
}

/**
 * Reverses what a document put on the stock ledger. The ledger is
 * append-only, so this adds an adjustment per item and branch that brings
 * the document's net back to zero.
 */
export async function reverseStock(tx: DbOrTx, company: CompanyRow, row: DocRow, actorId: string, why: string): Promise<number> {
  const open = (await netPosted(tx, [row.id])).filter((r) => Number(r.net) !== 0);
  if (!open.length) return 0;
  // Taking back stock this document brought in: it may have been sold since.
  const incoming = open.filter((r) => Number(r.net) > 0);
  if (incoming.length && checksStock(company)) {
    const ids = [...new Set(incoming.map((r) => r.itemId))].sort();
    const items = await tx.select().from(schema.items).where(and(eq(schema.items.companyId, row.companyId), inArray(schema.items.id, ids))).orderBy(schema.items.id).for('update');
    const ledger = await tx.select({ itemId: M.itemId, branchId: M.branchId, warehouseId: M.warehouseId, type: M.type, quantity: M.quantity, date: M.date }).from(M).where(and(eq(M.companyId, row.companyId), inArray(M.itemId, ids)));
    const issues = incoming.flatMap((r) => {
      // From the warehouse it went into: one stock there, whichever branch used it since.
      const there = ledger.filter((m) => m.warehouseId === r.warehouseId).map((m) => ({ ...m, quantity: Number(m.quantity) }) as StockMovement);
      const available = stockMapOn(there, row.date)[r.itemId] ?? 0;
      if (available >= Number(r.net)) return [];
      const item = items.find((i) => i.id === r.itemId);
      return [{ field: 'status', message: `${item?.name ?? 'An item'}: only ${available} in stock, and reversing ${row.number} takes back ${Number(r.net)}`, severity: 'blocking' as const }];
    });
    if (issues.length) throw unprocessable(issues, 'INSUFFICIENT_STOCK');
  }
  await tx.insert(M).values(
    open.map((r) => ({
      id: newId('stk'),
      companyId: row.companyId,
      branchId: r.branchId,
      warehouseId: r.warehouseId,
      itemId: r.itemId,
      type: 'adjustment' as const,
      quantity: String(-Number(r.net)),
      currency: company.baseCurrency.trim(),
      unitCostMinor: 0,
      date: row.date,
      referenceType: 'document',
      referenceId: row.id,
      referenceNumber: row.number,
      adjustReason: 'other' as const,
      notes: `Reversed: ${row.number} ${why}`,
      createdBy: actorId,
    })),
  );
  return open.length;
}

// ------------------------------------------------------------ transitions

/**
 * An invoice may not take its customer past their credit limit unless the
 * caller says so (`override`, the app's `overrideCreditLimit`, sent once the user
 * has seen the warning): 422 CREDIT_LIMIT_EXCEEDED. A customer whose limit
 * blocks (`creditLimitBlocks`) is refused whatever the caller says:
 * 422 CREDIT_LIMIT_BLOCKED. Exposure is what the customer already owes on open
 * invoices plus this one; `row` is still a draft here, so it is not counted twice.
 */
export async function checkCreditLimit(tx: DbOrTx, row: DocRow, now: Date, opts: { counted?: boolean; override?: boolean } = {}): Promise<void> {
  if (row.kind !== 'invoice') return;
  const [party] = await tx.select().from(schema.parties).where(eq(schema.parties.id, row.partyId));
  if (!party?.creditLimitMinor || party.creditLimitMinor <= 0) return;
  // A warning the user has already accepted needs no sums.
  if (opts.override && !party.creditLimitBlocks) return;
  const balances = await partyBalances(tx, row.companyId, [{ id: party.id, kind: 'customer' }], today(now));
  // An issued invoice edited in place is already in what the customer owes.
  const exposure = (balances.get(party.id)?.outstanding ?? 0) + (opts.counted ? 0 : row.grandTotalMinor);
  if (exposure <= party.creditLimitMinor) return;
  const amount = (minor: number) => `${party.currency.trim()} ${(minor / 100).toFixed(2)}`;
  const over = `${party.name} would owe ${amount(exposure)}, over their credit limit of ${amount(party.creditLimitMinor)}`;
  if (party.creditLimitBlocks) {
    throw unprocessable(
      [{ field: 'partyId', message: `${over}. Invoices to them are blocked over the limit: take a payment or raise the limit first`, severity: 'blocking' }],
      'CREDIT_LIMIT_BLOCKED',
    );
  }
  throw unprocessable([{ field: 'partyId', message: over, severity: 'blocking' }], 'CREDIT_LIMIT_EXCEEDED');
}

/**
 * A customer on credit hold (their limit blocks, and they already owe more than it) is given nothing
 * new that sells to them: no invoice, quote, proforma, sales order, delivery note or debit note, not
 * even as a draft, until they pay or the limit is raised: 422 CREDIT_LIMIT_BLOCKED. Receipts, credit
 * notes and returns still go through; they bring what is owed down.
 */
export async function checkCreditHold(tx: DbOrTx, doc: { companyId: string; kind: DocumentKind; partyId: string }, now: Date): Promise<void> {
  if (!CREDIT_HOLD_KINDS.includes(doc.kind)) return;
  const [party] = await tx.select().from(schema.parties).where(eq(schema.parties.id, doc.partyId));
  if (!party?.creditLimitBlocks || !party.creditLimitMinor || party.creditLimitMinor <= 0) return;
  const balances = await partyBalances(tx, doc.companyId, [{ id: party.id, kind: 'customer' }], today(now));
  const owed = balances.get(party.id)?.outstanding ?? 0;
  if (!onCreditHold({ creditLimit: { minor: party.creditLimitMinor, currency: party.currency.trim() }, creditLimitBlocks: true }, owed)) return;
  const amount = (minor: number) => `${party.currency.trim()} ${(minor / 100).toFixed(2)}`;
  throw unprocessable(
    [
      {
        field: 'partyId',
        message: `${party.name} owes ${amount(owed)}, over their credit limit of ${amount(party.creditLimitMinor)}, and is on hold: nothing new can be raised to them until they pay or the limit is raised`,
        severity: 'blocking',
      },
    ],
    'CREDIT_LIMIT_BLOCKED',
  );
}

/**
 * Takes a draft to a finalised status inside `tx`: draws its number from the
 * series, writes stock, and settles invoices and bills to their derived
 * status. The caller has already recomputed and saved the totals.
 */
export async function finalizeInTx(
  tx: DbOrTx,
  company: CompanyRow,
  actor: AuthUser,
  row: DocRow,
  target: DocStatus,
  now: Date,
  opts: { overrideCreditLimit?: boolean } = {},
): Promise<DocRow> {
  await assertPeriodOpenNow(tx, company, row.date);
  if (TAX_DOCUMENTS.includes(row.kind) && row.date > addDays(today(now), 1)) {
    throw unprocessable([{ field: 'date', message: `A ${row.kind} cannot be dated ${row.date}, in the future`, severity: 'blocking' }], 'DOCUMENT_DATED_IN_FUTURE');
  }
  // A sale dated into a month whose GSTR-1 is filed would never be reported: it goes in an open month.
  // A stock-only return reports nothing: its credit note does.
  if (GSTR1_KINDS.includes(row.kind) && !row.stockOnly && (await gstr1Closed(tx, company.id, row.date))) {
    throw conflict('RETURN_FILED', `The GSTR-1 return for ${monthName(row.date)} is already filed, so a ${kindName(row.kind)} dated in that month would never be reported. Choose a date in a month whose GSTR-1 is still open.`);
  }
  if (row.kind === 'invoice') {
    await checkInvoiceLimit(tx, company, now);
    await checkExportPortCode(tx, row);
  }
  await checkSupplierNumberUnique(tx, row);
  if (isReturn(row) && row.sourceDocumentId) await checkReturnWithinSource(tx, row);
  if (againstSource(row)) await checkAgainstSource(tx, row);
  if (row.stockOnly && !row.returnReason) {
    throw unprocessable([{ field: 'returnReason', message: 'Say why the goods came back', severity: 'blocking' }], 'RETURN_REASON_REQUIRED');
  }
  // Every credit and debit note says why it was raised: printed on it and reported with it.
  if (NOTE_KINDS.includes(row.kind) && !row.noteReason) {
    throw unprocessable([{ field: 'noteReason', message: `Say why the ${kindName(row.kind)} is raised`, severity: 'blocking' }], 'NOTE_REASON_REQUIRED');
  }
  if (row.returnDocumentId) await checkCreditFromReturn(tx, row);
  // A draft made before the customer went on hold isn't issued while they are on it.
  await checkCreditHold(tx, row, now);
  await checkCreditLimit(tx, row, now, { override: opts.overrideCreditLimit });
  // Opening invoices and bills keep their own numbers and are never drafts to finalise.
  if (row.kind === 'openingInvoice' || row.kind === 'openingBill') throw conflict('INVALID_TRANSITION', 'An opening invoice or bill is already issued');
  // Branch-wise numbering, once the company turns it on (Pro and Business), else the company-wide series.
  const numbered = usesBranchNumbering(company, row.kind)
    ? await assignBranchNumber(tx, company, { kind: row.kind, branchId: row.branchId, date: row.date, voucherTypeId: row.voucherTypeId, documentId: row.id })
    : { number: await assignNumber(tx, { companyId: row.companyId, kind: row.kind, branchId: row.branchId, date: row.date }), voucherTypeId: null, rowId: null, scope: '' };
  const number = numbered.number;
  const status = effectiveStatus({ ...row, status: target }, today(now));
  // The returns report the party as registered when the document was issued, whatever changes later.
  const [party] = await tx
    .select({ taxId: schema.parties.taxId, stateCode: schema.parties.billingStateCode })
    .from(schema.parties)
    .where(eq(schema.parties.id, row.partyId));
  // Rule 46(f): reverse-charge tax on a purchase from an unregistered supplier is self-invoiced.
  const selfInvoiceNumber =
    row.kind === 'purchaseBill' && row.reverseChargeTaxMinor > 0 && !party?.taxId
      ? usesBranchNumbering(company, 'selfInvoice')
        ? (await assignBranchNumber(tx, company, { kind: 'selfInvoice', branchId: row.branchId, date: row.date, documentId: row.id })).number
        : await assignNumber(tx, { companyId: row.companyId, kind: 'selfInvoice', branchId: row.branchId, date: row.date })
      : null;
  // The warehouse it names (else the branch's default for its direction), and that address as printed now (WH-07).
  const role = warehouseRole(row.kind);
  const warehouseId = role ? (row.warehouseId ?? (await branchDefault(tx, row.companyId, row.branchId, isIncoming(role)))) : null;
  const warehouseAddress = await warehouseSnapshot(tx, row.companyId, warehouseId);
  const [updated] = await tx
    .update(D)
    .set({ number, voucherTypeId: numbered.voucherTypeId, numberingRowId: numbered.rowId, numberScope: numbered.scope, warehouseId, warehouseAddress, status, finalizedAt: now, partyGstin: party?.taxId ?? null, partyStateCode: party?.stateCode ?? null, selfInvoiceNumber, version: row.version + 1, updatedAt: now })
    .where(and(eq(D.id, row.id), eq(D.version, row.version)))
    .returning();
  if (!updated) throw preconditionFailed();
  await postStock(tx, company, updated, actor.id);
  // A bill with TDS kept back starts part-settled.
  if (isCredit(updated) && updated.sourceDocumentId) await syncPaymentState(tx, actor, updated.companyId, [updated.sourceDocumentId], now);
  // (An invoice's TDS is only what the customer is expected to deduct: it settles nothing until a receipt says so.)
  if (updated.tdsAmountMinor > 0 && updated.kind !== 'invoice') {
    await syncPaymentState(tx, actor, updated.companyId, [updated.id], now);
    const [settled] = await tx.select().from(D).where(eq(D.id, updated.id));
    return settled;
  }
  return updated;
}

const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** Dated by the business itself, and what the tax return is built from. */
const TAX_DOCUMENTS: DocumentKind[] = ['invoice', 'salesReturn', 'purchaseBill', 'purchaseReturn', ...NOTE_KINDS];
/** What GSTR-1 reports: sales, and the notes and returns against them. */
export const GSTR1_KINDS: DocumentKind[] = ['invoice', 'salesReturn', 'creditNote', 'debitNote'];
/** Purchases whose credit GSTR-3B claims. */
const ITC_KINDS: DocumentKind[] = ['purchaseBill', 'supplierDebitNote', 'supplierCreditNote', 'purchaseReturn'];
const RETURN_KINDS: DocumentKind[] = ['salesReturn', 'purchaseReturn'];
export const isReturn = (row: Pick<DocRow, 'kind'>) => RETURN_KINDS.includes(row.kind);
/** Returns and credit notes: they lower what their source still owes. */
export const isCredit = (row: Pick<DocRow, 'kind'>) => CREDIT_KINDS.includes(row.kind);
/** Raised against an invoice or bill: returns and notes. */
const AGAINST_SOURCE: DocumentKind[] = [...RETURN_KINDS, ...NOTE_KINDS];
const againstSource = (row: Pick<DocRow, 'kind'>) => AGAINST_SOURCE.includes(row.kind);
/** A return that counts: approved or issued, and not since withdrawn. */
const LIVE_RETURN = notInArray(D.status, ['draft', 'requested', 'cancelled', 'rejected']);

/** Books closed up to a date stay as they were filed. */
export function assertPeriodOpen(company: CompanyRow, date: string) {
  if (company.lockedThroughDate && date <= company.lockedThroughDate) {
    throw conflict('PERIOD_LOCKED', `The books are closed through ${company.lockedThroughDate}; an owner must reopen them to change a document dated ${date}`);
  }
}

/**
 * The same check against the books' lock date as it stands now, read under a share lock on the
 * company: closing the books (an update of that row) waits for this write to finish, and a write
 * that starts after the close sees it. The request's own copy of the company may be older.
 */
export async function assertPeriodOpenNow(tx: DbOrTx, company: CompanyRow, ...dates: (string | null | undefined)[]) {
  const [row] = await tx.select({ lockedThroughDate: schema.companies.lockedThroughDate }).from(schema.companies).where(eq(schema.companies.id, company.id)).for('share');
  for (const date of dates) if (date) assertPeriodOpen({ ...company, lockedThroughDate: row?.lockedThroughDate ?? null }, date);
}

/** The Free plan's monthly invoices: FREE_PLAN_INVOICE_LIMIT, set once at boot (the plan table's value until then). */
let freeInvoiceLimit: number | null = INVOICE_LIMITS.free;
export function setFreeInvoiceLimit(limit: number) {
  freeInvoiceLimit = limit;
}

/** How long a queued invoice may have waited for it to count as already issued on the device. */
const OFFLINE_GRACE_MS = 10 * 60_000;
/** How many invoices queued offline may go over the month's limit. */
const OFFLINE_GRACE_COUNT = 5;

/**
 * The free plan's monthly invoices. An invoice issued offline was given to a
 * customer before the server could say no, so one that has been waiting in a
 * queue goes through; it's only the next one made online that is refused.
 */
async function checkInvoiceLimit(tx: DbOrTx, company: CompanyRow, now: Date) {
  const limit = company.plan === 'free' ? freeInvoiceLimit : INVOICE_LIMITS[company.plan];
  if (limit === null) return;
  // The device sends when it queued the change, so that time is the client's word: a queued invoice
  // gets some grace over the limit, never an unlimited pass (money audit C1).
  const queuedAt = replayQueuedAt.getStore();
  const queued = !!queuedAt && now.getTime() - queuedAt.getTime() > OFFLINE_GRACE_MS;
  const monthStart = new Date(`${today(now).slice(0, 7)}-01T00:00:00+05:30`);
  const [{ used }] = await tx
    .select({ used: sql<number>`count(*)::int` })
    .from(D)
    .where(and(eq(D.companyId, company.id), eq(D.kind, 'invoice'), gte(D.finalizedAt, monthStart)));
  if (used >= limit + (queued ? OFFLINE_GRACE_COUNT : 0)) throw invoiceLimitReached(company.plan, limit, nextInvoicePlan(company.plan));
}

/**
 * A credit note made from a stock-only return credits that return once: the return must still stand,
 * and no other live credit note may have been made from it.
 */
async function checkCreditFromReturn(tx: DbOrTx, row: DocRow) {
  const [ret] = await tx.select({ number: D.number, status: D.status }).from(D).where(eq(D.id, row.returnDocumentId!)).for('update');
  if (!ret || ret.status === 'cancelled' || ret.status === 'rejected') {
    throw unprocessable([{ field: 'returnDocumentId', message: `${ret?.number.trim() ?? 'The return'} is cancelled; its goods are no longer credited`, severity: 'blocking' }], 'RETURN_NOT_LIVE');
  }
  const [other] = await tx
    .select({ number: D.number })
    .from(D)
    .where(and(eq(D.returnDocumentId, row.returnDocumentId!), eq(D.kind, 'creditNote'), LIVE_RETURN, ne(D.id, row.id)))
    .limit(1);
  if (other) throw conflict('RETURN_ALREADY_CREDITED', `${ret.number.trim()} is already credited by ${other.number.trim()}`);
}

/** What's returned against a document can't add up to more than it had, per item, across all its returns. */
async function checkReturnWithinSource(tx: DbOrTx, row: DocRow) {
  const L = schema.documentLines;
  const [source] = await tx.select({ id: D.id, number: D.number }).from(D).where(eq(D.id, row.sourceDocumentId!)).for('update');
  if (!source) return;
  const keyOf = (l: { itemId: string | null; name: string }) => l.itemId ?? l.name;
  const total = (lines: { itemId: string | null; name: string; quantity: string }[]) => {
    const out = new Map<string, number>();
    for (const l of lines) out.set(keyOf(l), (out.get(keyOf(l)) ?? 0) + Number(l.quantity));
    return out;
  };
  const sold = total(await tx.select().from(L).where(eq(L.documentId, source.id)));
  // A sales return also takes back what the invoice's debit notes supplied past it: each note's quantity of an
  // item over the invoice's (all of it, for an item the invoice didn't carry).
  if (row.kind === 'salesReturn') {
    const invoiced = new Map(sold);
    const debitLines = await tx
      .select({ documentId: L.documentId, itemId: L.itemId, name: L.name, quantity: L.quantity })
      .from(L)
      .innerJoin(D, eq(D.id, L.documentId))
      .where(and(eq(D.sourceDocumentId, source.id), eq(D.kind, 'debitNote'), LIVE_RETURN));
    const perNote = new Map<string, Map<string, number>>();
    for (const l of debitLines) {
      const note = perNote.get(l.documentId) ?? new Map<string, number>();
      note.set(keyOf(l), (note.get(keyOf(l)) ?? 0) + Number(l.quantity));
      perNote.set(l.documentId, note);
    }
    for (const note of perNote.values()) {
      for (const [k, qty] of note) sold.set(k, (sold.get(k) ?? 0) + Math.max(0, qty - (invoiced.get(k) ?? 0)));
    }
  }
  const earlier = total(
    await tx
      .select({ itemId: L.itemId, name: L.name, quantity: L.quantity })
      .from(L)
      .innerJoin(D, eq(D.id, L.documentId))
      .where(and(eq(D.sourceDocumentId, source.id), inArray(D.kind, RETURN_KINDS), LIVE_RETURN, ne(D.id, row.id))),
  );
  const lines = await tx.select().from(L).where(eq(L.documentId, row.id));
  const issues = [...total(lines)]
    .filter(([key, qty]) => qty + (earlier.get(key) ?? 0) > (sold.get(key) ?? 0))
    .map(([key, qty]) => {
      const line = lines.find((l) => keyOf(l) === key)!;
      const left = (sold.get(key) ?? 0) - (earlier.get(key) ?? 0);
      return { field: `lines[${line.position - 1}].quantity`, message: `${line.name}: ${Math.max(left, 0)} left to return on ${source.number}, ${qty} on this return`, severity: 'blocking' as const };
    });
  if (issues.length) throw unprocessable(issues, 'RETURN_EXCEEDS_SOURCE');
}

/**
 * A note or return must stand against a finalised invoice or bill of the same party and currency.
 * Credit (returns and credit notes) can't add up to more than the source charged plus its debit
 * notes, and the business's own credit notes have a deadline (s.34(2)). A direct note, raised
 * against no one invoice or bill, has nothing to check here; the draft required its reason.
 */
async function checkAgainstSource(tx: DbOrTx, row: DocRow) {
  const blocking = (field: string, message: string, code = 'VALIDATION_FAILED') => {
    throw unprocessable([{ field, message, severity: 'blocking' }], code);
  };
  if (!row.sourceDocumentId && NOTE_KINDS.includes(row.kind)) {
    // A direct credit note with GST keeps the s.34(2) deadline, from the original invoice it names (RULES 6.24).
    if (row.kind === 'creditNote' && row.noteGst !== 'noGst' && row.originalDate && row.date > creditNoteDeadline(row.originalDate)) {
      return blocking('date', `A credit note for ${row.originalNumber ?? 'an invoice'} of ${row.originalDate} had to be issued by ${creditNoteDeadline(row.originalDate)} (CGST s.34(2))`, 'NOTE_TIME_BARRED');
    }
    return;
  }
  const allowed = noteSourceKinds(row.kind);
  const against = row.kind === 'creditNote' ? 'invoice or debit note' : NOTE_SOURCE[row.kind] === 'invoice' ? 'invoice' : 'purchase bill';
  if (!row.sourceDocumentId) return blocking('sourceDocumentId', `A ${row.kind} is raised against an ${against}`, 'NOTE_NEEDS_SOURCE');
  const [source] = await tx.select().from(D).where(and(eq(D.companyId, row.companyId), eq(D.id, row.sourceDocumentId))).for('update');
  if (!source || !allowed.includes(source.kind)) return blocking('sourceDocumentId', `A ${row.kind} is raised against an ${against}`, 'NOTE_NEEDS_SOURCE');
  if (!isFinalized(source.status) || source.status === 'cancelled') return blocking('sourceDocumentId', `${source.number} is ${source.status}`);
  if (source.partyId !== row.partyId) return blocking('partyId', `${source.number} belongs to another party`);
  if (source.currency.trim() !== row.currency.trim()) return blocking('currency', `${source.number} is in ${source.currency.trim()}`);
  // A credit note against a debit note is for the same supply: the invoice the debit note adjusts (or, for a direct
  // debit note, the original invoice it names) is what its deadline and its credit run from.
  const [invoice] = source.kind === 'debitNote' && source.sourceDocumentId ? await tx.select().from(D).where(eq(D.id, source.sourceDocumentId)).for('update') : [];
  const supplyDate = source.kind === 'debitNote' ? (invoice?.date ?? source.originalDate ?? source.date) : source.date;
  const supplyNumber = source.kind === 'debitNote' ? (invoice?.number ?? source.originalNumber ?? source.number) : source.number;
  // A stock-only return moves goods, not tax: the deadline is its credit note's.
  if ((row.kind === 'creditNote' || (row.kind === 'salesReturn' && !row.stockOnly)) && row.date > creditNoteDeadline(supplyDate)) {
    return blocking('date', `A credit note for ${supplyNumber} had to be issued by ${creditNoteDeadline(supplyDate)} (CGST s.34(2))`, 'NOTE_TIME_BARRED');
  }
  if (!isCredit(row)) return;
  const room = await creditRoom(tx, row, source);
  if (row.grandTotalMinor > room) {
    blocking('lines', `${source.number} has ${(Math.max(room, 0) / 100).toFixed(2)} left to credit; this note is ${(row.grandTotalMinor / 100).toFixed(2)}`, 'NOTE_EXCEEDS_SOURCE');
  }
  // An invoice and its debit notes are one supply: credit against either counts against both together.
  const family = source.kind === 'invoice' ? source : invoice;
  if (family && family.id !== source.id) {
    const left = await creditRoom(tx, row, family);
    if (row.grandTotalMinor > left) {
      blocking('lines', `${family.number} and its debit notes have ${(Math.max(left, 0) / 100).toFixed(2)} left to credit; this note is ${(row.grandTotalMinor / 100).toFixed(2)}`, 'NOTE_EXCEEDS_SOURCE');
    }
  }
  await checkItemCredit(tx, row, source);
  if (family && family.id !== source.id) await checkItemCredit(tx, row, family);
  if (row.kind === 'creditNote') await checkCreditQuantity(tx, row, source);
}

/**
 * No more of an item is credited than its source carried: a credit note's quantity of an item can't pass the
 * invoice's, or the debit note's, quantity of it, the same item on two lines of the note counted together. Each
 * note on its own: a price corrected on the same units twice is fair, and the value already credited is held by
 * checkItemCredit. A line for something the source didn't carry is held by the note's total alone.
 */
async function checkCreditQuantity(tx: DbOrTx, row: DocRow, source: DocRow) {
  const L = schema.documentLines;
  const keyOf = (l: { itemId: string | null; name: string }) => l.itemId ?? l.name.trim().toLowerCase();
  const total = (lines: { itemId: string | null; name: string; quantity: string }[]) => {
    const out = new Map<string, number>();
    for (const l of lines) out.set(keyOf(l), (out.get(keyOf(l)) ?? 0) + Number(l.quantity));
    return out;
  };
  const carried = total(await tx.select({ itemId: L.itemId, name: L.name, quantity: L.quantity }).from(L).where(eq(L.documentId, source.id)));
  const lines = await tx.select({ itemId: L.itemId, name: L.name, quantity: L.quantity, position: L.position }).from(L).where(eq(L.documentId, row.id));
  const issues = [...total(lines)]
    .filter(([key, qty]) => carried.has(key) && qty > carried.get(key)!)
    .map(([key, qty]) => {
      const line = lines.find((l) => keyOf(l) === key)!;
      return { field: `lines[${line.position - 1}].quantity`, message: `${line.name.trim()}: ${source.number.trim()} carried ${carried.get(key)}, ${qty} on this note`, severity: 'blocking' as const };
    });
  if (issues.length) throw unprocessable(issues, 'NOTE_QTY_EXCEEDS_SOURCE');
}

/** The debit notes raised on an invoice, live. */
async function debitNotesOf(tx: DbOrTx, invoiceId: string): Promise<{ id: string; total: number }[]> {
  return tx.select({ id: D.id, total: D.grandTotalMinor }).from(D).where(and(eq(D.sourceDocumentId, invoiceId), eq(D.kind, 'debitNote'), LIVE_RETURN));
}

/**
 * What is left to credit on a source: what it charged (an invoice with its debit notes) less the credit given
 * against it (an invoice's counting what was given against its debit notes too), this note left out.
 */
async function creditRoom(tx: DbOrTx, row: DocRow, source: DocRow): Promise<number> {
  const debits = source.kind === 'invoice' ? await debitNotesOf(tx, source.id) : [];
  const others = await tx
    .select({ kind: D.kind, total: D.grandTotalMinor })
    .from(D)
    .where(and(inArray(D.sourceDocumentId, [source.id, ...debits.map((d) => d.id)]), inArray(D.kind, AGAINST_SOURCE), LIVE_RETURN, ne(D.id, row.id)));
  const credited = others.filter((o) => isCredit(o)).reduce((a, o) => a + o.total, 0);
  const debited = debits.reduce((a, d) => a + d.total, 0);
  return source.grandTotalMinor + debited - credited;
}

/**
 * No item is credited for more than it was charged: across the source's credit notes (those made from returns
 * included) and its returns that carried their own credit, an item's credit can't pass what the source and its
 * debit notes charged for it. A price correction on every unit still fits; the same goods credited twice don't.
 * Each line is taken at its value before tax (quantity × rate, less its own discount), the same on both sides.
 */
async function checkItemCredit(tx: DbOrTx, row: DocRow, source: DocRow) {
  const L = schema.documentLines;
  type Valued = { itemId: string | null; name: string; quantity: string; unitPriceMinor: number; discountMode: string; discountValue: string };
  const keyOf = (l: Valued) => l.itemId ?? l.name.trim().toLowerCase();
  const factor = factorOf(row.currency.trim());
  const valueOf = (l: Valued) => {
    const gross = Number(l.quantity) * l.unitPriceMinor;
    const discount = l.discountMode === 'percent' ? (gross * Number(l.discountValue)) / 100 : Number(l.discountValue) * factor;
    return Math.max(Math.round(gross - discount), 0);
  };
  const add = (into: Map<string, number>, lines: Valued[]) => {
    for (const l of lines) into.set(keyOf(l), (into.get(keyOf(l)) ?? 0) + valueOf(l));
  };
  const cols = { documentId: L.documentId, itemId: L.itemId, name: L.name, quantity: L.quantity, unitPriceMinor: L.unitPriceMinor, discountMode: L.discountMode, discountValue: L.discountValue };
  // What was charged for each item: the source, and (an invoice's) the debit notes raised on it.
  const charged = new Map<string, number>();
  add(charged, await tx.select(cols).from(L).where(eq(L.documentId, source.id)));
  const debitIds = source.kind === 'invoice' ? (await debitNotesOf(tx, source.id)).map((d) => d.id) : [];
  if (debitIds.length) add(charged, await tx.select(cols).from(L).where(inArray(L.documentId, debitIds)));
  // What earlier credit gave back for each item: credit notes, and returns that carried their own value, against
  // the source or (an invoice's) against its debit notes.
  const others = await tx
    .select({ id: D.id, kind: D.kind, stockOnly: D.stockOnly })
    .from(D)
    .where(and(inArray(D.sourceDocumentId, [source.id, ...debitIds]), inArray(D.kind, CREDIT_KINDS), LIVE_RETURN, ne(D.id, row.id)));
  const credited = new Map<string, number>();
  const creditIds = others.filter((o) => !o.stockOnly).map((o) => o.id);
  if (creditIds.length) add(credited, await tx.select(cols).from(L).where(inArray(L.documentId, creditIds)));
  const lines = await tx.select({ ...cols, position: L.position }).from(L).where(eq(L.documentId, row.id));
  const mine = new Map<string, number>();
  add(mine, lines);
  const money = (minor: number) => `${row.currency.trim()} ${(minor / factor).toFixed(2)}`;
  // A line for something the source didn't charge (a goodwill amount, say) is held by the note's total alone.
  const issues = [...mine]
    .filter(([key, value]) => charged.has(key) && value > 0 && value + (credited.get(key) ?? 0) > charged.get(key)!)
    .map(([key, value]) => {
      const line = lines.find((l) => keyOf(l) === key)!;
      const left = Math.max(charged.get(key)! - (credited.get(key) ?? 0), 0);
      return { field: `lines[${line.position - 1}].unitPrice`, message: `${line.name.trim()}: ${money(left)} left to credit on ${source.number.trim()}; this note credits ${money(value)}`, severity: 'blocking' as const };
    });
  if (issues.length) throw unprocessable(issues, 'ITEM_CREDIT_EXCEEDS_SOURCE');
}

/** A document can't be cancelled while a return or note stands against it. */
export async function assertNoLiveReturns(tx: DbOrTx, row: DocRow) {
  const [live] = await tx.select({ number: D.number, kind: D.kind }).from(D).where(and(eq(D.sourceDocumentId, row.id), inArray(D.kind, AGAINST_SOURCE), LIVE_RETURN)).limit(1);
  if (live) throw conflict('DOCUMENT_HAS_RETURNS', `Cancel ${isReturn(live) ? 'return' : 'note'} ${live.number} before cancelling ${row.number}`);
  // A return stands while the credit note made from it does: cancelling it would leave the credit without its goods.
  const [credited] = await tx.select({ number: D.number }).from(D).where(and(eq(D.returnDocumentId, row.id), eq(D.kind, 'creditNote'), LIVE_RETURN)).limit(1);
  if (credited) throw conflict('DOCUMENT_HAS_RETURNS', `Cancel credit note ${credited.number.trim()} before cancelling ${row.number.trim()}`);
  // A direct note applied to an invoice (or an invoice a note was applied to) holds the other up.
  const CA = schema.creditApplications;
  const [applied] = await tx.select({ id: CA.id }).from(CA).where(or(eq(CA.noteId, row.id), eq(CA.documentId, row.id))).limit(1);
  if (applied) throw conflict('DOCUMENT_HAS_RETURNS', `${row.number} is in a credit note adjustment; remove that adjustment first`);
  // Money paid back out of a credit note holds it up too: the refund would be for credit that no longer exists.
  const PAY = schema.payments;
  const [refund] = await tx.select({ number: PAY.number }).from(PAY).where(eq(PAY.refundOfNoteId, row.id)).limit(1);
  if (refund) throw conflict('DOCUMENT_HAS_RETURNS', `${row.number} has been refunded (${refund.number}); delete that refund first`);
}

/**
 * Re-derives `amount_paid_minor` (the sum of the document's allocations and
 * of what its returns credit, the
 * invariant the ledger and balances rely on) and the settlement status of
 * each document, and records a change for each one that moved. Callers lock
 * the documents first.
 */
export async function syncPaymentState(tx: DbOrTx, actor: AuthUser, companyId: string, documentIds: string[], now: Date): Promise<void> {
  const ids = [...new Set(documentIds)];
  if (!ids.length) return;
  const A = schema.paymentAllocations;
  // Cash and what settled it without cash: TDS deducted, discount, write-off.
  const sums = await tx
    .select({ documentId: A.documentId, paid: sql<number>`coalesce(sum(${A.amountMinor} + ${A.tdsMinor} + ${A.discountMinor} + ${A.writeOffMinor}), 0)::bigint` })
    .from(A)
    .where(inArray(A.documentId, ids))
    .groupBy(A.documentId);
  const paidOf = new Map(sums.map((s) => [s.documentId, Number(s.paid)]));
  // A return settles what it credits, as far as there's anything left to settle.
  const credits = await tx
    // Net of the TDS a supplier credit note gives back, which was never owed to the supplier.
    .select({ documentId: D.sourceDocumentId, credited: sql<number>`coalesce(sum(${D.grandTotalMinor} - ${D.tdsAmountMinor}), 0)::bigint` })
    .from(D)
    .where(and(inArray(D.sourceDocumentId, ids), inArray(D.kind, CREDIT_KINDS), LIVE_RETURN))
    .groupBy(D.sourceDocumentId);
  const creditOf = new Map(credits.map((c) => [c.documentId, Number(c.credited)]));
  // Direct notes applied to it (the adjustment entry): credit, not money.
  const CA = schema.creditApplications;
  const applied = await tx
    .select({ documentId: CA.documentId, applied: sql<number>`coalesce(sum(${CA.amountMinor}), 0)::bigint` })
    .from(CA)
    .where(inArray(CA.documentId, ids))
    .groupBy(CA.documentId);
  for (const a of applied) creditOf.set(a.documentId, (creditOf.get(a.documentId!) ?? 0) + Number(a.applied));
  const rows = await tx.select().from(D).where(and(eq(D.companyId, companyId), inArray(D.id, ids)));
  for (const row of rows) {
    // TDS kept back is paid to the government, so it settles the bill as far as the supplier goes.
    // An invoice's TDS is only expected: the receipt's tdsDeducted settles it, counted above.
    const allocated = (paidOf.get(row.id) ?? 0) + (row.kind === 'invoice' ? 0 : row.tdsAmountMinor);
    const amountPaidMinor = Math.max(allocated, Math.min(allocated + (creditOf.get(row.id) ?? 0), row.grandTotalMinor));
    const status = isFinalized(row.status) ? effectiveStatus({ ...row, amountPaidMinor }, today(now)) : row.status;
    // Rule 37: credit taken back once the bill was paid goes out again when it no longer is (a payment
    // removed); the daily job takes it back again once it is paid.
    const unreclaim = !!row.itcReclaimedOn && amountPaidMinor < row.grandTotalMinor;
    if (amountPaidMinor === row.amountPaidMinor && status === row.status && !unreclaim) continue;
    const [updated] = await tx
      .update(D)
      .set({ amountPaidMinor, status, ...(unreclaim && { itcReclaimedOn: null }), version: row.version + 1, updatedAt: now })
      .where(eq(D.id, row.id))
      .returning();
    await recordChange(tx, actor, {
      companyId,
      action: status !== row.status ? `marked ${status}` : 'payment applied',
      entityType: 'document',
      entityId: row.id,
      entityLabel: row.number,
      version: updated.version,
      before: { status: row.status, amountPaidMinor: row.amountPaidMinor },
      after: { status, amountPaidMinor },
    });
  }
}

// ------------------------------------------------------------ editing a finalised document

/**
 * Why a finalised document can't be edited in full (RULES 6.23); the app shows it as a hint.
 * `notInvoice`: its kind is not edited after it is finalised (EDITABLE_AFTER_ISSUE).
 */
/** Kinds documents are made from (converted, or merged): one of them live holds the source as it is. */
const CARRIED_FORWARD: DocumentKind[] = [...UNPOSTED_KINDS, 'delivery', 'goodsReceipt'];

export type EditBlock =
  | 'notInvoice'
  | 'notFinal'
  | 'issuedBeforeGst'
  | 'periodLocked'
  | 'hasPayments'
  | 'hasCredit'
  | 'hasNotes'
  | 'noteApplied'
  | 'refunded'
  | 'converted'
  | 'eInvoiced'
  | 'ewayBill'
  | 'returnFiled'
  | 'gstr3bFiled'
  | 'itcClaimed'
  | 'itcReversed'
  | 'gstr2bLinked'
  | 'tdsDeposited'
  | 'hasAsset'
  | 'laterStock';

/**
 * An invoice issued before the business registered for GST (core issuedBeforeGst): a line carries a rate but no tax
 * was charged by a business registered now, and it isn't an export or SEZ supply without tax, nor reverse charge, nor a composition bill of supply.
 */
export async function chargedBeforeGst(tx: DbOrTx, row: DocRow): Promise<boolean> {
  if (row.kind !== 'invoice' || row.totalTaxMinor !== 0 || row.crossBorderTax === 'withoutTax' || row.reverseCharge) return false;
  const [company] = await tx
    .select({ composition: schema.companies.compositionScheme, registered: schema.companies.taxRegistered })
    .from(schema.companies)
    .where(eq(schema.companies.id, row.companyId));
  // Still unregistered: no invoice charges GST, so none was issued "before" registering.
  if (!company?.registered || company.composition) return false;
  const L = schema.documentLines;
  const lines = await tx.select({ taxRate: L.taxRate, supplyType: L.supplyType, reimbursement: L.reimbursement }).from(L).where(eq(L.documentId, row.id));
  return lines.some((l) => !l.reimbursement && l.supplyType === 'taxable' && Number(l.taxRate) > 0);
}

export const EDIT_BLOCK_MESSAGES: Record<EditBlock, string> = {
  notInvoice: 'An opening invoice or bill is not edited: cancel it and import it again',
  notFinal: 'Only a finalised document can be edited this way',
  issuedBeforeGst: 'It was issued before the business registered for GST: cancel it and raise a new invoice',
  periodLocked: 'The books are closed for its date',
  hasPayments: 'A payment is allocated to it',
  hasCredit: 'A credit note is adjusted against it',
  hasNotes: 'A return, credit note or debit note stands against it',
  noteApplied: 'Its credit is adjusted against an invoice or bill',
  refunded: 'Its credit has been refunded',
  converted: 'A document was made from it (cancel that one first)',
  eInvoiced: 'It has an IRN (e-invoice)',
  ewayBill: 'It has an e-way bill',
  returnFiled: 'Its GSTR-1 period is filed',
  gstr3bFiled: 'The GSTR-3B for its month is filed',
  itcClaimed: 'Its input tax is claimed (GSTR-2B claim)',
  itcReversed: 'Its input tax was reversed for being unpaid 180 days',
  gstr2bLinked: 'It is matched to a GSTR-2B entry',
  tdsDeposited: 'The TDS deducted on it may already be deposited (a TDS challan for its section was deposited on or after its date)',
  hasAsset: 'An asset bought on it is in the fixed asset register',
  laterStock: 'Its items have later stock movements, costed from it (FIFO, or the average cost a receipt, bill or return sets)',
};

/**
 * A supplier's bill (or note) is entered once: the same supplier number from the same supplier in
 * the same financial year (April to March, the GST year) would book the payable and its input
 * credit twice. Spaces and case don't make a number different.
 */
export async function checkSupplierNumberUnique(tx: DbOrTx, row: DocRow) {
  if (!['purchaseBill', 'supplierDebitNote', 'supplierCreditNote'].includes(row.kind) || !row.supplierDocNumber?.trim()) return;
  const fy = financialYearOf(row.date, 4);
  const norm = (c: SQL | string) => sql`upper(regexp_replace(${c}, '\\s', '', 'g'))`;
  const [dupe] = await tx
    .select({ number: D.number })
    .from(D)
    .where(
      and(
        eq(D.companyId, row.companyId),
        eq(D.partyId, row.partyId),
        eq(D.kind, row.kind),
        ne(D.id, row.id),
        notInArray(D.status, ['draft', 'requested', 'cancelled', 'rejected']),
        gte(D.date, fy.start),
        sql`${D.date} <= ${fy.end}`,
        sql`${norm(sql`${D.supplierDocNumber}`)} = ${norm(row.supplierDocNumber.trim())}`,
      ),
    )
    .limit(1);
  if (dupe) throw conflict('DUPLICATE_SUPPLIER_BILL', `The supplier's ${row.supplierDocNumber.trim()} is already in the books as ${dupe.number.trim()} for ${fy.label}`);
}

/** GSTR-3B for a period (MMYYYY) is filed. */
export async function gstr3bFiled(tx: DbOrTx, companyId: string, period: string): Promise<boolean> {
  const R = schema.gstReturns;
  const [r] = await tx
    .select({ id: R.id })
    .from(R)
    .where(and(eq(R.companyId, companyId), eq(R.returnType, 'gstr3b'), eq(R.period, period), inArray(R.status, ['submitted', 'filed'])))
    .limit(1);
  return !!r;
}

/**
 * Cancelling takes a document out of the returns. One already reported can't simply vanish: a sale
 * in a filed GSTR-1 would drop out of a 3B rebuilt later and then again through the amendment, and
 * a bill whose credit a filed 3B claimed would keep that credit. Those are undone with a credit note
 * (or a return to the supplier) dated today instead.
 */
export async function assertCancellable(tx: DbOrTx, row: DocRow): Promise<void> {
  if (GSTR1_KINDS.includes(row.kind) && (await gstr1Closed(tx, row.companyId, row.date))) {
    throw conflict('RETURN_FILED', `${row.number} is already in the filed GSTR-1 return for ${monthName(row.date)}. Issue a credit note dated today instead of cancelling it.`);
  }
  // A bill whose assets are in the register: the register would keep depreciating what the books no longer hold.
  if (row.kind === 'purchaseBill') {
    const [asset] = await tx.select({ name: schema.fixedAssets.name }).from(schema.fixedAssets).where(and(eq(schema.fixedAssets.companyId, row.companyId), eq(schema.fixedAssets.sourceDocumentId, row.id))).limit(1);
    if (asset) throw conflict('DOCUMENT_HAS_ASSETS', `${row.number} bought ${asset.name}, which is in the fixed asset register; remove it from the register first`);
  }
  if (ITC_KINDS.includes(row.kind)) {
    const own = `${row.date.slice(5, 7)}${row.date.slice(0, 4)}`;
    for (const period of new Set([row.itcClaimPeriod, own].filter((p): p is string => !!p))) {
      if (await gstr3bFiled(tx, row.companyId, period)) {
        throw conflict('RETURN_FILED', `${row.number}'s input tax is in the filed GSTR-3B for ${period.slice(0, 2)}/${period.slice(2)}; record a purchase return or supplier credit note dated today instead of cancelling it`);
      }
    }
  }
}

/** GSTR-1 for the month `date` falls in is filed, or frozen for filing. */
export async function gstr1Closed(tx: DbOrTx, companyId: string, date: string): Promise<boolean> {
  const R = schema.gstReturns;
  const period = `${date.slice(5, 7)}${date.slice(0, 4)}`;
  const [r] = await tx
    .select({ id: R.id })
    .from(R)
    .where(and(eq(R.companyId, companyId), eq(R.returnType, 'gstr1'), eq(R.period, period), inArray(R.status, ['submitted', 'filed'])))
    .limit(1);
  return !!r;
}

/**
 * An export invoice with goods on it names the port they leave from (the shipping bill's port code,
 * reported in GSTR-1). One of services only has no port, so it needs none.
 */
async function checkExportPortCode(tx: DbOrTx, row: DocRow): Promise<void> {
  const [party] = await tx.select({ type: schema.parties.gstRegistrationType }).from(schema.parties).where(eq(schema.parties.id, row.partyId));
  const abroad = party?.type === 'overseas' || row.placeOfSupplyStateCode === '96';
  if (!abroad || (row.shippingBill as { portCode?: string } | null)?.portCode) return;
  const L = schema.documentLines;
  const I = schema.items;
  // A goods line: an item that is goods, or a free line whose HSN is not a service code (99…).
  const [goods] = await tx
    .select({ id: L.id })
    .from(L)
    .leftJoin(I, eq(I.id, L.itemId))
    .where(and(eq(L.documentId, row.id), sql`coalesce(${I.type}::text, case when coalesce(trim(${L.hsnCode}), '') like '99%' then 'service' else 'goods' end) <> 'service'`))
    .limit(1);
  if (goods) {
    throw unprocessable([{ field: 'shippingBill.portCode', message: 'An export invoice with goods needs the port code they leave from (shipping bill). Only an invoice of services alone goes without one', severity: 'blocking' }], 'EXPORT_PORT_REQUIRED');
  }
}

/**
 * Whether a finalised invoice may still be edited in full (RULES 6.23, pending CA), and if not, why:
 * nothing has settled or adjusted it (its date stays as issued, so later invoices don't hold it), it is not
 * e-invoiced or e-way billed, its GSTR-1 month is open and its books period too. With FIFO costing,
 * a later movement of any of its items holds it too: re-costing this sale would re-cost those.
 */
export async function canEditLatest(tx: DbOrTx, company: Pick<CompanyRow, 'id' | 'lockedThroughDate' | 'stockCosting'>, row: DocRow): Promise<EditBlock | null> {
  if (!EDITABLE_AFTER_ISSUE.includes(row.kind)) return 'notInvoice';
  if (!isFinalized(row.status) || row.status === 'cancelled' || (row.kind === 'invoice' && !row.finalizedAt)) return 'notFinal';
  if (await chargedBeforeGst(tx, row)) return 'issuedBeforeGst';
  if (company.lockedThroughDate && row.date <= company.lockedThroughDate) return 'periodLocked';
  const A = schema.paymentAllocations;
  const [paid] = await tx.select({ id: A.paymentId }).from(A).where(eq(A.documentId, row.id)).limit(1);
  if (paid) return 'hasPayments';
  const CA = schema.creditApplications;
  const [applied] = await tx.select({ id: CA.id }).from(CA).where(eq(CA.documentId, row.id)).limit(1);
  if (applied) return 'hasCredit';
  // A return or note whose credit went somewhere: adjusted against an invoice or bill (or used as a receipt),
  // refunded, or (a stock-only return) credited by a credit note made from it.
  if (againstSource(row)) {
    const [used] = await tx.select({ id: CA.id }).from(CA).where(eq(CA.noteId, row.id)).limit(1);
    if (used) return 'noteApplied';
    const PAY = schema.payments;
    const [refund] = await tx.select({ id: PAY.id }).from(PAY).where(eq(PAY.refundOfNoteId, row.id)).limit(1);
    if (refund) return 'refunded';
    const [credited] = await tx.select({ id: D.id }).from(D).where(and(eq(D.returnDocumentId, row.id), notInArray(D.status, ['cancelled', 'rejected']))).limit(1);
    if (credited) return 'converted';
  }
  // What was made from it (as its source, or merged in with others) depends on it until that is
  // cancelled: its lines were copied there. A quote, proforma or order posts nothing, so that is all.
  if (CARRIED_FORWARD.includes(row.kind)) {
    const [made] = await tx
      .select({ id: D.id })
      .from(D)
      .where(and(eq(D.companyId, row.companyId), ne(D.id, row.id), or(eq(D.sourceDocumentId, row.id), arrayOverlaps(D.mergedSourceIds, [row.id])), notInArray(D.status, ['cancelled', 'rejected'])))
      .limit(1);
    if (made) return 'converted';
    if (UNPOSTED_KINDS.includes(row.kind)) return null;
  }
  const [note] = await tx.select({ id: D.id }).from(D).where(and(eq(D.sourceDocumentId, row.id), inArray(D.kind, AGAINST_SOURCE), LIVE_RETURN)).limit(1);
  if (note) return 'hasNotes';
  const [einv] = await tx.select({ irn: schema.eInvoices.irn }).from(schema.eInvoices).where(eq(schema.eInvoices.documentId, row.id));
  if (einv?.irn) return 'eInvoiced';
  const E = schema.ewayBills;
  const [eway] = await tx.select({ id: E.id }).from(E).where(and(eq(E.documentId, row.id), ne(E.status, 'cancelled'))).limit(1);
  if (eway) return 'ewayBill';
  // A sale, or a note or return against one, in a filed GSTR-1. A stock-only return reports nothing: its credit note does.
  if (GSTR1_KINDS.includes(row.kind) && !row.stockOnly && (await gstr1Closed(tx, row.companyId, row.date))) return 'returnFiled';
  if (ITC_KINDS.includes(row.kind)) {
    const block = await purchaseTaxBlock(tx, row);
    if (block) return block;
  }
  // What later movements were costed from: goods out at FIFO take their cost from what came in before them,
  // so a sale or delivery re-costs later ones only under FIFO; goods in (a goods receipt, a bill that
  // brought its goods in itself, a sales return) and goods sent back to a supplier at their bill's price (a
  // purchase return) change the average as well, so under either costing. A bill made from a goods receipt
  // has no movements of its own: the receipt brought the goods in.
  if (company.stockCosting === 'fifo' || AVERAGE_MOVING.includes(row.kind)) {
    // Its own movements, and when the ledger got them: the database's clock, as the others carry.
    const own = await tx.select({ itemId: M.itemId, createdAt: M.createdAt }).from(M).where(and(eq(M.referenceType, 'document'), eq(M.referenceId, row.id)));
    const ids = [...new Set(own.map((m) => m.itemId))];
    if (ids.length) {
      const postedAt = new Date(Math.min(...own.map((m) => m.createdAt.getTime())));
      const [moved] = await tx
        .select({ id: M.id })
        .from(M)
        .where(
          and(
            eq(M.companyId, row.companyId),
            inArray(M.itemId, ids),
            or(ne(M.referenceId, row.id), sql`${M.referenceId} is null`),
            or(gt(M.date, row.date), and(eq(M.date, row.date), gt(M.createdAt, postedAt))),
          ),
        )
        .limit(1);
      if (moved) return 'laterStock';
    }
  }
  return null;
}

/** Kinds whose movements change the average cost of what follows, not only the FIFO layers. */
const AVERAGE_MOVING: DocumentKind[] = ['goodsReceipt', 'purchaseBill', 'salesReturn', 'purchaseReturn'];

/**
 * What holds a purchase bill, supplier note or purchase return as it is, beyond what holds any document:
 * the input tax already claimed on it (through a GSTR-2B claim, or in a filed GSTR-3B for its month),
 * reversed for being unpaid, or matched to a 2B line; TDS on it that a challan may already have paid (each
 * challan pays a section's oldest deductions first, so one deposited on or after its date may include
 * it); and, on a bill, an asset bought on it, whose cost came from its lines.
 */
async function purchaseTaxBlock(tx: DbOrTx, row: DocRow): Promise<EditBlock | null> {
  if (row.itcClaimPeriod) return 'itcClaimed';
  if (row.itcReversedOn) return 'itcReversed';
  if (await gstr3bFiled(tx, row.companyId, `${row.date.slice(5, 7)}${row.date.slice(0, 4)}`)) return 'gstr3bFiled';
  const B = schema.gstr2bEntries;
  const [matched] = await tx.select({ id: B.id }).from(B).where(and(eq(B.companyId, row.companyId), eq(B.linkedDocumentId, row.id))).limit(1);
  if (matched) return 'gstr2bLinked';
  if (row.tdsSection && row.tdsAmountMinor > 0) {
    const V = schema.vouchers;
    const [challan] = await tx
      .select({ id: V.id })
      .from(V)
      .where(
        and(
          eq(V.companyId, row.companyId),
          eq(V.kind, 'tdsChallan'),
          eq(V.status, 'posted'),
          sql`${V.lines} @> ${JSON.stringify([{ account: `sys:tdsPayable:${row.tdsSection}` }])}::jsonb`,
          sql`coalesce((${V.challan}->>'depositedOn')::date, ${V.date}) >= ${row.date}`,
        ),
      )
      .limit(1);
    if (challan) return 'tdsDeposited';
  }
  if (row.kind !== 'purchaseBill') return null;
  const FA = schema.fixedAssets;
  const [asset] = await tx.select({ id: FA.id }).from(FA).where(and(eq(FA.companyId, row.companyId), eq(FA.sourceDocumentId, row.id))).limit(1);
  if (asset) return 'hasAsset';
  return null;
}

/**
 * A return or note edited after issue is held to what issuing it checked: within what its source charged
 * (and returned, per item), the credit note's deadline, one live credit note per stock-only return, and
 * its reason given. Run once its new lines are written.
 */
export async function recheckAgainstSource(tx: DbOrTx, row: DocRow): Promise<void> {
  if (!againstSource(row)) return;
  if (isReturn(row) && row.sourceDocumentId) await checkReturnWithinSource(tx, row);
  await checkAgainstSource(tx, row);
  if (row.stockOnly && !row.returnReason) {
    throw unprocessable([{ field: 'returnReason', message: 'Say why the goods came back', severity: 'blocking' }], 'RETURN_REASON_REQUIRED');
  }
  if (NOTE_KINDS.includes(row.kind) && !row.noteReason) {
    throw unprocessable([{ field: 'noteReason', message: `Say why the ${kindName(row.kind)} is raised`, severity: 'blocking' }], 'NOTE_REASON_REQUIRED');
  }
  if (row.returnDocumentId) await checkCreditFromReturn(tx, row);
}

/**
 * Takes back what a finalised document put on the stock ledger so it can post again after a full
 * edit. Its own movements are deleted rather than reversed: the edit re-issues the same document,
 * and a reversal left beside the new movements would read as stock in at no cost. The edit's audit
 * entry keeps what it was.
 */
export async function withdrawStock(tx: DbOrTx, row: DocRow): Promise<number> {
  const gone = await tx.delete(M).where(and(eq(M.companyId, row.companyId), eq(M.referenceType, 'document'), eq(M.referenceId, row.id))).returning({ id: M.id });
  return gone.length;
}
