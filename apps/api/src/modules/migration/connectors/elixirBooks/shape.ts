import { isValidGstin } from '@esmart/core/domain/gstin';
import type { Preview, Sheet } from '../types';

/**
 * Legacy Elixir Books records, as the Migrator's own sheets. The headers are the ones in the Migrator's templates
 * (apps/migrator/src/lib/entities.ts, transactions.ts), so its column matching, review and import take the rows
 * as they would a filled-in template. Nothing here touches a database: it is all plain functions.
 */

const CONTACTS_HEADER = ['Type', 'Name', 'Display Name', 'Code', 'GSTIN', 'PAN', 'Email', 'Phone', 'Address Line 1', 'Address Line 2', 'City', 'State', 'PIN Code', 'Country', 'Opening Balance', 'Dr/Cr', 'Credit Limit', 'Credit Days', 'Notes'];
const ITEMS_HEADER = ['Name', 'SKU', 'Type', 'Unit', 'Sale Price', 'Purchase Price', 'GST %', 'HSN', 'Barcode', 'Opening Stock', 'Reorder Level', 'Description'];
const SALES_HEADER = ['Invoice No', 'Date', 'Due Date', 'Customer', 'Customer GSTIN', 'Item', 'Description', 'Qty', 'Unit', 'Rate', 'Discount %', 'GST %', 'HSN', 'Notes'];
const PURCHASES_HEADER = ['Bill No', 'Date', 'Due Date', 'Supplier', 'Supplier GSTIN', 'Item', 'Description', 'Qty', 'Unit', 'Rate', 'Discount %', 'GST %', 'HSN', 'Notes'];
const documentHeader = (number: string, who: string) => [number, 'Date', 'Due Date', who, `${who} GSTIN`, 'Item', 'Description', 'Qty', 'Unit', 'Rate', 'Discount %', 'GST %', 'HSN', 'Notes'];
const PAYMENTS_HEADER = ['Date', 'Type', 'Party', 'GSTIN', 'Amount', 'Method', 'Account', 'Reference', 'Notes', 'Against'];
const EXPENSES_HEADER = ['Date', 'Category', 'Amount', 'Method', 'Account', 'Supplier', 'GST %', 'Reference', 'Notes'];
const ACCOUNTS_HEADER = ['Account Name', 'Type', 'Account Holder', 'Bank Name', 'Branch', 'Account Number', 'IFSC', 'UPI ID', 'Opening Balance'];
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

export type LegacyItem = { id: string; code?: string | null; name?: string | null; kind?: string | null; salePrice?: number | null; purchasePrice?: number | null; unit?: string | null; onHand?: number; reorder?: number };

export type LegacyInvoice = { id: string; number: string; date: string; party: string; gstin?: string | null; reference?: string | null; paymentType?: string | null; creditDays?: number | null; net: number; originalNumber?: string | null; originalDate?: string | null; reverseCharge?: boolean };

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

/** A GSTIN Smart will accept, upper-cased; empty for one that fails its own check (a typing mistake in the old books), which Smart would refuse. */
export const gstinOf = (raw: string | null | undefined) => {
  const g = text(raw).toUpperCase().replace(/\s+/g, '');
  return g && isValidGstin(g) ? g : '';
};

export function contactsSheet(parties: LegacyParty[], kind: 'Customer' | 'Supplier' | 'General' = 'Customer'): Sheet {
  const rows = parties
    .filter((p) => text(p.name))
    .map((p) => {
      const line2 = [text(p.line2), text(p.line3)].filter(Boolean).join(', ');
      return [
        kind,
        upTo(text(p.name), 200),
        '',
        '',
        gstinOf(p.gstin),
        cleanPan(p.pan),
        cleanEmail(p.email),
        onePhone(p.phone),
        upTo(text(p.line1), 200),
        upTo(line2, 200),
        text(p.city) && upTo(titleCase(text(p.city)), 100),
        // With a GSTIN, the state is the GSTIN's: Smart fills it in, and refuses one that disagrees, as an address in another state does.
        gstinOf(p.gstin) ? '' : text(p.state) && titleCase(text(p.state)),
        cleanPin(p.pin),
        '',
        // Every imported party starts at zero (the Migrator never reads an opening balance from a contact);
        // what they owe comes with their invoices.
        '',
        '',
        p.creditLimit && p.creditLimit > 0 ? plain(p.creditLimit, 2) : '',
        p.creditDays && p.creditDays > 0 ? plain(p.creditDays, 0) : '',
        text(p.gstin) && !gstinOf(p.gstin) ? `GSTIN in Elixir Books, not valid so not carried: ${text(p.gstin)}` : '',
      ];
    });
  return { name: kind === 'Supplier' ? 'Suppliers' : kind === 'General' ? 'Other contacts' : 'Contacts', rows: [CONTACTS_HEADER, ...rows] };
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
  // Smart holds one SKU to an item; a code a second item repeats is left blank there, and one is assigned.
  const usedCodes = new Set<string>();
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
        code && code.length <= 40 && code.toLowerCase() !== name.toLowerCase() && !usedCodes.has(code.toLowerCase()) && usedCodes.add(code.toLowerCase()) ? code : '',
        /service/i.test(text(i.kind)) ? 'Service' : 'Goods',
        smartUnit(i.unit) || smartUnit(sold?.unit),
        plain(sale, 2),
        plain(i.purchasePrice && i.purchasePrice > 0 ? i.purchasePrice : undefined, 2),
        tax === undefined ? '' : plain(tax, 2),
        hsnDigits(sold?.hsn),
        '',
        // What it holds now, for a goods item that is kept in stock: Smart then shows the same stock the old books do.
        /service/i.test(text(i.kind)) || !i.onHand ? '' : plain(i.onHand, 3),
        i.reorder && i.reorder > 0 ? plain(i.reorder, 3) : '',
        '',
      ];
    });
  return { name: 'Items', rows: [ITEMS_HEADER, ...rows] };
}

/** Sales invoices, one row per line, rows with the same number making one invoice. */
export const salesSheet = (invoices: LegacyInvoice[], lines: LegacyLine[]): Sheet => documentSheet('Sales Invoices', SALES_HEADER, invoices, lines);

/** Purchase bills, laid out as the Purchase Invoices sheet: one row per line. The bill's own number is kept; the supplier's reference goes in the notes. */
export const purchasesSheet = (bills: LegacyInvoice[], lines: LegacyLine[]): Sheet => documentSheet('Purchase Invoices', PURCHASES_HEADER, bills, lines);

function documentSheet(name: string, header: string[], invoices: LegacyInvoice[], lines: LegacyLine[], withOriginal = false): Sheet {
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
        gstinOf(inv.gstin),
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
        // GST the buyer pays, as Elixir Books marks it: without this Smart adds the tax to the total.
        inv.reverseCharge ? 'Yes' : '',
        ...(withOriginal ? [upTo(text(inv.originalNumber), 40), isoDay(inv.originalDate ?? '')] : []),
      ]);
    }
  }
  // Reverse Charge follows Notes (the header's 14 columns), before any columns a kind adds after them.
  const full = [...header.slice(0, 14), 'Reverse Charge', ...header.slice(14)];
  return { name, rows: [full, ...rows] };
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

export function billsPreview(bills: LegacyInvoice[]): Preview {
  return { columns: ['Bill', 'Date', 'Supplier', 'Amount'], rows: cut(bills.map((i) => [text(i.number), isoDay(i.date), text(i.party), plain(i.net, 2)])) };
}

/** Quotations, one row per line, laid out as the Quotations sheet. */
export const quotesSheet = (docs: LegacyInvoice[], lines: LegacyLine[]): Sheet => documentSheet('Quotations', documentHeader('Quotation No', 'Customer'), docs, lines);

/** Sales returns, laid out as the Sales Returns sheet; each keeps the reason it was raised for in its notes. */
export const salesReturnsSheet = (docs: LegacyInvoice[], lines: LegacyLine[]): Sheet => documentSheet('Sales Returns', [...documentHeader('Credit Note No', 'Customer'), 'Original Invoice No', 'Original Invoice Date'], docs, lines, true);

/** Any other kind of document, laid out as its own sheet: the same columns, and for a note the invoice or bill it adjusts. */
export const documentsSheet = (name: string, first: string, who: 'Customer' | 'Supplier', docs: LegacyInvoice[], lines: LegacyLine[], note = false): Sheet =>
  documentSheet(name, [...documentHeader(first, who), ...(note ? ['Original Invoice No', 'Original Invoice Date'] : [])], docs, lines, note);

/** Purchase orders, laid out as the Purchase Orders sheet. */
export const purchaseOrdersSheet = (docs: LegacyInvoice[], lines: LegacyLine[]): Sheet => documentSheet('Purchase Orders', documentHeader('PO No', 'Supplier'), docs, lines);

export type LegacyPayment = { id: string; number: string; date: string; party?: string | null; gstin?: string | null; amount: number; method?: string | null; remarks?: string | null; account?: string | null; against?: string | null };

/** What was paid out for the business's own costs (rent, salaries, fuel): money out to a ledger that is not a supplier. */
export type LegacyExpense = { id: string; number: string; date: string; category: string; amount: number; method?: string | null; remarks?: string | null; account?: string | null };

const methodWord = (raw: string | null | undefined) => {
  const m = text(raw).toUpperCase();
  return /CASH/.test(m) ? 'Cash' : /UPI/.test(m) ? 'UPI' : /CARD/.test(m) ? 'Card' : /CHEQUE|CHEQ|CHQ/.test(m) ? 'Cheque' : /BANK|NEFT|RTGS|IMPS|ONLINE|TRANSFER/.test(m) ? 'Bank' : '';
};

/** Money received or paid, oldest first, laid out as the Payments sheet. A row whose contact can't be found has no party, and says so when it is checked. `accountName` gives the Smart name of the cash or bank account an entry went through; `against` lists the invoices or bills it settled, as "number:amount". */
export function paymentsSheet(direction: 'Received' | 'Paid', list: LegacyPayment[], accountName: (id: string | null | undefined) => string = () => ''): Sheet {
  const rows = list
    .filter((p) => p.amount > 0 && isoDay(p.date))
    .sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number))
    .map((p) => [isoDay(p.date), direction, upTo(text(p.party) || '(not found in Elixir Books)', 200), gstinOf(p.gstin), plain(p.amount, 2), methodWord(p.method), accountName(p.account), upTo(text(p.number), 100), text(p.remarks), text(p.against)]);
  return { name: direction === 'Received' ? 'Receipts' : 'Payments made', rows: [PAYMENTS_HEADER, ...rows] };
}

/** Costs, oldest first, laid out as the Expenses sheet. */
export function expensesSheet(list: LegacyExpense[], accountName: (id: string | null | undefined) => string = () => ''): Sheet {
  const rows = list
    .filter((e) => e.amount > 0 && isoDay(e.date) && text(e.category))
    .sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number))
    .map((e) => [isoDay(e.date), upTo(text(e.category), 100), plain(e.amount, 2), methodWord(e.method), accountName(e.account), '', '', upTo(text(e.number), 100), text(e.remarks)]);
  return { name: 'Expenses', rows: [EXPENSES_HEADER, ...rows] };
}

export function expensesPreview(list: LegacyExpense[]): Preview {
  return { columns: ['Number', 'Date', 'Category', 'Amount'], rows: cut(list.map((e) => [text(e.number), isoDay(e.date), text(e.category), plain(e.amount, 2)])) };
}

export function paymentsPreview(list: LegacyPayment[]): Preview {
  return { columns: ['Number', 'Date', 'Party', 'Amount'], rows: cut(list.map((p) => [text(p.number), isoDay(p.date), text(p.party) || '(not found)', plain(p.amount, 2)])) };
}

export type LegacyAccount = { id: string; /** What it held when the books began: money in hand (positive) or an overdraft (negative). */ opening?: number; masterId?: string; /** A name when there are no bank details to build one from (a cash box, or a bank known only by its ledger). */ name?: string; cash?: boolean; bank?: string | null; branch?: string | null; number?: string | null; ifsc?: string | null; kind?: string | null };

export const accountName = (a: LegacyAccount) => {
  const name = text(a.bank) && text(a.number) ? `${text(a.bank)} ••${text(a.number).slice(-4)}` : text(a.name) || text(a.bank) || (text(a.number) ? `Account ${text(a.number)}` : '');
  // Every Smart business starts with a cash account called Cash, empty and not to be changed from here: a cash box of the same name is kept apart.
  return /^cash$/i.test(name) ? 'Cash from Elixir Books' : name;
};

/** Bank accounts. Elixir Books keeps no account holder, so the account's own name stands in for it; the person can correct it in Smart. */
export function accountsSheet(list: LegacyAccount[]): Sheet {
  const rows = list
    .filter((a) => accountName(a))
    .map((a) => {
      const cash = !!a.cash || /CASH/i.test(text(a.kind));
      const name = accountName(a);
      // Smart keeps no overdraft: an account that opened owing money opens at zero.
      return [name, cash ? 'Cash' : 'Bank', cash ? '' : name, text(a.bank), text(a.branch), text(a.number), text(a.ifsc).toUpperCase(), '', a.opening && a.opening > 0 ? plain(a.opening, 2) : ''];
    });
  return { name: 'Bank Accounts', rows: [ACCOUNTS_HEADER, ...rows] };
}

export function accountsPreview(list: LegacyAccount[]): Preview {
  return { columns: ['Account', 'Bank', 'Number', 'IFSC'], rows: cut(list.filter((a) => accountName(a)).map((a) => [accountName(a), text(a.bank), text(a.number), text(a.ifsc)])) };
}

/** A plain list of documents (quotes, returns, orders), the same shape for each. */
export function documentsPreview(first: string, who: string, docs: LegacyInvoice[]): Preview {
  return { columns: [first, 'Date', who, 'Amount'], rows: cut(docs.map((i) => [text(i.number), isoDay(i.date), text(i.party), plain(i.net, 2)])) };
}

/* ---- Everything else Smart keeps that the old books hold too ---- */

export type LegacyLedger = { id: string; name: string; /** The group's words, as the old books write them. */ group: string; main: string; opening: number };
export type LegacyVoucher = { id: string; number: string; date: string; contra: boolean; narration: string; lines: { account: string; debit: number; credit: number; narration: string }[] };

const TAX_RATES_HEADER = ['Rate %', 'Name', 'Effective From'];

/** The rates the data uses that Smart does not have yet, each added before the items and documents that use it. */
export const taxRatesSheet = (rates: number[]): Sheet => ({ name: 'Tax Rates', rows: [TAX_RATES_HEADER, ...rates.map((r) => [plain(r, 3), `GST ${plain(r, 3)}%`, ''])] });
export const ratesPreview = (rates: number[]): Preview => ({ columns: ['Rate %'], rows: cut(rates.map((r) => [plain(r, 3)])) });

export const brandsSheet = (list: { name: string }[]): Sheet => ({ name: 'Brands', rows: [['Name'], ...list.map((b) => [upTo(text(b.name), 100)])] });
export const namesPreview = (list: { name: string }[]): Preview => ({ columns: ['Name'], rows: cut(list.map((b) => [text(b.name)])) });

/** Carriers, for Smart's own transporter list: it wants each one's GSTIN or transporter ID, so one without a valid GSTIN is left out here. */
export function transportersSheet(list: LegacyParty[]): Sheet {
  const rows = list
    .filter((p) => text(p.name) && gstinOf(p.gstin))
    .map((p) => [upTo(text(p.name), 200), gstinOf(p.gstin), onePhone(p.phone)]);
  return { name: 'Transporters', rows: [['Name', 'Transporter ID', 'Phone'], ...rows] };
}

export const vehiclesSheet = (list: Record<string, string>[]): Sheet => ({ name: 'Vehicles', rows: [['Registration', 'Name'], ...list.map((v) => [upTo(text(v.registration), 40), upTo(text(v.name), 100)])] });
export const vehiclesPreview = (list: Record<string, string>[]): Preview => ({ columns: ['Registration', 'Name'], rows: cut(list.map((v) => [text(v.registration), text(v.name)])) });

export const branchesSheet = (list: Record<string, string>[]): Sheet => ({
  name: 'Branches',
  rows: [['Name', 'Code', 'Address', 'Address Line 2', 'City', 'State', 'PIN Code', 'GSTIN', 'Phone'], ...list.map((b) => [upTo(text(b.name), 200), text(b.code).slice(0, 6), upTo(text(b.line1), 200), upTo(text(b.line2), 200), upTo(titleCase(text(b.city)), 100), titleCase(text(b.state)), cleanPin(b.pin), gstinOf(b.gstin), onePhone(b.phone)])],
});
export const branchesPreview = (list: Record<string, string>[]): Preview => ({ columns: ['Name', 'City', 'State'], rows: cut(list.map((b) => [text(b.name), text(b.city), text(b.state)])) });

export const costCentresSheet = (list: Record<string, string>[]): Sheet => ({ name: 'Cost Centres', rows: [['Name', 'Category', 'Under'], ...list.map((c) => [upTo(text(c.name), 200), upTo(text(c.category), 60), ''])] });
export const costCentresPreview = (list: Record<string, string>[]): Preview => ({ columns: ['Name', 'Category'], rows: cut(list.map((c) => [text(c.name), text(c.category)])) });

/** Smart's group for an account, from the words the old books use for its group (and its main head when those say nothing). */
export function smartGroup(group: string, main: string): string {
  const g = group.toLowerCase().replace(/[^a-z]/g, '');
  const m = main.toLowerCase();
  const by: [RegExp, string][] = [
    [/capital|proprietor|partner/, 'Capital'],
    [/reserve|surplus/, 'Reserves'],
    [/loan|borrowing|overdraft/, 'Loans'],
    [/creditor/, 'Sundry Creditors'],
    [/duty|duties|tax|gst|tds|tcs/, 'Duties & Taxes'],
    [/provision/, 'Provisions'],
    [/fixedasset|furniture|machinery|building|vehicle|computer|equipment/, 'Fixed Assets'],
    [/investment/, 'Investments'],
    [/debtor/, 'Sundry Debtors'],
    [/stock|inventory/, 'Stock-in-Hand'],
    [/advance|deposit/, 'Loans & Advances (Asset)'],
    [/(?<!in)directincome/, 'Direct Incomes'],
    [/(?<!in)directexp|wages|freight/, 'Direct Expenses'],
    [/sale/, 'Sales Accounts'],
    [/purchase/, 'Purchase Accounts'],
    [/income|revenue/, 'Indirect Incomes'],
    [/expense/, 'Indirect Expenses'],
  ];
  const hit = by.find(([re]) => re.test(g));
  if (hit) return hit[1];
  return /income/.test(m) ? 'Indirect Incomes' : /expens/.test(m) ? 'Indirect Expenses' : /liabilit/.test(m) ? 'Current Liabilities' : 'Current Assets';
}

const CREDIT_SIDE = /Capital|Reserves|Loans|Sundry Creditors|Duties|Provisions|Current Liabilities|Sales|Incomes/;

export function ledgersSheet(list: LegacyLedger[]): Sheet {
  const rows = list
    .filter((l) => text(l.name))
    .map((l) => {
      const group = smartGroup(l.group, l.main);
      const ob = l.opening;
      // The old books' opening is positive for a debit and negative for a credit.
      return [upTo(text(l.name), 200), group, ob ? plain(Math.abs(ob), 2) : '', ob ? (ob > 0 ? 'Dr' : 'Cr') : CREDIT_SIDE.test(group) ? 'Cr' : 'Dr'];
    });
  return { name: 'Chart of Accounts', rows: [['Account Name', 'Group', 'Opening Balance', 'Dr/Cr'], ...rows] };
}
export const ledgersPreview = (list: LegacyLedger[]): Preview => ({ columns: ['Account', 'Group'], rows: cut(list.map((l) => [text(l.name), smartGroup(l.group, l.main)])) });

/** Journal and contra vouchers as the Journals sheet: one row for each line, rows with one number making one voucher. */
export function journalsSheet(list: LegacyVoucher[], accountOf: (id: string) => string): Sheet {
  const rows: string[][] = [];
  for (const v of list) {
    const date = isoDay(v.date);
    if (!date) continue;
    const ref = upTo(text(v.number) || v.id, 40);
    for (const l of v.lines) {
      const name = accountOf(l.account);
      if (!name) continue;
      rows.push([date, ref, upTo(name, 200), l.debit > 0 ? plain(l.debit, 2) : '', l.credit > 0 ? plain(l.credit, 2) : '', text(l.narration) || text(v.narration), v.contra ? 'Contra' : 'Journal']);
    }
  }
  return { name: 'Journals', rows: [['Date', 'Journal No', 'Account', 'Debit', 'Credit', 'Narration', 'Type'], ...rows] };
}
export const journalsPreview = (list: LegacyVoucher[]): Preview => ({ columns: ['Number', 'Date', 'Lines', 'Total'], rows: cut(list.map((v) => [text(v.number), isoDay(v.date), String(v.lines.length), plain(v.lines.reduce((n, l) => n + l.debit, 0), 2)])) });
