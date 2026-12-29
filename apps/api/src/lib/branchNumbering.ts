import { and, eq, ne, sql } from 'drizzle-orm';
import {
  NUMBERING_MESSAGES,
  buildNumber,
  checkPattern,
  isBranchNumberingKind,
  nextSequence,
  numberScope,
  numberingYear,
  sequenceState,
  voucherTypeChoice,
  yearLabel,
} from '@esmart/core/domain/branchNumbering';
import { hasModule } from '@esmart/core/domain/plan';
import type { SeriesKind } from '@esmart/core/domain/numbering';
import { schema } from '@esmart/db';
import type { CompanyRow } from '../context';
import { conflict, unprocessable } from '../http/errors';
import type { DbOrTx } from './audit';
import { kindName } from './names';

const R = schema.numberingRows;
const NB = schema.numberingBranches;
const VT = schema.voucherTypes;

/**
 * Whether a document of `kind` numbers the branch-wise way: the company turned it on, its plan has
 * branches (Pro and Business), and the kind is a sales or purchase document. Otherwise the
 * company-wide numbering_series numbers it, as before.
 */
export function usesBranchNumbering(company: Pick<CompanyRow, 'branchNumbering' | 'plan'>, kind: string): kind is SeriesKind {
  return company.branchNumbering && hasModule(company.plan, 'branches') && isBranchNumberingKind(kind);
}

export type BranchNumber = { number: string; voucherTypeId: string; rowId: string; scope: string };

const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * The rows a branch numbers `kind` from in the year `date` falls in, one per voucher type, active
 * rows of active voucher types only: its own, and those shared with it.
 */
export async function branchSeries(tx: DbOrTx, companyId: string, branchId: string, kind: SeriesKind, yearStart: string) {
  return tx
    .select({ voucherTypeId: NB.voucherTypeId, rowId: NB.rowId, shared: NB.shared, isDefault: R.isDefault, voucherType: VT.name })
    .from(NB)
    .innerJoin(R, eq(R.id, NB.rowId))
    .innerJoin(VT, eq(VT.id, NB.voucherTypeId))
    .where(and(eq(NB.companyId, companyId), eq(NB.branchId, branchId), eq(NB.yearStart, yearStart), eq(NB.kind, kind), eq(R.active, true), eq(VT.active, true)));
}

/**
 * Gives a document its number from the branch's row, inside the caller's transaction (NUM-05): the
 * document date picks the year, the voucher type (the one on the document, else the only or default
 * one) picks the row, which is locked while the number is drawn, so two saves never share one and a
 * failed save uses none. Blocks when no row is set up, the pattern breaks the GST rule, or the digits
 * have run out; never adds a digit by itself.
 */
export async function assignBranchNumber(
  tx: DbOrTx,
  company: CompanyRow,
  opts: { kind: SeriesKind; branchId: string; date: string; voucherTypeId?: string | null; documentId?: string },
): Promise<BranchNumber> {
  const yearStart = numberingYear(opts.date, company.fiscalYearStartMonth);
  const series = await branchSeries(tx, company.id, opts.branchId, opts.kind, yearStart);
  let voucherTypeId = opts.voucherTypeId ?? null;
  if (!voucherTypeId) {
    const choice = voucherTypeChoice(series);
    if (choice.mode === 'pick') {
      throw unprocessable([{ field: 'voucherTypeId', message: 'Pick a voucher type', severity: 'blocking' }], 'VOUCHER_TYPE_REQUIRED');
    }
    voucherTypeId = choice.voucherTypeId;
  }
  const claim = series.find((s) => s.voucherTypeId === voucherTypeId);
  if (!claim) {
    const [branch] = await tx.select({ name: schema.branches.name }).from(schema.branches).where(eq(schema.branches.id, opts.branchId));
    throw conflict('NUMBERING_SERIES_MISSING', NUMBERING_MESSAGES.noSeries(branch?.name ?? 'this branch', capitalised(kindName(opts.kind)), yearLabel(yearStart)));
  }

  const [row] = await tx.select().from(R).where(eq(R.id, claim.rowId)).for('update');
  const issues = checkPattern(row);
  if (issues.length) throw unprocessable(issues.map((i) => ({ field: i.field, message: i.message, severity: 'blocking' as const })), issues[0].code);
  if (sequenceState(row, row) === 'full') throw conflict('NUMBERING_FULL', NUMBERING_MESSAGES.full);

  const sequence = nextSequence(row);
  const number = buildNumber(row, sequence);
  let gstin = row.gstin;
  if (!gstin) {
    const [branch] = await tx.select({ gstin: schema.branches.gstin }).from(schema.branches).where(eq(schema.branches.id, row.branchId));
    gstin = branch?.gstin || company.taxIdentifier;
  }
  const scope = numberScope(gstin, yearStart);

  // Two rows can still meet on one number (EBS/ with 4 digits and EBS/1 with 3 both reach EBS/1001):
  // the number is never given twice, and the admin changes one prefix.
  const D = schema.documents;
  const sameNumber =
    opts.kind === 'selfInvoice'
      ? and(eq(D.companyId, company.id), eq(D.numberScope, scope), sql`lower(${D.selfInvoiceNumber}) = lower(${number})`)
      : and(eq(D.companyId, company.id), sql`${D.kind} = ${opts.kind}`, eq(D.numberScope, scope), sql`lower(${D.number}) = lower(${number})`);
  const [clash] = await tx
    .select({ id: D.id })
    .from(D)
    .where(opts.documentId ? and(sameNumber, ne(D.id, opts.documentId)) : sameNumber)
    .limit(1);
  if (clash) throw conflict('NUMBER_TAKEN', `${number} is already used by another ${kindName(opts.kind)}. Change the prefix of one of the numbering rows that give it.`);

  await tx
    .update(R)
    .set({ lastIssued: sequence, lastDate: row.lastDate && row.lastDate > opts.date ? row.lastDate : opts.date, version: row.version + 1, updatedAt: new Date() })
    .where(eq(R.id, row.id));
  return { number, voucherTypeId: claim.voucherTypeId, rowId: row.id, scope };
}
