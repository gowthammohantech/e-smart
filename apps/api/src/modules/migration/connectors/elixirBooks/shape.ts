import type { Preview, Sheet } from '../types';

/**
 * Legacy Elixir Books records, as the Migrator's own sheets. The headers are the ones in the Migrator's templates
 * (apps/migrator/src/lib/entities.ts, transactions.ts), so its column matching, review and import take the rows
 * as they would a filled-in template. Nothing here touches a database: it is all plain functions.
 */

const CONTACTS_HEADER = ['Type', 'Name', 'Display Name', 'Code', 'GSTIN', 'PAN', 'Email', 'Phone', 'Address Line 1', 'Address Line 2', 'City', 'State', 'PIN Code', 'Country', 'Opening Balance', 'Dr/Cr', 'Credit Limit', 'Credit Days', 'Notes'];
const ITEMS_HEADER = ['Name', 'SKU', 'Type', 'Unit', 'Sale Price', 'Purchase Price', 'GST %', 'HSN', 'Barcode', 'Opening Stock', 'Reorder Level', 'Description'];
const SALES_HEADER = ['Invoice No', 'Date', 'Due Date', 'Customer', 'Customer GSTIN', 'Item', 'Description', 'Qty', 'Unit', 'Rate', 'Discount %', 'GST %', 'HSN', 'Notes'];
const OPENINGS_HEADER = ['Type', 'Party', 'GSTIN', 'Number', 'Date', 'Due Date', 'Amount'];

export type LegacyParty = {
  id: string;
  name: string;
  gstin?: string | null;
  pan?: string | null;
  email?: string | null;
  phone?: string | null;
  line1?: string | null;
  line2?: string | null;
  line3?: string | null;
  city?: string | null;
  state?: string | null;
  pin?: string | null;
  creditLimit?: number | null;
  creditDays?: number | null;
};

export type LegacyItem = { id: string; code?: string | null; name?: string | null; kind?: string | null; salePrice?: number | null; purchasePrice?: number | null };

export type LegacyInvoice = { id: string; number: string; date: string; party: string; gstin?: string | null; reference?: string | null; paymentType?: string | null; creditDays?: number | null; net: number };

export type LegacyLine = {
  invoiceId: string;
  row: number;
  itemId?: string | null;
  item?: string | null;
  description?: string | null;
  qty: number;
  unit?: string | null;
  rate: number;
  discountAmount?: number | null;
  discountPercent?: number | null;
  /** The text the line carries, like "18 %". */
  taxText?: string | null;
  igst?: number | null;
  cgst?: number | null;
  sgst?: number | null;
  hsn?: string | null;
};

const text = (v: unknown) => (v === null || v === undefined ? '' : String(v).replace(/\s+/g, ' ').trim());

/** Text cut to what Smart's columns hold. Its own check does not catch a long value, and the save then fails for the whole batch. */
export const upTo = (s: string, max: number) => (s.length > max ? s.slice(0, max).trim() : s);

/** A phone field in legacy may hold several numbers ("98400 11111 / 044 2222"); Smart's holds one of up to 20 characters. */
export function onePhone(raw: string | null | undefined): string {
  const t = text(raw);
  if (t.length <= 20) return t;
  const first = t.split(/[,;/]|\s{2,}/)[0].trim();
  return first.length <= 20 ? first : '';
}

/**
 * A PAN only when it is one. Smart validates a whole batch of contacts against its schema, so one malformed PAN rejects all 500
 * rows with it; left blank, the PAN is read from the GSTIN.
 */
export const cleanPan = (raw: string | null | undefined) => (/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(text(raw).toUpperCase()) ? text(raw).toUpperCase() : '');

/** A PIN code only when it is six digits (spaces allowed inside): the same reason as the PAN. */
export const cleanPin = (raw: string | null | undefined) => (/^[1-9]\d{5}$/.test(text(raw).replace(/\s/g, '')) ? text(raw).replace(/\s/g, '') : '');

/** The first address in the field that is one (legacy keeps several, separated by ; , or spaces), or nothing: the same reason as the PAN. */
export function cleanEmail(raw: string | null | undefined): string {
  for (const part of text(raw).split(/[;,\s]+/)) {
    if (part.length <= 254 && /^[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(part)) return part;
  }
  return '';
}

/** A number as plain digits: no thousands separators, no trailing zeros, no exponent. */
export function plain(n: number | null | undefined, places = 4): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '';
  return String(Number(n.toFixed(places)));
}

/** Legacy stores names in capitals ("TAMIL NADU", "ASIAN PAINTERS"); a state reads better as the name people write. */
export const titleCase = (s: string) => s.toLowerCase().replace(/(^|[\s(/-])([a-z])/g, (_, a: string, b: string) => a + b.toUpperCase());

/** `date` (YYYY-MM-DD) plus some days, as YYYY-MM-DD. Empty when it isn't a date. */
export function addDays(date: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date);
  if (!m) return '';
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + days));
  return d.toISOString().slice(0, 10);
}

const isoDay = (s: string) => (/^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : '');

export function contactsSheet(parties: LegacyParty[]): Sheet {
  const rows = parties
    .filter((p) => text(p.name))
    .map((p) => {
      const line2 = [text(p.line2), text(p.line3)].filter(Boolean).join(', ');
      return [
        'Customer',
        upTo(text(p.name), 200),
        '',
        '',
        text(p.gstin).toUpperCase(),
        cleanPan(p.pan),
        cleanEmail(p.email),
        onePhone(p.phone),
        upTo(text(p.line1), 200),
        upTo(line2, 200),
        text(p.city) && upTo(titleCase(text(p.city)), 100),
        // With a GSTIN, the state is the GSTIN's: Smart fills it in, and refuses one that disagrees, as an address in another state does.
        text(p.gstin) ? '' : text(p.state) && titleCase(text(p.state)),
        cleanPin(p.pin),
        '',
        // Every imported party starts at zero (the Migrator never reads an opening balance from a contact);
        // what they owe comes with their invoices.
        '',
        '',
        p.creditLimit && p.creditLimit > 0 ? plain(p.creditLimit, 2) : '',
        p.creditDays && p.creditDays > 0 ? plain(p.creditDays, 0) : '',
        '',
      ];
    });
  return { name: 'Contacts', rows: [CONTACTS_HEADER, ...rows] };
}

/** What a legacy line says its GST rate is: "18 %" first, else the tax amounts' rates added up. */
export function taxPercent(line: Pick<LegacyLine, 'taxText' | 'igst' | 'cgst' | 'sgst'>): number | undefined {
  const fromText = /(\d+(?:\.\d+)?)/.exec(text(line.taxText));
  if (fromText) return Number(fromText[1]);
  const sum = (line.igst ?? 0) + (line.cgst ?? 0) + (line.sgst ?? 0);
  return sum > 0 ? sum : undefined;
}

/** HSN or SAC as digits, of the lengths Smart takes (4, 6 or 8): legacy keeps words like NONGST and codes of 5 or 7 digits in the same column. */
export const hsnDigits = (s: string | null | undefined) => (/^(?:\d{4}|\d{6}|\d{8})$/.test(text(s)) ? text(s) : '');

/**
 * Smart has nine units. Legacy has many; those that plainly mean one of ours are turned into it, "none" is left blank, and
 * any other (a tonne, say) is kept as it is, so the review lists it for the person to settle rather than it being guessed.
 */
const UNIT_OF: Record<string, string> = { UNT: 'NOS', UNIT: 'NOS', UNITS: 'NOS', NO: 'NOS', NOS: 'NOS', KGS: 'KG', LTRS: 'LTR', PC: 'PCS', PAC: 'PCS', PACK: 'PCS', PACKS: 'PCS', NONE: '' };
export function smartUnit(raw: string | null | undefined): string {
  const u = text(raw).toUpperCase();
  return u in UNIT_OF ? UNIT_OF[u] : u;
}

/** The percent off a line: the one it carries, else worked out from the amount taken off. */
export function discountPercent(line: Pick<LegacyLine, 'qty' | 'rate' | 'discountAmount' | 'discountPercent'>): number {
  if ((line.discountPercent ?? 0) > 0) return line.discountPercent as number;
  const gross = line.qty * line.rate;
  return (line.discountAmount ?? 0) > 0 && gross > 0 ? Math.min(100, ((line.discountAmount as number) / gross) * 100) : 0;
}

/**
 * Items, with the unit, GST rate and HSN the item was last sold with: legacy keeps those on the invoice line, not on
 * the item. A price of zero (never set) is left blank, or taken from the last sale.
 */
export function itemsSheet(items: LegacyItem[], lines: LegacyLine[]): Sheet {
  const last = new Map<string, LegacyLine>();
  for (const l of lines) if (l.itemId) last.set(l.itemId, l);
  const rows = items
    .filter((i) => text(i.name) || text(i.code))
    .map((i) => {
      const name = upTo(text(i.name) || text(i.code), 200);
      const sold = last.get(i.id);
      const code = text(i.code);
      const tax = sold ? taxPercent(sold) : undefined;
      const sale = i.salePrice && i.salePrice > 0 ? i.salePrice : sold?.rate && sold.rate > 0 ? sold.rate : undefined;
      return [
        name,
        // A code that only repeats the name adds nothing, and one over 40 characters does not fit; left blank, one is assigned.
        code && code.length <= 40 && code.toLowerCase() !== name.toLowerCase() ? code : '',
        /service/i.test(text(i.kind)) ? 'Service' : 'Goods',
        smartUnit(sold?.unit),
        plain(sale, 2),
        plain(i.purchasePrice && i.purchasePrice > 0 ? i.purchasePrice : undefined, 2),
        tax === undefined ? '' : plain(tax, 2),
        hsnDigits(sold?.hsn),
        '',
        '',
        '',
        '',
      ];
    });
  return { name: 'Items', rows: [ITEMS_HEADER, ...rows] };
}

/** Sales invoices, one row per line, rows with the same number making one invoice. */
export function salesSheet(invoices: LegacyInvoice[], lines: LegacyLine[]): Sheet {
  const byInvoice = new Map<string, LegacyLine[]>();
  for (const l of lines) byInvoice.set(l.invoiceId, [...(byInvoice.get(l.invoiceId) ?? []), l]);
  const rows: string[][] = [];
  for (const inv of invoices) {
    const own = (byInvoice.get(inv.id) ?? []).sort((a, b) => a.row - b.row);
    const date = isoDay(inv.date);
    const due = inv.creditDays && inv.creditDays > 0 && /credit/i.test(text(inv.paymentType)) ? addDays(date, inv.creditDays) : '';
    const notes = text(inv.reference) ? `Reference: ${text(inv.reference)}` : '';
    for (const l of own) {
      const tax = taxPercent(l);
      const pct = discountPercent(l);
      rows.push([
        upTo(text(inv.number), 40),
        date,
        due,
        upTo(text(inv.party), 200),
        text(inv.gstin).toUpperCase(),
        upTo(text(l.item), 200),
        text(l.description) && text(l.description) !== text(l.item) ? text(l.description) : '',
        plain(l.qty, 4),
        smartUnit(l.unit),
        // Money and percents to the paisa: the Migrator reads no more places than that, and Smart keeps no more.
        plain(l.rate, 2),
        pct > 0 ? plain(pct, 2) : '',
        tax === undefined ? '' : plain(tax, 2),
        hsnDigits(l.hsn),
        notes,
      ]);
    }
  }
  return { name: 'Sales Invoices', rows: [SALES_HEADER, ...rows] };
}

/** The same invoices as what customers owe, invoice by invoice: the whole invoice amount, under its original number and date. */
export function openingsSheet(invoices: LegacyInvoice[]): Sheet {
  const rows = invoices
    .filter((i) => i.net > 0)
    .map((inv) => {
      const date = isoDay(inv.date);
      const due = inv.creditDays && inv.creditDays > 0 && /credit/i.test(text(inv.paymentType)) ? addDays(date, inv.creditDays) : '';
      return ['Customer invoice', text(inv.party), text(inv.gstin).toUpperCase(), text(inv.number), date, due, plain(inv.net, 2)];
    });
  return { name: 'Opening Balances', rows: [OPENINGS_HEADER, ...rows] };
}

/** The most records a preview lists: every record of any business a plan holds, and a bound on how much is sent. The dataset's `count` is the real total. */
export const PREVIEW_ROWS = 20_000;

const cut = (rows: string[][]) => rows.slice(0, PREVIEW_ROWS);

export function contactsPreview(parties: LegacyParty[]): Preview {
  return { columns: ['Name', 'GSTIN', 'City', 'Phone'], rows: cut(parties.filter((p) => text(p.name)).map((p) => [text(p.name), text(p.gstin).toUpperCase(), titleCase(text(p.city)), text(p.phone)])) };
}

/** From the items sheet, so what is listed is exactly what would be saved. */
export function itemsPreview(sheet: Sheet): Preview {
  return { columns: ['Name', 'Type', 'Unit', 'Sale price', 'GST %'], rows: cut(sheet.rows.slice(1).map((r) => [r[0], r[2], r[3], r[4], r[6]])) };
}

export function invoicesPreview(invoices: LegacyInvoice[]): Preview {
  return { columns: ['Invoice', 'Date', 'Customer', 'Amount'], rows: cut(invoices.map((i) => [text(i.number), isoDay(i.date), text(i.party), plain(i.net, 2)])) };
}
