import { ENTITIES, STOPPED_MESSAGE, tally, type Outcome, type SendResult } from './entities';
import { activeOf, parsePlans, runPlans, type Active, type Progress } from './run';
import type { Business, PlanResult, SheetPlan } from '../types';

/**
 * Reconciliation: after an import, every record of the source is accounted for, and the counts are shown side by side.
 *
 * - **In the source**: what the source holds, counted again after the import (Elixir Books is asked again; a file is
 *   what the file holds).
 * - **In Smart**: what Smart holds of it, found record by record by checking again after the import, the same way the
 *   check looks for what is already there. Not what the import said it did: what is really there now.
 * - **Not in Smart**: every other record, each with the one reason it is not there.
 *
 * Source = in Smart + not in Smart, always. A record with no reason (the import said it was saved, but Smart does not
 * have it) is shown as unexplained, never hidden; those, and the ones that never got an answer, can be sent again.
 */

/** Why a record is where it is. */
export type Bucket =
  /** Added by this import, and found in Smart afterwards. */
  | 'added'
  /** Already in Smart before this import, so left as it was. */
  | 'alreadyThere'
  /** Something in the record must be fixed in the source first; sending it again would be refused again. */
  | 'dataIssue'
  /** The business's plan does not include it. */
  | 'planLimit'
  /** Correct as far as anyone can tell, but it never got an answer (no connection, stopped, signed out): send it again. */
  | 'retry'
  /** The import said it was saved (or already there), yet Smart does not have it. Send it again; if it stays, it needs a look. */
  | 'unexplained'
  /** In the source, but could not be read as a record of its own (counted by the source, not found in the sheet). */
  | 'notRead';

export const IN_SMART: Bucket[] = ['added', 'alreadyThere'];
export const RETRYABLE: Bucket[] = ['retry', 'unexplained'];

export const BUCKET_LABEL: Record<Bucket, string> = {
  added: 'Added now',
  alreadyThere: 'Already in Smart',
  dataIssue: 'Needs a fix in the source',
  planLimit: 'Not in your plan',
  retry: 'Not sent: try again',
  unexplained: 'Not found in Smart: try again',
  notRead: 'Could not be read from the source',
};

/** One record that is not simply "added", with where it is in the sheet and why. */
export type ReconItem = { index?: number; line: number; label: string; bucket: Bucket; reason: string };

/** One kind of data from one sheet, reconciled. */
export type ReconRow = {
  planId: string;
  entity: string;
  title: string;
  sheetName: string;
  /** Records the source holds. */
  source: number;
  /** How the source count was had: counted again after the import, from when it was read, or the file's own records. */
  sourceFrom: 'recounted' | 'whenRead' | 'file';
  /** Records found in the sheet: those read whole, and those left out at reading. */
  read: number;
  counts: Record<Bucket, number>;
  /** Records of this source that Smart holds now (added + already there), found by checking again. */
  inSmart: number;
  /** Source − in Smart: what did not reach Smart. Always the sum of the reasons below. */
  difference: number;
  /** Records that are not added, each with why (every one, for the report). */
  items: ReconItem[];
  /** Records Smart could not be asked about again (no connection while checking): their place is what the import said. */
  unverified: number;
  /** How long importing this sheet took, in seconds, when known. */
  seconds?: number;
};

export type Reconciliation = {
  /** When it was worked out. */
  at: string;
  rows: ReconRow[];
  totals: { source: number; inSmart: number; difference: number; counts: Record<Bucket, number>; unverified: number };
  /** Every record that is not in Smart has a reason that needs the person, not another try. */
  settled: boolean;
};

const zero = (): Record<Bucket, number> => ({ added: 0, alreadyThere: 0, dataIssue: 0, planLimit: 0, retry: 0, unexplained: 0, notRead: 0 });

/** What a record is called in the list: its first preview column (a number, a name, a date). */
function labelOf(plan: SheetPlan, value: unknown, line: number): string {
  const entity = ENTITIES.find((e) => e.id === plan.entity);
  try {
    const first = entity?.preview[0]?.value(value as never);
    if (first) return String(first);
  } catch {
    // A record the preview cannot read is named by its line.
  }
  return `Row ${line}`;
}

/** Where one record stands, from what the import said and what checking Smart again found. */
export function bucketOf(imported: Outcome | undefined, checked: Outcome | undefined): { bucket: Bucket; reason: string } {
  const said = imported?.message ?? '';
  // Checking again got no answer for it (no connection): that says nothing about the record, so the import's word stands.
  const recheck = checked?.retry ? undefined : checked;
  // Found in Smart now.
  if (recheck?.status === 'duplicate') {
    if (imported?.status === 'created') return { bucket: 'added', reason: '' };
    if (imported?.status === 'duplicate') return { bucket: 'alreadyThere', reason: said || 'Already in Smart, so it was left as it was.' };
    // It never got an answer, yet it is there: it was saved, and the answer was lost on the way back.
    if (imported?.retry) return { bucket: 'added', reason: 'Saved; its answer was lost on the way back, and Smart has it.' };
    return { bucket: 'alreadyThere', reason: recheck.message || said || 'A matching record is already in Smart.' };
  }
  // Not in Smart, and it reads as one Smart would take.
  if (recheck?.status === 'created') {
    if (imported?.status === 'created') return { bucket: 'unexplained', reason: 'The import said it was saved, but Smart does not have it. Try again.' };
    if (imported?.status === 'duplicate') return { bucket: 'unexplained', reason: 'The import found it already there, but Smart does not have it now. Try again.' };
    if (imported?.retry || !imported) return { bucket: 'retry', reason: said && said !== STOPPED_MESSAGE ? `${said} Try again.` : 'Not sent: the import was stopped before it. Try again.' };
    // The server refused it at import for something only it knows (stock, a credit limit, a closed period).
    return { bucket: 'dataIssue', reason: said || 'Smart refused it.' };
  }
  // Not in Smart, and there is something to fix.
  if (recheck?.status === 'invalid') {
    if (imported?.retry && !recheck.message) return { bucket: 'retry', reason: `${said} Try again.` };
    return { bucket: 'dataIssue', reason: recheck.message || said || 'Needs a fix before it can go in.' };
  }
  // Not checked again (the check could not run for this sheet): go by what the import said.
  if (imported?.status === 'created') return { bucket: 'added', reason: '' };
  if (imported?.status === 'duplicate') return { bucket: 'alreadyThere', reason: said };
  if (imported?.retry) return { bucket: 'retry', reason: said };
  return { bucket: 'dataIssue', reason: said || 'Needs a fix before it can go in.' };
}

/**
 * Reconciles one import. `imported`: what the import did, sheet by sheet. `recheck`: the check run again after it,
 * which finds what is in Smart now. `sourceCounts`: what the source holds, by plan id, counted again after the import
 * when the source can be asked (Elixir Books); otherwise the counts from when it was read, or the file's own records.
 */
export function reconcile(args: { imported: PlanResult[]; recheck?: PlanResult[]; sourceCounts?: Record<string, number>; at?: Date }): Reconciliation {
  const { imported, recheck, sourceCounts } = args;
  const rows: ReconRow[] = [];
  for (const r of imported) {
    const again = recheck?.find((x) => x.plan.id === r.plan.id);
    const counts = zero();
    const items: ReconItem[] = [];
    const unverified = again ? r.parsed.records.filter((_, i) => !again.sent.results[i] || again.sent.results[i].retry).length : r.parsed.records.length;
    // Records read whole: each by what the import did and what Smart has now.
    r.parsed.records.forEach((record, index) => {
      const { bucket, reason } = bucketOf(r.sent.results[index], again?.sent.results[index]);
      counts[bucket] += 1;
      if (bucket !== 'added') items.push({ index, line: record.line, label: labelOf(r.plan, record.value, record.line), bucket, reason });
    });
    // Records left out at reading: one per record, not one per line of it.
    let leftAtReading = 0;
    for (const e of r.parsed.errors) {
      if (/^Left out with the rest of /.test(e.message)) continue;
      const bucket: Bucket = e.kind === 'plan' ? 'planLimit' : 'dataIssue';
      counts[bucket] += 1;
      leftAtReading += 1;
      items.push({ line: e.line, label: `Row ${e.line}`, bucket, reason: e.message });
    }
    const read = r.parsed.records.length + leftAtReading;
    const asked = sourceCounts?.[r.plan.id];
    const known = r.plan.sourceCount;
    const source = asked ?? known ?? read;
    // The source holds more than the sheet had as records: those could not be read as records of their own.
    if (source > read) {
      counts.notRead = source - read;
      items.push({ line: 0, label: `${counts.notRead.toLocaleString('en-IN')} ${counts.notRead === 1 ? 'record' : 'records'}`, bucket: 'notRead', reason: notReadWhy(r.plan.entity) });
    }
    const inSmart = counts.added + counts.alreadyThere;
    rows.push({
      planId: r.plan.id,
      entity: r.plan.entity,
      title: ENTITIES.find((e) => e.id === r.plan.entity)?.title ?? r.plan.entity,
      sheetName: r.plan.sheet.name,
      source: Math.max(source, read),
      sourceFrom: asked !== undefined ? 'recounted' : known !== undefined ? 'whenRead' : 'file',
      read,
      counts,
      inSmart,
      difference: Math.max(source, read) - inSmart,
      items: items.sort((a, b) => a.line - b.line),
      unverified,
      ...(r.ms !== undefined && { seconds: Math.round(r.ms / 100) / 10 }),
    });
  }
  const totals = { source: 0, inSmart: 0, difference: 0, counts: zero(), unverified: 0 };
  for (const row of rows) {
    totals.unverified += row.unverified;
    totals.source += row.source;
    totals.inSmart += row.inSmart;
    totals.difference += row.difference;
    for (const b of Object.keys(row.counts) as Bucket[]) totals.counts[b] += row.counts[b];
  }
  return { at: (args.at ?? new Date()).toISOString(), rows, totals, settled: totals.counts.retry + totals.counts.unexplained === 0 };
}

/** Why the source can hold more records than its sheet: said plainly, for the kind of data. */
function notReadWhy(entity: string): string {
  const docs = ['sales', 'purchases', 'quotes', 'salesReturns', 'purchaseOrders', 'salesOrders', 'proformas', 'deliveries', 'goodsReceipts', 'purchaseReturns', 'debitNotes', 'supplierDebitNotes', 'supplierCreditNotes', 'openings'];
  if (docs.includes(entity)) return 'The source counts more documents than its sheet holds. Two documents with the same number for the same party are read as one, and a document with no lines has nothing to bring.';
  if (entity === 'items') return 'The source counts more items than its sheet holds: an item with no name or code has nothing to be known by.';
  if (entity === 'contacts') return 'The source counts more contacts than its sheet holds: one merged into another with the same GSTIN, or with no name.';
  return 'The source counts more records than its sheet holds: some have nothing to be known by (no name, no number).';
}

/** The records worth sending again: those not sent, or not found in Smart though the import said they were. */
export const retryCount = (recon: Reconciliation) => recon.totals.counts.retry + recon.totals.counts.unexplained;

/**
 * What to tell an import that only the records worth another try are to be sent: a check's answer (`prior`) for each
 * sheet where those records would be created and every other record is already settled, so only they go.
 */
export function retryPrior(recon: Reconciliation, imported: PlanResult[]): Record<string, SendResult> {
  const prior: Record<string, SendResult> = {};
  for (const r of imported) {
    const row = recon.rows.find((x) => x.planId === r.plan.id);
    const again = new Set((row?.items ?? []).filter((i) => i.index !== undefined && RETRYABLE.includes(i.bucket)).map((i) => i.index as number));
    if (!again.size) continue;
    prior[r.plan.id] = tally(r.parsed.records.map((_, index) => (again.has(index) ? { index, status: 'created' as const } : { index, status: 'duplicate' as const, message: 'Settled in the import before.' })));
  }
  return prior;
}

/** The import's answers with a retry's put over them: a record the retry sent takes the retry's answer. */
export function withRetry(imported: PlanResult[], retried: PlanResult[], prior: Record<string, SendResult>): PlanResult[] {
  return imported.map((r) => {
    const sent = prior[r.plan.id];
    const again = retried.find((x) => x.plan.id === r.plan.id);
    if (!sent || !again) return r;
    const results = r.sent.results.map((o, index) => (sent.results[index]?.status === 'created' ? (again.sent.results[index] ?? o) : o));
    const merged = tally(results);
    merged.warnings = r.sent.warnings;
    return { ...r, sent: merged };
  });
}

/** The reconciliation as a workbook's sheets: one line per kind of data, then every record not added, with why. */
export function reconciliationSheets(recon: Reconciliation, businessName: string): { name: string; header: string[]; rows: string[][] }[] {
  const n = (x: number) => String(x);
  const summary = recon.rows.map((r) => [r.title, r.sheetName, r.seconds !== undefined ? String(r.seconds) : '', n(r.source), sourceFromText(r.sourceFrom), n(r.inSmart), n(r.counts.added), n(r.counts.alreadyThere), n(r.difference), n(r.counts.dataIssue), n(r.counts.planLimit), n(r.counts.retry), n(r.counts.unexplained), n(r.counts.notRead), r.difference === r.counts.dataIssue + r.counts.planLimit + r.counts.retry + r.counts.unexplained + r.counts.notRead ? 'Every record accounted for' : 'Check']);
  const t = recon.totals;
  summary.push(['All', '', String(Math.round(recon.rows.reduce((x, r) => x + (r.seconds ?? 0), 0) * 10) / 10), n(t.source), '', n(t.inSmart), n(t.counts.added), n(t.counts.alreadyThere), n(t.difference), n(t.counts.dataIssue), n(t.counts.planLimit), n(t.counts.retry), n(t.counts.unexplained), n(t.counts.notRead), `${businessName}, ${new Date(recon.at).toLocaleString('en-IN')}`]);
  const details = recon.rows.flatMap((r) => r.items.map((i) => [r.title, r.sheetName, i.line ? n(i.line) : '', i.label, BUCKET_LABEL[i.bucket], i.reason]));
  return [
    { name: 'Reconciliation', header: ['Data', 'From', 'Seconds to import', 'In the source', 'Source counted', 'In Smart', 'Added now', 'Already in Smart', 'Difference', 'Needs a fix', 'Not in plan', 'Not sent', 'Not found in Smart', 'Not read from source', 'Result'], rows: summary },
    { name: 'Not added', header: ['Data', 'From', 'Line', 'Record', 'Where it is', 'Why'], rows: details },
  ];
}

export const sourceFromText = (from: ReconRow['sourceFrom']) => (from === 'recounted' ? 'Counted again after the import' : from === 'whenRead' ? 'Counted when it was read' : 'Records in the file');

/**
 * After an import: the source counted again (when it can be asked), Smart checked again record by record, and the
 * two put side by side. `recount` gives the source's counts by dataset id (a connected platform); a file needs none.
 */
export async function verifyImport(args: { business: Business; active: Active[]; imported: PlanResult[]; recount?: () => Promise<Record<string, number>> }): Promise<Reconciliation> {
  const { business, active, imported, recount } = args;
  const again = await runPlans({ business, active, dryRun: true });
  let sourceCounts: Record<string, number> | undefined;
  if (recount) {
    try {
      const byDataset = await recount();
      sourceCounts = {};
      // A sheet read from a platform is named `platform:dataset`.
      for (const a of active) {
        const dataset = a.plan.id.slice(a.plan.id.lastIndexOf(':') + 1);
        if (byDataset[dataset] !== undefined) sourceCounts[a.plan.id] = byDataset[dataset];
      }
    } catch {
      // The platform could not be asked again (the sign-in to it has run out, say): the counts from when it was read stand, and say so.
      sourceCounts = undefined;
    }
  }
  return reconcile({ imported, recheck: again.results, sourceCounts });
}

/**
 * Sends again only the records worth another try (not sent, or not found in Smart), then reconciles again. Safe to
 * press any number of times: each batch keeps its key, and the server leaves out what it already has.
 */
export async function retryFailed(args: { business: Business; plans: SheetPlan[]; imported: PlanResult[]; recon: Reconciliation; recount?: () => Promise<Record<string, number>>; onPause?: (message: string) => Promise<boolean>; signal?: AbortSignal; onProgress?: (p: Progress) => void }): Promise<{ imported: PlanResult[]; recon: Reconciliation }> {
  const { business, plans, imported, recon, recount, onPause, signal, onProgress } = args;
  const active = activeOf(plans, parsePlans(plans, business));
  const prior = retryPrior(recon, imported);
  const only = active.filter((a) => prior[a.plan.id]);
  const done = only.length ? await runPlans({ business, active: only, dryRun: false, prior, onPause, signal, onProgress }) : { results: [] as PlanResult[] };
  const merged = withRetry(imported, done.results, prior);
  return { imported: merged, recon: await verifyImport({ business, active, imported: merged, recount }) };
}
