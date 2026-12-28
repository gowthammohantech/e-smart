import { financialYearOf } from '../lib/date';
import type { SeriesKind } from './numbering';

/**
 * Branch-wise document numbering (Smart Pro and Smart Business, once a company turns it on): each
 * branch numbers every sales and purchase document from its own rows, one per financial year +
 * document kind + voucher type. A number is Prefix + running number padded to No. of Digits + Suffix,
 * kept within GST's 16 characters (Rule 46) and never repeated under one GSTIN, year and kind.
 *
 * These are the rules both the server and the app apply; the server is the one that gives numbers.
 */

/** The documents that number this way. Payments, expenses and vouchers keep the company-wide series. */
export const BRANCH_NUMBERING_KINDS: SeriesKind[] = [
  'quote',
  'proforma',
  'salesOrder',
  'delivery',
  'invoice',
  'salesReturn',
  'creditNote',
  'debitNote',
  'purchaseOrder',
  'goodsReceipt',
  'purchaseBill',
  'purchaseReturn',
  'supplierCreditNote',
  'supplierDebitNote',
  'selfInvoice',
];

export const isBranchNumberingKind = (kind: string): kind is SeriesKind => (BRANCH_NUMBERING_KINDS as string[]).includes(kind);

/** GST Rule 46: a tax invoice number has at most 16 characters (Rules 53 and 55 for notes and challans). */
export const MAX_NUMBER_LENGTH = 16;

/** The pattern of one numbering row. */
export type NumberPattern = { prefix: string; digits: number; suffix: string };

/** A numbering row's counter: Last No. Used is where it starts; lastIssued is the last number given, null before the first. */
export type NumberCounter = { lastNoUsed: number; lastIssued: number | null };

/** Prefix and suffix as saved: no spaces around, capitals (GST reads ebs/0001 and EBS/0001 as one number). */
export const cleanPart = (text: string | null | undefined) => (text ?? '').trim().toUpperCase();

/** The number for running number `sequence`: EBS/ + 0001 + /26-27. */
export function buildNumber(pattern: NumberPattern, sequence: number): string {
  return `${cleanPart(pattern.prefix)}${String(sequence).padStart(Math.max(1, pattern.digits), '0')}${cleanPart(pattern.suffix)}`;
}

/** The largest running number the digits hold: 9999 for 4. */
export const maxSequence = (digits: number) => 10 ** Math.max(1, digits) - 1;

/** Whether a row has given a number yet: until then its pattern and Last No. Used can still change. */
export const hasIssued = (counter: NumberCounter) => counter.lastIssued !== null;

/** The running number the next document takes. */
export const nextSequence = (counter: NumberCounter) => (counter.lastIssued ?? counter.lastNoUsed) + 1;

/**
 * Where the next number stands: `last` when it is the last the digits hold (warn, the user can still
 * save), `full` when none is left (block until the digits go up; never added by itself).
 */
export function sequenceState(pattern: Pick<NumberPattern, 'digits'>, counter: NumberCounter): 'ok' | 'last' | 'full' {
  const next = nextSequence(counter);
  const max = maxSequence(pattern.digits);
  if (next > max) return 'full';
  return next === max ? 'last' : 'ok';
}

export type PatternIssue = { field: 'prefix' | 'suffix' | 'digits' | 'lastNoUsed'; code: string; message: string };

export const NUMBERING_MESSAGES = {
  tooLong: (n: number) => `Number is ${n} characters. GST allows only ${MAX_NUMBER_LENGTH}. Shorten the prefix, suffix or digits.`,
  badCharacter: 'Use only letters, numbers, / and -.',
  badStart: 'Number cannot start with 0, / or -. Add a prefix.',
  digits: 'No. of Digits must be 1 or more.',
  noneLeft: 'No number is left for these digits. Increase No. of Digits.',
  duplicate: 'Numbering already exists for this year, transaction and voucher type.',
  samePattern: (where: string) => `This pattern is already used by ${where}. Change the prefix.`,
  noSeries: (branch: string, transaction: string, year: string) => `Set document numbering for ${branch}, ${transaction}, ${year}.`,
  last: 'This is the last number for this sequence.',
  full: 'Number series is full. Increase No. of Digits.',
} as const;

const ALLOWED = /^[A-Z0-9/-]*$/;

/**
 * NUM-01, checked when a row is saved and again when a number is given: the full number (prefix +
 * digits + suffix) within 16 characters, only letters, digits, / and -, not starting with 0, / or -
 * (the e-invoice portal refuses those, so a blank prefix is refused too), at least one digit, and a
 * Last No. Used that leaves a number to give.
 */
export function checkPattern(pattern: NumberPattern, counter?: Pick<NumberCounter, 'lastNoUsed'>): PatternIssue[] {
  const issues: PatternIssue[] = [];
  const prefix = cleanPart(pattern.prefix);
  const suffix = cleanPart(pattern.suffix);
  if (!Number.isInteger(pattern.digits) || pattern.digits < 1) {
    issues.push({ field: 'digits', code: 'NUMBERING_DIGITS', message: NUMBERING_MESSAGES.digits });
    return issues;
  }
  for (const [field, text] of [['prefix', prefix], ['suffix', suffix]] as const) {
    if (!ALLOWED.test(text)) issues.push({ field, code: 'NUMBERING_CHARACTER', message: NUMBERING_MESSAGES.badCharacter });
  }
  if (!prefix || /^[0/-]/.test(prefix)) issues.push({ field: 'prefix', code: 'NUMBERING_START', message: NUMBERING_MESSAGES.badStart });
  const length = prefix.length + pattern.digits + suffix.length;
  if (length > MAX_NUMBER_LENGTH) issues.push({ field: 'digits', code: 'NUMBER_TOO_LONG', message: NUMBERING_MESSAGES.tooLong(length) });
  if (counter && (counter.lastNoUsed < 0 || !Number.isInteger(counter.lastNoUsed))) {
    issues.push({ field: 'lastNoUsed', code: 'NUMBERING_LAST_NO', message: 'Last No. Used must be 0 or a whole number above it.' });
  } else if (counter && counter.lastNoUsed >= maxSequence(pattern.digits)) {
    issues.push({ field: 'lastNoUsed', code: 'NUMBERING_NONE_LEFT', message: NUMBERING_MESSAGES.noneLeft });
  }
  return issues;
}

/** Two rows give the same numbers when prefix, digits and suffix all match (case ignored). */
export const samePattern = (a: NumberPattern, b: NumberPattern) =>
  cleanPart(a.prefix) === cleanPart(b.prefix) && cleanPart(a.suffix) === cleanPart(b.suffix) && a.digits === b.digits;

/** The financial year a document date falls in, by its start date (2026-04-01): the date decides it, never today. */
export const numberingYear = (date: string, fiscalYearStartMonth = 4) => financialYearOf(date, fiscalYearStartMonth).start;

/** "26-27" for the year starting 2026-04-01. */
export const yearLabel = (yearStart: string) => {
  const y = Number(yearStart.slice(0, 4));
  return `${String(y).slice(2)}-${String(y + 1).slice(2)}`;
};

/**
 * What a number is unique within: the GSTIN it is issued under and its financial year (GST: unique in
 * the financial year, per registration). Documents numbered the company-wide way keep an empty scope.
 */
export const numberScope = (gstin: string | null | undefined, yearStart: string) => `${cleanPart(gstin) || '-'}:${yearStart.slice(0, 4)}`;

/**
 * Whether the pattern names the row's year: `match`, `mismatch` (a /25-26 suffix on a 2026-27 row,
 * a warning) or `none` (no year at all: the same numbers come again next year, allowed but hard to tell apart).
 */
export function patternYear(pattern: Pick<NumberPattern, 'prefix' | 'suffix'>, yearStart: string): 'match' | 'mismatch' | 'none' {
  const text = `${cleanPart(pattern.prefix)} ${cleanPart(pattern.suffix)}`;
  const years = [...text.matchAll(/(?:20)?(\d{2})-(?:20)?(\d{2})(?!\d)/g)].filter((m) => Number(m[2]) === (Number(m[1]) + 1) % 100);
  if (!years.length) return 'none';
  const yy = Number(yearStart.slice(2, 4));
  return years.some((m) => Number(m[1]) === yy) ? 'match' : 'mismatch';
}

/** The text with its year moved on by one: /25-26 → /26-27, 2025-26 → 2026-27, 2025-2026 → 2026-2027. */
export function nextYearText(text: string): string {
  return text.replace(/(20)?(\d{2})-(20)?(\d{2})(?!\d)/g, (whole, c1: string | undefined, a: string, c2: string | undefined, b: string) => {
    if (Number(b) !== (Number(a) + 1) % 100) return whole;
    const two = (n: number) => String(n % 100).padStart(2, '0');
    return `${c1 ?? ''}${two(Number(a) + 1)}-${c2 ?? ''}${two(Number(b) + 1)}`;
  });
}

/** The start of the year after `yearStart`. */
export const followingYear = (yearStart: string) => `${Number(yearStart.slice(0, 4)) + 1}${yearStart.slice(4)}`;

/**
 * NUM-09, Copy to New Year: the row for the next year, its year in the prefix or suffix moved on, Last
 * No. Used back to 0; digits and the default tick stay. `noYear` asks the user to check the pattern.
 */
export function copyToNewYear<T extends NumberPattern & { yearStart: string }>(row: T): T & { lastNoUsed: number; noYear: boolean } {
  const noYear = patternYear(row, row.yearStart) === 'none';
  return { ...row, yearStart: followingYear(row.yearStart), prefix: nextYearText(cleanPart(row.prefix)), suffix: nextYearText(cleanPart(row.suffix)), lastNoUsed: 0, noYear };
}

/**
 * NUM-03, what the document screen does with the voucher types a branch has for the transaction:
 * none blocks the save, one is filled and read only, a default is filled and can change, and with no
 * default the user must pick.
 */
export function voucherTypeChoice<T extends { voucherTypeId: string; isDefault: boolean }>(rows: T[]): { mode: 'none' | 'only' | 'default' | 'pick'; voucherTypeId: string | null } {
  if (!rows.length) return { mode: 'none', voucherTypeId: null };
  if (rows.length === 1) return { mode: 'only', voucherTypeId: rows[0].voucherTypeId };
  const def = rows.find((r) => r.isDefault);
  return def ? { mode: 'default', voucherTypeId: def.voucherTypeId } : { mode: 'pick', voucherTypeId: null };
}

type RowShape = NumberPattern & NumberCounter & { yearStart: string; kind: string; voucherTypeId: string };

/**
 * NUM-07: what a row may change once it has given a number. Before that, anything; after, the year,
 * transaction, voucher type, prefix, suffix and Last No. Used stay, and the digits may only go up
 * (within 16 characters, which checkPattern sees to).
 */
export function lockedChanges(before: RowShape, after: Omit<RowShape, 'lastIssued'>): PatternIssue[] {
  if (!hasIssued(before)) return [];
  const issues: PatternIssue[] = [];
  const used = 'Numbers are already given from this row, so this cannot change. Make the row inactive and add a new one.';
  if (before.yearStart !== after.yearStart || before.kind !== after.kind || before.voucherTypeId !== after.voucherTypeId || cleanPart(before.prefix) !== cleanPart(after.prefix)) {
    issues.push({ field: 'prefix', code: 'NUMBERING_IN_USE', message: used });
  }
  if (cleanPart(before.suffix) !== cleanPart(after.suffix)) issues.push({ field: 'suffix', code: 'NUMBERING_IN_USE', message: used });
  if (before.lastNoUsed !== after.lastNoUsed) issues.push({ field: 'lastNoUsed', code: 'NUMBERING_IN_USE', message: 'Last No. Used is read only once the first number is given.' });
  if (after.digits < before.digits) issues.push({ field: 'digits', code: 'NUMBERING_IN_USE', message: 'No. of Digits can only go up once numbers are given.' });
  return issues;
}
