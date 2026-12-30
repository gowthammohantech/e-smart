import { beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetLookups } from './lookups';
import { alongsideFor, DRAFTS_PER_CALL, perCall, SALES } from './transactions';
import type { Env } from './kit';

/**
 * The speed changes send the same rows in bigger or more side-by-side calls. They must not change a single outcome:
 * the same rows created, the same ones skipped as already there, the same ones refused with the same reason.
 */
const batches: number[] = [];

vi.mock('./api', async (load) => {
  const real = await load<typeof import('./api')>();
  return {
    ...real,
    api: () => ({
      GET: async (path: string) => {
        if (path.endsWith('/parties')) return { data: { data: [{ id: 'pty_1', name: 'Sharma Traders', kind: 'customer' }] } };
        return { data: { data: [] } };
      },
      // The server's answer for each document depends only on that document, as the real import's does.
      POST: async (_path: string, opts: { body: { documents: { reference: string }[] } }) => {
        batches.push(opts.body.documents.length);
        const results = opts.body.documents.map((d, index) =>
          d.reference.endsWith('7') ? { index, status: 'duplicate', issues: [{ message: `${d.reference} is already in the books for this party.` }] } : d.reference.endsWith('3') ? { index, status: 'invalid', issues: [{ message: 'The period is closed' }] } : { index, status: 'created' },
        );
        return { data: { created: results.filter((r) => r.status === 'created').length, results } };
      },
    }),
  };
});

const env = (save: 'issue' | 'draft'): Env => ({
  companyId: 'cmp_1',
  ctx: { currency: 'INR', taxCategories: [{ id: 'tax18', rate: 18 }] as never, trackInventory: false, accounts: [], fiscalYearStartMonth: 4 },
  pending: { parties: new Set(), items: new Set(), accounts: new Set() },
  rejected: { parties: new Map() },
  options: { save },
});
const invoices = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ kind: 'invoice', number: `INV-${i + 1}`, date: '2026-04-01', party: 'Sharma Traders', lines: [{ name: 'Steel rod', quantity: 1, rate: { minor: 10_000, currency: 'INR' }, discount: 0, taxRate: 18 }] }));

beforeEach(() => {
  batches.length = 0;
  forgetLookups();
});

describe('bigger calls, and drafts side by side, change nothing but the number of calls', () => {
  it('documents go 250 to a call; payments and expenses stay at 100; only drafts go side by side, and only when no two are the same document', () => {
    expect(DRAFTS_PER_CALL).toBe(250);
    expect(perCall('documents', [{ body: { status: 'draft' } }, { body: { status: 'draft' } }])).toBe(250);
    expect(perCall('documents', [{ body: { status: 'draft' } }, { body: { status: 'issued' } }])).toBe(250);
    expect(alongsideFor('documents', [{ body: { status: 'draft', partyId: 'p1', reference: 'A' } }, { body: { status: 'draft', partyId: 'p1', reference: 'B' } }])).toBe(3);
    expect(alongsideFor('documents', [{ body: { status: 'draft', partyId: 'p1', reference: 'A-1' } }, { body: { status: 'draft', partyId: 'p1', reference: 'a 1' } }])).toBe(1);
    expect(alongsideFor('documents', [{ body: { status: 'issued', partyId: 'p1', reference: 'A' } }])).toBe(1);
    expect(alongsideFor('payments', [{ body: {} }])).toBe(1);
    expect(perCall('payments', [{ body: {} }])).toBe(100);
    expect(perCall('expenses', [{ body: {} }])).toBe(100);
    expect(perCall('documents', [])).toBe(100);
  });

  it('600 drafts in 3 calls side by side give every row the same outcome as 600 issued in 3 calls one after another', async () => {
    const drafts = await SALES.send(invoices(600), false, env('draft'));
    expect([...batches].sort((a, b) => b - a)).toEqual([250, 250, 100]);
    batches.length = 0;
    forgetLookups();
    const issued = await SALES.send(invoices(600), false, env('issue'));
    expect(batches).toEqual([250, 250, 100]);

    expect(drafts.results).toEqual(issued.results);
    expect({ created: drafts.created, skipped: drafts.skipped, invalid: drafts.invalid }).toEqual({ created: issued.created, skipped: issued.skipped, invalid: issued.invalid });
    // Every tenth number ends in 3 or 7: refused, or already there, with the server's own words, at its own row.
    expect(drafts.skipped).toBe(60);
    expect(drafts.invalid).toBe(60);
    expect(drafts.results[6]).toEqual({ index: 6, status: 'duplicate', message: 'INV-7 is already in the books for this party.' });
    expect(drafts.results[2]).toEqual({ index: 2, status: 'invalid', message: 'The period is closed' });
    expect(drafts.results[0]).toEqual({ index: 0, status: 'created' });
  });
});
