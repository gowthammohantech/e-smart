import { ApiError, errorMessage, serverUrl } from './api';
import type { TaxCategory } from '@esmart/core/types';
import type { TemplateSheet } from './sheets';

/** Bumped when a template's columns change, so an old file can still be told apart. */
export const TEMPLATE_VERSION = '8';

/** What we need to know about the business to read a sheet the way the app does. */
export type Ctx = {
  currency: string;
  taxCategories: TaxCategory[];
  trackInventory: boolean;
  /** The chart of accounts, for journals; empty when the business has no Books module. */
  accounts: { key: string; name: string }[];
  /** Whether the chart above has been read yet (it is read only when a journals sheet needs it). */
  chartLoaded?: boolean;
  /** 1 to 12: the month the financial year begins. */
  fiscalYearStartMonth: number;
  /** What the business's plan includes (purchases, expenses, books...). Unset when not known: nothing is warned about. */
  modules?: string[];
  /** The plan's name, for the sentence that says what it lacks. */
  planName?: string;
};

export type EntityId = 'contacts' | 'items' | 'accounts' | 'openings' | 'sales' | 'quotes' | 'salesReturns' | 'purchases' | 'purchaseOrders' | 'payments' | 'expenses' | 'journals' | 'salesOrders' | 'proformas' | 'deliveries' | 'goodsReceipts' | 'purchaseReturns' | 'debitNotes' | 'supplierDebitNotes' | 'supplierCreditNotes' | 'itemCategories' | 'brands' | 'vehicles' | 'transporters' | 'branches' | 'costCentres' | 'ledgerAccounts' | 'fixedAssets' | 'taxRates' | 'budgets';
export type Group = 'Masters' | 'Opening balances' | 'Transactions';

export type Mapping = Record<string, number | undefined>;
export type Field = { key: string; label: string; required?: boolean };
export type Parsed = {
  records: { line: number; value: unknown; /** Every sheet row the record is made of, when more than one. */ rows?: number[] }[];
  errors: { line: number; message: string; kind?: 'plan' }[];
  /** Rows the business's plan cannot hold. They are already out of `records` and in `errors`; this says so in one sentence. */
  blocked?: { count: number; message: string };
};
/** A feature of the plan a record needs, so a record the plan cannot hold is left out before anything is sent. */
export type PlanBlock = { module: string; what: string };
/**
 * What happened to one record. `retry`: it was not refused for what it holds but never got an answer (the server
 * could not be reached, the person stopped, the session ended), so sending it again is right; a refused record is not.
 */
export type Outcome = { index: number; status: 'created' | 'duplicate' | 'invalid'; message?: string; retry?: boolean };
export type SendResult = { created: number; skipped: number; invalid: number; results: Outcome[]; warnings: string[] };

/** What the rows of one sheet are sent with: where to, what the same file also adds, and the person's choices. */
export type Env = {
  companyId: string;
  ctx: Ctx;
  /** Names and GSTINs, SKUs and names, that this same run adds first, so a later sheet can refer to them in the check. */
  pending: { parties: Set<string>; items: Set<string>; accounts: Set<string> };
  /** Contacts of this same run that were refused, with why, so a sheet that refers to one can say so. */
  rejected: { parties: Map<string, string> };
  options: Record<string, string>;
  /** What each cash or bank account would hold as this run's payments and expenses are taken out of it, by account id. */
  balances?: Map<string, number>;
};

/** A choice the person makes about a sheet: one of a few values, or a date. */
export type EntityOption = {
  key: string;
  label: string;
  hint: string;
  type?: 'choice' | 'date';
  choices?: { value: string; label: string }[];
  default: string | ((ctx: Ctx) => string);
};

/** The first day of the financial year that today falls in, as YYYY-MM-DD. */
export function financialYearStart(startMonth: number, today = new Date()): string {
  const year = today.getMonth() + 1 >= startMonth ? today.getFullYear() : today.getFullYear() - 1;
  return `${year}-${String(startMonth).padStart(2, '0')}-01`;
}

export type Entity = {
  id: EntityId;
  group: Group;
  title: string;
  /** One line on the card: what this brings over. */
  blurb: string;
  sheetName: string;
  fields: Field[];
  template: TemplateSheet;
  /** Words in a sheet's name that suggest it holds this. */
  nameHint: RegExp;
  /** Fields a sheet must have a column for to be taken for this. */
  signature: string[];
  options?: EntityOption[];
  guess: (header: string[]) => Mapping;
  parse: (rows: string[][], mapping: Mapping, ctx: Ctx, options: Record<string, string>) => Parsed;
  send: (values: unknown[], dryRun: boolean, env: Env) => Promise<SendResult>;
  /** What the business's plan will refuse in these records, said before anything is sent; undefined when nothing. */
  planNeeds?: (records: unknown[], ctx: Ctx) => string | undefined;
  /** The plan feature one record needs, if any. A record whose feature the plan lacks is left out of the import. */
  planBlocks?: (record: unknown) => PlanBlock | undefined;
  /** Shown on the review step: the main columns of a good row. */
  preview: { label: string; value: (record: never) => string }[];
};

export const emptyResult = (): SendResult => ({ created: 0, skipped: 0, invalid: 0, results: [], warnings: [] });

/** Rows marked as an example in the template are left out, so a forgotten sample row is never imported. */
export const isExample = (cells: string[]) => cells.some((c) => /^\(example\)/i.test(c.trim()));

/** Header at row 0 and the data after it, without the example rows; `lineOf` keeps the sheet's own numbering. */
export function withoutExamples(rows: string[][]) {
  const lineOf = new Map<string[], number>();
  rows.forEach((r, i) => lineOf.set(r, i + 1));
  return { rows: rows.filter((r, i) => i === 0 || !isExample(r)), lineOf };
}

export const col = (label: string, sample: string, hint: string, extra: Partial<TemplateSheet['columns'][number]> = {}) => ({ label, sample, hint, ...extra });

const MAX_PER_REQUEST = 500;

/**
 * What a running check or import tells the sheets around it: whether the person has asked to stop, how many rows
 * have been dealt with, so the wait can say "1,200 of 8,000", and how to ask the person what to do when the server
 * cannot be reached (true to carry on, false to stop). One run goes at a time.
 */
export const runControl: { signal?: AbortSignal; tick?: (rows: number) => void; pause?: (message: string) => Promise<boolean> } = {};
export const stopped = () => !!runControl.signal?.aborted;
export const tick = (rows = 1) => runControl.tick?.(rows);
export const STOPPED_MESSAGE = 'Not imported: the import was stopped before this row.';

/**
 * Why a call failed, which decides what happens next:
 * - `temporary`: the server could not be reached or could not answer (no connection, a timeout, a restart, too many
 *   requests, the same batch still being saved from an earlier try). Says nothing about the rows: wait and send the
 *   same batch again.
 * - `refused`: the call itself is not allowed (signed out, no access, no such route). Every row would get the same
 *   answer, so the batch is not split.
 * - `rows`: the server refused what was sent. Split the batch to find the rows at fault.
 */
export type Failure = 'temporary' | 'refused' | 'rows';
/** A TypeError raised by our own code (a bug) rather than by a request that never got an answer. */
const CODE_FAULT = /cannot read|cannot set|is not a function|is not iterable|is not defined|undefined|null/i;
export function failureOf(err: unknown): Failure {
  if (err instanceof ApiError) {
    if (err.status === 409 && err.code === 'IDEMPOTENT_REQUEST_IN_PROGRESS') return 'temporary';
    if ([408, 425, 429, 500, 502, 503, 504].includes(err.status)) return 'temporary';
    if ([401, 403, 404, 405, 410].includes(err.status)) return 'refused';
    return 'rows';
  }
  if (err instanceof TypeError && !CODE_FAULT.test(err.message)) return 'temporary';
  return 'rows';
}

/**
 * How long to wait before sending a batch again, how to wait, and how to ask whether the server is up. Tests make
 * the waits instant. A wait ends early when the person stops the run.
 */
export const sendTiming = {
  waits: [2_000, 5_000, 15_000],
  /** While the server is still saving an earlier try of the same batch, it is asked again this often, this many times. */
  stillSaving: { every: 15_000, times: 40 },
  sleep: (ms: number) =>
    new Promise<void>((resolve) => {
      const signal = runControl.signal;
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done);
    }),
  healthy: async () => {
    try {
      const res = await fetch(`${serverUrl()}/health`, { signal: AbortSignal.timeout(8_000) });
      return res.ok;
    } catch {
      return false;
    }
  },
};

/** One question at a time: batches that fail together share the one answer. */
let pausing: Promise<boolean> | null = null;
function askToCarryOn(message: string): Promise<boolean> | undefined {
  if (!runControl.pause) return undefined;
  return (pausing ??= runControl.pause(message).finally(() => {
    pausing = null;
  }));
}

/** Sent with a call so that sending the same batch again is recognised by the server, which answers as it did the first time. */
export const keyed = (key: string) => ({ headers: { 'Idempotency-Key': key } });

/**
 * Every call that saves or checks rows goes through here, with the same rules for every sheet:
 *
 * 1. The rows go in batches of `size`, each with its own Idempotency-Key, kept for every try of that batch. A batch
 *    the server already saved, sent again, gets the first answer back and saves nothing twice.
 * 2. The server refused what was sent: the batch is split in halves until the rows at fault are alone, so one bad
 *    row costs only itself.
 * 3. The server could not be reached or answer: the same batch is sent again after 2, 5 and 15 seconds. It is never
 *    split for this, because splitting a batch the server may still be saving would send it under new keys.
 * 4. Still failing: if the server answers its health check, the batch is taken to hold a row the server cannot
 *    take, and split as in 2. Otherwise the run pauses and the person is asked: carry on (the same batch, with the
 *    same key) or stop (the rest are not sent, and said so). With nobody to ask, the batch's rows carry the error.
 *
 * `call` gets a batch and its key and returns the server's answer for those rows, numbered from 0.
 * A check (which writes nothing) may send a few batches `alongside`; an import goes one at a time, in order.
 */
export async function inChunks<T>(values: T[], call: (chunk: T[], key: string) => Promise<SendResult>, size = MAX_PER_REQUEST, alongside = 1): Promise<SendResult> {
  const starts: number[] = [];
  for (let at = 0; at < values.length; at += size) starts.push(at);
  const each = (chunk: T[], status: Outcome['status'], message: string, retry = false) => tally(chunk.map((_, index) => ({ index, status, message, ...(retry && { retry: true }) })));

  // `faultSplit`: a piece of a batch the server failed on while up. A server error on it is asked about at once, not after waits.
  const attempt = async (chunk: T[], faultSplit = false): Promise<SendResult> => {
    const key = crypto.randomUUID();
    let retried = 0;
    let waitedForSaving = 0;
    for (;;) {
      if (stopped()) return each(chunk, 'invalid', STOPPED_MESSAGE, true);
      try {
        const part = await call(chunk, key);
        tick(chunk.length);
        return part;
      } catch (err) {
        let failure = failureOf(err);
        if (failure === 'temporary') {
          if (err instanceof ApiError && err.code === 'IDEMPOTENT_REQUEST_IN_PROGRESS' && waitedForSaving < sendTiming.stillSaving.times) {
            waitedForSaving += 1;
            await sendTiming.sleep(sendTiming.stillSaving.every);
            continue;
          }
          const serverFault = err instanceof ApiError && err.status >= 500;
          if (retried < sendTiming.waits.length && !(faultSplit && serverFault)) {
            await sendTiming.sleep(sendTiming.waits[retried]);
            retried += 1;
            continue;
          }
          if (serverFault && (await sendTiming.healthy())) failure = 'rows';
          else {
            const carryOn = askToCarryOn(errorMessage(err));
            if (carryOn) {
              if (!(await carryOn) || stopped()) return each(chunk, 'invalid', STOPPED_MESSAGE, true);
              retried = 0;
              waitedForSaving = 0;
              continue;
            }
          }
        }
        if (failure !== 'rows' || chunk.length === 1) {
          tick(chunk.length);
          // A row the server refused is a data problem; one that never got an answer, or a call not allowed, is worth sending again.
          return each(chunk, 'invalid', errorMessage(err), failure !== 'rows');
        }
        const mid = Math.ceil(chunk.length / 2);
        const split = faultSplit || (err instanceof ApiError && err.status >= 500);
        const left = await attempt(chunk.slice(0, mid), split);
        const right = await attempt(chunk.slice(mid), split);
        return merge([left, right], [0, mid]);
      }
    }
  };

  const parts = await pool(starts, alongside, (at) => attempt(values.slice(at, at + size)));
  return merge(parts, starts);
}

/**
 * Records the server takes one call each (masters, accounts, budgets), saved by the same rules as every batch
 * (`inChunks` with batches of one): each call keeps its key for every try, waits out a server that cannot be reached,
 * and a refused record costs only itself. Each outcome that is not `created` lands in `results` at the record's index.
 */
export async function saveEach<T extends { index: number }>(todo: T[], save: (item: T, key: string) => Promise<void>, results: Outcome[], alongside = 4): Promise<void> {
  const sent = await inChunks(
    todo,
    async ([item], key) => {
      await save(item, key);
      return tally([{ index: 0, status: 'created' }]);
    },
    1,
    alongside,
  );
  for (const r of sent.results) {
    const at = todo[r.index]?.index;
    if (at !== undefined && r.status !== 'created') results[at] = { ...r, index: at };
  }
}

/** Answers for consecutive pieces of one list, put together with each piece's rows numbered from the whole's start. */
function merge(parts: SendResult[], starts: number[]): SendResult {
  const out = emptyResult();
  for (const [i, part] of parts.entries()) {
    const at = starts[i];
    out.created += part.created;
    out.skipped += part.skipped;
    out.invalid += part.invalid;
    out.results.push(...part.results.map((r) => ({ ...r, index: r.index + at })));
    for (const w of part.warnings) if (!out.warnings.includes(w)) out.warnings.push(w);
  }
  return out;
}

type Raw = { created?: number; skipped?: number; invalid?: number; warnings?: string[]; results?: { index: number; status: string; issues?: { message?: string }[] }[] };
/** The server's answer to an import call, as ours. */
export const shape = (data: Raw): SendResult => ({
  created: data.created ?? 0,
  skipped: data.skipped ?? 0,
  invalid: data.invalid ?? 0,
  warnings: data.warnings ?? [],
  results: (data.results ?? []).map((r) => ({
    index: r.index,
    status: r.status === 'duplicate' ? 'duplicate' : r.status === 'invalid' ? 'invalid' : 'created',
    message: r.issues?.map((i) => i.message).filter(Boolean).join(' · ') || undefined,
  })),
});

/** Runs `work` over the items a few at a time. */
export async function pool<T, R>(items: T[], size: number, work: (item: T, index: number) => Promise<R>, whenStopped?: (item: T, index: number) => R): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = whenStopped && stopped() ? whenStopped(items[i], i) : await work(items[i], i);
      }
    }),
  );
  return out;
}

/** Totals a list of per-row outcomes into a result. */
export function tally(results: Outcome[]): SendResult {
  const out = emptyResult();
  out.results = results;
  for (const r of results) {
    if (r.status === 'created') out.created += 1;
    else if (r.status === 'duplicate') out.skipped += 1;
    else out.invalid += 1;
  }
  return out;
}

/** Looks a header up by the names it goes by, ignoring case, spaces and punctuation. */
export const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const monthOf = (word: string) => MONTHS.indexOf(word.slice(0, 3).toLowerCase()) + 1;

/**
 * A date as people write it, to YYYY-MM-DD; undefined when it is not one. Day first, as in India:
 * 31/03/2026, 31-03-26, 31.3.2026, 31-Mar-2026, 31 March 2026, Mar 31, 2026, 2026-03-31, and an Excel
 * serial number. A month-first date is taken only when it cannot be anything else (12/31/2026).
 */
export function toIsoDate(raw: string): string | undefined {
  // A time of day after the date (10:30, 10:30:15, 10:30 PM) is not part of the date.
  const v = raw.trim().replace(/\s+/g, ' ').replace(/[ T]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?: ?[AaPp][Mm])?(?:Z|[+-]\d{2}:?\d{2})?$/, '');
  if (!v) return undefined;
  let y = 0;
  let m = 0;
  let d = 0;
  let t: RegExpExecArray | null;
  if ((t = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/.exec(v))) [y, m, d] = [+t[1], +t[2], +t[3]];
  else if ((t = /^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{2}|\d{4})$/.exec(v))) {
    [d, m] = [+t[1], +t[2]];
    y = t[3].length === 2 ? 2000 + +t[3] : +t[3];
    // 12/31/2026 can only be month first.
    if (m > 12 && d <= 12) [d, m] = [m, d];
  } else if ((t = /^(\d{1,2})(?:st|nd|rd|th)?[-/. ]([A-Za-z]{3,9})\.?[-/. ,]*(\d{2}|\d{4})$/.exec(v)) && monthOf(t[2])) {
    [d, m] = [+t[1], monthOf(t[2])];
    y = t[3].length === 2 ? 2000 + +t[3] : +t[3];
  } else if ((t = /^([A-Za-z]{3,9})\.?[ -]+(\d{1,2})(?:st|nd|rd|th)?,? ?(\d{4})$/.exec(v)) && monthOf(t[1])) [m, d, y] = [monthOf(t[1]), +t[2], +t[3]];
  else if (/^\d{5}$/.test(v) && +v > 20000 && +v < 80000) {
    // A date Excel kept as its day number.
    const date = new Date(Date.UTC(1899, 11, 30) + +v * 86_400_000);
    [y, m, d] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()];
  } else return undefined;
  if (m < 1 || m > 12 || d < 1 || y < 1990 || y > 2100) return undefined;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return undefined;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
