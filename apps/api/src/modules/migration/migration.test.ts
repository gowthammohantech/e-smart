import { describe, expect, it } from 'vitest';
import { CONNECTION_TTL_MS, openConnection, sealConnection } from './connection';
import { addDays, cleanEmail, cleanPan, cleanPin, contactsSheet, discountPercent, hsnDigits, itemsSheet, onePhone, openingsSheet, plain, purchasesSheet, salesSheet, smartUnit, taxPercent, titleCase, upTo, type LegacyInvoice, type LegacyLine } from './connectors/elixirBooks/shape';
import { accessFor } from './plans';
import { TENANT_DB } from './connectors/elixirBooks/legacyDb';

const SECRET = 'test-secret-test-secret-test-secret-0123';
const scope = { companyId: 'cmp_1', userId: 'usr_1' };
const now = new Date('2026-12-07T10:00:00Z');

describe('connection pass', () => {
  const seal = () => sealConnection(SECRET, { source: 'elixir-books', ref: 'elxr_2_0_c047', email: 'a@b.in', scope, now });

  it('opens for the person and business it was made for', () => {
    expect(openConnection(SECRET, seal(), { source: 'elixir-books', scope, now })).toEqual({ ref: 'elxr_2_0_c047', email: 'a@b.in' });
  });

  it('refuses another business, another person, another source, a later time, a wrong key and a tampered pass', () => {
    const token = seal();
    const open = (over: Partial<Parameters<typeof openConnection>[2]> = {}, secret = SECRET, t = token) => () => openConnection(secret, t, { source: 'elixir-books', scope, now, ...over });
    expect(open({ scope: { ...scope, companyId: 'cmp_2' } })).toThrow(/expired/);
    expect(open({ scope: { ...scope, userId: 'usr_2' } })).toThrow(/expired/);
    expect(open({ source: 'tally' })).toThrow(/expired/);
    expect(open({ now: new Date(now.getTime() + CONNECTION_TTL_MS + 1) })).toThrow(/expired/);
    expect(open({}, 'another-secret-another-secret-0123456789')).toThrow(/expired/);
    const [body, sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), ref: 'elxr_2_0_c001' })).toString('base64url');
    expect(open({}, SECRET, `${forged}.${sig}`)).toThrow(/expired/);
    expect(open({}, SECRET, 'garbage')).toThrow(/expired/);
    expect(open({}, SECRET, `${body}.${sig}.x`)).toThrow(/expired/);
  });
});

describe('tenant database names', () => {
  it('lets only the platform’s own tenants into a query', () => {
    expect(TENANT_DB.test('elxr_2_0_c047')).toBe(true);
    expect(TENANT_DB.test('elixir_booksv2_0')).toBe(true);
    for (const bad of ['elxr_2_0_maincopy', 'elixir_booksadmin', 'elixir_booksv2_0x', 'Elixir_BooksV2_0 ', 'mysql', 'elxr_2_0_c047`; DROP DATABASE x; --', 'elxr_2_0_c47', ' elxr_2_0_c047', 'elxr_2_0_c047\n']) {
      expect(TENANT_DB.test(bad)).toBe(false);
    }
  });
});

describe('reading legacy records as the Migrator’s sheets', () => {
  const invoice = (over: Partial<LegacyInvoice> = {}): LegacyInvoice => ({ id: 'i1', number: 'BP_01_25-26', date: '2025-11-07', party: 'NIPPON PAINTS', gstin: '32AACFN3331K1ZL', paymentType: 'CREDIT SALES', creditDays: 30, net: 41300, ...over });
  const line = (over: Partial<LegacyLine> = {}): LegacyLine => ({ invoiceId: 'i1', row: 1, itemId: 'it1', item: 'Exterior Paint - White_1', qty: 100, unit: 'LTR', rate: 350, taxText: '18 %', hsn: '28211010', ...over });

  it('lays contacts out under the template’s headers, customers only, every balance left at zero', () => {
    const sheet = contactsSheet([
      { id: '1', name: 'NIPPON PAINTS', gstin: '32aacfn3331k1zl', pan: 'AACFN3331K', line1: '1/647', line2: 'EXHIBITION ROAD', line3: 'WEST HILL', city: 'ADIMALY', state: 'Tamil Nadu', pin: '673005', creditLimit: 500000, creditDays: 30 },
      { id: '2', name: '   ' },
    ]);
    expect(sheet.rows[0]).toEqual(['Type', 'Name', 'Display Name', 'Code', 'GSTIN', 'PAN', 'Email', 'Phone', 'Address Line 1', 'Address Line 2', 'City', 'State', 'PIN Code', 'Country', 'Opening Balance', 'Dr/Cr', 'Credit Limit', 'Credit Days', 'Notes']);
    expect(sheet.rows).toHaveLength(2);
    const row = sheet.rows[1];
    expect(row).toHaveLength(sheet.rows[0].length);
    expect(row.slice(0, 2)).toEqual(['Customer', 'NIPPON PAINTS']);
    expect(row[4]).toBe('32AACFN3331K1ZL');
    expect(row[9]).toBe('EXHIBITION ROAD, WEST HILL');
    expect(row[10]).toBe('Adimaly');
    expect([row[14], row[15]]).toEqual(['', '']);
    expect([row[16], row[17]]).toEqual(['500000', '30']);
  });

  it('writes one sales row per line, a due date from the credit days, and the discount as a percent to the paisa', () => {
    const sheet = salesSheet(
      [invoice({ reference: 'VPRC/001' })],
      [line(), line({ row: 2, item: 'Interior Paint', qty: 15, rate: 333, discountAmount: 100, taxText: '', igst: 0, cgst: 9, sgst: 9, hsn: 'NONGST' })],
    );
    expect(sheet.rows[0]).toEqual(['Invoice No', 'Date', 'Due Date', 'Customer', 'Customer GSTIN', 'Item', 'Description', 'Qty', 'Unit', 'Rate', 'Discount %', 'GST %', 'HSN', 'Notes', 'Reverse Charge']);
    expect(sheet.rows).toHaveLength(3);
    expect(sheet.rows[1]).toEqual(['BP_01_25-26', '2025-11-07', '2025-12-07', 'NIPPON PAINTS', '32AACFN3331K1ZL', 'Exterior Paint - White_1', '', '100', 'LTR', '350', '', '18', '28211010', 'Reference: VPRC/001', '']);
    expect(sheet.rows[2].slice(7, 13)).toEqual(['15', 'LTR', '333', '2', '18', '']);
  });

  it('writes the same invoices as outstanding amounts, leaving out one with nothing on it', () => {
    const sheet = openingsSheet([invoice(), invoice({ id: 'i2', number: 'BP_02', net: 0 }), invoice({ id: 'i3', number: 'BP_03', paymentType: 'CASH SALES', net: 475.5 })]);
    expect(sheet.rows[0]).toEqual(['Type', 'Party', 'GSTIN', 'Number', 'Date', 'Due Date', 'Amount']);
    expect(sheet.rows.slice(1)).toEqual([
      ['Customer invoice', 'NIPPON PAINTS', '32AACFN3331K1ZL', 'BP_01_25-26', '2025-11-07', '2025-12-07', '41300'],
      ['Customer invoice', 'NIPPON PAINTS', '32AACFN3331K1ZL', 'BP_03', '2025-11-07', '', '475.5'],
    ]);
  });

  it('gives an item the unit, GST and HSN it was last sold with, a service as a service, and no code that only repeats the name', () => {
    const sheet = itemsSheet(
      [
        { id: 'it1', code: 'Exterior Paint - White_1', name: 'Exterior Paint - White_1', kind: 'GOODS', salePrice: 0, purchasePrice: 0 },
        { id: 'it2', code: 'SVC-1', name: 'Painting labour', kind: 'SERVICE', salePrice: 1200, purchasePrice: 0 },
        { id: 'it3', code: 'NEVER-SOLD', name: 'Never sold', kind: 'GOODS' },
      ],
      [line({ rate: 300 }), line({ rate: 350 })],
    );
    expect(sheet.rows[0]).toEqual(['Name', 'SKU', 'Type', 'Unit', 'Sale Price', 'Purchase Price', 'GST %', 'HSN', 'Barcode', 'Opening Stock', 'Reorder Level', 'Description']);
    expect(sheet.rows[1].slice(0, 8)).toEqual(['Exterior Paint - White_1', '', 'Goods', 'LTR', '350', '', '18', '28211010']);
    expect(sheet.rows[2].slice(0, 5)).toEqual(['Painting labour', 'SVC-1', 'Service', '', '1200']);
    expect(sheet.rows[3].slice(0, 8)).toEqual(['Never sold', 'NEVER-SOLD', 'Goods', '', '', '', '', '']);
  });

  it('every row is as wide as its header', () => {
    for (const s of [contactsSheet([{ id: '1', name: 'A' }]), salesSheet([invoice()], [line()]), openingsSheet([invoice()]), itemsSheet([{ id: '1', name: 'A' }], [])]) {
      for (const r of s.rows) expect(r).toHaveLength(s.rows[0].length);
    }
  });
});

describe('small readings of legacy values', () => {
  it('takes GST from the text, else from the tax rates added up', () => {
    expect(taxPercent({ taxText: '18 %' })).toBe(18);
    expect(taxPercent({ taxText: '2.5%' })).toBe(2.5);
    expect(taxPercent({ taxText: '', igst: 0, cgst: 6, sgst: 6 })).toBe(12);
    expect(taxPercent({ taxText: 'NONGST', igst: 0, cgst: 0, sgst: 0 })).toBeUndefined();
  });
  it('keeps an HSN only when it is digits of a length Smart takes', () => {
    expect(hsnDigits('28211010')).toBe('28211010');
    expect(hsnDigits('282110')).toBe('282110');
    expect(hsnDigits('2821')).toBe('2821');
    expect(hsnDigits('2821101')).toBe('');
    expect(hsnDigits('28211')).toBe('');
    expect(hsnDigits('NONGST')).toBe('');
    expect(hsnDigits(null)).toBe('');
  });
  it('turns the legacy units that plainly mean a GST unit code into it, and leaves any other as it is', () => {
    expect(['UNT', 'unit', 'NOS', 'KGS', 'Ltrs', 'PAC', 'PCS', 'KG'].map(smartUnit)).toEqual(['UNT', 'UNT', 'NOS', 'KGS', 'LTRS', 'PAC', 'PCS', 'KGS']);
    expect(smartUnit('NONE')).toBe('');
    expect(smartUnit(null)).toBe('');
    expect(smartUnit('TON')).toBe('TON');
  });
  it('keeps a PAN and an email only when they are valid, so one bad value cannot reject a whole batch', () => {
    expect(cleanPan('aacfn3331k')).toBe('AACFN3331K');
    expect(['AACFN3331', 'AACFN33312K', '', null, 'NOT A PAN'].map(cleanPan)).toEqual(['', '', '', '', '']);
    expect(cleanEmail('a@b.in')).toBe('a@b.in');
    expect(cleanEmail('bad, good@x.co.in; other@y.com')).toBe('good@x.co.in');
    expect(['nope', 'a@b', '@b.in', '', null].map(cleanEmail)).toEqual(['', '', '', '', '']);
    const [, row] = contactsSheet([{ id: '1', name: 'A', pan: 'BAD', email: 'bad' }]).rows;
    expect([row[5], row[6]]).toEqual(['', '']);
  });
  it('keeps a PIN code only when it is six digits', () => {
    expect(['600 097', '600097', '60009', '6000977', 'abc123', '', null, '000000'].map(cleanPin)).toEqual(['600097', '600097', '', '', '', '', '', '']);
  });
  it('cuts text to what Smart’s columns hold: a long code is left blank, several phone numbers keep the first', () => {
    expect(upTo('x'.repeat(250), 200)).toHaveLength(200);
    expect(onePhone('9840011111, 0442222222')).toBe('9840011111');
    expect(onePhone('98400 11111')).toBe('98400 11111');
    expect(onePhone('1'.repeat(30))).toBe('');
    const items = itemsSheet([{ id: '1', code: 'C'.repeat(41), name: 'Long code item' }, { id: '2', code: 'C'.repeat(40), name: 'Fits' }], []);
    expect(items.rows[1][1]).toBe('');
    expect(items.rows[2][1]).toHaveLength(40);
  });
  it('leaves the state to the GSTIN when there is one, and writes it when there is not', () => {
    const [, withGstin, without] = contactsSheet([{ id: '1', name: 'A', gstin: '32AACFN3331K1ZL', state: 'TAMIL NADU' }, { id: '2', name: 'B', state: 'TAMIL NADU' }]).rows;
    expect(withGstin[11]).toBe('');
    expect(without[11]).toBe('Tamil Nadu');
  });
  it('works a discount out of the amount when no percent is given, and never past 100', () => {
    expect(discountPercent({ qty: 50, rate: 300, discountPercent: 5, discountAmount: 750 })).toBe(5);
    expect(discountPercent({ qty: 10, rate: 100, discountAmount: 250 })).toBe(25);
    expect(discountPercent({ qty: 10, rate: 100, discountAmount: 5000 })).toBe(100);
    expect(discountPercent({ qty: 0, rate: 0, discountAmount: 5 })).toBe(0);
  });
  it('formats numbers plainly and dates by the day', () => {
    expect(plain(1200)).toBe('1200');
    expect(plain(0.1 + 0.2, 2)).toBe('0.3');
    expect(plain(undefined)).toBe('');
    expect(addDays('2026-01-31', 30)).toBe('2026-03-02');
    expect(addDays('nope', 5)).toBe('');
    expect(titleCase('TAMIL NADU')).toBe('Tamil Nadu');
  });
});

describe('what a plan can bring over', () => {
  it('sales records are open to every plan', () => {
    for (const plan of ['free', 'basic', 'pro', 'business'] as const) expect(accessFor(plan)).toEqual({ state: 'available' });
  });
  it('contacts other than customers are open to every paid plan, locked on Free', () => {
    const free = accessFor('free', 'otherContacts');
    expect(free.state).toBe('locked');
    expect(free.state === 'locked' && free.requires).toBe('Smart Basic');
    for (const plan of ['basic', 'pro', 'business'] as const) expect(accessFor(plan, 'otherContacts')).toEqual({ state: 'available' });
  });
  it('payments made need Payables: locked on Free and Basic, open on Pro', () => {
    expect(accessFor('free', 'payables').state).toBe('locked');
    expect(accessFor('basic', 'payables').state).toBe('locked');
    expect(accessFor('pro', 'payables').state).toBe('available');
  });
  it('the buying side is locked on Free and Basic, naming the plan that has it', () => {
    for (const plan of ['free', 'basic'] as const) {
      const a = accessFor(plan, 'purchases');
      expect(a.state).toBe('locked');
      expect(a.state === 'locked' && a.requires).toBe('Smart Pro');
    }
    expect(accessFor('pro', 'purchases')).toEqual({ state: 'available' });
    expect(accessFor('business', 'purchases')).toEqual({ state: 'available' });
  });
});

describe('suppliers and purchase bills', () => {
  it('suppliers are written as Supplier contacts on their own sheet', () => {
    const sheet = contactsSheet([{ id: 's1', name: 'BOLT SUPPLIES', gstin: '32AACFN3331K1ZL', city: 'KOCHI' }], 'Supplier');
    expect(sheet.name).toBe('Suppliers');
    expect(sheet.rows[1][0]).toBe('Supplier');
  });
  it('a bill becomes Purchase Invoices rows under its own number, one per line', () => {
    const bill: LegacyInvoice = { id: 'b1', number: 'PB/1', date: '2025-11-07', party: 'BOLT SUPPLIES', gstin: '', reference: 'S-99', net: 236 };
    const lines: LegacyLine[] = [
      { invoiceId: 'b1', row: 1, item: 'Bolt', qty: 2, unit: '', rate: 100, taxText: '18 %' },
      { invoiceId: 'b1', row: 2, item: 'Nut', qty: 1, unit: '', rate: 36, taxText: '18 %' },
    ];
    const sheet = purchasesSheet([bill], lines);
    expect(sheet.name).toBe('Purchase Invoices');
    expect(sheet.rows[0][0]).toBe('Bill No');
    expect(sheet.rows[0][3]).toBe('Supplier');
    expect(sheet.rows.slice(1).map((r) => r[0])).toEqual(['PB/1', 'PB/1']);
  });
});
