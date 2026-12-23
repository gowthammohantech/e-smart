import { and, eq, gt, inArray, ne } from 'drizzle-orm';
import { NOTE_SOURCE } from '@esmart/core/domain/documentStates';
import { i18nInstance as i18n } from '@esmart/i18n';
import type { LanguageCode } from '@esmart/i18n/config';
import { buildDocumentHtml } from '@esmart/core/render/documentHtml';
import { resolveTemplate, type InvoiceLayout, type InvoiceTemplate } from '@esmart/core/render/invoiceTemplate';
import type { Branch, DocumentKind, EwayBill } from '@esmart/core/types';
import { schema } from '@esmart/db';
import type { AuthUser, CompanyRow, Deps } from '../../context';
import { conflict, invalid } from '../../http/errors';
import { recordChange, type DbOrTx } from '../../lib/audit';
import { randomToken, sha256 } from '../../lib/crypto';
import { newId } from '../../lib/ids';
import { requiredAddressFrom } from '../../lib/wire';
import { companyLogoDataUri, companySignatureDataUri } from '../companies/logo';
import { companyCore, partyCore, type DocRow } from './engine';
import { effectiveStatus, today } from './lifecycle';
import { documentsToWire, toCoreDocument } from './wire';
import { loadCustomFields } from '../settings/customFields';

export const SHARE_LINK_DAYS = 30;
const PAYMENT_LINK_DAYS = 30;

type Copy = 'original' | 'duplicate' | 'triplicate' | 'all';

/** `INV/26-27/0004` → `INV-26-27-0004.pdf`. */
export const pdfFilename = (number: string) => `${number.replace(/[^A-Za-z0-9._-]+/g, '-')}.pdf`;

/**
 * The document as the app prints it: the same `buildDocumentHtml` template
 * from `@esmart/core`, rendered to PDF by the configured provider.
 */
export async function renderDocumentPdf(
  db: DbOrTx,
  deps: Deps,
  company: CompanyRow,
  row: DocRow,
  opts: { now: Date; locale?: LanguageCode; copy?: Copy },
): Promise<Buffer> {
  // The ready-made layouts number a long invoice's sheets; three copies in one file are three documents, so not those.
  const layout = resolveTemplate(company.invoiceTemplate as InvoiceTemplate | null, row.printLayout as InvoiceLayout | null).layout;
  return deps.providers.pdf.render(await renderDocumentHtml(db, deps, company, row, opts), { pageNumbers: layout !== 'standard' && opts.copy !== 'all' });
}

/** Returns and notes print the invoice or bill they're against. */
const AGAINST_SOURCE = Object.keys(NOTE_SOURCE);

/** The printable page itself: what the PDF is made from, and what a share link shows. */
export async function renderDocumentHtml(
  db: DbOrTx,
  deps: Deps,
  company: CompanyRow,
  row: DocRow,
  opts: { now: Date; locale?: LanguageCode; copy?: Copy },
): Promise<string> {
  const [doc] = await documentsToWire(db, [row], opts.now, company.baseCurrency.trim());
  const [party] = await db.select().from(schema.parties).where(eq(schema.parties.id, row.partyId));
  const [branch] = await db.select().from(schema.branches).where(eq(schema.branches.id, row.branchId));
  const sourceIds = row.sourceDocumentId ? [row.sourceDocumentId, ...(row.mergedSourceIds ?? [])] : [];
  const sources = sourceIds.length
    ? await db.select({ id: schema.documents.id, number: schema.documents.number, date: schema.documents.date, kind: schema.documents.kind }).from(schema.documents).where(inArray(schema.documents.id, sourceIds))
    : [];
  // Made from several orders or challans: the header names them all, dated from the first.
  const ordered = sourceIds.map((id) => sources.find((s) => s.id === id)).filter((s) => !!s);
  const source = ordered[0] && { ...ordered[0], number: ordered.map((s) => s.number).join(', ') };
  // Its own bill; an invoice made from challans prints theirs (each number, the rest from one alone).
  const own = row.currentEwayBillId ? await db.select().from(schema.ewayBills).where(and(eq(schema.ewayBills.id, row.currentEwayBillId), eq(schema.ewayBills.documentId, row.id))) : [];
  const challanIds = row.kind === 'invoice' && !own.length ? ordered.filter((s) => s.kind === 'delivery').map((s) => s.id) : [];
  const challanBills = challanIds.length
    ? (await db.select().from(schema.ewayBills).where(and(inArray(schema.ewayBills.documentId, challanIds), ne(schema.ewayBills.status, 'cancelled')))).sort((a, b) => challanIds.indexOf(a.documentId) - challanIds.indexOf(b.documentId))
    : [];
  const eway = own.length ? own : challanBills.length > 1 ? [{ ...challanBills[0], ewayBillNumber: challanBills.map((b) => b.ewayBillNumber.trim()).join(', '), vehicleNumber: null, transporterName: null }] : challanBills;
  const language: LanguageCode = opts.locale ?? 'en';
  const coreBranch: Branch | undefined = branch
    ? { id: branch.id, companyId: branch.companyId, name: branch.name, code: branch.code, address: requiredAddressFrom(branch, 'address'), isPrimary: branch.isPrimary, phone: branch.phone ?? undefined, gstin: branch.gstin ?? undefined }
    : undefined;
  const e = eway[0];
  const ewayBill = e
    ? ({ ewayBillNumber: e.ewayBillNumber.trim(), validUpto: e.validUpto.toISOString(), transportMode: e.transportMode, vehicleNumber: e.vehicleNumber ?? undefined, transporterName: e.transporterName ?? undefined } as EwayBill)
    : undefined;
  const against = AGAINST_SOURCE.includes(row.kind);
  return buildDocumentHtml({
    document: toCoreDocument(doc),
    company: companyCore(company),
    party: party ? partyCore(party) : undefined,
    branch: coreBranch,
    ewayBill,
    source: against && source ? { number: source.number, date: source.date } : undefined,
    // The order, challan or quote it was made from: the ready-made layouts print it in their header.
    origin: !against && source ? { number: source.number, date: source.date, kind: source.kind as DocumentKind } : undefined,
    logoSrc: await companyLogoDataUri(db, deps, company),
    signatureSrc: await companySignatureDataUri(db, deps, company),
    customFields: await loadCustomFields(db, company.id),
    layout: row.printLayout as InvoiceLayout | null,
    copy: opts.copy ?? 'original',
    t: i18n.getFixedT(language),
    language,
  });
}

/** Renders the PDF into object storage and returns a signed download link to that blob. */
export async function storePdfLinkFor(db: DbOrTx, deps: Deps, company: CompanyRow, row: DocRow, now: Date, ttlSeconds = 7 * 86_400) {
  const key = `companies/${row.companyId}/documents/${row.id}/${pdfFilename(row.number)}`;
  await deps.providers.storage.put(key, await renderDocumentPdf(db, deps, company, row, { now }), 'application/pdf');
  return deps.providers.storage.downloadUrl(key, { ttlSeconds, filename: pdfFilename(row.number) });
}

/** A public, expiring link to the document. Only a hash of the token is stored. */
export async function createShareLinkFor(db: DbOrTx, deps: Deps, actor: AuthUser, row: DocRow, now: Date) {
  const token = randomToken(24);
  const expiresAt = new Date(now.getTime() + SHARE_LINK_DAYS * 86_400_000);
  const id = newId('shl');
  await db.insert(schema.shareLinks).values({ id, companyId: row.companyId, documentId: row.id, tokenHash: sha256(token), expiresAt, createdBy: actor.id });
  await recordChange(db, actor, { companyId: row.companyId, action: 'created', entityType: 'share_link', entityId: id, entityLabel: row.number, version: 1 });
  return { url: `${deps.config.PUBLIC_BASE_URL.replace(/\/+$/, '')}/share/${token}`, expiresAt };
}

/**
 * A gateway payment link for what is still owed on an invoice (or part of
 * it). An active link for the same amount is reused rather than minting
 * another one the customer might also pay.
 */
export async function paymentLinkFor(
  db: DbOrTx,
  deps: Deps,
  company: CompanyRow,
  actor: AuthUser,
  row: DocRow,
  now: Date,
  amountMinor?: number,
): Promise<typeof schema.paymentLinks.$inferSelect> {
  // No page a customer could pay on (the simulator): a link would lead nowhere.
  if (!deps.providers.payments.hostsPaymentPage) throw conflict('ONLINE_PAYMENTS_UNAVAILABLE', 'Online payments are not available yet; record the payment when it arrives');
  const status = effectiveStatus(row, today(now));
  if (row.kind !== 'invoice' || ['draft', 'cancelled', 'paid'].includes(status)) {
    throw conflict('DOCUMENT_NOT_PAYABLE', 'Payment links are for issued invoices with an amount outstanding');
  }
  const outstanding = row.grandTotalMinor - row.amountPaidMinor;
  const amount = amountMinor ?? outstanding;
  if (!(amount > 0)) throw invalid('amount.minor', 'Must be more than zero');
  if (amount > outstanding) throw invalid('amount.minor', `Cannot exceed the outstanding ${row.currency.trim()} ${(outstanding / 100).toFixed(2)}`, 'AMOUNT_EXCEEDS_OUTSTANDING');

  const L = schema.paymentLinks;
  const [reuse] = await db
    .select()
    .from(L)
    .where(and(eq(L.documentId, row.id), eq(L.status, 'active'), eq(L.amountMinor, amount), gt(L.expiresAt, now)))
    .limit(1);
  if (reuse) return reuse;

  const [party] = await db.select().from(schema.parties).where(eq(schema.parties.id, row.partyId));
  const currency = row.currency.trim();
  const link = await deps.providers.payments.createPaymentLink({
    amountMinor: amount,
    currency,
    description: `${company.name}: ${row.number}`,
    referenceId: row.number,
    customer: party ? { name: party.name, email: party.email ?? undefined, phone: party.phone ?? undefined } : undefined,
    expiresAt: new Date(now.getTime() + PAYMENT_LINK_DAYS * 86_400_000),
    notes: { companyId: row.companyId, documentId: row.id },
    payeeName: company.name,
  });
  const [created] = await db
    .insert(L)
    .values({
      id: newId('pln'),
      companyId: row.companyId,
      documentId: row.id,
      provider: deps.providers.payments.name === 'simulator' ? 'simulator' : 'razorpay',
      providerLinkId: link.id,
      url: link.url,
      upiUri: link.upiUri ?? null,
      amountMinor: amount,
      currency,
      expiresAt: link.expiresAt ?? null,
      createdBy: actor.id,
    })
    .returning();
  await recordChange(db, actor, { companyId: row.companyId, action: 'created', entityType: 'payment_link', entityId: created.id, entityLabel: row.number, version: 1 });
  return created;
}
