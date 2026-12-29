import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendTiming } from './kit';

/**
 * A big business is read a page at a time. What the Migrator ends up with must hold every record, as if it had come in
 * one go: each page's rows added to the right sheet, header once, nothing left asking for more.
 */
type Body = { connection: string; dataset?: string; cursor?: string };
const asked: Body[] = [];
let dropFirstPage = false;
let twoKinds = false;
const bills = (numbers: string[], next?: string) => ({ id: 'purchaseBills', title: 'Purchase bills', count: 3, access: { state: 'available' }, targets: [{ entity: 'purchases', label: 'As purchase bills', sheet: sheet('Purchase Invoices', ['Bill No', 'Date', 'Supplier', 'Item'], numbers.map((n) => [n, '2025-04-01', 'Kumar', 'Rod'])) }], ...(next && { next }) });

const sheet = (name: string, header: string[], rows: string[][]) => ({ name, rows: [header, ...rows] });
const SALES = ['Invoice No', 'Date', 'Customer', 'Item'];
const OPENINGS = ['Type', 'Party', 'Number', 'Amount'];
const invoices = (numbers: string[], next?: string) => ({
  id: 'invoices',
  title: 'Sales invoices',
  count: 4,
  access: { state: 'available' },
  targets: [
    { entity: 'sales', label: 'As normal invoices', sheet: sheet('Sales Invoices', SALES, numbers.flatMap((n) => [[n, '2025-04-01', 'Asha', 'Rod'], [n, '2025-04-01', 'Asha', 'Pipe']])) },
    { entity: 'openings', label: 'As opening invoices', sheet: sheet('Opening Balances', OPENINGS, numbers.map((n) => ['Invoice', 'Asha', n, '100'])) },
  ],
  ...(next && { next }),
});

function answer(body: Body) {
  if (!body.dataset) {
    return {
      source: 'elixir-books',
      business: 'Business 047',
      skipped: [],
      datasets: [{ id: 'customers', title: 'Customers', count: 1, access: { state: 'available' }, targets: [{ entity: 'contacts', label: 'Customers', sheet: sheet('Contacts', ['Type', 'Name'], [['Customer', 'Asha']]) }] }, invoices(['INV-1', 'INV-2'], 'page-2'), ...(twoKinds ? [bills(['B-1'], 'bill-2')] : [])],
    };
  }
  if (body.dataset === 'purchaseBills') return { source: 'elixir-books', business: 'Business 047', skipped: [], datasets: [body.cursor === 'bill-2' ? bills(['B-2'], 'bill-3') : bills(['B-3'])] };
  if (body.cursor === 'page-2') return { source: 'elixir-books', business: 'Business 047', skipped: [], datasets: [invoices(['INV-3'], 'page-3')] };
  return { source: 'elixir-books', business: 'Business 047', skipped: [], datasets: [invoices(['INV-4'])] };
}

vi.mock('./api', async (load) => {
  const real = await load<typeof import('./api')>();
  return {
    ...real,
    api: () => ({
      POST: async (_path: string, opts: { body: Body }) => {
        asked.push(opts.body);
        if (dropFirstPage && opts.body.cursor === 'page-2') {
          dropFirstPage = false;
          throw new TypeError('Failed to fetch');
        }
        return { data: answer(opts.body) };
      },
    }),
  };
});

const real = { ...sendTiming };
beforeEach(() => {
  asked.length = 0;
  twoKinds = false;
  sendTiming.sleep = async () => {};
});
afterEach(() => Object.assign(sendTiming, real));

describe('reading a business page by page', () => {
  it('asks for each next page and adds its rows to the right sheets, so every record is there', async () => {
    const { extractSource } = await import('./connect');
    const progress: number[] = [];
    const found = await extractSource('cmp_1', 'elixir-books', 'conn', (p) => progress.push(p.done));
    expect(asked).toEqual([
      { connection: 'conn' },
      { connection: 'conn', dataset: 'invoices', cursor: 'page-2' },
      { connection: 'conn', dataset: 'invoices', cursor: 'page-3' },
    ]);
    const inv = found.datasets.find((d) => d.id === 'invoices')!;
    expect(inv.next).toBeUndefined();
    const sales = inv.targets[0].sheet.rows;
    expect(sales[0]).toEqual(SALES);
    expect(sales.slice(1).map((r) => r[0])).toEqual(['INV-1', 'INV-1', 'INV-2', 'INV-2', 'INV-3', 'INV-3', 'INV-4', 'INV-4']);
    expect(inv.targets[1].sheet.rows.slice(1).map((r) => r[2])).toEqual(['INV-1', 'INV-2', 'INV-3', 'INV-4']);
    // A dataset that came whole is left as it was.
    expect(found.datasets[0].targets[0].sheet.rows).toHaveLength(2);
    expect(progress).toEqual([2, 3]);
  });

  it('a page the server could not be reached for is asked again, not lost', async () => {
    const { extractSource } = await import('./connect');
    dropFirstPage = true;
    const found = await extractSource('cmp_1', 'elixir-books', 'conn');
    expect(asked.filter((b) => b.cursor === 'page-2')).toHaveLength(2);
    expect(found.datasets.find((d) => d.id === 'invoices')!.targets[1].sheet.rows).toHaveLength(5);
  });

  it('two kinds read side by side each get all their own pages, in order, in their own sheets', async () => {
    const { extractSource } = await import('./connect');
    twoKinds = true;
    const found = await extractSource('cmp_1', 'elixir-books', 'conn');
    expect(asked.filter((b) => b.dataset === 'invoices').map((b) => b.cursor)).toEqual(['page-2', 'page-3']);
    expect(asked.filter((b) => b.dataset === 'purchaseBills').map((b) => b.cursor)).toEqual(['bill-2', 'bill-3']);
    const inv = found.datasets.find((d) => d.id === 'invoices')!;
    const bill = found.datasets.find((d) => d.id === 'purchaseBills')!;
    expect(inv.targets[1].sheet.rows.slice(1).map((r) => r[2])).toEqual(['INV-1', 'INV-2', 'INV-3', 'INV-4']);
    expect(bill.targets[0].sheet.rows.slice(1).map((r) => r[0])).toEqual(['B-1', 'B-2', 'B-3']);
    expect(found.datasets.every((d) => d.next === undefined)).toBe(true);
  });
});
