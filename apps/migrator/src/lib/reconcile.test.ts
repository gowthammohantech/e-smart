import { describe, expect, it } from 'vitest';
import { STOPPED_MESSAGE, tally, type Outcome } from './kit';
import { bucketOf, reconcile, reconciliationSheets, retryCount, retryPrior, withRetry } from './reconcile';
import type { PlanResult } from '../types';

/**
 * Reconciliation must be exact: every record of the source lands in one place, the counts add up, and nothing that
 * should be in Smart is called settled.
 */
const created = (index: number): Outcome => ({ index, status: 'created' });
const dup = (index: number, message = 'Already in the books.'): Outcome => ({ index, status: 'duplicate', message });
const bad = (index: number, message: string, retry = false): Outcome => ({ index, status: 'invalid', message, ...(retry && { retry: true }) });

function sheet(id: string, numbers: string[], sent: Outcome[], errors: PlanResult['parsed']['errors'] = [], sourceCount?: number): PlanResult {
  return {
    plan: { id, fileName: 'f.xlsx', sheet: { name: 'Sales Invoices', rows: [['Invoice No']] }, entity: 'sales', mapping: {}, options: {}, ...(sourceCount !== undefined && { sourceCount }) },
    parsed: { records: numbers.map((number, i) => ({ line: i + 2, value: { number, lines: [] } })), errors },
    sent: tally(sent),
  };
}
const recheckOf = (r: PlanResult, outcomes: Outcome[]): PlanResult => ({ ...r, sent: tally(outcomes) });

describe('where one record stands', () => {
  it('found in Smart: added now, or already there; a lost answer that got saved counts as added', () => {
    expect(bucketOf(created(0), dup(0)).bucket).toBe('added');
    expect(bucketOf(dup(0), dup(0)).bucket).toBe('alreadyThere');
    expect(bucketOf(bad(0, 'Can’t reach the server', true), dup(0)).bucket).toBe('added');
    expect(bucketOf(bad(0, 'Contact code taken'), dup(0)).bucket).toBe('alreadyThere');
  });

  it('not in Smart but correct: never sent is retry; said saved but missing is unexplained; refused by the server is a data issue', () => {
    expect(bucketOf(bad(0, STOPPED_MESSAGE, true), created(0)).bucket).toBe('retry');
    expect(bucketOf(bad(0, 'Can’t reach the server', true), created(0)).bucket).toBe('retry');
    expect(bucketOf(created(0), created(0)).bucket).toBe('unexplained');
    expect(bucketOf(dup(0), created(0)).bucket).toBe('unexplained');
    expect(bucketOf(bad(0, '2 PCS in stock, 5 needed'), created(0))).toEqual({ bucket: 'dataIssue', reason: '2 PCS in stock, 5 needed' });
  });

  it('not in Smart and needs a fix: a data issue with the reason; a check that got no answer is not taken as one', () => {
    expect(bucketOf(bad(0, 'No contact called X'), bad(0, 'No contact called X'))).toEqual({ bucket: 'dataIssue', reason: 'No contact called X' });
    // Checking again got no answer: the import's word stands.
    expect(bucketOf(created(0), bad(0, 'Can’t reach the server', true)).bucket).toBe('added');
    expect(bucketOf(bad(0, STOPPED_MESSAGE, true), bad(0, 'Can’t reach the server', true)).bucket).toBe('retry');
  });
});

describe('a sheet reconciled', () => {
  const imported = sheet(
    'f:sales',
    ['INV-1', 'INV-2', 'INV-3', 'INV-4', 'INV-5', 'INV-6'],
    [created(0), dup(1), bad(2, 'No contact called Ghost'), bad(3, STOPPED_MESSAGE, true), created(4), bad(5, 'Over the credit limit')],
    [
      { line: 9, message: 'INV-7: "31.13.2026" is not a date' },
      { line: 10, message: 'Left out with the rest of INV-7 (see line 9)' },
      { line: 11, message: 'Suppliers need the Purchases feature', kind: 'plan' },
    ],
    10,
  );
  const recheck = recheckOf(imported, [dup(0), dup(1), bad(2, 'No contact called Ghost'), created(3), created(4), created(5)]);
  const recon = reconcile({ imported: [imported], recheck: [recheck], at: new Date('2026-12-28T10:00:00Z') });
  const row = recon.rows[0];

  it('counts every record once, and the difference is exactly the sum of its reasons', () => {
    expect(row.read).toBe(8);
    expect(row.source).toBe(10);
    expect(row.sourceFrom).toBe('whenRead');
    expect(row.counts).toEqual({ added: 1, alreadyThere: 1, dataIssue: 3, planLimit: 1, retry: 1, unexplained: 1, notRead: 2 });
    expect(row.inSmart).toBe(2);
    expect(row.difference).toBe(8);
    const { dataIssue, planLimit, retry, unexplained, notRead } = row.counts;
    expect(dataIssue + planLimit + retry + unexplained + notRead).toBe(row.difference);
    expect(row.inSmart + row.difference).toBe(row.source);
  });

  it('lists every record not added, with its line, its number and why', () => {
    expect(row.items.find((i) => i.label === 'INV-3')).toMatchObject({ line: 4, bucket: 'dataIssue', reason: 'No contact called Ghost' });
    expect(row.items.find((i) => i.label === 'INV-5')).toMatchObject({ bucket: 'unexplained' });
    expect(row.items.find((i) => i.label === 'INV-6')).toMatchObject({ bucket: 'dataIssue', reason: 'Over the credit limit' });
    expect(row.items.find((i) => i.line === 9)?.reason).toMatch(/not a date/);
    expect(row.items.some((i) => i.line === 10)).toBe(false);
    expect(row.items.find((i) => i.bucket === 'notRead')?.reason).toMatch(/same number/);
  });

  it('is not settled while a record worth another try remains', () => {
    expect(retryCount(recon)).toBe(2);
    expect(recon.settled).toBe(false);
    expect(recon.totals.unverified).toBe(0);
  });

  it('a source counted again after the import wins over the count from when it was read', () => {
    const again = reconcile({ imported: [imported], recheck: [recheck], sourceCounts: { 'f:sales': 9 } });
    expect(again.rows[0]).toMatchObject({ source: 9, sourceFrom: 'recounted' });
    expect(again.rows[0].counts.notRead).toBe(1);
  });

  it('a file is its own source, and a sheet with everything in is all in Smart', () => {
    const clean = sheet('f:clean', ['A', 'B'], [created(0), dup(1)]);
    const r = reconcile({ imported: [clean], recheck: [recheckOf(clean, [dup(0), dup(1)])] });
    expect(r.rows[0]).toMatchObject({ source: 2, sourceFrom: 'file', inSmart: 2, difference: 0 });
    expect(r.settled).toBe(true);
  });

  it('records Smart could not be asked about again are counted as not verified', () => {
    const r = reconcile({ imported: [imported], recheck: [recheckOf(imported, [dup(0), bad(1, 'Can’t reach the server', true)])] });
    expect(r.rows[0].unverified).toBe(5);
    const none = reconcile({ imported: [imported] });
    expect(none.totals.unverified).toBe(6);
  });
});

describe('trying again', () => {
  const imported = sheet('f:sales', ['A', 'B', 'C', 'D'], [created(0), bad(1, STOPPED_MESSAGE, true), bad(2, 'No contact'), created(3)]);
  const recheck = recheckOf(imported, [dup(0), created(1), bad(2, 'No contact'), created(3)]);
  const recon = reconcile({ imported: [imported], recheck: [recheck] });

  it('sends only the records not sent or not found, never the settled or the ones to fix', () => {
    const prior = retryPrior(recon, [imported]);
    expect(prior['f:sales'].results.map((r) => r.status)).toEqual(['duplicate', 'created', 'duplicate', 'created']);
  });

  it('puts the retry’s answers over the import’s, for those records only', () => {
    const prior = retryPrior(recon, [imported]);
    const retried = sheet('f:sales', ['A', 'B', 'C', 'D'], [dup(0, 'Settled'), created(1), dup(2, 'Settled'), created(3)]);
    const merged = withRetry([imported], [retried], prior);
    expect(merged[0].sent.results.map((r) => r.status)).toEqual(['created', 'created', 'invalid', 'created']);
    const after = reconcile({ imported: merged, recheck: [recheckOf(imported, [dup(0), dup(1), bad(2, 'No contact'), dup(3)])] });
    expect(after.rows[0].counts).toMatchObject({ added: 3, dataIssue: 1, retry: 0, unexplained: 0 });
    expect(after.settled).toBe(true);
  });
});

describe('the downloaded reconciliation', () => {
  it('has the summary by kind with totals, and every record not added with why', () => {
    const imported = sheet('f:sales', ['A', 'B'], [created(0), bad(1, 'No contact')]);
    const recon = reconcile({ imported: [imported], recheck: [recheckOf(imported, [dup(0), bad(1, 'No contact')])] });
    const [summary, details] = reconciliationSheets(recon, 'Asha Traders');
    expect(summary.header).toContain('Difference');
    expect(summary.rows[0].slice(0, 9)).toEqual(['Sales invoices', 'Sales Invoices', '', '2', 'Records in the file', '1', '1', '0', '1']);
    expect(summary.rows[0].at(-1)).toBe('Every record accounted for');
    expect(summary.rows.at(-1)?.[0]).toBe('All');
    expect(details.rows).toEqual([['Sales invoices', 'Sales Invoices', '3', 'B', 'Needs a fix in the source', 'No contact']]);
  });
});
