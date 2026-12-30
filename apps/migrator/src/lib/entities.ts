import { guessColumns, partiesFromCsv, type ImportField } from '@esmart/core/domain/partyImport';
import { guessItemColumns, itemsFromCsv, type ItemImportField } from '@esmart/core/domain/itemImport';
import { squashHeader } from '@esmart/core/lib/csv';
import { UNITS } from '@esmart/core/data/masters';
import { toMajor, type Money } from '@esmart/core/lib/money';
import { api } from './api';
import { col, financialYearStart, inChunks, keyed, shape, tally, withoutExamples, type Entity, type Field, type Mapping, type Outcome } from './kit';
import { ACCOUNTS } from './accounts';
import { PENDING_RATE } from './masters';
import { BRANCHES, BRANDS, BUDGETS, COST_CENTRES, FIXED_ASSETS, ITEM_CATEGORIES, LEDGER_ACCOUNTS, TAX_RATES, TRANSPORTERS, VEHICLES } from './masters';
import { DEBIT_NOTES, DELIVERIES, EXPENSES, GOODS_RECEIPTS, JOURNALS, OPENINGS, PAYMENTS, PROFORMAS, PURCHASES, PURCHASE_ORDERS, PURCHASE_RETURNS, QUOTES, SALES, SALES_ORDERS, SALES_RETURNS, SUPPLIER_CREDIT_NOTES, SUPPLIER_DEBIT_NOTES, needs } from './transactions';

export * from './kit';

const CONTACT_FIELDS: Field[] = [
  { key: 'name', label: 'Name', required: true },
  { key: 'kind', label: 'Type (Customer / Supplier)' },
  { key: 'displayName', label: 'Display name' },
  { key: 'code', label: 'Code' },
  { key: 'taxId', label: 'GSTIN' },
  { key: 'pan', label: 'PAN' },
  { key: 'email', label: 'Email' },
  { key: 'phone', label: 'Phone' },
  { key: 'line1', label: 'Address line 1' },
  { key: 'line2', label: 'Address line 2' },
  { key: 'city', label: 'City' },
  { key: 'state', label: 'State' },
  { key: 'postalCode', label: 'PIN code' },
  { key: 'country', label: 'Country' },
  { key: 'openingBalance', label: 'Opening balance' },
  { key: 'openingSide', label: 'Dr / Cr' },
  { key: 'creditLimit', label: 'Credit limit' },
  { key: 'paymentTermsDays', label: 'Credit days' },
  { key: 'notes', label: 'Notes' },
];

const ITEM_FIELDS: Field[] = [
  { key: 'name', label: 'Name', required: true },
  { key: 'sku', label: 'SKU / item code' },
  { key: 'type', label: 'Type (Goods / Service)' },
  { key: 'unit', label: 'Unit' },
  { key: 'salePrice', label: 'Sale price' },
  { key: 'purchasePrice', label: 'Purchase price' },
  { key: 'taxRate', label: 'GST %' },
  { key: 'hsnCode', label: 'HSN / SAC' },
  { key: 'barcode', label: 'Barcode' },
  { key: 'openingStock', label: 'Opening stock' },
  { key: 'reorderLevel', label: 'Reorder level' },
  { key: 'description', label: 'Description' },
];

/**
 * A real import adds each row one at a time on the server, so a big batch outruns the request's time and the app
 * would give up on rows the server then adds anyway. Small batches finish well inside it; a check is quick, so it stays large.
 */
const REAL_BATCH = 200;
/** A check writes nothing, so this many batches are asked about at once. */
const CHECKS_ALONGSIDE = 4;

/** What the core reader lets through that Smart then refuses, said now so the check and the import agree. */
function partyProblems(p: { name: string; displayName?: string; code?: string; email?: string; phone?: string; taxId?: string; creditLimit?: { minor: number }; billingAddress: { line1: string; line2?: string; city: string; state: string; stateCode?: string; postalCode: string; country: string } }): string[] {
  const out: string[] = [];
  const tooLong = (what: string, text: string | undefined, max: number) => {
    if (text && text.length > max) out.push(`${what} is ${text.length} characters; keep it to ${max} or fewer`);
  };
  tooLong('Name', p.name, 200);
  tooLong('Display name', p.displayName, 200);
  tooLong('Code', p.code, 20);
  tooLong('Email', p.email, 254);
  tooLong('Phone', p.phone, 20);
  tooLong('Address line 1', p.billingAddress.line1, 200);
  tooLong('Address line 2', p.billingAddress.line2, 200);
  tooLong('City', p.billingAddress.city, 100);
  const a = p.billingAddress;
  if (a.country === 'IN') {
    if (a.postalCode && !/^[1-9][0-9]{5}$/.test(a.postalCode)) out.push(`PIN code "${a.postalCode}" should be 6 digits and not start with 0`);
  }
  if (p.creditLimit && p.creditLimit.minor < 0) out.push('Credit limit can’t be negative');
  return out;
}

export const CONTACTS: Entity = {
  id: 'contacts',
  group: 'Masters',
  title: 'Customers & suppliers',
  blurb: 'Names, GSTIN, contact details, addresses and opening balances.',
  sheetName: 'Contacts',
  fields: CONTACT_FIELDS,
  nameHint: /customer|supplier|vendor|party|parties|contact|ledger|debtor|creditor/i,
  signature: ['name'],
  template: {
    name: 'Contacts',
    columns: [
      col('Type', 'Customer', 'Customer, Supplier, Both or General. Left blank, a row is a customer.', { options: ['Customer', 'Supplier', 'Both', 'General'] }),
      col('Name', '(example) Sharma Traders', 'Required. The business or person’s name.', { required: true, width: 28 }),
      col('Display Name', '', 'A shorter name to show on documents.'),
      col('Code', '', 'Leave blank and a code is assigned.'),
      col('GSTIN', '27AABCV1234F1ZO', '15 characters. State and PAN fill in from it.', { width: 20 }),
      col('PAN', '', '10 characters, like AABCV1234F.'),
      col('Email', 'accounts@sharma.example', 'One email address.', { width: 26 }),
      col('Phone', '9876543210', 'Mobile or landline.'),
      col('Address Line 1', '12 Market Road', 'Street address.', { width: 24 }),
      col('Address Line 2', '', 'Area or landmark.'),
      col('City', 'Pune', 'City or town.'),
      col('State', 'Maharashtra', 'State name, or its two-letter code.', { width: 18 }),
      col('PIN Code', '411001', '6 digits.'),
      col('Country', 'IN', 'Left blank, India.'),
      col('Opening Balance', '25000', 'What stood open when you start in Elixir Books. Use this, or the Outstanding invoices sheet, not both.'),
      col('Dr/Cr', 'Dr', 'Dr: they owe you. Cr: you owe them.', { options: ['Dr', 'Cr'] }),
      col('Credit Limit', '100000', 'The most you allow them to owe.'),
      col('Credit Days', '30', 'Days they have to pay.'),
      col('Notes', '', 'Anything else worth keeping.', { width: 28 }),
    ],
  },
  guess: (header) => guessColumns(header) as Mapping,
  parse(rows, mapping, ctx) {
    const { rows: clean, lineOf } = withoutExamples(rows);
    const read = partiesFromCsv(clean, mapping as Partial<Record<ImportField, number>>, { kind: 'customer', currency: ctx.currency }).map((r) => (r.party ? { ...r, problems: partyProblems(r.party), party: partyProblems(r.party).length ? undefined : r.party } : r));
    const sheetLine = (i: number) => lineOf.get(clean[i + 1]) ?? i + 2;
    return {
      records: read.flatMap((r, i) => (r.party ? [{ line: sheetLine(i), value: r.party }] : [])),
      errors: read.flatMap((r, i) => (r.party ? [] : [{ line: sheetLine(i), message: r.problems.join(' · ') }])),
    };
  },
  async send(values, dryRun, env) {
    return inChunks(values, async (rows, key) => {
      const { data, error } = await api().POST('/companies/{companyId}/parties/import', { params: { path: { companyId: env.companyId } }, body: { rows: rows as never, dryRun }, ...keyed(key) });
      if (error || !data) throw error ?? new Error('No answer from the server');
      return shape(data as never);
    }, dryRun ? 500 : REAL_BATCH, dryRun ? CHECKS_ALONGSIDE : 1);
  },
  planBlocks: (r) => ((r as { kind: string }).kind === 'supplier' || (r as { kind: string }).kind === 'both' ? { module: 'purchases', what: 'Suppliers' } : undefined),
  planNeeds: (records, ctx) => needs(ctx, 'purchases', 'Suppliers', (records as { kind: string }[]).filter((r) => r.kind === 'supplier' || r.kind === 'both').length),
  preview: [
    { label: 'Name', value: (p: { name: string }) => p.name },
    { label: 'Type', value: (p: { kind: string }) => p.kind },
    { label: 'GSTIN', value: (p: { taxId?: string }) => p.taxId ?? '' },
    { label: 'Phone', value: (p: { phone?: string }) => p.phone ?? '' },
    { label: 'City', value: (p: { billingAddress: { city: string } }) => p.billingAddress.city },
    { label: 'Opening', value: (p: { openingBalance: Money }) => (p.openingBalance.minor ? toMajor(p.openingBalance).toLocaleString('en-IN') : '') },
  ] as Entity['preview'],
};

export const ITEMS: Entity = {
  id: 'items',
  group: 'Masters',
  title: 'Items & services',
  blurb: 'Products and services with prices, GST, HSN and opening stock.',
  sheetName: 'Items',
  fields: ITEM_FIELDS,
  nameHint: /item|product|stock|inventory|goods|service|catalog/i,
  signature: ['name'],
  options: [
    {
      key: 'stockDate',
      type: 'date',
      label: 'Opening stock is counted as of',
      hint: 'Invoices, bills and other documents dated before this day cannot use these items. Pick a day before your oldest document.',
      default: (ctx) => financialYearStart(ctx.fiscalYearStartMonth),
    },
  ],
  template: {
    name: 'Items',
    columns: [
      col('Name', '(example) Ball Bearing 6203', 'Required. What the item is called.', { required: true, width: 28 }),
      col('SKU', 'BRG-6203', 'Your item code. Left blank, one is assigned.'),
      col('Type', 'Goods', 'Goods or Service.', { options: ['Goods', 'Service'] }),
      col('Unit', 'NOS', 'A GST unit code: NOS, PCS, BOX, KGS, MTR, SET and so on.', { options: UNITS.map((u) => u.code) }),
      col('Sale Price', '250', 'The selling price before GST.'),
      col('Purchase Price', '180', 'What you pay for it, before GST.'),
      col('GST %', '18', 'A rate your business has set up: 0, 5, 12, 18 or 28.', { options: ['0', '5', '12', '18', '28'] }),
      col('HSN', '84821011', 'HSN for goods or SAC for services: 4, 6 or 8 digits.'),
      col('Barcode', '', 'The number under the barcode.'),
      col('Opening Stock', '40', 'How many you hold when you start. Goods only.'),
      col('Reorder Level', '10', 'Warn when stock falls to this.'),
      col('Description', 'Deep groove ball bearing', 'Shown on documents.', { width: 30 }),
    ],
  },
  guess: (header) => guessItemColumns(header) as Mapping,
  parse(rows, mapping, ctx, options) {
    const { rows: clean, lineOf } = withoutExamples(rows);
    const today = new Date().toISOString().slice(0, 10);
    // Not after today (the server refuses a later day), whatever was typed.
    const openingStockDate = options.stockDate && options.stockDate <= today ? options.stockDate : today;
    const read = itemsFromCsv(clean, mapping as Partial<Record<ItemImportField, number>>, { currency: ctx.currency, taxCategories: ctx.taxCategories, trackInventory: ctx.trackInventory, openingStockDate }).map((r) => {
      // A minus sign is not an unreadable amount: say what is wrong. Texts longer than Smart keeps are said now, not at the save.
      const problems = r.problems.map((m) => m.replace(/ "(-[\d.,]+)" is not an amount/, ' "$1" can’t be negative'));
      if (r.item && r.item.name.length > 200) problems.push(`Name is ${r.item.name.length} characters; keep it to 200 or fewer`);
      if (r.item && r.item.sku && r.item.sku.length > 40) problems.push(`SKU is ${r.item.sku.length} characters; keep it to 40 or fewer`);
      return { ...r, problems, ...(problems.length && { item: undefined }) };
    });
    const sheetLine = (i: number) => lineOf.get(clean[i + 1]) ?? i + 2;
    return {
      // A stock-keeping item with no quantity still needs its date: left out, the server counts its stock from
      // today, and no invoice or bill dated before today can use the item.
      records: read.flatMap((r, i) => (r.item ? [{ line: sheetLine(i), value: r.item.trackInventory && !r.item.openingStockDate ? { ...r.item, openingStockDate } : r.item }] : [])),
      errors: read.flatMap((r, i) => (r.item ? [] : [{ line: sheetLine(i), message: r.problems.join(' · ') }])),
    };
  },
  async send(values, dryRun, env) {
    // An item that uses a rate this same file adds names it by a stand-in until the import has added the rate.
    const pending = (r: unknown) => String((r as { taxCategoryId?: string }).taxCategoryId ?? '').startsWith(PENDING_RATE);
    const results: Outcome[] = [];
    let todo = values.map((row, index) => ({ row, index }));
    // The rate, once Smart has it: after the import has added it, or when the business had it all along.
    const realRate = (row: unknown) => {
      const rate = Number(String((row as { taxCategoryId: string }).taxCategoryId).slice(PENDING_RATE.length));
      return env.ctx.taxCategories.find((c) => Number(c.rate) === rate && !String(c.id).startsWith(PENDING_RATE));
    };
    if (values.some(pending)) {
      todo = todo.flatMap(({ row, index }) => {
        if (!pending(row)) return [{ row, index }];
        const real = realRate(row);
        if (real) return [{ row: { ...(row as object), taxCategoryId: real.id }, index }];
        // A check before the import: the rate is not in Smart yet to be checked against, and the import adds it first.
        if (dryRun) {
          results[index] = { index, status: 'created' };
          return [];
        }
        return [{ row, index }];
      });
    }
    const sent = await inChunks(todo.map((t) => t.row), async (rows, key) => {
      const { data, error } = await api().POST('/companies/{companyId}/items/import', { params: { path: { companyId: env.companyId } }, body: { rows: rows as never, dryRun }, ...keyed(key) });
      if (error || !data) throw error ?? new Error('No answer from the server');
      return shape(data as never);
    }, dryRun ? 500 : REAL_BATCH, dryRun ? CHECKS_ALONGSIDE : 1);
    for (const r of sent.results) {
      const at = todo[r.index]?.index;
      if (at !== undefined) results[at] = { ...r, index: at };
    }
    const out = tally(results);
    out.warnings = sent.warnings;
    return out;
  },
  preview: [
    { label: 'SKU', value: (i: { sku: string }) => i.sku },
    { label: 'Name', value: (i: { name: string }) => i.name },
    { label: 'Unit', value: (i: { unit: string }) => i.unit },
    { label: 'Sale price', value: (i: { salePrice: Money }) => toMajor(i.salePrice).toLocaleString('en-IN') },
    { label: 'Stock', value: (i: { openingStock: number }) => (i.openingStock ? String(i.openingStock) : '') },
  ] as Entity['preview'],
};

/**
 * Import order. Contacts and items stand alone; whatever refers to them (opening balances, invoices,
 * payments) comes after, so a file that holds all of it works top to bottom.
 */
export const ENTITIES: Entity[] = [TAX_RATES, CONTACTS, ITEM_CATEGORIES, BRANDS, ITEMS, BRANCHES, ACCOUNTS, LEDGER_ACCOUNTS, COST_CENTRES, FIXED_ASSETS, BUDGETS, TRANSPORTERS, VEHICLES, OPENINGS, JOURNALS, SALES, QUOTES, SALES_ORDERS, PROFORMAS, DELIVERIES, SALES_RETURNS, DEBIT_NOTES, PURCHASES, PURCHASE_ORDERS, GOODS_RECEIPTS, PURCHASE_RETURNS, SUPPLIER_DEBIT_NOTES, SUPPLIER_CREDIT_NOTES, PAYMENTS, EXPENSES];

/** What the sheet most looks like, by the columns it has and what it is called. Undefined when it looks like none. */
export function detectEntity(sheet: { name: string; rows: string[][] }): Entity | undefined {
  return bestEntity(sheet.name, sheet.rows[0] ?? [])?.entity;
}

/** The kind of data a header row most looks like, with how well it fits. */
export function bestEntity(sheetName: string, header: string[]): { entity: Entity; score: number } | undefined {
  let best: { entity: Entity; score: number } | undefined;
  for (const entity of ENTITIES) {
    const mapped = entity.guess(header);
    if (!entity.signature.every((f) => mapped[f] !== undefined)) continue;
    const score = Object.values(mapped).filter((v) => v !== undefined).length + (entity.nameHint.test(sheetName) ? 4 : 0);
    if (!best || score > best.score) best = { entity, score };
  }
  return best;
}

/** A sheet that is only instructions. */
export const isInstructions = (name: string) => squashHeader(name) === 'instructions';

/** What a template of these entities is called on disk. */
export const templateFileName = () => 'Elixir-Books-Import-Template.xlsx';
