import { and, eq, inArray } from 'drizzle-orm';
import { financialYearOf } from '@esmart/core/lib/date';
import { DEFAULT_PREFIXES, defaultSeries, formatNumber, type SeriesKind } from '@esmart/core/domain/numbering';
import type { VoucherKind } from '@esmart/core/types';
import { schema } from '@esmart/db';
import { conflict, unprocessable } from '../http/errors';
import { kindName } from './names';
import type { DbOrTx } from './audit';
import { newId } from './ids';

const S = schema.numberingSeries;

/** GST rule 46: a tax invoice or credit note number has at most 16 characters. */
export const MAX_TAX_INVOICE_NUMBER = 16;
const VOUCHER_KINDS: VoucherKind[] = ['journal', 'contra', 'gstJournal', 'tdsChallan', 'receipt', 'gstChallan'];
const isVoucherKind = (kind: SeriesKind): kind is VoucherKind => (VOUCHER_KINDS as string[]).includes(kind);

export const TAX_INVOICE_KINDS: SeriesKind[] = ['invoice', 'salesReturn', 'creditNote', 'debitNote'];

/** The start of the numbering period `date` falls in, or null when the series never resets. */
function periodStart(policy: 'never' | 'yearly' | 'monthly', date: string, fiscalYearStartMonth: number): string | null {
  if (policy === 'monthly') return `${date.slice(0, 7)}-01`;
  if (policy === 'yearly') return financialYearOf(date, fiscalYearStartMonth).start;
  return null;
}

/** Which of `numbers` a record of this kind already carries in the company. One query, however many are asked. */
async function takenOf(tx: DbOrTx, companyId: string, kind: SeriesKind, numbers: string[]): Promise<Set<string>> {
  const P = schema.payments;
  const E = schema.expenses;
  const V = schema.vouchers;
  const D = schema.documents;
  const one = numbers.length === 1;
  let rows: { n: string | null }[];
  if (kind === 'payment') rows = await tx.select({ n: P.number }).from(P).where(and(eq(P.companyId, companyId), one ? eq(P.number, numbers[0]) : inArray(P.number, numbers)));
  else if (kind === 'expense') rows = await tx.select({ n: E.number }).from(E).where(and(eq(E.companyId, companyId), one ? eq(E.number, numbers[0]) : inArray(E.number, numbers)));
  else if (kind === 'selfInvoice') rows = await tx.select({ n: D.selfInvoiceNumber }).from(D).where(and(eq(D.companyId, companyId), one ? eq(D.selfInvoiceNumber, numbers[0]) : inArray(D.selfInvoiceNumber, numbers)));
  else if (isVoucherKind(kind)) rows = await tx.select({ n: V.number }).from(V).where(and(eq(V.companyId, companyId), eq(V.kind, kind), one ? eq(V.number, numbers[0]) : inArray(V.number, numbers)));
  else rows = await tx.select({ n: D.number }).from(D).where(and(eq(D.companyId, companyId), eq(D.kind, kind), one ? eq(D.number, numbers[0]) : inArray(D.number, numbers)));
  return new Set(rows.map((r) => r.n).filter((n): n is string => n !== null));
}

/** How many numbers past the first are tried before a series is called exhausted. */
const MAX_SKIPPED = 10_001;

/**
 * The first sequence from `start` whose number no record carries, and that number. The first is asked about alone,
 * as it is free nearly always; past it, the following numbers are asked about many at once (64, then 128, … up to 512
 * per query), so a backdated record in a period that already holds hundreds of numbers costs a few queries, not
 * hundreds. The answer is the same as trying one number after another.
 */
async function firstFree(tx: DbOrTx, companyId: string, kind: SeriesKind, start: number, format: (sequence: number) => string): Promise<{ sequence: number; number: string }> {
  const first = format(start);
  if (!(await takenOf(tx, companyId, kind, [first])).size) return { sequence: start, number: first };
  let from = start + 1;
  let size = 64;
  while (from - start <= MAX_SKIPPED) {
    const count = Math.min(size, start + MAX_SKIPPED - from + 1);
    const candidates = Array.from({ length: count }, (_, i) => format(from + i));
    const held = await takenOf(tx, companyId, kind, candidates);
    const free = candidates.findIndex((n) => !held.has(n));
    if (free >= 0) return { sequence: from + free, number: candidates[free] };
    from += count;
    size = Math.min(size * 2, 512);
  }
  throw conflict('NUMBERING_EXHAUSTED', 'Could not find an unused number in this series');
}

/**
 * Takes the next number from a company's series for `kind`, inside the
 * caller's transaction. The series row is locked (`SELECT … FOR UPDATE`), so
 * two finalisations never draw the same number; if the transaction rolls
 * back, so does the draw.
 *
 * A yearly or monthly series restarts at 1 when `date` falls in a later
 * period than `last_reset_at`. A number that is already on a record (a
 * backdated document after a reset, or a series whose format drops the
 * year) is skipped, so a number is never issued twice.
 */
export async function assignNumber(
  tx: DbOrTx,
  opts: { companyId: string; kind: SeriesKind; branchId?: string | null; date: string },
): Promise<string> {
  let [series] = await tx.select().from(S).where(and(eq(S.companyId, opts.companyId), eq(S.kind, opts.kind))).for('update');
  // A kind added after the company was set up (credit and debit notes) starts its default series on first use.
  if (!series && DEFAULT_PREFIXES[opts.kind]) {
    const d = defaultSeries(opts.companyId, opts.kind, DEFAULT_PREFIXES[opts.kind]);
    await tx
      .insert(S)
      .values({ id: newId('ser'), companyId: opts.companyId, kind: opts.kind, prefix: d.prefix, nextNumber: d.nextNumber, padding: d.padding, includeFiscalYear: d.includeFiscalYear, includeBranchCode: d.includeBranchCode, resetPolicy: d.resetPolicy })
      .onConflictDoNothing();
    [series] = await tx.select().from(S).where(and(eq(S.companyId, opts.companyId), eq(S.kind, opts.kind))).for('update');
  }
  if (!series) throw conflict('NUMBERING_SERIES_MISSING', `There is no numbering series set up for ${kindName(opts.kind)}. Add one in Settings → Numbering.`);

  const [company] = await tx.select({ fy: schema.companies.fiscalYearStartMonth }).from(schema.companies).where(eq(schema.companies.id, opts.companyId));
  let branchCode: string | undefined;
  if (series.includeBranchCode && opts.branchId) {
    const [branch] = await tx.select({ code: schema.branches.code }).from(schema.branches).where(eq(schema.branches.id, opts.branchId));
    branchCode = branch?.code;
  }

  let next = series.nextNumber;
  let lastResetAt = series.lastResetAt;
  let past = false;
  const fyStart = company?.fy ?? 4;
  const period = periodStart(series.resetPolicy, opts.date, fyStart);
  if (period) {
    const lastPeriod = lastResetAt ? periodStart(series.resetPolicy, lastResetAt, fyStart) : null;
    if (!lastPeriod) lastResetAt = period;
    else if (period > lastPeriod) {
      next = 1;
      lastResetAt = period;
    } else if (period < lastPeriod) {
      // A document replayed into an earlier period takes that period's next free
      // number, and the current period's counter stays where it is.
      past = true;
      next = 1;
    }
  }

  const format = (sequence: number) =>
    formatNumber(
      {
        id: series.id,
        companyId: series.companyId,
        kind: series.kind,
        prefix: series.prefix,
        nextNumber: sequence,
        padding: series.padding,
        includeFiscalYear: series.includeFiscalYear,
        includeBranchCode: series.includeBranchCode,
        resetPolicy: series.resetPolicy,
      },
      { date: opts.date, branchCode, sequence, fiscalYearStartMonth: fyStart },
    );

  const found = await firstFree(tx, opts.companyId, opts.kind, next, format);
  next = found.sequence;
  const number = found.number;

  if (TAX_INVOICE_KINDS.includes(opts.kind) && number.length > MAX_TAX_INVOICE_NUMBER) {
    throw unprocessable([{ field: 'number', message: `${number} is longer than the ${MAX_TAX_INVOICE_NUMBER} characters a tax invoice number can have; shorten the series prefix`, severity: 'blocking' }], 'NUMBER_TOO_LONG');
  }
  if (past) return number;

  const version = series.version + 1;
  await tx
    .update(S)
    .set({ nextNumber: next + 1, lastResetAt, version, updatedAt: new Date() })
    .where(eq(S.id, series.id));
  // Clients pull the new version and next number; without it their next
  // settings save carries a stale version and is refused. Not an audit event:
  // drawing a number is part of the document's own change.
  await tx.insert(schema.changeLog).values({ companyId: series.companyId, entityType: 'numbering_series', entityId: series.id, op: 'upsert', version });
  return number;
}

/**
 * Whether two dates fall in the same numbering period of a company's series for `kind`: a number
 * drawn for one date stays right on the other (a yearly series prints the financial year).
 */
export async function sameNumberingPeriod(tx: DbOrTx, companyId: string, kind: SeriesKind, a: string, b: string): Promise<boolean> {
  const [series] = await tx.select({ resetPolicy: S.resetPolicy, includeFiscalYear: S.includeFiscalYear }).from(S).where(and(eq(S.companyId, companyId), eq(S.kind, kind)));
  const [company] = await tx.select({ fy: schema.companies.fiscalYearStartMonth }).from(schema.companies).where(eq(schema.companies.id, companyId));
  const fy = company?.fy ?? 4;
  if (financialYearOf(a, fy).start !== financialYearOf(b, fy).start && (series?.includeFiscalYear ?? true)) return false;
  const policy = series?.resetPolicy ?? 'yearly';
  return periodStart(policy, a, fy) === periodStart(policy, b, fy);
}
