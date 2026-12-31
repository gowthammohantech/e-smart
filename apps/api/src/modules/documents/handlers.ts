import { and, arrayContains, arrayOverlaps, asc, desc, eq, exists, getTableColumns, gte, ilike, inArray, lte, ne, notExists, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { approvalRequestedAt, awaitingApproval, decide, needsApproval, notifyDecision, sendForApproval, type Approval } from './approvals';
import { EDITABLE_AFTER_ISSUE, MERGE_CONVERSIONS, NOTE_SOURCE, PAYABLE_KINDS, SALES_KINDS, SUPPLIER_DATED_KINDS, UNPOSTED_KINDS, canCancel, canMerge, canTransition, conversionBlock, isFinalized, isPayableDocument, nextStatuses } from '@esmart/core/domain/documentStates';
import { hasModule } from '@esmart/core/domain/plan';
import type { DocStatus, DocumentKind } from '@esmart/core/types';
import { schema } from '@esmart/db';
import type { Schema } from '@esmart/api-contract';
import { RawBody, defineHandlers, type AuthUser, type Ctx } from '../../context';
import { checkIfMatch, setEtag } from '../../http/etag';
import { kindName, statusName } from '../../lib/names';
import { ApiError, conflict, forbidden, invalid, notFound, preconditionFailed, unprocessable, upstream } from '../../http/errors';
import { expressionKeyset, keyset } from '../../http/pagination';
import { track } from '../../analytics/track';
import { recordChange, recordChanges, type DbOrTx } from '../../lib/audit';
import { refKey, refKeySql } from '../../lib/sameRecord';
import { newId } from '../../lib/ids';
import { notify } from '../../lib/notify';
import { money } from '../../lib/wire';
import { tdsOn, tdsSectionFor } from '../../lib/tds';
import { afterFinalize } from '../compliance/handlers';
import { partyToWire } from '../parties/wire';
import { paymentsToWire } from '../payments/wire';
import { creditApplicationsOf } from '../payments/adjust';
import {
  assertKindAllowed,
  auditSnapshot,
  deleteLines,
  draftNumber,
  fieldsFromRow,
  fieldsFromWire,
  isPurchaseKind,
  linesFromRows,
  linesFromWire,
  prepareDocument,
  requestedStatus,
  sharedFor,
  writeLines,
  type Prepared,
  type DocFields,
  type DocRow,
  type LineInput,
} from './engine';
import {
  CONVERSIONS,
  DERIVED,
  EDIT_BLOCK_MESSAGES,
  chargedBeforeGst,
  FINAL_STATUS,
  canEditLatest,
  checkSupplierNumberUnique,
  recheckAgainstSource,
  checkCreditHold,
  checkCreditLimit,
  effectiveStatus,
  effectiveStatusSql,
  assertNoLiveReturns,
  assertPeriodOpen,
  finalizeInTx,
  assertCancellable,
  isCredit,
  postStock,
  reverseStock,
  syncPaymentState,
  today,
  withdrawStock,
} from './lifecycle';
import { SHARE_LINK_DAYS, createShareLinkFor, paymentLinkFor, pdfFilename, renderDocumentPdf, storePdfLinkFor } from './outbound';
import { companyLogoFile } from '../companies/logo';
import { renderDocumentEmailHtml } from '../../lib/emailLayout';
import { formatMoney } from '@esmart/core/lib/format';
import { addDaysISO, financialYearOf, formatDate } from '@esmart/core/lib/date';
import { nextRecurrence } from '../expenses/engine';
import { documentsToWire, noteCreditToWire, summariesToWire, type DocumentWire, type SummaryRow } from './wire';
import { noteCredits } from '../../lib/balances';
import { openingDocumentHandlers } from './openings';

/** How the email's HTML refers to the business logo it carries. */
const BUSINESS_LOGO_CID = 'business-logo';
/** A logo bigger than this stays out of the email rather than weigh it down; the name shows instead. */
const LOGO_EMAIL_MAX_BYTES = 1024 * 1024;

/** What a sent document calls itself in the email, as the app names it. */
const EMAIL_TITLES: Record<DocumentKind, string> = {
  openingInvoice: 'Opening invoice',
  openingBill: 'Opening bill',
  quote: 'Quotation',
  proforma: 'Proforma invoice',
  salesOrder: 'Sales order',
  delivery: 'Delivery challan',
  invoice: 'Invoice',
  salesReturn: 'Sales return',
  purchaseOrder: 'Purchase order',
  goodsReceipt: 'Goods receipt',
  purchaseBill: 'Purchase bill',
  purchaseReturn: 'Purchase return',
  creditNote: 'Credit note',
  debitNote: 'Debit note',
  supplierCreditNote: 'Supplier credit note',
  supplierDebitNote: 'Supplier debit note',
};

/** Sending a document to the same person again this soon is a retry, not a decision. */
const RESEND_WINDOW_MS = 2 * 60_000;

const D = schema.documents;
const P = schema.parties;
/** The same table again, for a document's debit notes inside a query on documents. */
const DN = alias(schema.documents, 'debit_notes');
/** What the helpers need from any document operation's context. */
export type AnyCtx = Pick<Ctx<'getDocument'>, 'company' | 'user' | 'db' | 'now' | 'deps' | 'req' | 'reply'>;

/** A document in the caller's company (and branches), or 404. Purchase-side kinds need the purchases module. */
async function findDocument(ctx: AnyCtx, db: DbOrTx, id: string, opts: { lock?: boolean } = {}): Promise<DocRow> {
  const q = db.select().from(D).where(and(eq(D.companyId, ctx.company.id), eq(D.id, id)));
  const [row] = opts.lock ? await q.for('update') : await q;
  if (!row || !branchVisible(ctx.user, row.branchId)) throw notFound('Document');
  assertKindAllowed(ctx.company, row.kind);
  return row;
}

const branchVisible = (user: AuthUser, branchId: string) => !user.branchIds.length || user.branchIds.includes(branchId);

type MadeRow = { kind: DocumentKind; status: DocStatus; sourceDocumentId: string | null; mergedSourceIds: string[]; number: string | null };

/**
 * The documents of an import batch that are already in the books: the same kind, for the same party, under the same
 * reference (the number it had where it came from; a supplier's bill number for a bill). A batch sent again after
 * its answer was lost is all repeats, so it saves nothing twice. The second of two alike in one batch is a repeat
 * too. A document with no reference is never taken for another. Cancelled and rejected ones don't count.
 */
async function alreadyImported(
  db: DbOrTx,
  companyId: string,
  ready: { index: number; f: { kind: DocumentKind }; prepared: { columns: { partyId: string } }; body: { reference?: string | null; supplierDocNumber?: string | null } }[],
): Promise<Set<number>> {
  const keyOf = (r: (typeof ready)[number]) => refKey(r.body.reference ?? r.body.supplierDocNumber);
  const asked = ready.filter((r) => keyOf(r));
  const repeats = new Set<number>();
  if (!asked.length) return repeats;
  const refs = [...new Set(asked.map(keyOf))];
  const there = await db
    .select({ kind: D.kind, partyId: D.partyId, reference: D.reference, supplierDocNumber: D.supplierDocNumber })
    .from(D)
    .where(
      and(
        eq(D.companyId, companyId),
        inArray(D.kind, [...new Set(asked.map((r) => r.f.kind))]),
        inArray(D.partyId, [...new Set(asked.map((r) => r.prepared.columns.partyId))]),
        notInArray(D.status, ['cancelled', 'rejected']),
        or(inArray(refKeySql(D.reference), refs), inArray(refKeySql(D.supplierDocNumber), refs)),
      ),
    );
  const held = new Set<string>();
  for (const d of there) for (const ref of [d.reference, d.supplierDocNumber]) if (refKey(ref)) held.add(`${d.kind}|${d.partyId}|${refKey(ref)}`);
  for (const r of asked) {
    const key = `${r.f.kind}|${r.prepared.columns.partyId}|${keyOf(r)}`;
    if (held.has(key)) repeats.add(r.index);
    else held.add(key);
  }
  return repeats;
}

/** Kinds that stand alone: none is made against another document, so preparing one reads nothing another saved changes. */
const STANDALONE_KINDS = new Set<DocumentKind>(['invoice', 'purchaseBill', 'quote', 'salesOrder', 'purchaseOrder', 'proforma', 'delivery', 'goodsReceipt']);

/** Everything made from any of `ids`, from it alone or merged with others. */
async function madeFromAny(db: DbOrTx, companyId: string, ids: string[]): Promise<MadeRow[]> {
  if (!ids.length) return [];
  return db
    .select({ kind: D.kind, status: D.status, sourceDocumentId: D.sourceDocumentId, mergedSourceIds: D.mergedSourceIds, number: D.number })
    .from(D)
    .where(and(eq(D.companyId, companyId), or(inArray(D.sourceDocumentId, ids), arrayOverlaps(D.mergedSourceIds, ids))));
}

/** What a merged document takes from its sources must agree across them: one party, branch, currency, place of supply and SEZ tax. */
function sameHeader(a: DocRow, b: DocRow): boolean {
  return (
    a.partyId === b.partyId &&
    a.branchId === b.branchId &&
    a.currency.trim() === b.currency.trim() &&
    (a.placeOfSupplyStateCode ?? null) === (b.placeOfSupplyStateCode ?? null) &&
    a.reverseCharge === b.reverseCharge &&
    (a.crossBorderTax ?? null) === (b.crossBorderTax ?? null)
  );
}

/**
 * The party's other documents of this kind that could go into the same conversion now:
 * finalised, not carried forward, with the same party, branch, currency and place of supply. Oldest first.
 */
async function mergeCandidates(ctx: AnyCtx, row: DocRow): Promise<SummaryRow[]> {
  const target = MERGE_CONVERSIONS[row.kind]?.[0];
  if (!target) return [];
  const rows = await ctx.db
    .select({ ...getTableColumns(D), partyName: P.name })
    .from(D)
    .innerJoin(P, eq(P.id, D.partyId))
    .where(and(eq(D.companyId, ctx.company.id), eq(D.kind, row.kind), eq(D.partyId, row.partyId), eq(D.branchId, row.branchId), ne(D.id, row.id), notInArray(D.status, ['draft', 'cancelled', 'rejected'])))
    .orderBy(asc(D.date), asc(D.number))
    .limit(100);
  const like = rows.filter((d) => sameHeader(row, d));
  const made = await madeFromAny(ctx.db, ctx.company.id, like.map((d) => d.id));
  const asOf = today(ctx.now);
  return like.filter((d) => !conversionBlock({ id: d.id, status: effectiveStatus(d, asOf) }, target, made));
}

/**
 * The documents `alsoFrom` names, checked to go into one `target` with `src`: a conversion that
 * merges, each of the same kind and header as `src`, finalised and not yet carried forward.
 * Oldest first, as their lines follow `src`'s.
 */
async function mergedInto(ctx: AnyCtx, src: DocRow, target: DocumentKind, alsoFrom: string[]): Promise<DocRow[]> {
  const ids = [...new Set(alsoFrom)].filter((id) => id !== src.id);
  if (!ids.length) return [];
  const issue = (message: string) => unprocessable([{ field: 'alsoFrom', message, severity: 'blocking' }], 'INVALID_MERGE');
  if (!canMerge(src.kind, target)) throw issue(`A ${target} is made from one ${src.kind} at a time`);
  const rows = await ctx.db.select().from(D).where(and(eq(D.companyId, ctx.company.id), inArray(D.id, ids)));
  const missing = ids.filter((id) => !rows.some((r) => r.id === id && branchVisible(ctx.user, r.branchId)));
  if (missing.length) throw issue(`No such document: ${missing.join(', ')}`);
  const made = await madeFromAny(ctx.db, ctx.company.id, ids);
  const asOf = today(ctx.now);
  for (const r of rows) {
    if (r.kind !== src.kind) throw issue(`${r.number} is not a ${src.kind}`);
    if (!sameHeader(src, r)) throw issue(`${r.number} is for another party, branch, currency or place of supply than ${src.number}`);
    const block = conversionBlock({ id: r.id, status: effectiveStatus(r, asOf) }, target, made);
    if (block === 'draft' || block === 'cancelled') throw issue(`${r.number} is ${effectiveStatus(r, asOf)}`);
    if (block === 'converted') throw conflict('ALREADY_CONVERTED', `${r.number} has already been carried forward; cancel that first to convert it again`);
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
}

/** On a credit note's detail: its credit (total, adjusted, refunded, balance) and the refunds paid out of it. */
async function noteCreditDetail(db: DbOrTx, noteId: string, currency: string): Promise<{ credit?: Schema<'NoteCredit'>; refunds: Schema<'NoteRefund'>[] }> {
  const PAY = schema.payments;
  const refunds = await db
    .select({ id: PAY.id, number: PAY.number, date: PAY.date, amountMinor: PAY.amountMinor })
    .from(PAY)
    .where(eq(PAY.refundOfNoteId, noteId))
    .orderBy(PAY.date, PAY.id);
  return {
    credit: noteCreditToWire((await noteCredits(db, [noteId])).get(noteId), currency),
    refunds: refunds.map((p) => ({ paymentId: p.id, number: p.number, date: p.date, amount: money(p.amountMinor, currency) })),
  };
}

async function toWire(ctx: AnyCtx, row: DocRow): Promise<DocumentWire> {
  const [doc] = await documentsToWire(ctx.db, [row], ctx.now, ctx.company.baseCurrency.trim());
  // An invoice, quote, proforma, order, delivery challan or goods receipt says whether it can still be
  // edited in full (a draft always can; RULES 6.23 once finalised). Other kinds are only cancelled, or
  // put right with a return or note.
  if (!EDITABLE_AFTER_ISSUE.includes(row.kind)) return doc;
  if (row.status === 'draft') return { ...doc, editable: true };
  const block = await canEditLatest(ctx.db, ctx.company, row);
  return { ...doc, editable: !block, ...(block && { editBlock: block }) };
}

/**
 * A full edit of a finalised document nothing depends on (RULES 6.23, pending CA): an issued invoice,
 * a delivery challan or goods receipt, or a quote, proforma or order. Recomputed as a draft save is,
 * with the same number; its stock is taken back and posted again (an invoice's expected TDS and TCS
 * worked out afresh), and the ledger reposts from it. A document that posts keeps its date (cancel it
 * and make another to change that); a
 * quote, proforma or order, which posts nothing, may move within the financial year its number was
 * drawn in.
 */
async function editFinalised(ctx: AnyCtx, tx: DbOrTx, current: DocRow, body: Schema<'NewDocumentInput'>, changed: string[]): Promise<DocRow> {
  const block = await canEditLatest(tx, ctx.company, current);
  if (block) {
    throw conflict('DOCUMENT_FINALIZED', `A finalised document only takes notes, terms, reference and attachments (changed: ${changed.join(', ')}). ${EDIT_BLOCK_MESSAGES[block]}, so it can't be edited`);
  }
  if (body.kind !== current.kind) throw invalid('kind', 'A document’s type can’t be changed here. Use Convert to create a different type of document.');
  const f = fieldsFromWire(body, current);
  if (f.branchId !== current.branchId) throw invalid('branchId', `${current.number} keeps its branch: its number was drawn there`);
  if (f.voucherTypeId !== current.voucherTypeId) throw invalid('voucherTypeId', `${current.number} keeps its voucher type: its number was drawn from it`);
  const dateIssue = (message: string, code: string) => unprocessable([{ field: 'date', message, severity: 'blocking' }], code);
  if (f.date !== current.date) {
    if (!UNPOSTED_KINDS.includes(current.kind)) {
      throw dateIssue(`${current.number} keeps its date (${current.date}): cancel it and make a new ${kindName(current.kind)} to date it otherwise`, 'DATE_LOCKED');
    }
    // Its number carries the financial year it was drawn in.
    const year = financialYearOf(current.date, ctx.company.fiscalYearStartMonth);
    if (f.date < year.start || f.date > year.end) {
      throw dateIssue(`${current.number} stays in ${year.label}, the year its number was drawn in: pick a date from ${year.start} to ${year.end}`, 'DATE_LOCKED');
    }
    if (ctx.company.lockedThroughDate && f.date <= ctx.company.lockedThroughDate) {
      throw dateIssue(`The books are closed through ${ctx.company.lockedThroughDate}: pick a later date`, 'PERIOD_LOCKED');
    }
  }
  const prepared = await prepareDocument(tx, ctx.company, f, linesFromWire(body.lines), { snapshotRates: true, documentId: current.id });
  // The party as registered now: the edit issues the invoice again.
  const [party] = await tx.select({ taxId: P.taxId, stateCode: P.billingStateCode }).from(P).where(eq(P.id, prepared.columns.partyId!));
  await withdrawStock(tx, current);
  const [updated] = await tx
    .update(D)
    .set({ ...prepared.columns, partyGstin: party?.taxId ?? null, partyStateCode: party?.stateCode ?? null, version: current.version + 1, updatedAt: ctx.now })
    .where(and(eq(D.id, current.id), eq(D.version, current.version)))
    .returning();
  if (!updated) throw preconditionFailed();
  // Raised past the company's approval rule by someone who isn't an approver: the approval it was
  // issued under (if any) was for the smaller amount, so the edit waits for an owner or admin.
  if (updated.grandTotalBaseMinor > current.grandTotalBaseMinor && needsApproval(ctx.company, ctx.user, { ...updated, approval: null })) {
    throw conflict('DOCUMENT_NEEDS_APPROVER', `${current.number} would be over the approval rule; ask an owner or admin to make this change`);
  }
  await writeLines(tx, current.id, prepared);
  // A supplier's bill number is entered once per supplier and year, as when it was issued.
  if (updated.supplierDocNumber !== current.supplierDocNumber || updated.partyId !== current.partyId) await checkSupplierNumberUnique(tx, updated);
  // A return or note stays within what its source charged, as when it was issued.
  await recheckAgainstSource(tx, updated);
  // An edit that raises what the customer owes is held to their credit limit, as issuing it was.
  if (updated.partyId !== current.partyId) await checkCreditHold(tx, updated, ctx.now);
  if (updated.grandTotalMinor > current.grandTotalMinor || updated.partyId !== current.partyId) {
    await checkCreditLimit(tx, updated, ctx.now, { counted: true, override: body.overrideCreditLimit });
  }
  await postStock(tx, ctx.company, updated, ctx.user.id);
  // Nothing is allocated to it (or it couldn't be edited); the due date may have moved its status.
  // A quote, proforma or order has nothing to pay, so its status stays as it is.
  if (isPayableDocument(updated.kind)) await syncPaymentState(tx, ctx.user, ctx.company.id, [updated.id], ctx.now);
  // A return or credit note settles part of its source: what the source still owes follows the edit.
  if (isCredit(updated) && updated.sourceDocumentId) await syncPaymentState(tx, ctx.user, ctx.company.id, [updated.sourceDocumentId], ctx.now);
  const [settled] = await tx.select().from(D).where(eq(D.id, updated.id));
  return settled;
}

/** What the audit trail keeps of a full edit after issue: the document as it read, totals and tax too. */
async function editSnapshot(tx: DbOrTx, row: DocRow, lines: (typeof schema.documentLines.$inferSelect)[]) {
  return {
    ...(await auditSnapshot(tx, row, lines)),
    number: row.number,
    partyGstin: row.partyGstin ?? undefined,
    placeOfSupply: row.placeOfSupplyStateCode ?? undefined,
    taxable: { minor: row.taxableAmountMinor, currency: row.currency.trim() },
    tax: { minor: row.totalTaxMinor, currency: row.currency.trim() },
    tcs: row.tcsSection ? { section: row.tcsSection, rate: Number(row.tcsRate) } : undefined,
    tdsExpected: row.tdsSection && row.tdsAmountMinor ? { section: row.tdsSection, minor: row.tdsAmountMinor } : undefined,
  };
}

/** Attachments listed on a document point back at it. */
async function linkAttachments(tx: DbOrTx, companyId: string, documentId: string, ids: string[] | undefined) {
  if (ids === undefined) return;
  const A = schema.attachments;
  await tx.update(A).set({ entityType: null, entityId: null }).where(and(eq(A.companyId, companyId), eq(A.entityType, 'document'), eq(A.entityId, documentId)));
  if (ids.length) await tx.update(A).set({ entityType: 'document', entityId: documentId }).where(and(eq(A.companyId, companyId), inArray(A.id, ids)));
}

/** A finalised status in the body must be the one the kind finalises to. */
function checkRequestedStatus(kind: DocumentKind, status: string): DocStatus {
  const s = requestedStatus(kind, status) as DocStatus;
  if (isFinalized(s) && s !== FINAL_STATUS[kind]) throw invalid('status', `A new ${kindName(kind)} can only be saved as a draft or as ${statusName(FINAL_STATUS[kind])}`);
  return s;
}

/**
 * Inserts a new document from prepared fields, finalising it in the same
 * transaction when asked. Shared by create, convert and duplicate.
 */
/**
 * What only one kind carries, left off a document made from it as another kind: an export invoice's
 * shipping bill, and an import bill's bill of entry or ISD flag (a note or return against them has none).
 */
function onlyOnItsKind(target: DocumentKind): Partial<Pick<DocFields, 'shippingBill' | 'billOfEntry' | 'isdInvoice'>> {
  return {
    ...(target !== 'invoice' && { shippingBill: null }),
    ...(target !== 'purchaseBill' && { billOfEntry: null, isdInvoice: false }),
  };
}

/**
 * A credit note from a stock-only sales return: the return's money and GST, counted once. Against the
 * return's invoice, its lines are the return's quantities at the invoice's price, discount and tax
 * (prepareDocument rebuilds them), and can't be changed. One live credit note per return.
 */
async function creditNoteFromReturn(ctx: AnyCtx, ret: DocRow, status: DocStatus) {
  const name = ret.number.trim();
  if (!ret.stockOnly) throw conflict('INVALID_CONVERSION', `${name} carries its own credit: it was raised before returns and credit notes were kept apart`);
  if (status === 'cancelled' || status === 'rejected') throw conflict('INVALID_CONVERSION', `${name} is ${status}`);
  if (!isFinalized(status)) throw conflict('INVALID_CONVERSION', 'A return is approved before a credit note is made from it');
  if (!ret.sourceDocumentId) throw conflict('INVALID_CONVERSION', `${name} names no invoice`);
  const [made] = await ctx.db
    .select({ number: D.number, status: D.status })
    .from(D)
    .where(and(eq(D.companyId, ctx.company.id), eq(D.returnDocumentId, ret.id), eq(D.kind, 'creditNote'), notInArray(D.status, ['cancelled', 'rejected'])))
    .limit(1);
  if (made) throw conflict('RETURN_ALREADY_CREDITED', made.status === 'draft' ? `${name} already has a credit note in draft; open it from the return` : `${name} is already credited by ${made.number.trim()}`);
  const invoice = await findDocument(ctx, ctx.db, ret.sourceDocumentId);
  const f: DocFields = {
    ...fieldsFromRow(invoice),
    kind: 'creditNote',
    date: today(ctx.now),
    dueDate: null,
    validUntil: null,
    sourceDocumentId: invoice.id,
    returnDocumentId: ret.id,
    stockOnly: false,
    returnReason: null,
    noteReason: null,
    noteGst: null,
    originalNumber: null,
    originalDate: null,
    tdsSection: undefined,
    notes: null,
    ...onlyOnItsKind('creditNote'),
  };
  // The lines come from the return and the invoice: prepareDocument builds them.
  const row = await insertDocument(ctx, f, [], requestedStatus('creditNote', 'draft') as DocStatus, { snapshotRates: false, action: `made from return ${name}` });
  track(ctx, 'document_converted', { fromKind: 'salesReturn', toKind: 'creditNote' });
  setEtag(ctx.reply, row.version);
  return toWire(ctx, row);
}

export async function insertDocument(
  ctx: AnyCtx,
  f: DocFields,
  lines: LineInput[],
  status: DocStatus,
  extra: { attachmentIds?: string[]; snapshotRates?: boolean; action?: string; overrideCreditLimit?: boolean; mergedSourceIds?: string[]; prepared?: Prepared } = {},
) {
  // A bulk import has prepared it already, with the same rates, just before; nothing it read has changed since.
  const prepared = extra.prepared ?? (await prepareDocument(ctx.db, ctx.company, f, lines, { snapshotRates: extra.snapshotRates ?? true }));
  if (!branchVisible(ctx.user, prepared.columns.branchId)) throw invalid('branchId', 'You cannot create documents in this branch');
  const draftStatus = requestedStatus(f.kind, 'draft') as DocStatus;
  const row = await ctx.db.transaction(async (tx) => {
    // A customer on credit hold isn't given a new sale, not even a draft (made, converted, copied or recurring).
    await checkCreditHold(tx, { companyId: ctx.company.id, kind: f.kind, partyId: prepared.columns.partyId }, ctx.now);
    const [created] = await tx
      .insert(D)
      .values({
        id: newId('doc'),
        companyId: ctx.company.id,
        number: draftNumber(f.kind),
        status: draftStatus,
        createdBy: ctx.user.id,
        ...prepared.columns,
        // An invoice from challans takes no bill of theirs: it shows each challan's, worked out as it is read.
        mergedSourceIds: extra.mergedSourceIds ?? [],
        createdAt: ctx.now,
        updatedAt: ctx.now,
      })
      .returning();
    await writeLines(tx, created.id, prepared);
    await linkAttachments(tx, ctx.company.id, created.id, extra.attachmentIds);
    await recordChange(tx, ctx.user, { companyId: ctx.company.id, action: extra.action ?? 'created', entityType: 'document', entityId: created.id, entityLabel: created.number, version: created.version });
    if (status === draftStatus) return created;
    // Over an approval rule's amount: it stays a draft until an owner or admin approves it.
    if (needsApproval(ctx.company, ctx.user, created)) return sendForApproval(tx, ctx.deps, ctx.user, created, ctx.now);
    const done = await finalizeInTx(tx, ctx.company, ctx.user, created, status, ctx.now, { overrideCreditLimit: extra.overrideCreditLimit });
    await recordChange(tx, ctx.user, { companyId: ctx.company.id, action: 'finalized', entityType: 'document', entityId: done.id, entityLabel: done.number, version: done.version });
    return done;
  });
  return afterFinalize(ctx.db, ctx.deps, row, ctx.user);
}

/**
 * Recomputes a draft from what is stored (tax rates re-read from the
 * categories) and finalises it to `target`. Totals are always the server's.
 */
async function finalizeDraft(ctx: AnyCtx, id: string, target: DocStatus, opts: { overrideCreditLimit?: boolean } = {}): Promise<DocRow> {
  const finalized = await ctx.db.transaction(async (tx) => {
    const row = await findDocument(ctx, tx, id, { lock: true });
    checkIfMatch(ctx.req, row.version);
    if (isFinalized(row.status) || row.status === 'cancelled') throw conflict('DOCUMENT_ALREADY_FINAL', `${row.number} is already ${row.status}`);
    const lines = await tx.select().from(schema.documentLines).where(eq(schema.documentLines.documentId, row.id));
    const prepared = await prepareDocument(tx, ctx.company, fieldsFromRow(row), linesFromRows(lines), { snapshotRates: true, documentId: row.id });
    const [recomputed] = await tx.update(D).set({ ...prepared.columns, updatedAt: ctx.now }).where(eq(D.id, row.id)).returning();
    await writeLines(tx, row.id, prepared);
    if (needsApproval(ctx.company, ctx.user, recomputed)) return sendForApproval(tx, ctx.deps, ctx.user, recomputed, ctx.now);
    const done = await finalizeInTx(tx, ctx.company, ctx.user, recomputed, target, ctx.now, opts);
    await recordChange(tx, ctx.user, { companyId: ctx.company.id, action: 'finalized', entityType: 'document', entityId: done.id, entityLabel: done.number, version: done.version, after: { status: done.status, number: done.number } });
    return done;
  });
  // Outside the transaction: an IRN the company auto-generates never rolls back the number.
  return afterFinalize(ctx.db, ctx.deps, finalized, ctx.user);
}

/**
 * The status a transition starts from. A bill's own TDS reads as paid from the day it is issued, but
 * no money has settled it: cancelling looks past it, so such a bill reads as issued (or overdue).
 */
function statusBefore(row: DocRow, target: DocStatus, now: Date): DocStatus {
  const ownTds = target === 'cancelled' && row.kind !== 'invoice' ? row.tdsAmountMinor : 0;
  return effectiveStatus({ ...row, amountPaidMinor: Math.max(row.amountPaidMinor - ownTds, 0) }, today(now));
}

/** Documents that post to the books once issued, and the roles that may cancel one. */
const BOOKED_KINDS: string[] = ['invoice', 'purchaseBill', 'salesReturn', 'purchaseReturn', 'creditNote', 'debitNote', 'supplierCreditNote', 'supplierDebitNote', 'openingInvoice', 'openingBill', 'delivery', 'goodsReceipt'];
const CANCEL_ROLES = ['owner', 'admin', 'accountant'];

/**
 * Moves a document between statuses (not out of draft; see finalizeDraft)
 * under a row lock, re-checking the transition against the locked row.
 * Cancelling reverses its stock and withdraws its payment links; a document
 * with money allocated, a live e-way bill or a live e-invoice cannot be
 * cancelled. The e-way bill comes first: the IRN can't go while it is live.
 */
async function changeStatus(ctx: AnyCtx, id: string, target: DocStatus, reason?: string): Promise<DocRow> {
  return ctx.db.transaction(async (tx) => {
    const locked = await findDocument(ctx, tx, id, { lock: true });
    checkIfMatch(ctx.req, locked.version);
    const from = statusBefore(locked, target, ctx.now);
    // Before the transition: a fully credited invoice reads as paid, which would hide the reason.
    if (target === 'cancelled') await assertNoLiveReturns(tx, locked);
    if (!(target === 'cancelled' ? canCancel(locked.kind, from) : canTransition(locked.kind, from, target))) throw conflict('INVALID_TRANSITION', `A ${kindName(locked.kind)} that is ${statusName(from)} can’t be changed to ${statusName(target)}`);
    if (target === 'cancelled') {
      // Cancelling an issued invoice, bill, note or return takes revenue, a receivable or stock out of
      // the books: that is for the books' keepers, not everyone who may raise one.
      if (BOOKED_KINDS.includes(locked.kind) && isFinalized(from) && !CANCEL_ROLES.includes(ctx.user.companyRoles?.[ctx.company.id] ?? ctx.user.role)) {
        throw forbidden('CANCEL_ROLE', `Only an owner, admin or accountant can cancel an issued ${locked.kind}`);
      }
      assertPeriodOpen(ctx.company, locked.date);
      await assertCancellable(tx, locked);
      // Money allocated to it, not what it reads as paid: a bill's own TDS counts as paid from the start.
      const [allocation] = await tx.select({ id: schema.paymentAllocations.id }).from(schema.paymentAllocations).where(eq(schema.paymentAllocations.documentId, locked.id)).limit(1);
      if (allocation) throw conflict('DOCUMENT_HAS_PAYMENTS', 'Remove the payments allocated to this document before cancelling it');
      if (locked.currentEwayBillId) {
        const [bill] = await tx.select().from(schema.ewayBills).where(eq(schema.ewayBills.id, locked.currentEwayBillId));
        // Its own bill only: an older invoice may still point at its challan's, which stays with the challan.
        if (bill && bill.documentId === locked.id && bill.status === 'active' && bill.validUpto >= ctx.now) {
          throw conflict('EWAY_BILL_ACTIVE', `Cancel e-way bill ${bill.ewayBillNumber.trim()} before cancelling the document`);
        }
      }
      if (await eInvoiceGenerated(tx, locked.id)) throw conflict('EINVOICE_ACTIVE', 'Cancel the e-invoice (IRN) before cancelling the document');
      await reverseStock(tx, ctx.company, locked, ctx.user.id, 'cancelled');
      await tx.update(schema.paymentLinks).set({ status: 'cancelled' }).where(and(eq(schema.paymentLinks.documentId, locked.id), eq(schema.paymentLinks.status, 'active')));
    }
    const [updated] = await tx
      .update(D)
      .set({ status: target, version: locked.version + 1, updatedAt: ctx.now })
      .where(and(eq(D.id, locked.id), eq(D.version, locked.version)))
      .returning();
    if (!updated) throw preconditionFailed();
    if (isCredit(updated) && updated.sourceDocumentId) {
      await tx.select({ id: D.id }).from(D).where(eq(D.id, updated.sourceDocumentId)).for('update');
      await syncPaymentState(tx, ctx.user, ctx.company.id, [updated.sourceDocumentId], ctx.now);
    }
    await recordChange(tx, ctx.user, {
      companyId: ctx.company.id,
      action: `marked ${target}`,
      entityType: 'document',
      entityId: updated.id,
      entityLabel: updated.number,
      version: updated.version,
      before: { status: from },
      after: { status: target, reason },
    });
    return updated;
  });
}

/** Fields that freeze once a document is finalised; only notes, terms, reference and attachments stay editable. */
function frozenChanges(row: DocRow, body: Schema<'NewDocumentInput'>, stored: LineInput[]): string[] {
  const changed: string[] = [];
  const cmp = (field: string, sent: unknown, have: unknown) => {
    if (sent !== undefined && sent !== have) changed.push(field);
  };
  cmp('kind', body.kind, row.kind);
  cmp('partyId', body.partyId, row.partyId);
  cmp('date', body.date, row.date);
  cmp('currency', body.currency, row.currency.trim());
  cmp('branchId', body.branchId, row.branchId);
  cmp('dueDate', body.dueDate, row.dueDate);
  cmp('validUntil', body.validUntil, row.validUntil);
  cmp('exchangeRate', body.exchangeRate, Number(row.exchangeRate));
  cmp('documentDiscountMode', body.documentDiscountMode, row.documentDiscountMode);
  cmp('documentDiscountValue', body.documentDiscountValue, Number(row.documentDiscountValue));
  cmp('charges', body.charges?.minor, row.chargesMinor);
  cmp('chargesKind', body.chargesKind, row.chargesKind ?? undefined);
  cmp('chargesLabel', body.chargesLabel === undefined ? undefined : body.chargesLabel?.trim() || null, row.chargesLabel ?? null);
  cmp('shipTo', body.shipTo === undefined ? undefined : stableJson(body.shipTo ?? null), stableJson(row.shipTo ?? null));
  cmp('applyRoundOff', body.applyRoundOff, row.applyRoundOff);
  cmp('roundOffManual', body.roundOffManual?.minor, row.roundOffManualMinor);
  cmp('placeOfSupplyStateCode', body.placeOfSupplyStateCode, row.placeOfSupplyStateCode);
  cmp('supplierDocNumber', body.supplierDocNumber, row.supplierDocNumber);
  cmp('supplierDocDate', body.supplierDocDate, row.supplierDocDate);
  // Its number was drawn from this voucher type's series.
  cmp('voucherTypeId', body.voucherTypeId, row.voucherTypeId);
  cmp('sourceDocumentId', body.sourceDocumentId, row.sourceDocumentId);
  cmp('noteGst', body.noteGst, row.noteGst ?? undefined);
  cmp('crossBorderTax', body.crossBorderTax, row.crossBorderTax ?? undefined);
  cmp('originalNumber', body.originalNumber, row.originalNumber ?? undefined);
  cmp('originalDate', body.originalDate, row.originalDate ?? undefined);
  // What a full edit after finalising can change too (RULES 6.23): compared so the edit isn't dropped as a notes-only save.
  const fullEdit = EDITABLE_AFTER_ISSUE.includes(row.kind);
  if (fullEdit) {
    // A note’s or return’s reason is printed on it and reported with it.
    cmp('noteReason', body.noteReason === undefined ? undefined : (body.noteReason ?? null), row.noteReason ?? null);
    cmp('returnReason', body.returnReason === undefined ? undefined : (body.returnReason ?? null), row.returnReason ?? null);
    const section = (v: string | null | undefined) => (v === undefined ? undefined : v && v !== 'none' ? v : null);
    cmp('tcsSection', section(body.tcsSection), row.tcsSection ?? null);
    cmp('tdsSection', section(body.tdsSection), row.tdsSection ?? null);
    if (section(body.tdsSection) ?? row.tdsSection) cmp('tdsRate', body.tdsRate ?? undefined, row.tdsRate != null ? Number(row.tdsRate) : null);
    cmp('costCentreId', body.costCentreId === undefined ? undefined : (body.costCentreId ?? null), row.costCentreId ?? null);
    cmp('vehicleId', body.vehicleId === undefined ? undefined : (body.vehicleId ?? null), row.vehicleId ?? null);
    cmp('transporterId', body.transporterId === undefined ? undefined : (body.transporterId ?? null), row.transporterId ?? null);
    cmp('reverseCharge', body.reverseCharge, row.reverseCharge);
    // Shaped as fieldsFromWire stores it, so an unchanged shipping bill reads as unchanged.
    const bill = body.shippingBill && {
      portCode: body.shippingBill.portCode.trim().toUpperCase(),
      ...(body.shippingBill.number?.trim() && { number: body.shippingBill.number.trim() }),
      ...(body.shippingBill.date && { date: body.shippingBill.date }),
    };
    cmp('shippingBill', body.shippingBill === undefined ? undefined : stableJson(bill ?? null), stableJson(row.shippingBill ?? null));
    if (body.customFields !== undefined) cmp('customFields', stableJson(body.customFields ?? {}), stableJson(row.customFields ?? {}));
  }
  const sig = (l: LineInput) => [l.itemId ?? '', l.name, l.quantity, l.unit, l.unitPriceMinor, l.discountMode, l.discountValue, l.taxCategoryId, l.taxInclusive].join('|');
  // On a kind edited in full after finalising, the line's wording and GST treatment count too; HSN and GST only when the line sends them.
  const more = (l: LineInput, have?: LineInput) =>
    fullEdit ? [l.description ?? '', l.hsnCode ?? have?.hsnCode ?? '', stableJson(gstShape(l.gst ?? have?.gst))].join('|') : '';
  const sentLines = linesFromWire(body.lines);
  const sent = sentLines.map((l, i) => `${sig(l)}|${more(l, stored[i])}`);
  const have = stored.map((l) => `${sig(l)}|${more(l)}`);
  if (sent.length !== have.length || sent.some((s, i) => s !== have[i])) changed.push('lines');
  return changed;
}

/** JSON with its keys sorted, so two equal objects compare equal whatever order they came in. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** A line's GST flags with the defaults spelt out: unset reads as taxable, eligible, no cess. */
function gstShape(g: LineInput['gst']) {
  return {
    supplyType: g?.supplyType ?? 'taxable',
    reimbursement: !!g?.reimbursement,
    capitalGoods: !!g?.capitalGoods,
    followsHighestRate: !!g?.followsHighestRate,
    itcEligibility: g?.itcEligibility ?? 'eligible',
    reverseCharge: !!g?.reverseCharge,
    cessRate: g?.cessRate ?? 0,
  };
}

async function eInvoiceGenerated(db: DbOrTx, documentId: string): Promise<boolean> {
  const [e] = await db.select({ status: schema.eInvoices.status }).from(schema.eInvoices).where(eq(schema.eInvoices.documentId, documentId));
  return e?.status === 'generated';
}

/**
 * Documents: listDocuments, createDocument, calculateDocument, getDocument,
 * updateDocument, removeDocument, finalizeDocument, setDocumentStatus,
 * convertDocument, duplicateDocument, getDocumentPdf, createShareLink,
 * sendDocument, createPaymentLink.
 */
const splitList = <T extends string>(v: T[] | undefined) => (v ?? []).flatMap((x) => String(x).split(',')).filter(Boolean) as T[];

type ListQuery = Pick<Ctx<'listDocuments'>['query'], 'kind' | 'status' | 'partyId' | 'branchId' | 'from' | 'to' | 'q'> & Partial<Pick<Ctx<'listDocuments'>['query'], 'sourceDocumentId' | 'outstanding' | 'servicesOnly' | 'overdue' | 'eInvoiceStatus' | 'recurring'>>;

/** The WHERE of a document list, shared by the list and its summary so the two never disagree. */
function listFilters(ctx: Pick<Ctx<'listDocuments'>, 'company' | 'user' | 'db' | 'now'>, q: ListQuery): (SQL | undefined)[] {
  const asOf = today(ctx.now);
  const kinds = splitList(q.kind);
  const statuses = splitList(q.status);
  const full = hasModule(ctx.company.plan, 'purchases');
  for (const k of kinds) assertKindAllowed(ctx.company, k);

  const filters: (SQL | undefined)[] = [eq(D.companyId, ctx.company.id)];
  if (kinds.length) filters.push(inArray(D.kind, kinds));
  else if (!full) filters.push(inArray(D.kind, SALES_KINDS));
  if (ctx.user.branchIds.length) filters.push(inArray(D.branchId, ctx.user.branchIds));
  if (statuses.length) filters.push(inArray(effectiveStatusSql(asOf), statuses));
  if (q.partyId) filters.push(eq(D.partyId, q.partyId));
  if (q.recurring) filters.push(ne(D.recurrence, 'none'));
  if (q.branchId) filters.push(eq(D.branchId, q.branchId));
  if (q.from) filters.push(gte(D.date, q.from));
  if (q.to) filters.push(lte(D.date, q.to));
  if (q.sourceDocumentId) filters.push(or(eq(D.sourceDocumentId, q.sourceDocumentId), arrayContains(D.mergedSourceIds, [q.sourceDocumentId]))!);
  if (q.outstanding !== undefined) {
    const open = and(inArray(D.kind, PAYABLE_KINDS), notInArray(D.status, ['draft', 'cancelled']), sql`${D.grandTotalMinor} > ${D.amountPaidMinor}`);
    filters.push(q.outstanding ? open : sql`not (${open})`);
  }
  if (q.servicesOnly) {
    // A service line: an item that is a service, or a SAC (99…) on the line. Lines, and every one a service.
    const L = schema.documentLines;
    const I = schema.items;
    const service = or(eq(I.type, 'service'), sql`${L.hsnCode} like '99%'`);
    const lines = (where: SQL | undefined) => ctx.db.select({ one: sql`1` }).from(L).leftJoin(I, eq(I.id, L.itemId)).where(and(eq(L.documentId, D.id), where));
    filters.push(exists(lines(service)), notExists(lines(sql`not coalesce(${service}, false)`)));
  }
  if (q.overdue !== undefined) filters.push(q.overdue ? sql`${effectiveStatusSql(asOf)} = 'overdue'` : sql`${effectiveStatusSql(asOf)} <> 'overdue'`);
  if (q.eInvoiceStatus) {
    const E = schema.eInvoices;
    filters.push(exists(ctx.db.select({ one: sql`1` }).from(E).where(and(eq(E.documentId, D.id), eq(E.status, q.eInvoiceStatus)))));
  }
  if (q.q) {
    const like = `%${q.q.trim()}%`;
    filters.push(or(ilike(D.number, like), ilike(D.reference, like), ilike(D.supplierDocNumber, like), ilike(P.name, like)));
  }
  return filters;
}

export const documentsHandlers = defineHandlers({
  ...openingDocumentHandlers,
  async listDocuments(ctx) {
    const q = ctx.query;
    const filters = listFilters(ctx, q);
    const sort = q.sort ?? '-date';
    const column = sort.endsWith('number') ? D.number : sort.endsWith('total') ? D.grandTotalMinor : D.date;
    // Documents of one day (or one amount) read in their number's order, not the order they were keyed in.
    const then = column === D.number ? undefined : D.number;
    const k = keyset({ cursor: q.cursor, limit: q.limit, sort: column, then, id: D.id, order: sort.startsWith('-') ? 'desc' : 'asc' });
    const rows = await ctx.db
      .select({ ...getTableColumns(D), partyName: P.name })
      .from(D)
      .innerJoin(P, eq(P.id, D.partyId))
      .where(and(...filters, k.where))
      .orderBy(...k.orderBy)
      .limit(k.take);
    const page = rows.slice(0, k.take - 1) as SummaryRow[];
    return k.page(await summariesToWire(ctx.db, page, ctx.now), rows);
  },

  async summarizeDocumentList(ctx) {
    const base = ctx.company.baseCurrency.trim();
    const asOf = today(ctx.now);
    const status = effectiveStatusSql(asOf);
    // Chips show every status there is, so they ignore the status filter; the count and total keep it.
    const rows = await ctx.db
      .select({ status: sql<DocStatus>`${status}`, count: sql<number>`count(*)::int`, total: sql<number>`coalesce(sum(round(${D.grandTotalMinor} * ${D.exchangeRate})), 0)::bigint` })
      .from(D)
      .innerJoin(P, eq(P.id, D.partyId))
      .where(and(...listFilters(ctx, { ...ctx.query, status: undefined })))
      // By position: the status expression carries the date as a parameter, which GROUP BY can't match by text.
      .groupBy(sql`1`);
    const wanted = new Set(splitList(ctx.query.status));
    const counted = rows.filter((r) => !wanted.size || wanted.has(r.status));
    return {
      count: counted.reduce((a, r) => a + r.count, 0),
      // A cancelled or rejected document no longer counts towards what was billed.
      total: money(counted.filter((r) => r.status !== 'cancelled' && r.status !== 'rejected').reduce((a, r) => a + Number(r.total), 0), base),
      byStatus: rows.map((r) => ({ status: r.status, count: r.count, total: money(Number(r.total), base) })).sort((a, b) => a.status.localeCompare(b.status)),
    };
  },

  async previewTds(ctx) {
    const base = ctx.company.baseCurrency.trim();
    const [party] = await ctx.db.select().from(P).where(and(eq(P.companyId, ctx.company.id), eq(P.id, ctx.body.partyId)));
    if (!party) throw notFound('Party');
    const section = tdsSectionFor(ctx.company, party, ctx.body.section);
    const r = await tdsOn(ctx.db, ctx.company, party, section, ctx.body.date, ctx.body.taxable.minor, { documentId: ctx.body.documentId });
    return { ...(r.section ? { section: r.section } : {}), rate: r.rate, amount: money(r.amountMinor, base), reason: r.reason };
  },

  async createDocument(ctx) {
    const body = ctx.body;
    assertKindAllowed(ctx.company, body.kind);
    const status = checkRequestedStatus(body.kind, body.status);
    const row = await insertDocument(ctx, fieldsFromWire(body), linesFromWire(body.lines), status, { attachmentIds: body.attachmentIds, overrideCreditLimit: body.overrideCreditLimit });
    await trackCreated(ctx, row);
    setEtag(ctx.reply, row.version);
    return toWire(ctx, row);
  },

  /**
   * Many documents at once, as a migration brings them. Each one is checked and totalled by the same code as
   * `createDocument`; what differs is the writing. Drafts of the whole batch go in through a handful of
   * statements in one transaction, where one at a time they cost a request and a transaction each. A finalised
   * document, or one made from another, is made by `createDocument`'s own path, one after another.
   */
  async importDocuments(ctx) {
    const { documents, dryRun } = ctx.body;
    type Result = { index: number; status: 'created' | 'duplicate' | 'invalid'; id?: string; number?: string; issues?: Schema<'ComplianceIssue'>[] };
    const results: Result[] = [];
    const issuesOf = (err: unknown): Schema<'ComplianceIssue'>[] =>
      err instanceof ApiError ? ((err.extra.issues as Schema<'ComplianceIssue'>[] | undefined) ?? [{ field: '', message: err.message, severity: 'blocking' as const }]) : [{ field: '', message: 'This document couldn’t be saved. Check its values and try again.', severity: 'blocking' as const }];

    // 1. The same checks and totals as a single create, with nothing written.
    type Ready = { index: number; f: DocFields; lines: LineInput[]; status: DocStatus; prepared: Prepared; body: Schema<'NewDocumentInput'> };
    const ready: Ready[] = [];
    // The parties and items the batch names are read once, not once for each document.
    const shared = await sharedFor(
      ctx.db,
      ctx.company.id,
      documents.map((d) => d.partyId),
      documents.flatMap((d) => d.lines.map((l) => l.itemId).filter((x): x is string => !!x)),
    );
    for (const [index, body] of documents.entries()) {
      try {
        assertKindAllowed(ctx.company, body.kind);
        const status = checkRequestedStatus(body.kind, body.status);
        const f = fieldsFromWire(body);
        const lines = linesFromWire(body.lines);
        const prepared = await prepareDocument(ctx.db, ctx.company, f, lines, { snapshotRates: true, shared });
        if (!branchVisible(ctx.user, prepared.columns.branchId)) throw invalid('branchId', 'You cannot create documents in this branch');
        ready.push({ index, f, lines, status, prepared, body });
      } catch (err) {
        results.push({ index, status: 'invalid', issues: issuesOf(err) });
      }
    }
    // 1b. One the books already hold, or that came earlier in this batch, is skipped: a resent batch saves nothing twice.
    const repeats = await alreadyImported(ctx.db, ctx.company.id, ready);
    for (const [i, r] of [...ready.entries()].reverse()) {
      if (!repeats.has(r.index)) continue;
      results.push({ index: r.index, status: 'duplicate', issues: [{ field: 'reference', message: `${r.body.reference ?? r.body.supplierDocNumber} is already in the books for this party.`, severity: 'warning' }] });
      ready.splice(i, 1);
    }
    const summary = () => {
      results.sort((a, b) => a.index - b.index);
      const count = (s: Result['status']) => results.filter((r) => r.status === s).length;
      return { created: count('created'), skipped: count('duplicate'), invalid: count('invalid'), results };
    };
    if (dryRun) {
      for (const r of ready) results.push({ index: r.index, status: 'created' });
      return summary();
    }

    // 2. Drafts with nothing special about them are written together; the rest the way a single create writes them.
    const together = (r: Ready) => r.status === (requestedStatus(r.f.kind, 'draft') as DocStatus) && !r.f.sourceDocumentId && r.body.attachmentIds === undefined;
    const batch = ready.filter(together);
    const alone = ready.filter((r) => !together(r));

    // A document that refers to no other (not a return, a note, a copy or an expense recovered on it) reads nothing a
    // document saved before it in this batch could change: what step 1 prepared is what preparing it again would give.
    const standalone = (r: Ready) => STANDALONE_KINDS.has(r.f.kind) && !r.f.sourceDocumentId && !r.f.returnDocumentId && !r.lines.some((l) => l.expenseId);
    const one = async (r: Ready) => {
      try {
        const row = await insertDocument(ctx, r.f, r.lines, r.status, { attachmentIds: r.body.attachmentIds, overrideCreditLimit: r.body.overrideCreditLimit, ...(standalone(r) && { prepared: r.prepared }) });
        results.push({ index: r.index, status: 'created', id: row.id, number: row.number });
      } catch (err) {
        results.push({ index: r.index, status: 'invalid', issues: issuesOf(err) });
      }
    };

    if (batch.length) {
      const writeTogether = async (rows: Ready[]) =>
        ctx.db.transaction(async (tx) => {
          // A customer on credit hold is given nothing new, not even a draft: asked once for each customer and kind.
          const asked = new Set<string>();
          for (const r of rows) {
            const key = `${r.f.kind}|${r.prepared.columns.partyId}`;
            if (asked.has(key)) continue;
            asked.add(key);
            await checkCreditHold(tx, { companyId: ctx.company.id, kind: r.f.kind, partyId: r.prepared.columns.partyId }, ctx.now);
          }
          const made = await tx
            .insert(D)
            .values(
              rows.map((r) => ({
                id: newId('doc'),
                companyId: ctx.company.id,
                number: draftNumber(r.f.kind),
                status: requestedStatus(r.f.kind, 'draft') as DocStatus,
                createdBy: ctx.user.id,
                ...r.prepared.columns,
                mergedSourceIds: [] as string[],
                createdAt: ctx.now,
                updatedAt: ctx.now,
              })),
            )
            .returning();
          const lineRows = made.flatMap((d, i) => rows[i].prepared.lines.map((l) => ({ ...l, id: newId('dln'), documentId: d.id })));
          if (lineRows.length) await tx.insert(schema.documentLines).values(lineRows);
          const taxRows: (typeof schema.documentTaxLines.$inferInsert)[] = [];
          const components: (typeof schema.documentTaxComponents.$inferInsert)[] = [];
          made.forEach((d, i) => {
            for (const tl of rows[i].prepared.totals.taxLines) {
              const taxLineId = newId('dtl');
              taxRows.push({ id: taxLineId, documentId: d.id, taxCategoryId: tl.categoryId, categoryName: tl.categoryName.slice(0, 100), rate: String(tl.rate), taxableAmountMinor: tl.taxableAmount.minor, totalTaxMinor: tl.totalTax.minor, reverseCharge: !!tl.reverseCharge });
              for (const c of tl.components) components.push({ id: newId('dtc'), taxLineId, type: c.type, label: c.label.slice(0, 20), rate: String(c.rate), amountMinor: c.amount.minor });
            }
          });
          if (taxRows.length) await tx.insert(schema.documentTaxLines).values(taxRows);
          if (components.length) await tx.insert(schema.documentTaxComponents).values(components);
          await recordChanges(
            tx,
            ctx.user,
            made.map((d) => ({ companyId: ctx.company.id, action: 'created', entityType: 'document', entityId: d.id, entityLabel: d.number, version: d.version })),
          );
          return made;
        });
      // Written in steps, each in one transaction; a step the database refuses is tried again one document at a time.
      const STEP = 100;
      for (let at = 0; at < batch.length; at += STEP) {
        const step = batch.slice(at, at + STEP);
        try {
          const made = await writeTogether(step);
          made.forEach((d, i) => results.push({ index: step[i].index, status: 'created', id: d.id, number: d.number }));
        } catch {
          for (const r of step) await one(r);
        }
      }
    }
    for (const r of alone) await one(r);

    return summary();
  },

  async setDocumentRecurrence(ctx) {
    const { recurrence, endDate, autoSend } = ctx.body;
    const row = await ctx.db.transaction(async (tx) => {
      const current = await findDocument(ctx, tx, ctx.params.id, { lock: true });
      checkIfMatch(ctx.req, current.version);
      const status = effectiveStatus(current, today(ctx.now));
      if (recurrence !== 'none') {
        if (current.kind !== 'invoice') throw unprocessable([{ field: 'recurrence', message: 'Only an invoice can repeat', severity: 'blocking' }], 'NOT_RECURRABLE');
        if (current.recurringParentId) throw unprocessable([{ field: 'recurrence', message: `${current.number} is a copy of a recurring invoice; change the series on the original`, severity: 'blocking' }], 'NOT_RECURRABLE');
        if (!isFinalized(current.status) || status === 'cancelled') throw unprocessable([{ field: 'recurrence', message: 'Issue the invoice before it can repeat; a cancelled one cannot', severity: 'blocking' }], 'NOT_RECURRABLE');
        if (endDate && endDate <= current.date) throw invalid('endDate', 'The series must end after the invoice date');
      }
      // The next copy is the first date of the series after today, counted from the invoice's own date,
      // so turning it on doesn't back-date a run of copies. Changing the frequency recounts it.
      const next = recurrence === 'none' ? null : nextRecurrence(current.date, recurrence, current.recurrence === recurrence && current.nextRecurrenceDate ? addDaysISO(current.nextRecurrenceDate, -1) : [current.date, addDaysISO(today(ctx.now), -1)].sort().at(-1)!);
      const ended = next && endDate && next > endDate ? null : next;
      const [updated] = await tx
        .update(D)
        .set({ recurrence, nextRecurrenceDate: ended, recurrenceEndDate: recurrence === 'none' ? null : (endDate ?? null), recurrenceAutoSend: recurrence !== 'none' && !!autoSend, version: current.version + 1, updatedAt: ctx.now })
        .where(eq(D.id, current.id))
        .returning();
      await recordChange(tx, ctx.user, {
        companyId: ctx.company.id,
        action: 'updated',
        entityType: 'document',
        entityId: updated.id,
        entityLabel: updated.number,
        version: updated.version,
        before: { recurrence: current.recurrence, nextRecurrenceDate: current.nextRecurrenceDate },
        after: { recurrence: updated.recurrence, nextRecurrenceDate: updated.nextRecurrenceDate },
      });
      return updated;
    });
    setEtag(ctx.reply, row.version);
    return toWire(ctx, row);
  },

  /** How it prints, not what it says, so any document may change it whatever its state. */
  async setDocumentPrintLayout(ctx) {
    const { layout } = ctx.body;
    const row = await ctx.db.transaction(async (tx) => {
      const current = await findDocument(ctx, tx, ctx.params.id, { lock: true });
      checkIfMatch(ctx.req, current.version);
      const [updated] = await tx
        .update(D)
        .set({ printLayout: layout ?? null, version: current.version + 1, updatedAt: ctx.now })
        .where(eq(D.id, current.id))
        .returning();
      await recordChange(tx, ctx.user, {
        companyId: ctx.company.id,
        action: 'updated',
        entityType: 'document',
        entityId: updated.id,
        entityLabel: updated.number,
        version: updated.version,
        before: { printLayout: current.printLayout },
        after: { printLayout: updated.printLayout },
      });
      return updated;
    });
    track(ctx, 'invoice_template_changed', { template: layout ?? 'company', scope: 'document' });
    setEtag(ctx.reply, row.version);
    return toWire(ctx, row);
  },

  /**
   * The date on the supplier's own bill or note: what GSTR-2B shows, and what the 2B match reads. It moves
   * no money, stock or tax, so an issued document takes it too, as it takes notes and a reference.
   */
  async setSupplierDocDate(ctx) {
    const date = ctx.body.supplierDocDate ?? null;
    const row = await ctx.db.transaction(async (tx) => {
      const current = await findDocument(ctx, tx, ctx.params.id, { lock: true });
      checkIfMatch(ctx.req, current.version);
      if (!SUPPLIER_DATED_KINDS.includes(current.kind)) throw invalid('supplierDocDate', "Only a purchase bill or a supplier note carries the supplier's date");
      if (current.status === 'cancelled') throw invalid('supplierDocDate', 'A cancelled document is not matched to GSTR-2B');
      if (date && date > current.date) throw invalid('supplierDocDate', `The supplier's bill date cannot be after the bill date (${current.date})`);
      if (date === current.supplierDocDate) return current;
      const [updated] = await tx
        .update(D)
        .set({ supplierDocDate: date, version: current.version + 1, updatedAt: ctx.now })
        .where(and(eq(D.id, current.id), eq(D.version, current.version)))
        .returning();
      if (!updated) throw preconditionFailed();
      await recordChange(tx, ctx.user, {
        companyId: ctx.company.id,
        action: 'updated',
        entityType: 'document',
        entityId: updated.id,
        entityLabel: updated.number,
        version: updated.version,
        before: { supplierDocDate: current.supplierDocDate },
        after: { supplierDocDate: updated.supplierDocDate },
      });
      return updated;
    });
    setEtag(ctx.reply, row.version);
    return toWire(ctx, row);
  },

  async listApprovals(ctx) {
    const q = ctx.query;
    const kinds = splitList(q.kind);
    const search = q.q?.trim();
    // What waits, in the caller's branches, that the search finds. The kind chips count all of it; the
    // page and its total keep to the kinds picked as well.
    const waiting = and(
      eq(D.companyId, ctx.company.id),
      awaitingApproval(),
      ctx.user.branchIds.length ? inArray(D.branchId, ctx.user.branchIds) : undefined,
      search ? or(ilike(D.number, `%${search}%`), ilike(D.reference, `%${search}%`), ilike(P.name, `%${search}%`)) : undefined,
    );
    const requestedAt = approvalRequestedAt();
    // Oldest request first: the one waiting longest is decided first.
    const k = expressionKeyset({ cursor: q.cursor, limit: q.limit, sort: requestedAt, sortKey: 'requestedAt', id: D.id, order: 'asc' });
    const [rows, byKind] = await Promise.all([
      ctx.db
        .select({ ...getTableColumns(D), partyName: P.name, requestedAt })
        .from(D)
        .innerJoin(P, eq(P.id, D.partyId))
        .where(and(waiting, kinds.length ? inArray(D.kind, kinds) : undefined, k.where))
        .orderBy(...k.orderBy)
        .limit(k.take),
      ctx.db
        .select({ kind: D.kind, count: sql<number>`count(*)::int` })
        .from(D)
        .innerJoin(P, eq(P.id, D.partyId))
        .where(waiting)
        .groupBy(D.kind),
    ]);
    const page = rows.slice(0, k.take - 1) as SummaryRow[];
    const items = (await summariesToWire(ctx.db, page, ctx.now)).map((d, i) => ({ ...d, requestedAt: rows[i].requestedAt }));
    return {
      ...k.page(items, rows),
      total: byKind.filter((b) => !kinds.length || kinds.includes(b.kind)).reduce((a, b) => a + b.count, 0),
      byKind: byKind.sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind)),
    };
  },

  async approveDocument(ctx) {
    const current = await findDocument(ctx, ctx.db, ctx.params.id);
    if ((current.approval as Approval | null)?.status !== 'pending') throw conflict('NOT_AWAITING_APPROVAL', `${current.number} is not waiting for approval`);
    const decided = await ctx.db.transaction((tx) => decide(tx, ctx.user, current, 'approved', ctx.now));
    // Issued as the approver, the way its creator asked. If it can't be issued (a closed period, short
    // stock, the credit limit), it goes back to waiting: an approval that issued nothing would otherwise
    // let the draft be changed and issued without one.
    let row: DocRow;
    try {
      row = await finalizeDraft(ctx, current.id, FINAL_STATUS[current.kind]);
    } catch (e) {
      await ctx.db
        .update(D)
        .set({ approval: current.approval, version: decided.version + 1, updatedAt: ctx.now })
        .where(and(eq(D.id, current.id), eq(D.version, decided.version)));
      throw e;
    }
    // Whoever sent it hears that it went through, as with a payment (RULES 6.14).
    await notifyDecision(ctx.db, ctx.deps, ctx.user, row, current.approval as Approval, EMAIL_TITLES[row.kind]);
    setEtag(ctx.reply, row.version);
    return toWire(ctx, row);
  },

  async rejectDocument(ctx) {
    const current = await findDocument(ctx, ctx.db, ctx.params.id);
    if ((current.approval as Approval | null)?.status !== 'pending') throw conflict('NOT_AWAITING_APPROVAL', `${current.number} is not waiting for approval`);
    const note = ctx.body.note.trim();
    const row = await ctx.db.transaction(async (tx) => {
      const decided = await decide(tx, ctx.user, current, 'rejected', ctx.now, note);
      await notifyDecision(tx, ctx.deps, ctx.user, decided, current.approval as Approval, EMAIL_TITLES[current.kind], note);
      return decided;
    });
    setEtag(ctx.reply, row.version);
    return toWire(ctx, row);
  },

  async calculateDocument(ctx) {
    assertKindAllowed(ctx.company, ctx.body.kind);
    const prepared = await prepareDocument(ctx.db, ctx.company, fieldsFromWire(ctx.body), linesFromWire(ctx.body.lines), { snapshotRates: true });
    return prepared.totals;
  },

  async getDocument(ctx) {
    const row = await findDocument(ctx, ctx.db, ctx.params.id);
    const doc = await toWire(ctx, row);
    const status = doc.status as DocStatus;
    const A = schema.paymentAllocations;
    const [[party], paymentRows, related] = await Promise.all([
      ctx.db.select().from(P).where(eq(P.id, row.partyId)),
      ctx.db
        .select(getTableColumns(schema.payments))
        .from(schema.payments)
        .innerJoin(A, eq(A.paymentId, schema.payments.id))
        .where(and(eq(schema.payments.companyId, ctx.company.id), eq(A.documentId, row.id)))
        .orderBy(asc(schema.payments.date), asc(schema.payments.id)),
      ctx.db
        .select({ ...getTableColumns(D), partyName: P.name })
        .from(D)
        .innerJoin(P, eq(P.id, D.partyId))
        .where(
          and(
            eq(D.companyId, ctx.company.id),
            or(
              eq(D.sourceDocumentId, row.id),
              arrayContains(D.mergedSourceIds, [row.id]),
              row.sourceDocumentId ? eq(D.id, row.sourceDocumentId) : undefined,
              row.mergedSourceIds.length ? inArray(D.id, row.mergedSourceIds) : undefined,
              // A return's credit note, and a credit note's return.
              eq(D.returnDocumentId, row.id),
              // An invoice's (or a bill's) debit notes' own credit notes: what settled the account it heads.
              row.kind === 'invoice' || row.kind === 'purchaseBill'
                ? inArray(D.sourceDocumentId, ctx.db.select({ id: DN.id }).from(DN).where(and(eq(DN.sourceDocumentId, row.id), eq(DN.kind, row.kind === 'invoice' ? 'debitNote' : 'supplierDebitNote'))))
                : undefined,
              row.returnDocumentId ? eq(D.id, row.returnDocumentId) : undefined,
            ),
          ),
        )
        .orderBy(desc(D.date)),
    ]);
    const currency = row.currency.trim();
    const open = isFinalized(status) && status !== 'cancelled';
    const conversions = CONVERSIONS[row.kind].filter((target) => {
      if (isPurchaseKind(target) && !hasModule(ctx.company.plan, 'purchases')) return false;
      // A stock-only return gets one credit note; an older return carries its own credit.
      if (row.kind === 'salesReturn') {
        const credited = related.some((d) => d.kind === 'creditNote' && d.returnDocumentId === row.id && d.status !== 'cancelled' && d.status !== 'rejected');
        if (!row.stockOnly || credited || !open) return false;
      }
      return !conversionBlock({ id: row.id, status }, target, related);
    });
    // Others of the party's that could go into the same challan, invoice, receipt or bill with it.
    const mergeable = conversions.some((target) => canMerge(row.kind, target)) ? await mergeCandidates(ctx, row) : [];
    setEtag(ctx.reply, row.version);
    return {
      ...doc,
      party: partyToWire(party),
      allocated: money(row.amountPaidMinor, currency),
      outstanding: money(open && isPayableDocument(row.kind) ? Math.max(row.grandTotalMinor - row.amountPaidMinor, 0) : 0, currency),
      payments: await paymentsToWire(ctx.db, paymentRows, ctx.company.baseCurrency.trim()),
      linkedDocuments: await summariesToWire(ctx.db, related as SummaryRow[], ctx.now),
      allowedTransitions: nextStatuses(row.kind, status).filter((s) => !DERIVED.includes(s)),
      allowedConversions: conversions,
      creditApplications: await creditApplicationsOf(ctx.db, ctx.company.id, row.id, currency),
      mergeableWith: await summariesToWire(ctx.db, mergeable, ctx.now),
      ...(row.kind === 'creditNote' ? await noteCreditDetail(ctx.db, row.id, currency) : {}),
    };
  },

  async updateDocument(ctx) {
    const body = ctx.body;
    const found = await findDocument(ctx, ctx.db, ctx.params.id);
    checkIfMatch(ctx.req, found.version);
    if (await eInvoiceGenerated(ctx.db, found.id)) throw conflict('DOCUMENT_LOCKED', 'An e-invoiced document cannot be edited; cancel the IRN first');

    let action = 'updated';
    let snapshot = auditSnapshot;
    const row = await ctx.db.transaction(async (tx) => {
      // Locked: a full edit after finalising re-checks nothing depends on it, and nothing lands on it meanwhile.
      const current = await findDocument(ctx, tx, found.id, { lock: true });
      checkIfMatch(ctx.req, current.version);
      const storedLines = await tx.select().from(schema.documentLines).where(eq(schema.documentLines.documentId, current.id));
      let updated: DocRow | undefined;
      const changed = isFinalized(current.status) || current.status === 'cancelled' ? frozenChanges(current, body, linesFromRows(storedLines)) : [];
      if (changed.length && EDITABLE_AFTER_ISSUE.includes(current.kind) && current.status !== 'cancelled') {
        updated = await editFinalised(ctx, tx, current, body, changed);
        action = 'edited after issue';
        snapshot = editSnapshot;
      } else if (isFinalized(current.status) || current.status === 'cancelled') {
        if (changed.length) throw conflict('DOCUMENT_FINALIZED', `A finalised document only takes notes, terms, reference and attachments (changed: ${changed.join(', ')})`);
        [updated] = await tx
          .update(D)
          .set({
            notes: body.notes !== undefined ? body.notes : current.notes,
            terms: body.terms !== undefined ? body.terms : current.terms,
            reference: body.reference !== undefined ? body.reference : current.reference,
            version: current.version + 1,
            updatedAt: ctx.now,
          })
          .where(and(eq(D.id, current.id), eq(D.version, current.version)))
          .returning();
        if (!updated) throw preconditionFailed();
      } else {
        if (body.kind !== current.kind) throw invalid('kind', 'A document cannot change kind; convert it instead');
        const prepared = await prepareDocument(tx, ctx.company, fieldsFromWire(body, current), linesFromWire(body.lines), { snapshotRates: true, documentId: current.id });
        if (!branchVisible(ctx.user, prepared.columns.branchId)) throw invalid('branchId', 'You cannot move documents to this branch');
        // A draft moved to a customer on credit hold: as if it were made for them.
        if (prepared.columns.partyId !== current.partyId) await checkCreditHold(tx, { companyId: ctx.company.id, kind: current.kind, partyId: prepared.columns.partyId }, ctx.now);
        // An approval is for the amount approved: a draft that changes it, or its party, asks again when issued.
        const reapprove =
          (current.approval as Approval | null)?.status === 'approved' &&
          (prepared.columns.grandTotalBaseMinor !== current.grandTotalBaseMinor || prepared.columns.partyId !== current.partyId);
        [updated] = await tx
          .update(D)
          .set({ ...prepared.columns, ...(reapprove && { approval: null }), version: current.version + 1, updatedAt: ctx.now })
          .where(and(eq(D.id, current.id), eq(D.version, current.version)))
          .returning();
        if (!updated) throw preconditionFailed();
        await writeLines(tx, current.id, prepared);
      }
      await linkAttachments(tx, ctx.company.id, current.id, body.attachmentIds);
      const newLines = await tx.select().from(schema.documentLines).where(eq(schema.documentLines.documentId, current.id));
      await recordChange(tx, ctx.user, {
        companyId: ctx.company.id,
        action,
        entityType: 'document',
        entityId: updated.id,
        entityLabel: updated.number,
        version: updated.version,
        before: await snapshot(tx, current, storedLines),
        after: await snapshot(tx, updated, newLines),
      });
      return updated;
    });
    setEtag(ctx.reply, row.version);
    return toWire(ctx, row);
  },

  async removeDocument(ctx) {
    const current = await findDocument(ctx, ctx.db, ctx.params.id);
    checkIfMatch(ctx.req, current.version);
    if (isFinalized(current.status) || current.status === 'cancelled') {
      throw conflict('DOCUMENT_NOT_DRAFT', `${current.number} is ${current.status}; only drafts can be deleted, so cancel it instead`);
    }
    const [child] = await ctx.db.select({ number: D.number }).from(D).where(eq(D.sourceDocumentId, current.id)).limit(1);
    if (child) throw conflict('DOCUMENT_IN_USE', `${child.number} was created from this draft`);
    // A draft's e-invoice record is only a pending one (a check run, or an attempt that failed):
    // an IRN is issued on a finalised invoice. One with an IRN is never thrown away.
    const [einv] = await ctx.db.select({ irn: schema.eInvoices.irn }).from(schema.eInvoices).where(eq(schema.eInvoices.documentId, current.id));
    if (einv?.irn) throw conflict('DOCUMENT_IN_USE', `${current.number} has an IRN; cancel the e-invoice instead`);
    await ctx.db.transaction(async (tx) => {
      await tx.delete(schema.eInvoices).where(eq(schema.eInvoices.documentId, current.id));
      await linkAttachments(tx, ctx.company.id, current.id, []);
      await tx.delete(schema.shareLinks).where(eq(schema.shareLinks.documentId, current.id));
      await tx.delete(schema.reminderDocuments).where(eq(schema.reminderDocuments.documentId, current.id));
      await tx.update(schema.messageDeliveries).set({ documentId: null }).where(eq(schema.messageDeliveries.documentId, current.id));
      const before = await auditSnapshot(tx, current, await tx.select().from(schema.documentLines).where(eq(schema.documentLines.documentId, current.id)));
      await deleteLines(tx, current.id);
      const deleted = await tx.delete(D).where(and(eq(D.id, current.id), eq(D.version, current.version))).returning({ id: D.id });
      if (!deleted.length) throw preconditionFailed();
      await recordChange(tx, ctx.user, { companyId: ctx.company.id, action: 'deleted', entityType: 'document', entityId: current.id, entityLabel: current.number, version: current.version + 1, deleted: true, before });
    });
    return undefined;
  },

  async finalizeDocument(ctx) {
    const current = await findDocument(ctx, ctx.db, ctx.params.id);
    const row = await finalizeDraft(ctx, current.id, FINAL_STATUS[current.kind], { overrideCreditLimit: ctx.body?.overrideCreditLimit });
    track(ctx, 'document_finalized', { kind: row.kind });
    setEtag(ctx.reply, row.version);
    return { document: await toWire(ctx, row) };
  },

  async setDocumentStatus(ctx) {
    const target = ctx.body.status;
    if (DERIVED.includes(target)) {
      throw invalid('status', `The “${statusName(target)}” status is set automatically from payments and the due date. Record a payment instead.`, 'STATUS_DERIVED');
    }
    const current = await findDocument(ctx, ctx.db, ctx.params.id);
    const from = statusBefore(current, target, ctx.now);
    // Before the transition: a fully credited invoice reads as paid, which would hide the reason.
    if (target === 'cancelled') await assertNoLiveReturns(ctx.db, current);
    if (!(target === 'cancelled' ? canCancel(current.kind, from) : canTransition(current.kind, from, target))) throw conflict('INVALID_TRANSITION', `A ${kindName(current.kind)} that is ${statusName(from)} can’t be changed to ${statusName(target)}`);

    const row = !isFinalized(current.status) && isFinalized(target) && target !== 'cancelled' ? await finalizeDraft(ctx, current.id, target, { overrideCreditLimit: ctx.body.overrideCreditLimit }) : await changeStatus(ctx, current.id, target, ctx.body.reason);
    setEtag(ctx.reply, row.version);
    return toWire(ctx, row);
  },

  async convertDocument(ctx) {
    const src = await findDocument(ctx, ctx.db, ctx.params.id);
    const target = ctx.body.targetKind;
    assertKindAllowed(ctx.company, target);
    const status = effectiveStatus(src, today(ctx.now));
    if (!CONVERSIONS[src.kind].includes(target)) throw conflict('INVALID_CONVERSION', `A ${src.kind} cannot be converted to a ${target}`);
    if (src.kind === 'salesReturn') return creditNoteFromReturn(ctx, src, status);
    // An invoice issued before the business registered for GST is only cancelled: nothing is made from it.
    if (await chargedBeforeGst(ctx.db, src)) {
      throw conflict('ISSUED_BEFORE_GST', `${src.number.trim()} was issued before the business registered for GST: cancel it and raise a new invoice`);
    }
    // Nothing from a draft or a cancelled document, and an order or quote is carried forward once.
    const made = await madeFromAny(ctx.db, ctx.company.id, [src.id]);
    const block = conversionBlock({ id: src.id, status }, target, made);
    if (block === 'cancelled') throw conflict('INVALID_CONVERSION', `${src.number} is ${status}`);
    if (block === 'draft') {
      throw conflict('INVALID_CONVERSION', NOTE_SOURCE[target] ? 'A return or note is raised against a finalised document' : 'A draft is finalised before anything is made from it');
    }
    if (block === 'converted') {
      const onward = made.find((d) => !NOTE_SOURCE[d.kind] && d.status !== 'cancelled' && d.status !== 'rejected');
      throw conflict('ALREADY_CONVERTED', `${src.number} has already been carried forward${onward?.number ? ` to ${onward.number}` : ''}; cancel that first to convert it again`);
    }
    const others = await mergedInto(ctx, src, target, ctx.body.alsoFrom ?? []);
    // The lines of each, this one's first and the others' after in the order they were raised.
    const sources = [src, ...others];
    const lineRows = await ctx.db.select().from(schema.documentLines).where(inArray(schema.documentLines.documentId, sources.map((d) => d.id)));
    const stored = sources.flatMap((d) => linesFromRows(lineRows.filter((l) => l.documentId === d.id)));
    const numbers = sources.map((d) => d.number).join(', ');
    let lines = stored;
    if (ctx.body.lineIds?.length) {
      const unknown = ctx.body.lineIds.filter((id) => !stored.some((l) => l.id === id));
      if (unknown.length) throw unprocessable(unknown.map((id) => ({ field: 'lineIds', message: `One of the chosen items is not on ${numbers}. Reload the document and choose again.`, severity: 'blocking' as const })));
      lines = stored.filter((l) => ctx.body.lineIds!.includes(l.id!));
    }
    // A new document takes the supplier's TDS section, not the one its source was finalised with.
    // Dated today, at today's rate: the source's rate was for its own day. A return or note reverses
    // its source, so it keeps the source's rate.
    const reverses = ['salesReturn', 'purchaseReturn', 'creditNote', 'debitNote', 'supplierCreditNote', 'supplierDebitNote'].includes(target);
    // A sales return made now records goods only; its credit note is made from it later.
    const f: DocFields = {
      ...fieldsFromRow(src),
      kind: target,
      date: today(ctx.now),
      dueDate: null,
      validUntil: null,
      sourceDocumentId: src.id,
      // The supplier's date belongs to its own bill or note: the one made from it is dated by its own.
      supplierDocDate: null,
      tdsSection: undefined,
      stockOnly: target === 'salesReturn',
      returnReason: null,
      returnDocumentId: null,
      ...(!reverses && { exchangeRate: null }),
      ...onlyOnItsKind(target),
    };
    // The new draft keeps the source's tax rates: a return must reverse exactly what was charged.
    // A credit or debit note is for a difference in rate: each line starts at 0, rate and discount, for the person to fill.
    const note = ['creditNote', 'debitNote', 'supplierCreditNote', 'supplierDebitNote'].includes(target);
    // A note works on the invoice's own quantities, never a lump sum: it starts at what was billed, a credit
    // note to go down from there and a debit note up (prepareDocument holds them to it).
    // A credit note against a debit note reverses what it added: each line starts at the debit note's own rate (its
    // rate difference, or its new supply's rate) and quantity, to be lowered to what is reversed.
    const reversesDebit = target === 'creditNote' && src.kind === 'debitNote';
    const copied = lines.map((l) => ({ ...l, id: undefined, ...(note && !reversesDebit && { unitPriceMinor: 0, discountValue: 0 }) }));
    const row = await insertDocument(ctx, f, copied, requestedStatus(target, 'draft') as DocStatus, {
      snapshotRates: false,
      action: `converted from ${numbers}`,
      mergedSourceIds: others.map((d) => d.id),
    });
    track(ctx, 'document_converted', { fromKind: src.kind, toKind: target, ...(others.length && { merged: sources.length }) });
    setEtag(ctx.reply, row.version);
    return toWire(ctx, row);
  },

  async duplicateDocument(ctx) {
    const src = await findDocument(ctx, ctx.db, ctx.params.id);
    const stored = linesFromRows(await ctx.db.select().from(schema.documentLines).where(eq(schema.documentLines.documentId, src.id)));
    // A copy is a new document: a sales return is stock-only now, and a copied credit note is no longer from its return.
    const f: DocFields = { ...fieldsFromRow(src), date: today(ctx.now), dueDate: null, validUntil: null, sourceDocumentId: null, supplierDocDate: null, tdsSection: src.tdsSection ?? undefined, exchangeRate: null, stockOnly: src.kind === 'salesReturn', returnDocumentId: null };
    const row = await insertDocument(ctx, f, stored.map((l) => ({ ...l, id: undefined, taxRate: undefined })), requestedStatus(src.kind, 'draft') as DocStatus, {
      action: `duplicated from ${src.number}`,
    });
    setEtag(ctx.reply, row.version);
    return toWire(ctx, row);
  },

  async getDocumentPdf(ctx) {
    const row = await findDocument(ctx, ctx.db, ctx.params.id);
    const pdf = await renderDocumentPdf(ctx.db, ctx.deps, ctx.company, row, { now: ctx.now, locale: ctx.query.locale, copy: ctx.query.copy });
    return new RawBody(pdf, 'application/pdf', pdfFilename(row.number));
  },

  async createShareLink(ctx) {
    const row = await findDocument(ctx, ctx.db, ctx.params.id);
    const link = await ctx.db.transaction((tx) => createShareLinkFor(tx, ctx.deps, ctx.user, row, ctx.now));
    const pdf = await storePdfLinkFor(ctx.db, ctx.deps, ctx.company, row, ctx.now);
    return { url: link.url, expiresAt: link.expiresAt.toISOString(), pdfUrl: pdf.url, pdfExpiresAt: pdf.expiresAt.toISOString() };
  },

  async sendDocument(ctx) {
    const body = ctx.body;
    let row = await findDocument(ctx, ctx.db, ctx.params.id);
    const [party] = await ctx.db.select().from(P).where(eq(P.id, row.partyId));
    const recipients = body.to?.length ? body.to : [body.channel === 'email' ? party.email : party.phone].filter((x): x is string => !!x);
    if (!recipients.length) throw invalid('to', `${party.name} has no ${body.channel === 'email' ? 'email address' : 'phone number'}. Add one to their profile, or enter one to send to.`);

    // Sending a draft quote issues it (it takes its number); an invoice keeps its status.
    if (canTransition(row.kind, effectiveStatus(row, today(ctx.now)), 'sent')) {
      row = isFinalized(row.status) ? await changeStatus(ctx, row.id, 'sent') : await finalizeDraft(ctx, row.id, 'sent');
    }
    // A payment link only makes sense for an invoice that still has money owing, and only where it leads to a page to pay on.
    const payable = ctx.deps.providers.payments.hostsPaymentPage && row.kind === 'invoice' && !['draft', 'cancelled', 'paid'].includes(effectiveStatus(row, today(ctx.now)));

    const { messageId, queued, text, html, inline, pdfUrl } = await ctx.db.transaction(async (tx) => {
      // One send of a document at a time: a second (a double tap, another device) waits here,
      // then finds the first one's messages below and doesn't send them again.
      await tx.select({ id: D.id }).from(D).where(eq(D.id, row.id)).for('update');
      const share = await createShareLinkFor(tx, ctx.deps, ctx.user, row, ctx.now);
      const pay = body.includePaymentLink && payable ? await paymentLinkFor(tx, ctx.deps, ctx.company, ctx.user, row, ctx.now) : null;
      let pdfUrl: string | undefined;
      if (body.attachPdf ?? true) {
        pdfUrl = (await storePdfLinkFor(tx, ctx.deps, ctx.company, row, ctx.now)).url;
      }
      const total = formatMoney(money(row.grandTotalMinor, row.currency.trim()));
      const message = body.message ?? `Dear ${party.name}, please find ${row.number} for ${total} from ${ctx.company.name}.`;
      const text = [message, `View: ${share.url}`, pay ? `Pay: ${pay.url}` : ''].filter(Boolean).join('\n');
      // The same email with the business's own logo and name on top and a summary of the document;
      // the text above stays for clients without HTML.
      const currency = row.currency.trim();
      const due = row.grandTotalMinor - row.amountPaidMinor;
      const partPaid = (row.kind === 'invoice' || row.kind === 'purchaseBill') && row.amountPaidMinor > 0 && due > 0;
      const c = ctx.company;
      // The logo rides inside the email (a link would need public storage, and mail apps block remote
      // images); none on file, or one too big to carry, and only the name shows.
      const logo = body.channel === 'email' ? await companyLogoFile(tx, ctx.deps, c, LOGO_EMAIL_MAX_BYTES) : undefined;
      const inline = logo ? [{ cid: BUSINESS_LOGO_CID, name: `logo.${logo.mime === 'image/png' ? 'png' : 'jpg'}`, contentType: logo.mime, base64: logo.base64 }] : undefined;
      const html =
        body.channel === 'email'
          ? renderDocumentEmailHtml({
              businessName: c.name,
              // Lives as long as the share link, so the email still shows it when the customer comes back to it.
              logoCid: logo ? BUSINESS_LOGO_CID : undefined,
              businessDetails: [
                [c.addressLine1, c.addressLine2, c.addressCity, [c.addressState, c.addressPostalCode].filter(Boolean).join(' ')].filter(Boolean).join(', '),
                [c.phone, c.email].filter(Boolean).join(' · '),
                c.taxIdentifier ? `${c.taxIdentifierLabel ?? 'Tax ID'}: ${c.taxIdentifier}` : '',
              ].filter(Boolean),
              title: EMAIL_TITLES[row.kind],
              number: row.number,
              amount: { label: partPaid ? 'Amount due' : 'Total', value: formatMoney(money(partPaid ? due : row.grandTotalMinor, currency)) },
              facts: [
                { label: 'Date', value: formatDate(row.date) },
                ...(row.dueDate ? [{ label: 'Due date', value: formatDate(row.dueDate) }] : []),
                ...(row.validUntil ? [{ label: 'Valid until', value: formatDate(row.validUntil) }] : []),
                ...(partPaid ? [{ label: 'Total', value: formatMoney(money(row.grandTotalMinor, currency)) }, { label: 'Paid', value: formatMoney(money(row.amountPaidMinor, currency)) }] : []),
              ],
              message,
              // Paying is what an invoice with a payment link asks for, so that button leads.
              links: [
                ...(pay ? [{ label: 'Pay now', url: pay.url }] : []),
                { label: `View ${EMAIL_TITLES[row.kind].toLowerCase()}`, url: share.url },
                ...(pdfUrl ? [{ label: 'Download PDF', url: pdfUrl }] : []),
              ],
            })
          : undefined;

      // What a retry under a new key would repeat: this document, just sent to this person.
      const MD = schema.messageDeliveries;
      const recent = await tx
        .select({ id: MD.id, recipient: MD.recipient })
        .from(MD)
        .where(and(eq(MD.documentId, row.id), eq(MD.channel, body.channel), inArray(MD.status, ['queued', 'sent', 'delivered', 'read']), gte(MD.createdAt, new Date(ctx.now.getTime() - RESEND_WINDOW_MS))));
      let first: string | undefined;
      const queued: { id: string; to: string }[] = [];
      for (const to of [...recipients, ...(body.channel === 'email' ? (body.cc ?? []) : [])]) {
        const already = recent.find((r) => r.recipient === to.slice(0, 254));
        if (already) {
          first ??= already.id;
          continue;
        }
        const id = newId('msg');
        first ??= id;
        queued.push({ id, to });
        await tx.insert(MD).values({
          id,
          companyId: row.companyId,
          channel: body.channel,
          purpose: 'documentSend',
          recipient: to.slice(0, 254),
          partyId: row.partyId,
          documentId: row.id,
          message: text,
          includePaymentLink: !!pay,
          provider: body.channel,
          status: 'queued',
          sentBy: ctx.user.id,
          createdAt: ctx.now,
        });
      }
      return { messageId: first!, queued, text, html, inline, pdfUrl };
    });

    // After the commit: the links they carry exist by now, and a message can't be unsent by a rollback.
    const failures: string[] = [];
    for (const { id, to } of queued) {
      try {
        const sent =
            body.channel === 'email'
              ? await ctx.deps.providers.email.send({ to, subject: `${row.number} from ${ctx.company.name}`, text: pdfUrl ? `${text}\nPDF: ${pdfUrl}` : text, html, inline })
              : body.channel === 'whatsapp'
                ? await ctx.deps.providers.whatsapp.send({ to, text, documentUrl: pdfUrl, filename: pdfFilename(row.number) })
                : await ctx.deps.providers.sms.send(to, text);
        await ctx.db.update(schema.messageDeliveries).set({ status: 'sent', providerMessageId: sent.providerMessageId }).where(eq(schema.messageDeliveries.id, id));
      } catch (err) {
        await ctx.db.update(schema.messageDeliveries).set({ status: 'failed', error: (err as Error).message }).where(eq(schema.messageDeliveries.id, id));
        failures.push((err as Error).message);
      }
    }
    // Nobody got it: say so, rather than "sent" for a message the provider refused
    // (Resend's test sender, for one, only delivers to its own account's address).
    if (queued.length && failures.length === queued.length) {
      throw upstream('SEND_FAILED', `The ${body.channel === 'email' ? 'email' : body.channel === 'whatsapp' ? 'WhatsApp message' : 'SMS'} couldn’t be sent: ${failures[0]}`);
    }
    if (queued.length) {
      await notify(ctx.db, ctx.deps, {
        companyId: row.companyId,
        kind: 'invoiceSent',
        title: `${row.number} sent`,
        body: `${row.number} was sent to ${party.name} by ${body.channel}.`,
        entityType: 'document',
        entityId: row.id,
      });
      track(ctx, 'document_sent', { kind: row.kind, channel: body.channel });
    }
    return { messageId, status: 'queued' as const };
  },

  async createPaymentLink(ctx) {
    const row = await findDocument(ctx, ctx.db, ctx.params.id);
    const amount = ctx.body?.amount;
    if (amount && amount.currency !== row.currency.trim()) throw invalid('amount.currency', `Must be in the document's currency (${row.currency.trim()})`);
    const link = await ctx.db.transaction((tx) => paymentLinkFor(tx, ctx.deps, ctx.company, ctx.user, row, ctx.now, amount?.minor));
    return { url: link.url, upiUri: link.upiUri ?? undefined, expiresAt: link.expiresAt?.toISOString() };
  },
});

/** `document_created`, with whether it is the business's first of its kind (the activation moment). */
async function trackCreated(ctx: Ctx<'createDocument'>, row: typeof D.$inferSelect) {
  try {
    const firstTwo = await ctx.db.select({ id: D.id }).from(D).where(and(eq(D.companyId, row.companyId), eq(D.kind, row.kind))).limit(2);
    const layout = (row.printLayout as string | null) ?? (ctx.company.invoiceTemplate as { layout?: string } | null)?.layout ?? 'standard';
    track(ctx, 'document_created', { kind: row.kind, isFirst: firstTwo.length === 1, hasTds: row.tdsAmountMinor > 0, template: layout });
  } catch {
    // Analytics never fails a save.
  }
}
