import { eq, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Schema } from '@esmart/api-contract';
import { schema } from '@esmart/db';
import type { DbOrTx } from '../../lib/audit';
import { money } from '../../lib/wire';

const CA = schema.creditApplications;
const D = schema.documents;
const P = schema.parties;
/** The credit note an application draws on. */
export const NOTE = alias(D, 'note');

/**
 * A receipt entry settled by credit notes is its applications that share a receipt; an application made
 * outside one (before receipts were numbered, or from Advance Adjustments) is one on its own.
 */
export const RECEIPT_KEY = sql<string>`coalesce(${CA.receiptId}, ${CA.id})`;

/** Credit applications with the note, the document and the customer a receipt shows. */
export const creditReceiptRows = (db: DbOrTx) =>
  db
    .select({
      id: CA.id,
      receiptId: CA.receiptId,
      receiptNumber: CA.receiptNumber,
      date: CA.date,
      createdAt: CA.createdAt,
      amountMinor: CA.amountMinor,
      noteId: NOTE.id,
      noteNumber: NOTE.number,
      branchId: NOTE.branchId,
      partyId: P.id,
      partyName: P.name,
      documentId: D.id,
      documentNumber: D.number,
      documentKind: D.kind,
    })
    .from(CA)
    .innerJoin(NOTE, eq(NOTE.id, CA.noteId))
    .innerJoin(D, eq(D.id, CA.documentId))
    .innerJoin(P, eq(P.id, NOTE.partyId));

export type CreditReceiptRow = Awaited<ReturnType<typeof creditReceiptRows>>[number];

/** The rows as receipts, one per receipt (or per application on its own), in the order they first appear. */
export function groupCreditReceipts(rows: CreditReceiptRow[], base: string): Schema<'CreditNoteReceipt'>[] {
  const groups = new Map<string, CreditReceiptRow[]>();
  for (const r of rows) {
    const key = r.receiptId ?? r.id;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups.entries()].map(([key, list]) => {
    const apps = [...list].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
    const first = apps[0];
    return {
      id: key,
      ...(first.receiptId && { receiptId: first.receiptId }),
      number: first.receiptNumber ?? first.noteNumber,
      date: apps.reduce((d, a) => (a.date > d ? a.date : d), first.date),
      amount: money(apps.reduce((s, a) => s + a.amountMinor, 0), base),
      partyId: first.partyId,
      partyName: first.partyName,
      branchId: first.branchId,
      createdAt: first.createdAt.toISOString(),
      applications: apps.map((a) => ({
        id: a.id,
        noteId: a.noteId,
        noteNumber: a.noteNumber,
        documentId: a.documentId,
        documentNumber: a.documentNumber,
        documentKind: a.documentKind as Schema<'DocumentKind'>,
        amount: money(a.amountMinor, base),
        date: a.date,
        ...(a.receiptId && { receiptId: a.receiptId, receiptNumber: a.receiptNumber ?? undefined }),
      })),
    };
  });
}
