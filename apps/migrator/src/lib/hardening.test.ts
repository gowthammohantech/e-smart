import { describe, expect, it } from 'vitest';
import { delimiterOf, parseDelimited, withoutTitleRows } from './sheets';
import { CONTACTS, ITEMS, inChunks, shape, tally, type Ctx, type SendResult } from './entities';
import { overdrawn, SALES, SALES_RETURNS } from './transactions';
import { parsePlans } from './run';
import type { SheetPlan } from '../types';

const ctx: Ctx = { currency: 'INR', taxCategories: [{ id: 'tax18', rate: 18 }, { id: 'tax0', rate: 0 }] as never, trackInventory: true, accounts: [], fiscalYearStartMonth: 4 };
const ok = (n: number): SendResult => tally(Array.from({ length: n }, (_, index) => ({ index, status: 'created' as const })));

describe('one bad row costs only itself', () => {
  it('a chunk the server refuses as a whole is split until the bad row is alone', async () => {
    const values = Array.from({ length: 10 }, (_, i) => i);
    const sent: number[][] = [];
    const out = await inChunks(values, async (chunk) => {
      sent.push(chunk as number[]);
      if ((chunk as number[]).includes(6)) {
        if (chunk.length === 1) throw new Error('boom');
        throw new Error('batch refused');
      }
      return ok(chunk.length);
    }, 5);
    expect(out.created).toBe(9);
    expect(out.invalid).toBe(1);
    expect(out.results[6]).toMatchObject({ index: 6, status: 'invalid', message: expect.stringContaining('boom') });
    expect(out.results.map((r) => r.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
  it('answers from the server keep their rows in order', () => {
    expect(shape({ created: 1, results: [{ index: 0, status: 'created' }] }).created).toBe(1);
  });
});

describe('files as people save them', () => {
  it('reads a semicolon file', () => {
    expect(delimiterOf('Name;Type;Phone\nA;Customer;1')).toBe(';');
    expect(parseDelimited('﻿Name;Type\n"A, Inc";Customer')).toEqual([['Name', 'Type'], ['A, Inc', 'Customer']]);
  });
  it('a comma inside quotes is not a separator', () => {
    expect(delimiterOf('Name,Type\n"A;B",Customer')).toBe(',');
  });
  it('drops title rows above the header', () => {
    expect(withoutTitleRows([['Some title', '', ''], ['', '', ''], ['Name', 'Type', 'City'], ['A', 'Customer', 'Pune']])[0]).toEqual(['Name', 'Type', 'City']);
    expect(withoutTitleRows([['Name', 'Type'], ['A', 'Customer']])).toHaveLength(2);
  });
});

describe('what Smart refuses is said at the check', () => {
  const contact = (extra: Record<string, string>) => {
    const header = ['Type', 'Name', 'State', 'PIN Code', 'Credit Limit'];
    const rows = [header, ['Customer', extra.name ?? 'Asha', extra.state ?? '', extra.pin ?? '', extra.limit ?? '']];
    return CONTACTS.parse(rows, CONTACTS.guess(header), ctx, {});
  };
  it('a bad PIN and a name that is too long are left out with a reason', () => {
    expect(contact({ pin: '12' }).errors[0].message).toMatch(/PIN code/);
    // A state we do not know is not a reason to leave a contact out (foreign contacts have none of ours).
    expect(contact({ state: 'United States' }).records).toHaveLength(1);
    expect(contact({ name: 'X'.repeat(300) }).errors[0].message).toMatch(/200/);
    expect(contact({ state: 'Maharashtra', pin: '411001' }).records).toHaveLength(1);
  });
  it('a negative price says so', () => {
    const rows = [['Name', 'Sale Price'], ['Widget', '-5']];
    expect(ITEMS.parse(rows, ITEMS.guess(rows[0]), ctx, {}).errors[0].message).toMatch(/can’t be negative/);
  });
  const sales = (lines: string[][], entity = SALES) => {
    const header = ['Invoice No', 'Date', 'Customer', 'Item', 'Qty', 'Rate', 'GST %'];
    return entity.parse([header, ...lines], entity.guess(header), ctx, {});
  };
  it('a date in the future, a huge quantity and a negative rate are left out', () => {
    expect(sales([['A1', '31/12/2099', 'Asha', 'W', '1', '10', '18']]).errors[0].message).toMatch(/future/);
    expect(sales([['A1', '31/03/2026', 'Asha', 'W', '1000000000', '10', '18']]).errors[0].message).toMatch(/slip/);
    expect(sales([['A1', '31/03/2026', 'Asha', 'W', '1', '-3', '18']]).errors[0].message).toMatch(/can’t be negative/);
  });
  it('a sales return keeps the invoice it is against', () => {
    const header = ['Credit Note No', 'Date', 'Customer', 'Item', 'Qty', 'Rate', 'GST %', 'Original Invoice No', 'Original Invoice Date'];
    const out = SALES_RETURNS.parse([header, ['CN1', '31/03/2026', 'Asha', 'W', '1', '10', '18', 'INV-9', '15/03/2026']], SALES_RETURNS.guess(header), ctx, {});
    expect(out.records[0].value).toMatchObject({ originalNumber: 'INV-9', originalDate: '2026-03-15' });
  });
});

describe('cash and bank accounts cannot go below zero', () => {
  const env = { options: {} } as never;
  const cash = { id: 'a1', name: 'Cash', type: 'cash', balanceMinor: 100_00 };
  it('money in goes first, then money out oldest first, and the row that overdraws is named', () => {
    const bad = overdrawn(env, [
      { index: 0, account: cash, out: true, minor: 80_00, date: '2026-01-01' },
      { index: 1, account: cash, out: true, minor: 50_00, date: '2026-01-02' },
      { index: 2, account: cash, out: false, minor: 10_00, date: '2026-01-03' },
    ]);
    expect([...bad.keys()]).toEqual([1]);
    expect(bad.get(1)).toMatch(/Cash would hold/);
  });
});

describe('stock is counted from the oldest document in the same file', () => {
  it('an item added by the file is dated back to its oldest invoice', () => {
    const plan = (id: string, entity: SheetPlan['entity'], rows: string[][]): SheetPlan => ({ id, fileName: 'f.xlsx', sheet: { name: id, rows }, entity, mapping: (entity === 'items' ? ITEMS : SALES).guess(rows[0]), options: entity === 'items' ? { stockDate: '2026-04-01' } : {} }) as SheetPlan;
    const plans = [plan('Items', 'items', [['Name', 'Opening Stock', 'GST %'], ['Widget', '5', '18']]), plan('Sales', 'sales', [['Invoice No', 'Date', 'Customer', 'Item', 'Qty', 'Rate', 'GST %'], ['A1', '15/02/2024', 'Asha', 'Widget', '1', '10', '18']])];
    const [items] = parsePlans(plans, { ctx });
    expect((items!.records[0].value as { openingStockDate: string }).openingStockDate).toBe('2024-02-15');
  });
});
