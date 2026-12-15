import { describe, expect, it } from 'vitest';
import type { TaxCategory } from '@esmart/core/types';
// The server's own sheet builders: what they write is read here by the Migrator's own parsers, so a column renamed on
// either side fails this test instead of quietly going unmatched in the app.
import { accountsSheet, contactsSheet, invoicesPreview, itemsSheet, openingsSheet, paymentsSheet, purchaseOrdersSheet, purchasesSheet, quotesSheet, salesReturnsSheet, salesSheet } from '../../../api/src/modules/migration/connectors/elixirBooks/shape';
import type { Dataset } from './connect';
import { ENTITIES, type Ctx } from './entities';
import { canBring, defaultPicks, plansFromFindings, recordsChosen, targetOf } from './findings';
import { parsePlans } from './run';

const ctx: Ctx = {
  currency: 'INR',
  trackInventory: false,
  taxCategories: [0, 5, 12, 18, 28].map((rate) => ({ id: `tax_${rate}`, companyId: 'c', name: `GST ${rate}%`, rate, type: 'gst', effectiveFrom: '2020-01-01' }) as unknown as TaxCategory),
  accounts: [],
  fiscalYearStartMonth: 4,
  modules: ['sales'],
  planName: 'Free',
};

// Records as the legacy platform holds them: capital letters, ids, a discount as an amount.
const parties = [
  { id: 'p1', name: 'NIPPON PAINTS', gstin: '32AACFN3331K1ZL', pan: 'AACFN3331K', line1: '1/647', city: 'ADIMALY', state: 'Kerala', pin: '673005', creditLimit: 500000, creditDays: 30 },
  { id: 'p2', name: 'NESAMANI PAINTING', line1: 'Annai indra nagar', city: 'CHENNAI', state: 'Tamil Nadu', pin: '600097' },
];
const invoices = [
  { id: 'i1', number: 'BP_01_25-26', date: '2025-11-07', party: 'NIPPON PAINTS', gstin: '32AACFN3331K1ZL', paymentType: 'CREDIT SALES', creditDays: 30, net: 41300 },
  { id: 'i2', number: 'BP_02_25-26', date: '2025-11-13', party: 'NESAMANI PAINTING', paymentType: 'CASH SALES', net: 16815 },
];
const lines = [
  { invoiceId: 'i1', row: 1, itemId: 'it1', item: 'Exterior Paint', qty: 100, unit: 'LTR', rate: 350, taxText: '18 %', hsn: '28211010' },
  { invoiceId: 'i2', row: 1, itemId: 'it1', item: 'Exterior Paint', qty: 50, unit: 'LTR', rate: 300, discountPercent: 5, taxText: '18 %', hsn: '28211010' },
];
const items = [{ id: 'it1', code: 'EXT-1', name: 'Exterior Paint', kind: 'GOODS', salePrice: 0, purchasePrice: 0 }];

const itemsList = itemsSheet(items, lines);
const datasets: Dataset[] = [
  { id: 'customers', title: 'Customers', count: 2, targets: [{ entity: 'contacts', label: 'Customers', sheet: contactsSheet(parties) }] },
  { id: 'items', title: 'Items & services', count: 1, targets: [{ entity: 'items', label: 'Items & services', sheet: itemsList }] },
  {
    id: 'invoices',
    title: 'Sales invoices',
    count: 2,
    preview: invoicesPreview(invoices),
    targets: [
      { entity: 'sales', label: 'As normal invoices', sheet: salesSheet(invoices, lines) },
      { entity: 'openings', label: 'As opening invoices', sheet: openingsSheet(invoices) },
    ],
  },
];

describe('what a connected platform found, turned into sheet plans', () => {
  it('selects everything found, each saved the way the server suggests first', () => {
    const picks = defaultPicks(datasets);
    expect(picks).toEqual({ customers: { include: true, target: 0 }, items: { include: true, target: 0 }, invoices: { include: true, target: 0 } });
    expect(recordsChosen(datasets, picks)).toBe(5);
    expect(targetOf(datasets[2], picks).entity).toBe('sales');
  });

  it('leaves a kind with nothing found unselected', () => {
    expect(defaultPicks([{ ...datasets[0], count: 0 }])).toEqual({ customers: { include: false, target: 0 } });
  });

  it('gives a plan for each chosen kind, its kind of data already known and every column matched', () => {
    const plans = plansFromFindings('Elixir Books', datasets, defaultPicks(datasets), ctx);
    expect(plans.map((p) => p.entity)).toEqual(['contacts', 'items', 'sales']);
    for (const plan of plans) {
      const entity = ENTITIES.find((e) => e.id === plan.entity)!;
      expect(plan.fileName).toBe('Elixir Books');
      for (const f of entity.fields.filter((f) => f.required)) expect(plan.mapping[f.key], `${plan.entity}.${f.key} is matched`).toBeDefined();
      for (const f of entity.fields) expect(plan.mapping[f.key], `${plan.entity}.${f.key} is matched`).toBeDefined();
    }
  });

  it('is read by the same parsers a spreadsheet is, with nothing wrong with any row', () => {
    const plans = plansFromFindings('Elixir Books', datasets, defaultPicks(datasets), ctx);
    const parsed = parsePlans(plans, { ctx });
    expect(parsed.map((p) => p?.errors)).toEqual([[], [], []]);
    expect(parsed.map((p) => p?.records.length)).toEqual([2, 1, 2]);
    // The invoice that gave 5% off a line is read as that, and the credit sale carries its due date.
    const docs = parsed[2]!.records.map((r) => r.value as { number: string; dueDate?: string; lines: { discount: number; taxRate?: number }[] });
    expect(docs.find((d) => d.number === 'BP_01_25-26')?.dueDate).toBe('2025-12-07');
    expect(docs.find((d) => d.number === 'BP_02_25-26')?.lines[0]).toMatchObject({ discount: 5, taxRate: 18 });
  });

  it('puts the invoices where the person says: as opening balances instead of as normal invoices', () => {
    const picks = { ...defaultPicks(datasets), invoices: { include: true, target: 1 } };
    const plans = plansFromFindings('Elixir Books', datasets, picks, ctx);
    expect(plans.map((p) => p.entity)).toEqual(['contacts', 'items', 'openings']);
    const parsed = parsePlans(plans, { ctx });
    expect(parsed[2]?.errors).toEqual([]);
    expect(parsed[2]?.records.map((r) => (r.value as { number: string; kind: string }).number)).toEqual(['BP_01_25-26', 'BP_02_25-26']);
    expect(parsed[2]?.records.every((r) => (r.value as { kind: string }).kind === 'openingInvoice')).toBe(true);
  });

  it('counts items from the day before the oldest invoice that uses them, so no invoice is dated before its items', () => {
    const asInvoices = plansFromFindings('Elixir Books', datasets, defaultPicks(datasets), ctx);
    expect(asInvoices.find((p) => p.entity === 'items')?.options.stockDate).toBe('2025-11-06');
    // Opening balances are not documents that use items: the items keep the usual start.
    const asOpenings = plansFromFindings('Elixir Books', datasets, { ...defaultPicks(datasets), invoices: { include: true, target: 1 } }, ctx);
    expect(asOpenings.find((p) => p.entity === 'items')?.options.stockDate).toMatch(/^\d{4}-04-01$/);
  });

  it('leaves out what the person unticks, and a choice out of range falls back to the first way', () => {
    const picks = { ...defaultPicks(datasets), items: { include: false, target: 0 }, invoices: { include: true, target: 9 } };
    expect(plansFromFindings('Elixir Books', datasets, picks, ctx).map((p) => p.entity)).toEqual(['contacts', 'sales']);
    expect(recordsChosen(datasets, picks)).toBe(4);
  });

  it('brings nothing over from a sheet with a header and no rows', () => {
    const empty: Dataset[] = [{ id: 'customers', title: 'Customers', count: 1, targets: [{ entity: 'contacts', label: 'Customers', sheet: contactsSheet([]) }] }];
    expect(plansFromFindings('Elixir Books', empty, defaultPicks(empty), ctx)).toEqual([]);
  });

  it('lists every invoice for the person to look over', () => {
    expect(datasets[2].preview).toEqual({
      columns: ['Invoice', 'Date', 'Customer', 'Amount'],
      rows: [
        ['BP_01_25-26', '2025-11-07', 'NIPPON PAINTS', '41300'],
        ['BP_02_25-26', '2025-11-13', 'NESAMANI PAINTING', '16815'],
      ],
    });
  });
});

describe('what the plan does not include is shown, never selectable', () => {
  const lockedOne = (id: string, title: string): Dataset => ({ id, title, count: 1, access: { state: 'locked', requires: 'Smart Pro', message: 'Included in Smart Pro.' }, targets: [] });
  const locked = lockedOne('purchaseBills', 'Purchase bills');
  const alsoLocked = lockedOne('paymentsMade', 'Payments made');
  const all = [...datasets, locked, alsoLocked];

  it('selects only what can be brought', () => {
    const picks = defaultPicks(all);
    expect(picks.purchaseBills.include).toBe(false);
    expect(picks.paymentsMade.include).toBe(false);
    expect(picks.customers.include).toBe(true);
    expect(all.filter(canBring).map((d) => d.id)).toEqual(['customers', 'items', 'invoices']);
  });

  it('even if one is ticked, it is never planned or counted', () => {
    const picks = { ...defaultPicks(all), purchaseBills: { include: true, target: 0 }, paymentsMade: { include: true, target: 0 } };
    expect(plansFromFindings('Elixir Books', all, picks, ctx).map((p) => p.entity)).toEqual(['contacts', 'items', 'sales']);
    expect(recordsChosen(all, picks)).toBe(2 + 1 + 2);
  });

  it('a purchase bill sheet is read by the Purchases parser', () => {
    const bills = [{ id: 'b1', number: 'PB-1', date: '2025-11-07', party: 'BOLT SUPPLIES', gstin: '32AACFN3331K1ZL', reference: 'S-99', net: 1180 }];
    const billLines = [{ invoiceId: 'b1', row: 1, item: 'Exterior Paint', qty: 10, unit: 'LTR', rate: 100, taxText: '18 %' }];
    const proCtx: Ctx = { ...ctx, modules: ['purchases'] };
    const sheet = purchasesSheet(bills, billLines);
    const entity = ENTITIES.find((e) => e.id === 'purchases')!;
    const parsed = entity.parse(sheet.rows, entity.guess(sheet.rows[0]), proCtx, {});
    expect(parsed.errors).toEqual([]);
    expect(parsed.records).toHaveLength(1);
  });
});

describe('every other kind of record the server reads is read by a Migrator parser', () => {
  const docs = [{ id: 'd1', number: 'X-1', date: '2025-11-07', party: 'NIPPON PAINTS', gstin: '32AACFN3331K1ZL', reference: 'Damaged', net: 118 }];
  const docLines = [{ invoiceId: 'd1', row: 1, item: 'Exterior Paint', qty: 1, unit: 'LTR', rate: 100, taxText: '18 %' }];
  const read = (entityId: string, sheet: { rows: string[][] }, c: Ctx = ctx) => {
    const entity = ENTITIES.find((e) => e.id === entityId)!;
    return entity.parse(sheet.rows, entity.guess(sheet.rows[0]), c, {});
  };

  it.each([
    ['quotes', quotesSheet(docs, docLines)],
    ['salesReturns', salesReturnsSheet(docs, docLines)],
  ])('%s', (id, sheet) => {
    const out = read(id, sheet);
    expect(out.errors).toEqual([]);
    expect(out.records).toHaveLength(1);
  });

  it('purchase orders', () => {
    const out = read('purchaseOrders', purchaseOrdersSheet(docs, docLines), { ...ctx, modules: ['purchases'] });
    expect(out.errors).toEqual([]);
    expect(out.records).toHaveLength(1);
  });

  it('receipts and payments made', () => {
    const list = [{ id: 'r1', number: 'RE-1', date: '2025-11-07', party: 'NIPPON PAINTS', gstin: '32AACFN3331K1ZL', amount: 500, method: 'BANK' }];
    for (const dir of ['Received', 'Paid'] as const) {
      const out = read('payments', paymentsSheet(dir, list));
      expect(out.errors).toEqual([]);
      expect(out.records).toHaveLength(1);
    }
  });

  it('bank accounts: those with their details are read, one without says what is missing', () => {
    const out = read('accounts', accountsSheet([{ id: 'a1', bank: 'HDFC', branch: 'RR NAGAR', number: '1000001452', ifsc: 'HDFC0001039', kind: 'BANK' }, { id: 'a2', bank: '', number: '32398002235', kind: 'BANK' }]));
    expect(out.records).toHaveLength(1);
    expect(out.errors).toHaveLength(1);
    expect(out.errors[0].message).toMatch(/needs the bank name, the branch, the IFSC/);
  });

  it('transporters are read as other contacts', () => {
    const out = read('contacts', contactsSheet([{ id: 't1', name: 'SRS TRAVELS' }], 'General'));
    expect(out.errors).toEqual([]);
    expect((out.records[0].value as { kind: string }).kind).toBe('general');
  });
});
