import { describe, expect, it, vi } from 'vitest';
import { ITEMS, type Env } from './entities';
import { PENDING_RATE } from './masters';

/**
 * An item whose GST rate the same file adds carries a stand-in for the rate until the import has added it. A check
 * before the import cannot ask the server about it, and says it would be created. Once Smart has the rate (the check
 * that reconciles after the import), the item is asked about with the real rate, like any other: one already in Smart
 * is then found there, not reported missing.
 */
const sent: { taxCategoryId?: string; name: string }[][] = [];
vi.mock('./api', async (load) => {
  const real = await load<typeof import('./api')>();
  return {
    ...real,
    api: () => ({
      POST: async (_path: string, opts: { body: { rows: { taxCategoryId?: string; name: string }[] } }) => {
        sent.push(opts.body.rows);
        return { data: { created: 0, skipped: opts.body.rows.length, results: opts.body.rows.map((_, index) => ({ index, status: 'duplicate', issues: [{ message: 'Same name as an item already there' }] })) } };
      },
    }),
  };
});

const env = (rates: { id: string; rate: number }[]): Env => ({
  companyId: 'cmp_1',
  ctx: { currency: 'INR', taxCategories: rates as never, trackInventory: false, accounts: [], fiscalYearStartMonth: 4 },
  pending: { parties: new Set(), items: new Set(), accounts: new Set() },
  rejected: { parties: new Map() },
  options: {},
});
const items = [
  { name: 'Cashew nuts', sku: 'CN-1', taxCategoryId: `${PENDING_RATE}3` },
  { name: 'Steel rod', sku: 'SR-1', taxCategoryId: 'gst18' },
];

describe('an item on a rate the same file adds', () => {
  it('before the import (Smart lacks the rate): said to be created, not asked about', async () => {
    sent.length = 0;
    const r = await ITEMS.send(items, true, env([{ id: 'gst18', rate: 18 }]));
    expect(r.results[0]).toEqual({ index: 0, status: 'created' });
    expect(sent.flat().map((x) => x.name)).toEqual(['Steel rod']);
  });

  it('after the import (Smart has the rate): asked about with the real rate, and found already there', async () => {
    sent.length = 0;
    const r = await ITEMS.send(items, true, env([{ id: 'gst18', rate: 18 }, { id: 'gst3', rate: 3 }]));
    expect(sent.flat()).toEqual([expect.objectContaining({ name: 'Cashew nuts', taxCategoryId: 'gst3' }), expect.objectContaining({ name: 'Steel rod' })]);
    expect(r.results.map((x) => x.status)).toEqual(['duplicate', 'duplicate']);
  });

  it('a stand-in rate is never taken for the real one', async () => {
    sent.length = 0;
    const r = await ITEMS.send(items, true, env([{ id: 'gst18', rate: 18 }, { id: `${PENDING_RATE}3`, rate: 3 }]));
    expect(r.results[0]).toEqual({ index: 0, status: 'created' });
  });
});
