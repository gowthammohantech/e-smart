import type { Item, TaxCategory } from '../types';
import { fromMajor, money } from '../lib/money';
import { cleanAmount, matchColumns, squashHeader } from '../lib/csv';
import { UNITS } from '../data/masters';
import type { CustomField, CustomValues } from './customFields';

/**
 * Items from a spreadsheet: a price list or stock sheet as Excel, Tally, Vyapar
 * or another app exports it, read into the item records the API's `importItems`
 * takes. Pure, so the app previews exactly what the server will be asked to create.
 */

export type ItemImportField =
  | 'name'
  | 'sku'
  | 'description'
  | 'type'
  | 'unit'
  | 'salePrice'
  | 'purchasePrice'
  | 'taxRate'
  | 'hsnCode'
  | 'barcode'
  | 'openingStock'
  | 'reorderLevel';

/** Header names each field goes by, squashed (lower case, no spaces or punctuation). */
const ALIASES: Record<ItemImportField, string[]> = {
  name: ['name', 'itemname', 'productname', 'item', 'product', 'stockitem', 'particulars', 'description1'],
  sku: ['sku', 'code', 'itemcode', 'productcode', 'partno', 'partnumber', 'skucode'],
  description: ['description', 'details', 'remarks', 'notes'],
  type: ['type', 'itemtype', 'goodsservice', 'goodsorservice', 'category'],
  unit: ['unit', 'uom', 'units', 'unitofmeasure', 'baseunit', 'uqc'],
  salePrice: ['saleprice', 'sellingprice', 'salesprice', 'rate', 'price', 'mrp', 'salerate', 'sellingrate'],
  purchasePrice: ['purchaseprice', 'costprice', 'cost', 'purchaserate', 'buyingprice', 'costrate'],
  taxRate: ['gst', 'gstrate', 'taxrate', 'tax', 'gstpercent', 'igstrate', 'gst%', 'taxpercent'],
  hsnCode: ['hsn', 'hsncode', 'sac', 'saccode', 'hsnsac', 'hsnsaccode'],
  barcode: ['barcode', 'ean', 'upc', 'gtin'],
  openingStock: ['openingstock', 'openingqty', 'openingquantity', 'stock', 'qty', 'quantity', 'closingstock', 'onhand'],
  reorderLevel: ['reorderlevel', 'reorderqty', 'minstock', 'minimumstock', 'reorderpoint'],
};

/** Which column holds which field, by header; a column with an unknown header is left out. */
export function guessItemColumns(header: string[]): Partial<Record<ItemImportField, number>> {
  return matchColumns(header, ALIASES);
}

/**
 * What spreadsheets call a unit, as one of GST's unit codes ("Nos.", "pieces", "kg", "bags" …). Each
 * unit's code ("KGS") and its name ("kilograms") are known as they are; these are the other ways of
 * writing them.
 */
const UNIT_WORDS: Record<string, string> = {
  pc: 'PCS', piece: 'PCS',
  no: 'NOS', number: 'NOS',
  unit: 'UNT', units: 'UNT',
  kg: 'KGS', kilogram: 'KGS', kilo: 'KGS', kilos: 'KGS',
  g: 'GMS', gm: 'GMS', gram: 'GMS', grams: 'GMS',
  m: 'MTR', mtrs: 'MTR', metre: 'MTR', metres: 'MTR', meter: 'MTR', meters: 'MTR',
  cm: 'CMS', ml: 'MLT', km: 'KME',
  boxes: 'BOX', sets: 'SET', pack: 'PAC', packs: 'PAC', pair: 'PRS', pairs: 'PRS',
  bag: 'BAG', bottle: 'BTL', can: 'CAN', carton: 'CTN', dozen: 'DOZ', roll: 'ROL', tube: 'TUB',
  ton: 'TON', tonne: 'TON', tonnes: 'TON', quintal: 'QTL',
  sqft: 'SQF', sqm: 'SQM', sqyd: 'SQY',
};
const BY_NAME: Record<string, string> = Object.fromEntries(UNITS.map((u) => [squashHeader(u.name), u.code]));

export function unitCodeOf(raw: string): string | undefined {
  const key = squashHeader(raw);
  if (!key) return undefined;
  const code = UNIT_WORDS[key] ?? BY_NAME[key] ?? key.toUpperCase();
  return UNITS.some((u) => u.code === code) ? code : undefined;
}

/**
 * Which column holds each active item custom field: a header that reads as the field's label, in
 * any case and spacing. Keyed by field id; a field the sheet has no column for is left out.
 */
export function customFieldColumns(header: string[], fields: CustomField[]): Record<string, number> {
  const norm = (v: string) => v.replace(/\s+/g, ' ').trim().toLowerCase();
  const out: Record<string, number> = {};
  for (const f of fields) {
    if (f.entity !== 'item' || (f.status ?? 'active') !== 'active') continue;
    const i = header.findIndex((h) => norm(String(h ?? '')) === norm(f.label));
    if (i >= 0) out[f.id] = i;
  }
  return out;
}

/** A sheet's DD/MM/YYYY (or YYYY-MM-DD) as YYYY-MM-DD, or undefined. */
function isoDate(raw: string): string | undefined {
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(raw);
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : undefined;
}

/**
 * One row's custom field values from their columns, typed as the field wants. A value that can't be
 * read is a problem; an empty cell is left out (the server says whether a required one may be).
 */
export function customValuesOf(cells: string[], columns: Record<string, number>, fields: CustomField[]): { values: CustomValues; problems: string[] } {
  const values: CustomValues = {};
  const problems: string[] = [];
  for (const f of fields) {
    const i = columns[f.id];
    if (i === undefined) continue;
    const raw = String(cells[i] ?? '').trim();
    if (!raw) continue;
    switch (f.kind) {
      case 'number': {
        const n = Number(raw.replace(/,/g, ''));
        if (Number.isFinite(n)) values[f.id] = n;
        else problems.push(`${f.label} "${raw}" is not a number`);
        break;
      }
      case 'checkbox':
        values[f.id] = /^(y|yes|true|1|✓)$/i.test(raw);
        break;
      case 'date': {
        const d = isoDate(raw);
        if (d) values[f.id] = d;
        else problems.push(`${f.label} "${raw}" is not a date (DD/MM/YYYY)`);
        break;
      }
      case 'select': {
        const choice = (f.options ?? []).find((o) => o.toLowerCase() === raw.toLowerCase());
        if (choice) values[f.id] = choice;
        else problems.push(`${f.label} "${raw}" is not one of ${(f.options ?? []).join(', ')}`);
        break;
      }
      default:
        values[f.id] = raw;
    }
  }
  return { values, problems };
}

export type ImportedItem = Omit<Item, 'id' | 'companyId' | 'createdAt' | 'imageUri' | 'gst'>;
export type ItemImportRow = { line: number; item?: ImportedItem; problems: string[] };

/**
 * The sheet's rows as items. `rows[0]` is the header. Each row says what is
 * wrong with it; a row with a problem has no item and is left out of the import.
 * Tax is matched by rate to the company's categories ("18", "18%", "GST 18%");
 * a goods item keeps stock when the business tracks inventory.
 */
export function itemsFromCsv(
  rows: string[][],
  columns: Partial<Record<ItemImportField, number>>,
  defaults: { currency: string; taxCategories: TaxCategory[]; trackInventory: boolean; openingStockDate: string; customFields?: { fields: CustomField[]; columns: Record<string, number> } },
): ItemImportRow[] {
  const fallbackTax = defaults.taxCategories.find((c) => c.rate === 18) ?? defaults.taxCategories[0];
  return rows.slice(1).map((cells, i) => {
    const line = i + 2;
    const problems: string[] = [];
    const get = (f: ItemImportField) => (columns[f] === undefined ? '' : (cells[columns[f]!] ?? '').trim());

    const name = get('name');
    if (!name) problems.push('No name');

    const typeRaw = squashHeader(get('type'));
    const type = typeRaw.startsWith('serv') ? 'service' : 'goods';

    const unitRaw = get('unit');
    const unit = unitRaw ? unitCodeOf(unitRaw) : type === 'service' ? 'NOS' : 'PCS';
    if (!unit) problems.push(`Unit "${unitRaw}" isn’t recognised. Use a GST unit code like NOS, PCS, KGS or MTR`);

    const price = (f: 'salePrice' | 'purchasePrice', label: string) => {
      const v = cleanAmount(get(f));
      if (v === null || (v !== undefined && Number(v) < 0)) {
        problems.push(`${label} "${get(f)}" is not an amount`);
        return money(0, defaults.currency);
      }
      return v === undefined ? money(0, defaults.currency) : fromMajor(v, defaults.currency);
    };
    const salePrice = price('salePrice', 'Sale price');
    const purchasePrice = price('purchasePrice', 'Purchase price');

    const taxRaw = get('taxRate');
    const rate = taxRaw ? Number(taxRaw.replace(/[^0-9.]/g, '')) : undefined;
    const tax = rate === undefined ? fallbackTax : defaults.taxCategories.find((c) => c.rate === rate);
    if (!tax) problems.push(`GST rate "${taxRaw}" isn’t set up. Use one of: ${defaults.taxCategories.map((c) => `${c.rate}%`).join(', ')}`);

    const hsnCode = get('hsnCode').replace(/\s/g, '');
    if (hsnCode && !/^\d{4}(\d{2}){0,2}$/.test(hsnCode)) problems.push(`HSN/SAC "${hsnCode}" should be 4, 6 or 8 digits`);

    const quantity = (f: 'openingStock' | 'reorderLevel', label: string) => {
      const raw = get(f).replace(/,/g, '');
      if (!raw) return 0;
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) {
        problems.push(`${label} "${get(f)}" is not a quantity`);
        return 0;
      }
      return n;
    };
    const openingStock = quantity('openingStock', 'Opening stock');
    const reorderLevel = quantity('reorderLevel', 'Reorder level');
    const trackInventory = type === 'goods' && defaults.trackInventory;
    const custom = defaults.customFields ? customValuesOf(cells, defaults.customFields.columns, defaults.customFields.fields) : undefined;
    if (custom) problems.push(...custom.problems);

    const item: ImportedItem | undefined =
      problems.length || !tax || !unit
        ? undefined
        : {
            sku: get('sku').toUpperCase(),
            name,
            ...(get('description') && { description: get('description') }),
            type,
            unit,
            salePrice,
            purchasePrice,
            taxCategoryId: tax.id,
            ...(hsnCode && { hsnCode }),
            ...(get('barcode') && { barcode: get('barcode') }),
            trackInventory,
            openingStock: trackInventory ? openingStock : 0,
            ...(trackInventory && openingStock > 0 && { openingStockDate: defaults.openingStockDate }),
            reorderLevel: trackInventory ? reorderLevel : 0,
            ...(custom && Object.keys(custom.values).length && { customFields: custom.values }),
            status: 'active',
          };
    return { line, item, problems };
  });
}
