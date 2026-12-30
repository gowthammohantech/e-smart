import { cleanAmount, matchColumns } from '@esmart/core/lib/csv';
import { guessJournalColumns, journalsFromCsv, type JournalField } from '@esmart/core/domain/journalImport';
import { unitCodeOf } from '@esmart/core/domain/itemImport';
import { UNITS } from '@esmart/core/data/masters';
import { isValidGstin, normalizeGstin } from '@esmart/core/domain/gstin';
import { fromMajor, money, toMajor, type Money } from '@esmart/core/lib/money';
import { api } from './api';
import { chartNow, isPendingRate } from './masters';
import { findParty, missingParty, loadAccounts, loadCategories, loadItems, loadParties, loadOpenDocuments, documentChecker, loadExpenseCounts, loadPaymentCounts, partyKey, takeMatch, type AccountRef, type ItemRef } from './lookups';
import { col, emptyResult, inChunks, keyed, norm, shape, tally, toIsoDate, withoutExamples, type Ctx, type Entity, type Env, type Mapping, type Outcome, type Parsed, type SendResult } from './kit';

const get = (row: string[], mapping: Mapping, key: string) => (mapping[key] !== undefined ? (row[mapping[key]!] ?? '').trim() : '');
const inr = (n: number) => n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
const DATE_HELP = 'is not a date. Write it day/month/year, like 31/03/2026';

/** A rate like "18", "18%" or "GST 18%" as a number; undefined when empty, null when it is not one. */
function rateOf(raw: string): number | undefined | null {
  if (!raw.trim()) return undefined;
  const n = Number(raw.replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) && /\d/.test(raw) ? n : null;
}

/** An amount cell as money, with the problem to report when it is not one. */
function amountOf(raw: string, label: string, ctx: Ctx, problems: string[], { positive = false } = {}): Money | undefined {
  const v = cleanAmount(raw);
  if (v === undefined) return undefined;
  if (v === null || (positive && Number(v) <= 0) || Number(v) < 0) {
    problems.push(`${label} "${raw}" is not ${positive ? 'an amount above zero' : 'an amount'}`);
    return undefined;
  }
  return fromMajor(v, ctx.currency);
}

const taxByRate = (ctx: Ctx, rate: number) => ctx.taxCategories.find((c) => c.rate === rate);

/** The sentence that says a plan lacks a feature a sheet needs; undefined when it has it, or nothing needs it. */
export function needs(ctx: Ctx, module: string, what: string, count: number): string | undefined {
  if (!count || !ctx.modules || ctx.modules.includes(module)) return undefined;
  return `${what} need the ${module[0].toUpperCase()}${module.slice(1)} feature, which ${ctx.planName ?? 'this plan'} does not include. ${count === 1 ? 'That row' : `Those ${count} rows`} will be rejected. Upgrade the plan, or leave ${count === 1 ? 'it' : 'them'} out.`;
}

/** The kind of account a payment method goes through. */
const accountTypeOf = (method: string) => (method === 'cash' ? 'cash' : method === 'wallet' ? 'wallet' : 'bank');

/**
 * The cash or bank account for a row: the one it names, else one that fits its method, else (with no
 * method given) the first there is, and the method follows the account.
 */
function pickAccount(accounts: AccountRef[], named: string | undefined, method: string | undefined): { account?: AccountRef; method?: string; problem?: string } {
  const list = accounts.map((a) => a.name).join(', ') || 'none';
  if (named) {
    const account = accounts.find((a) => norm(a.name) === norm(named));
    if (!account) return { problem: `No cash or bank account called ${named}. You have: ${list}` };
    return { account, method: method ?? (account.type === 'cash' ? 'cash' : account.type === 'wallet' ? 'wallet' : 'bank') };
  }
  if (!accounts.length) return { problem: 'This business has no cash or bank account yet. Add one in Elixir Books first' };
  if (!method) return { account: accounts[0], method: accounts[0].type === 'cash' ? 'cash' : accounts[0].type === 'wallet' ? 'wallet' : 'bank' };
  const account = accounts.find((a) => a.type === accountTypeOf(method));
  if (!account) return { problem: `This business has no ${accountTypeOf(method)} account for a ${method} payment. Add one in Elixir Books, or name an account that exists (${list})` };
  return { account, method };
}

/* ------------------------------------------------------------------------------------------------
 * Sales invoices and purchase bills: one row per line, rows with the same number making one document.
 * Saved as drafts, so nothing is posted, no new number is taken, and nothing is counted twice with
 * the opening balances; the person issues them in Elixir Books once they have looked them over.
 * ---------------------------------------------------------------------------------------------- */

type DocLine = { name: string; item: string; description?: string; quantity: number; unit?: string; rate: Money; discount: number; taxRate?: number; hsn?: string };
/** A line beyond these cannot be held by Smart's totals (and is surely a slip). */
const MAX_QUANTITY = 100_000_000;
const MAX_AMOUNT = 10_000_000_000_000;
type DocKind = 'invoice' | 'purchaseBill' | 'quote' | 'creditNote' | 'purchaseOrder' | 'salesOrder' | 'proforma' | 'delivery' | 'goodsReceipt' | 'purchaseReturn' | 'debitNote' | 'supplierDebitNote' | 'supplierCreditNote';
/** A credit or debit note, to a customer or from a supplier: with GST and no invoice linked, it names the invoice or bill it adjusts. */
const isNoteKind = (k: DocKind) => k === 'creditNote' || k === 'debitNote' || k === 'supplierDebitNote' || k === 'supplierCreditNote';
/** The kinds made with a supplier: they take a supplier, and a Smart plan with Purchases. */
const isBuyingKind = (k: DocKind) => k === 'purchaseBill' || k === 'purchaseOrder' || k === 'goodsReceipt' || k === 'purchaseReturn' || k === 'supplierDebitNote' || k === 'supplierCreditNote';
type DocRecord = { kind: DocKind; number: string; date: string; dueDate?: string; party: string; gstin?: string; notes?: string; originalNumber?: string; originalDate?: string; reverseCharge?: boolean; lines: DocLine[] };

function docEntity(cfg: { id: 'sales' | 'purchases' | 'quotes' | 'salesReturns' | 'purchaseOrders' | 'salesOrders' | 'proformas' | 'deliveries' | 'goodsReceipts' | 'purchaseReturns' | 'debitNotes' | 'supplierDebitNotes' | 'supplierCreditNotes'; kind: DocRecord['kind']; title: string; blurb: string; sheetName: string; who: 'Customer' | 'Supplier'; partyAliases: string[]; numberLabel: string; nameHint: RegExp; sample: { number: string; party: string; gstin: string } }): Entity {
  const aliases: Record<string, string[]> = {
    number: ['invoiceno', 'invoicenumber', 'invno', 'billno', 'billnumber', 'voucherno', 'vouchernumber', 'documentno', 'number', 'refno', 'supplierinvoiceno', 'supplierbillno', 'invoice', 'bill', cfg.numberLabel.toLowerCase().replace(/[^a-z0-9]/g, ''), 'quotationno', 'quoteno', 'quotationnumber', 'creditnoteno', 'creditnotenumber', 'returnno', 'salesreturnno', 'orderno', 'ordernumber', 'pono', 'ponumber'],
    date: ['date', 'invoicedate', 'billdate', 'voucherdate', 'docdate', 'txndate', 'transactiondate'],
    dueDate: ['duedate', 'paymentdue', 'duedt', 'payby'],
    party: cfg.partyAliases,
    partyGstin: ['gstin', 'gstno', 'partygstin', 'customergstin', 'suppliergstin', 'gstinuin', 'gstnumber'],
    item: ['item', 'itemname', 'product', 'productname', 'sku', 'itemcode', 'particulars', 'goods'],
    description: ['description', 'details', 'itemdescription'],
    quantity: ['qty', 'quantity', 'qnty', 'nos'],
    unit: ['unit', 'uom', 'units'],
    rate: ['rate', 'price', 'unitprice', 'unitrate', 'sellingprice', 'saleprice', 'purchaseprice', 'cost', 'itemrate'],
    discount: ['discount', 'discountpercent', 'disc', 'discountpct', 'discountrate'],
    taxRate: ['gst', 'gstrate', 'taxrate', 'tax', 'gstpercent', 'taxpercent', 'igstrate'],
    hsnCode: ['hsn', 'hsncode', 'sac', 'hsnsac', 'saccode'],
    notes: ['notes', 'remarks', 'narration', 'comments', 'terms'],
    originalNumber: ['originalinvoiceno', 'originalinvoicenumber', 'originalinvoice', 'originalnumber', 'againstinvoice', 'againstinvoiceno', 'invoiceref', 'refinvoiceno', 'originalbillno'],
    originalDate: ['originalinvoicedate', 'originaldate', 'againstinvoicedate', 'originalbilldate'],
    reverseCharge: ['reversecharge', 'rcm', 'revcharge', 'reversechargeapplicable'],
  };
  // Only a sale, a bill or a return can be under reverse charge (GST paid by the buyer, not added to the total).
  const taxable = cfg.kind === 'invoice' || cfg.kind === 'purchaseBill' || cfg.kind === 'purchaseReturn' || isNoteKind(cfg.kind);
  const fields = [
    { key: 'number', label: cfg.numberLabel, required: true },
    { key: 'date', label: 'Date', required: true },
    { key: 'dueDate', label: 'Due date' },
    { key: 'party', label: cfg.who, required: true },
    { key: 'partyGstin', label: `${cfg.who} GSTIN` },
    { key: 'item', label: 'Item (name or SKU)' },
    { key: 'description', label: 'Description' },
    { key: 'quantity', label: 'Quantity', required: true },
    { key: 'unit', label: 'Unit' },
    { key: 'rate', label: 'Rate', required: true },
    { key: 'discount', label: 'Discount %' },
    { key: 'taxRate', label: 'GST %' },
    { key: 'hsnCode', label: 'HSN / SAC' },
    { key: 'notes', label: 'Notes' },
    ...(isNoteKind(cfg.kind) ? [{ key: 'originalNumber', label: 'Original invoice no' }, { key: 'originalDate', label: 'Original invoice date' }] : []),
    ...(taxable ? [{ key: 'reverseCharge', label: 'Reverse charge' }] : []),
  ];
  const issuedWord = cfg.kind === 'purchaseBill' ? 'bills' : isNoteKind(cfg.kind) || cfg.kind === 'purchaseReturn' ? 'notes' : 'invoices';
  // A quotation or an order has no issued state to post from: it is only ever saved as a draft to look over.
  const draftOnly = ['quote', 'purchaseOrder', 'salesOrder', 'proforma', 'delivery', 'goodsReceipt'].includes(cfg.kind);

  return {
    id: cfg.id,
    group: 'Transactions',
    title: cfg.title,
    blurb: cfg.blurb,
    sheetName: cfg.sheetName,
    fields,
    nameHint: cfg.nameHint,
    signature: ['number', 'party', 'quantity'],
    options: draftOnly ? [] : [
      {
        key: 'save',
        label: 'Save them as',
        hint: `Drafts post nothing and take no new numbers. You look them over and issue them in Elixir Books. Issuing now posts sales, GST and stock straight away and gives each a new number from your series.`,
        choices: [
          { value: 'draft', label: `Drafts (recommended)` },
          { value: 'issue', label: `Issued ${issuedWord}` },
        ],
        default: 'draft',
      },
    ],
    template: {
      name: cfg.sheetName,
      columns: [
        col(cfg.numberLabel, cfg.sample.number, 'Required. Rows with the same number make one document.', { required: true, width: 20 }),
        col('Date', '31/03/2026', 'Required. Day/month/year.', { required: true }),
        col('Due Date', '30/04/2026', 'Day/month/year.'),
        col(cfg.who, cfg.sample.party, `Required. The ${cfg.who.toLowerCase()}'s name as in your contacts, or their GSTIN column below.`, { required: true, width: 26 }),
        col(`${cfg.who} GSTIN`, cfg.sample.gstin, 'Used to find the contact when two share a name.', { width: 20 }),
        col('Item', 'Ball Bearing 6203', 'An item’s name or SKU. An item you do not keep is added to the document by name.', { width: 26 }),
        col('Description', '', 'Shown on the line.'),
        col('Qty', '10', 'Required.', { required: true }),
        col('Unit', 'NOS', 'Left blank, the item’s unit.', { options: UNITS.map((u) => u.code) }),
        col('Rate', '250', 'Required. Price for one, before GST.', { required: true }),
        col('Discount %', '0', 'Percent off the line.'),
        col('GST %', '18', 'Left blank, the item’s GST rate.', { options: ['0', '5', '12', '18', '28'] }),
        col('HSN', '84821011', 'Left blank, the item’s.'),
        ...(isNoteKind(cfg.kind)
          ? [
              col('Original Invoice No', 'INV-1001', 'The invoice this return is against. Required when the goods carry GST.', { width: 20 }),
              col('Original Invoice Date', '15/03/2026', 'Its date, day/month/year. Required when the goods carry GST.'),
            ]
          : []),
        ...(taxable ? [col('Reverse Charge', '', 'Yes when the buyer pays the GST (reverse charge), so none is added to the total. Left blank, GST is added as usual.')] : []),
        col('Notes', '', 'Printed on the document.', { width: 24 }),
      ],
    },
    guess: (header) => matchColumns(header, aliases) as Mapping,
    parse(rows, mapping, ctx): Parsed {
      const { rows: clean, lineOf } = withoutExamples(rows);
      type Draft = { key: string; lines: number[]; number: string; date?: string; dueDate?: string; party: string; gstin: string; notes: string; originalNumber?: string; originalDate?: string; reverseCharge?: boolean; items: DocLine[]; problems: string[] };
      const drafts = new Map<string, Draft>();
      let current: { number: string; date: string; dueDate: string; party: string; gstin: string; notes: string; originalNumber: string; originalDate: string; reverseCharge: string } | undefined;
      clean.slice(1).forEach((row, i) => {
        const line = lineOf.get(row) ?? i + 2;
        const number = get(row, mapping, 'number');
        // A row with no number carries on the document above it (many exports write the heading once).
        if (number) current = { number, date: get(row, mapping, 'date'), dueDate: get(row, mapping, 'dueDate'), party: get(row, mapping, 'party'), gstin: get(row, mapping, 'partyGstin'), notes: get(row, mapping, 'notes'), originalNumber: get(row, mapping, 'originalNumber'), originalDate: get(row, mapping, 'originalDate'), reverseCharge: get(row, mapping, 'reverseCharge') };
        else if (current) {
          current = { ...current, date: get(row, mapping, 'date') || current.date, dueDate: get(row, mapping, 'dueDate') || current.dueDate, party: get(row, mapping, 'party') || current.party, gstin: get(row, mapping, 'partyGstin') || current.gstin };
        }
        const head = current;
        if (!head) {
          drafts.set(`#${line}`, { key: `#${line}`, lines: [line], number: '', party: '', gstin: '', notes: '', items: [], problems: [`No ${cfg.numberLabel.toLowerCase()}`] });
          return;
        }
        const key = `${norm(head.number)}|${partyKey(head.party || head.gstin)}`;
        const d = drafts.get(key) ?? { key, lines: [], number: head.number, party: head.party, gstin: head.gstin, notes: head.notes, originalNumber: head.originalNumber.slice(0, 40), reverseCharge: /^(y|yes|true|1)$/i.test(head.reverseCharge.trim()), items: [], problems: [] as string[] };
        drafts.set(key, d);
        d.lines.push(line);
        const problems = d.problems;
        const here = (m: string) => problems.push(`Line ${line}: ${m}`);
        if (!d.date) {
          const date = toIsoDate(head.date);
          if (!date) here(`"${head.date}" ${DATE_HELP}`);
          else if (date > new Date().toISOString().slice(0, 10)) here(`${head.date} is in the future. Use the day it was raised`);
          else d.date = date;
        }
        if (head.dueDate && !d.dueDate) {
          const due = toIsoDate(head.dueDate);
          if (!due) here(`Due date "${head.dueDate}" ${DATE_HELP}`);
          else d.dueDate = due;
        }
        if (head.originalDate && !d.originalDate) {
          const original = toIsoDate(head.originalDate);
          if (!original) here(`Original invoice date "${head.originalDate}" ${DATE_HELP}`);
          else d.originalDate = original;
        }
        if (!head.party && !head.gstin) here(`No ${cfg.who.toLowerCase()}`);
        if (head.gstin && !isValidGstin(normalizeGstin(head.gstin))) here(`GSTIN ${head.gstin} isn’t valid`);

        const item = get(row, mapping, 'item');
        const description = get(row, mapping, 'description');
        const name = item || description;
        if (!name) here('No item or description');
        const q = cleanAmount(get(row, mapping, 'quantity'));
        if (q === undefined || q === null || Number(q) <= 0) here(`Quantity "${get(row, mapping, 'quantity')}" is not a number above zero`);
        else if (Number(q) > MAX_QUANTITY) here(`Quantity "${get(row, mapping, 'quantity')}" is more than ${MAX_QUANTITY.toLocaleString('en-IN')}, which is surely a slip`);
        const price = cleanAmount(get(row, mapping, 'rate'));
        if (price === undefined || price === null) here(`Rate "${get(row, mapping, 'rate')}" is not an amount`);
        else if (Number(price) < 0) here(`Rate "${get(row, mapping, 'rate')}" can’t be negative`);
        else if (Number(price) > MAX_AMOUNT || (q && Number(q) * Number(price) > MAX_AMOUNT)) here(`Rate "${get(row, mapping, 'rate')}" makes a line larger than ${MAX_AMOUNT.toLocaleString('en-IN')}, which Smart cannot hold`);
        const discountRaw = cleanAmount(get(row, mapping, 'discount').replace(/%/g, ''));
        if (discountRaw === null || (discountRaw !== undefined && (Number(discountRaw) < 0 || Number(discountRaw) > 100))) here(`Discount "${get(row, mapping, 'discount')}" should be between 0 and 100`);
        const taxRaw = get(row, mapping, 'taxRate');
        const tax = rateOf(taxRaw);
        if (tax === null) here(`GST "${taxRaw}" is not a rate`);
        else if (tax !== undefined && !taxByRate(ctx, tax)) here(`GST ${tax}% isn’t set up. Use one of: ${ctx.taxCategories.map((c) => `${c.rate}%`).join(', ')}, or add ${tax}% in Smart under Settings, Tax rates, and import again`);
        const unitRaw = get(row, mapping, 'unit');
        const unit = unitRaw ? unitCodeOf(unitRaw) : undefined;
        if (unitRaw && !unit) here(`Unit "${unitRaw}" isn’t recognised. Use a GST unit code like NOS, PCS, KGS, MTR or MLT`);
        const hsn = get(row, mapping, 'hsnCode').replace(/\s/g, '');
        if (hsn && !/^\d{4}(\d{2}){0,2}$/.test(hsn)) here(`HSN/SAC "${hsn}" should be 4, 6 or 8 digits`);
        if (name && q && price && Number(q) > 0 && Number(price) >= 0) {
          d.items.push({
            name,
            item,
            ...(description && { description }),
            quantity: Number(q),
            ...(unit && { unit }),
            rate: fromMajor(price, ctx.currency),
            discount: discountRaw ? Number(discountRaw) : 0,
            ...(typeof tax === 'number' && { taxRate: tax }),
            ...(hsn && { hsn }),
          });
        }
      });

      const out: Parsed = { records: [], errors: [] };
      // Each row by its sheet line, made once: finding a document's first row is then one look, not a search of the sheet.
      const rowAt = new Map<number, string[]>();
      for (const r of clean) {
        const at = lineOf.get(r) ?? 0;
        if (!rowAt.has(at)) rowAt.set(at, r);
      }
      for (const d of drafts.values()) {
        if (!d.problems.length && d.date && d.items.length) {
          const base = rowAt.get(d.lines[0]);
          const dueDate = base && get(base, mapping, 'dueDate') ? toIsoDate(get(base, mapping, 'dueDate')) : undefined;
          out.records.push({
            line: d.lines[0],
            // The rows of a document travel together: the file of rows to fix lists them all.
            rows: d.lines,
            value: { kind: cfg.kind, number: d.number, date: d.date, ...((d.dueDate ?? dueDate) && { dueDate: d.dueDate ?? dueDate }), party: d.party, ...(d.gstin && { gstin: d.gstin }), ...(d.notes && { notes: d.notes }), ...(d.originalNumber && { originalNumber: d.originalNumber }), ...(d.originalDate && { originalDate: d.originalDate }), ...(d.reverseCharge && { reverseCharge: true }), lines: d.items } satisfies DocRecord,
          });
        } else {
          const why = d.problems.length ? d.problems : ['Nothing to import on these rows'];
          out.errors.push({ line: d.lines[0], message: `${d.number ? `${d.number}: ` : ''}${why.join(' · ')}` });
          for (const other of d.lines.slice(1)) out.errors.push({ line: other, message: `Left out with the rest of ${d.number || 'its document'} (see line ${d.lines[0]})` });
        }
      }
      return out;
    },
    async send(values, dryRun, env): Promise<SendResult> {
      const recs = values as DocRecord[];
      // What the business has, read side by side: none of these waits on another. The documents already there are
      // listed for the check, which says so on the review; the import sends only what the check accepted, and the
      // server leaves out any that came in since by the same rule, so it does not list them all again.
      const [parties, items, inBooks] = await Promise.all([loadParties(env.companyId), loadItems(env.companyId), dryRun ? documentChecker(env.companyId, cfg.kind) : Promise.resolve(async () => false)]);
      const status = !draftOnly && env.options.save === 'issue' ? 'issued' : 'draft';
      const itemBy = new Map<string, ItemRef>();
      for (const i of items) {
        itemBy.set(`sku:${norm(i.sku)}`, i);
        if (!itemBy.has(`name:${norm(i.name)}`)) itemBy.set(`name:${norm(i.name)}`, i);
      }

      type Plan = { index: number; key: string; body?: Record<string, unknown>; outcome?: Outcome };
      const plans: Plan[] = [];
      const seen = new Set<string>();
      for (const [index, rec] of recs.entries()) {
        const key = `${cfg.kind}|${norm(rec.number)}|${partyKey(rec.party || rec.gstin || '')}|${rec.date}`;
        const fail = (message: string): Plan => ({ index, key, outcome: { index, status: 'invalid', message } });
        if (seen.has(key)) {
          plans.push({ index, key, outcome: { index, status: 'duplicate', message: `${rec.number} appears twice in this file.` } });
          continue;
        }
        const found = findParty(parties, rec.party, rec.gstin);
        const pendingParty = env.pending.parties.has(partyKey(rec.party)) || (!!rec.gstin && env.pending.parties.has(normalizeGstin(rec.gstin)));
        if (!found.party && !(dryRun && pendingParty)) {
          plans.push(fail(missingParty(env, rec.party, rec.gstin, found.problem)));
          continue;
        }
        if (found.party && (await inBooks(found.party.id, rec.number))) {
          plans.push({ index, key, outcome: { index, status: 'duplicate', message: `${found.party.name} already has ${rec.number} in the books.` } });
          continue;
        }
        const lines: Record<string, unknown>[] = [];
        let problem = '';
        for (const l of rec.lines) {
          const item = l.item ? (itemBy.get(`sku:${norm(l.item)}`) ?? itemBy.get(`name:${norm(l.item)}`)) : undefined;
          const pendingItem = !!l.item && env.pending.items.has(norm(l.item));
          // Smart refuses a document dated before the day an item's stock was counted from; the check says so too.
          if (item?.trackInventory && item.openingStockDate && rec.date < item.openingStockDate) {
            problem = `${l.name}'s stock is counted from ${item.openingStockDate}, and ${rec.number} is dated ${rec.date}. Date the item's opening stock earlier, or leave this one out`;
            break;
          }
          const category = l.taxRate !== undefined ? taxByRate(env.ctx, l.taxRate)?.id : item?.taxCategoryId;
          if (!category && !(dryRun && (pendingItem || isPendingRate(l.taxRate)))) {
            problem = `Add a GST % for “${l.name}”, it is not an item you keep`;
            break;
          }
          lines.push({
            ...(item && { itemId: item.id }),
            name: l.name,
            ...(l.description && { description: l.description }),
            ...((l.hsn ?? item?.hsnCode) && { hsnCode: l.hsn ?? item?.hsnCode }),
            quantity: l.quantity,
            unit: l.unit ?? item?.unit ?? 'NOS',
            unitPrice: l.rate,
            discountMode: 'percent',
            discountValue: l.discount,
            taxCategoryId: category,
            taxInclusive: false,
          });
        }
        if (problem) {
          plans.push(fail(problem));
          continue;
        }
        // A return with GST and no invoice linked must name the invoice it adjusts: the server refuses it otherwise.
        if (isNoteKind(cfg.kind) && (!rec.originalNumber || !rec.originalDate) && lines.some((l, i) => (rec.lines[i]?.taxRate ?? env.ctx.taxCategories.find((c) => c.id === l.taxCategoryId)?.rate ?? 0) > 0)) {
          plans.push(fail(`${rec.number}: a return with GST needs the original invoice number and date. Add the Original Invoice No and Original Invoice Date columns`));
          continue;
        }
        seen.add(key);
        plans.push({
          index,
          key,
          body: {
            kind: cfg.kind,
            partyId: found.party?.id,
            date: rec.date,
            ...(rec.dueDate && { dueDate: rec.dueDate }),
            currency: env.ctx.currency,
            lines,
            // The number it had where it came from, kept on the document.
            ...(rec.reverseCharge && { reverseCharge: true }),
            reference: rec.number,
            ...(cfg.kind === 'purchaseBill' && { supplierDocNumber: rec.number }),
            // A return that is not matched to one invoice is a direct credit note: Smart asks why it was raised.
            ...(isNoteKind(cfg.kind) && { noteReason: 'other', ...(rec.originalNumber && { originalNumber: rec.originalNumber }), ...(rec.originalDate && { originalDate: rec.originalDate }) }),
            ...(rec.notes && { notes: rec.notes }),
            status,
          },
        });
      }

      const results: Outcome[] = plans.map((p) => p.outcome ?? { index: p.index, status: 'created' });
      if (!dryRun) {
        const todo = plans.filter((p) => p.body);
        await saveMany('documents', env.companyId, todo.map((p) => ({ index: p.index, body: p.body })), results);
      }
      return tally(results);
    },
    planBlocks: () => (isBuyingKind(cfg.kind) ? { module: 'purchases', what: cfg.title } : undefined),
    planNeeds: (records, ctx) => (isBuyingKind(cfg.kind) ? needs(ctx, 'purchases', cfg.title, records.length) : undefined),
    preview: [
      { label: cfg.numberLabel, value: (d: DocRecord) => d.number },
      { label: 'Date', value: (d: DocRecord) => d.date },
      { label: cfg.who, value: (d: DocRecord) => d.party || d.gstin || '' },
      { label: 'Lines', value: (d: DocRecord) => String(d.lines.length) },
      { label: 'Before GST', value: (d: DocRecord) => inr(d.lines.reduce((n, l) => n + l.quantity * toMajor(l.rate) * (1 - l.discount / 100), 0)) },
    ] as Entity['preview'],
  };
}

export const SALES = docEntity({
  id: 'sales',
  kind: 'invoice',
  title: 'Sales invoices',
  blurb: 'Invoices you raised, one row per line, with items, rates and GST.',
  sheetName: 'Sales Invoices',
  who: 'Customer',
  partyAliases: ['customer', 'customername', 'party', 'partyname', 'buyer', 'billto', 'client', 'clientname', 'ledgername', 'soldto'],
  numberLabel: 'Invoice No',
  nameHint: /^(?!.*(return|quot|order|proforma|delivery|challan|debit|credit|note)).*(sale|invoice|receivable|outward)/i,
  sample: { number: '(example) INV-1001', party: 'Sharma Traders', gstin: '27AABCV1234F1ZO' },
});

export const QUOTES = docEntity({
  id: 'quotes',
  kind: 'quote',
  title: 'Quotations',
  blurb: 'Quotes you sent to customers, one row per line, saved as drafts.',
  sheetName: 'Quotations',
  who: 'Customer',
  partyAliases: ['customer', 'customername', 'party', 'partyname', 'client', 'clientname', 'quotedto'],
  numberLabel: 'Quotation No',
  nameHint: /quot|estimate|proposal/i,
  sample: { number: '(example) QT-1001', party: 'Sharma Traders', gstin: '27AABCV1234F1ZO' },
});

export const SALES_RETURNS = docEntity({
  id: 'salesReturns',
  kind: 'creditNote',
  title: 'Sales returns',
  blurb: 'Goods and credit given back to customers, saved as credit notes.',
  sheetName: 'Sales Returns',
  who: 'Customer',
  partyAliases: ['customer', 'customername', 'party', 'partyname', 'client', 'clientname'],
  numberLabel: 'Credit Note No',
  nameHint: /^(?!.*(purchase|supplier|vendor)).*(sales ?return|credit ?note|^returns?$)/i,
  sample: { number: '(example) CN-1001', party: 'Sharma Traders', gstin: '27AABCV1234F1ZO' },
});

export const PURCHASE_ORDERS = docEntity({
  id: 'purchaseOrders',
  kind: 'purchaseOrder',
  title: 'Purchase orders',
  blurb: 'Orders you placed with suppliers, one row per line, saved as drafts.',
  sheetName: 'Purchase Orders',
  who: 'Supplier',
  partyAliases: ['supplier', 'suppliername', 'party', 'partyname', 'vendor', 'vendorname'],
  numberLabel: 'PO No',
  nameHint: /purchase ?order|\bpo\b/i,
  sample: { number: '(example) PO-2001', party: 'Kumar Supplies', gstin: '33AAAAA0000A1Z5' },
});

export const PURCHASES = docEntity({
  id: 'purchases',
  kind: 'purchaseBill',
  title: 'Purchase invoices',
  blurb: 'Bills from your suppliers, one row per line, with items, rates and GST.',
  sheetName: 'Purchase Invoices',
  who: 'Supplier',
  partyAliases: ['supplier', 'suppliername', 'party', 'partyname', 'vendor', 'vendorname', 'seller', 'ledgername', 'soldby'],
  numberLabel: 'Bill No',
  nameHint: /^(?!.*(order|return|debit|credit|receipt|note)).*(purchase|bill|payable|inward|vendor|supplier)/i,
  sample: { number: '(example) BILL-2001', party: 'Kumar Supplies', gstin: '33AAAAA0000A1Z5' },
});

const sampleOf = (number: string, party = 'Sharma Traders', gstin = '27AABCV1234F1ZO') => ({ number: `(example) ${number}`, party, gstin });
const SELL_ALIASES = ['customer', 'customername', 'party', 'partyname', 'client', 'clientname'];
const BUY_ALIASES = ['supplier', 'suppliername', 'party', 'partyname', 'vendor', 'vendorname'];

export const SALES_ORDERS = docEntity({ id: 'salesOrders', kind: 'salesOrder', title: 'Sales orders', blurb: 'Orders customers placed with you, one row per line, saved as drafts.', sheetName: 'Sales Orders', who: 'Customer', partyAliases: SELL_ALIASES, numberLabel: 'Order No', nameHint: /sales ?order|customer ?order|^so$/i, sample: sampleOf('SO-1001') });
export const PROFORMAS = docEntity({ id: 'proformas', kind: 'proforma', title: 'Proforma invoices', blurb: 'Advance invoices you sent before the sale, one row per line, saved as drafts.', sheetName: 'Proforma Invoices', who: 'Customer', partyAliases: SELL_ALIASES, numberLabel: 'Proforma No', nameHint: /pro ?forma|advance invoice/i, sample: sampleOf('PI-1001') });
export const DELIVERIES = docEntity({ id: 'deliveries', kind: 'delivery', title: 'Delivery challans', blurb: 'Goods sent to customers before or without an invoice, one row per line, saved as drafts.', sheetName: 'Delivery Challans', who: 'Customer', partyAliases: SELL_ALIASES, numberLabel: 'Challan No', nameHint: /deliver|challan|dispatch/i, sample: sampleOf('DC-1001') });
export const DEBIT_NOTES = docEntity({ id: 'debitNotes', kind: 'debitNote', title: 'Debit notes', blurb: 'Extra charged to customers on an invoice already raised, one row per line.', sheetName: 'Debit Notes', who: 'Customer', partyAliases: SELL_ALIASES, numberLabel: 'Debit Note No', nameHint: /^(?!.*(supplier|vendor|purchase)).*debit ?note/i, sample: sampleOf('DN-1001') });
export const GOODS_RECEIPTS = docEntity({ id: 'goodsReceipts', kind: 'goodsReceipt', title: 'Goods receipt notes', blurb: 'Goods received from suppliers, one row per line, saved as drafts.', sheetName: 'Goods Receipts', who: 'Supplier', partyAliases: BUY_ALIASES, numberLabel: 'GRN No', nameHint: /goods ?receipt|\bgrn\b|receipt ?note/i, sample: sampleOf('GRN-2001', 'Kumar Supplies', '33AAAAA0000A1Z5') });
export const PURCHASE_RETURNS = docEntity({ id: 'purchaseReturns', kind: 'purchaseReturn', title: 'Purchase returns', blurb: 'Goods sent back to suppliers, one row per line.', sheetName: 'Purchase Returns', who: 'Supplier', partyAliases: BUY_ALIASES, numberLabel: 'Return No', nameHint: /purchase ?return|return(ed)? to (supplier|vendor)|debit ?note ?out/i, sample: sampleOf('PR-2001', 'Kumar Supplies', '33AAAAA0000A1Z5') });
export const SUPPLIER_DEBIT_NOTES = docEntity({ id: 'supplierDebitNotes', kind: 'supplierDebitNote', title: 'Supplier debit notes', blurb: 'Debit notes you raised on a supplier\'s bill, one row per line.', sheetName: 'Supplier Debit Notes', who: 'Supplier', partyAliases: BUY_ALIASES, numberLabel: 'Debit Note No', nameHint: /(supplier|vendor|purchase) ?debit ?note/i, sample: sampleOf('SDN-2001', 'Kumar Supplies', '33AAAAA0000A1Z5') });
export const SUPPLIER_CREDIT_NOTES = docEntity({ id: 'supplierCreditNotes', kind: 'supplierCreditNote', title: 'Supplier credit notes', blurb: 'Credit notes a supplier gave you on a bill, one row per line.', sheetName: 'Supplier Credit Notes', who: 'Supplier', partyAliases: BUY_ALIASES, numberLabel: 'Credit Note No', nameHint: /(supplier|vendor|purchase) ?credit ?note/i, sample: sampleOf('SCN-2001', 'Kumar Supplies', '33AAAAA0000A1Z5') });

/* ------------------------------------------------------------------------------------------------
 * Payments and receipts: money in or out, with the contact it was for. Saved on account (not matched
 * to an invoice), so each shows as an advance the person matches in Elixir Books.
 * ---------------------------------------------------------------------------------------------- */

type PaymentRecord = { direction: 'received' | 'paid'; party: string; gstin?: string; date: string; amount: Money; method?: string; account?: string; reference?: string; notes?: string, against?: { number: string; minor: number }[] };

const METHOD_WORDS: [RegExp, string][] = [
  [/^cash$/, 'cash'],
  [/^(upi|gpay|googlepay|phonepe|paytm|bhim)$/, 'upi'],
  [/^(card|credit|debit|creditcard|debitcard|pos)$/, 'card'],
  [/^(cheque|check|chq|dd|demanddraft)$/, 'cheque'],
  [/^(bank|neft|rtgs|imps|online|transfer|banktransfer|netbanking|wire|ach)$/, 'bank'],
  [/^(wallet)$/, 'wallet'],
];
const methodOf = (raw: string) => (raw ? (METHOD_WORDS.find(([re]) => re.test(norm(raw)))?.[1] ?? 'other') : undefined);

/** How many records go to the server in one call. */
const PER_CALL = 100;
/**
 * Documents go more to a call: the server writes drafts together, a hundred to a transaction, and an issued one on
 * its own whatever the size of the call, so a bigger call is the same writes with fewer round trips. Payments and
 * expenses keep `PER_CALL`: each call of theirs is one transaction over the accounts they move.
 */
export const DOCUMENTS_PER_CALL = 250;
/** Kept for what reads it: drafts go `DOCUMENTS_PER_CALL` to a call. */
export const DRAFTS_PER_CALL = DOCUMENTS_PER_CALL;
const allDrafts = (todo: { body: unknown }[]) => todo.length > 0 && todo.every((p) => (p.body as { status?: string }).status === 'draft');
/** Batches of drafts sent side by side. Anything that takes a number, moves stock or money goes one batch at a time, in order. */
export const DRAFTS_ALONGSIDE = 3;
/**
 * How many batches go at once: drafts side by side only when no two of them are the same document (the same party and
 * original number), so the server's "already there" can never depend on which batch came first; anything else, one.
 */
export function alongsideFor(kind: Kind, todo: { body: unknown }[]): number {
  if (kind !== 'documents' || !allDrafts(todo)) return 1;
  const seen = new Set<string>();
  for (const p of todo) {
    const b = p.body as { partyId?: string; reference?: string; supplierDocNumber?: string };
    const key = `${b.partyId ?? ''}|${norm(b.reference ?? b.supplierDocNumber ?? '')}`;
    if (seen.has(key)) return 1;
    seen.add(key);
  }
  return DRAFTS_ALONGSIDE;
}
/** The batch size for these records: documents, more to a call; payments and expenses, `PER_CALL`. */
export const perCall = (kind: Kind, todo: { body: unknown }[]) => (kind === 'documents' && todo.length > 0 ? DOCUMENTS_PER_CALL : PER_CALL);
export type Kind = 'documents' | 'payments' | 'expenses';
const ROUTES: Record<Kind, string> = {
  documents: '/companies/{companyId}/documents/import',
  payments: '/companies/{companyId}/payments/import',
  expenses: '/companies/{companyId}/expenses/import',
};

/**
 * Saves documents, payments or expenses a hundred at a time, by the same rules as every other sheet (`inChunks`):
 * a batch keeps its Idempotency-Key for every try, a batch the server refuses is split until the rows at fault are
 * alone, and a server that cannot be reached is waited for, never answered by splitting. The server leaves out what
 * the books already hold, so a batch that reaches it twice saves nothing twice. Each record's outcome lands in
 * `results` at its own index. The order given is kept: money in goes before money out.
 */
async function saveMany(kind: Kind, companyId: string, todo: { index: number; body: unknown }[], results: Outcome[]): Promise<void> {
  const sent = await inChunks(
    todo,
    async (step, key) => {
      const res = (await api().POST(ROUTES[kind] as never, { params: { path: { companyId } }, body: { [kind]: step.map((p) => p.body) }, ...keyed(key) } as never)) as { data?: unknown; error?: unknown };
      if (!res.data) throw res.error ?? new Error('No answer from the server');
      return shape(res.data as never);
    },
    perCall(kind, todo),
    alongsideFor(kind, todo),
  );
  for (const r of sent.results) {
    const mine = todo[r.index];
    if (!mine || r.status === 'created') continue;
    results[mine.index] = { index: mine.index, status: r.status, message: r.message ?? (r.status === 'duplicate' ? 'Already in the books.' : 'The server could not accept this one.'), ...(r.retry && { retry: true }) };
  }
}

/**
 * A cash or bank account cannot go below zero, and the server finds that out only as each payment is saved. The
 * check works it out ahead: money in first, then money out oldest first, against what the account holds now.
 * Returns the rows (by index) that would take an account below zero, with why.
 */
export function overdrawn(env: Env, flows: { index: number; account: AccountRef; out: boolean; minor: number; date: string }[]): Map<number, string> {
  const balances = (env.balances ??= new Map<string, number>());
  const hold = (a: AccountRef) => balances.get(a.id) ?? a.balanceMinor ?? 0;
  const bad = new Map<number, string>();
  for (const f of flows.filter((x) => !x.out)) balances.set(f.account.id, hold(f.account) + f.minor);
  for (const f of flows.filter((x) => x.out).sort((a, b) => a.date.localeCompare(b.date))) {
    const now = hold(f.account);
    if (now < f.minor) bad.set(f.index, `${f.account.name} would hold ${inr(now / 100)}, and this needs ${inr(f.minor / 100)}. Give the account an opening balance, or a receipt, before it`);
    else balances.set(f.account.id, now - f.minor);
  }
  return bad;
}

/** "INV-1:5000; INV-2:2000" as the documents a payment settled, with the amounts. */
function againstOf(text: string, currency: string): { number: string; minor: number }[] {
  return text
    .split(/[;\n]/)
    .map((part) => /^(.*):\s*([\d,.]+)\s*$/.exec(part.trim()))
    .flatMap((m) => {
      const amount = m ? cleanAmount(m[2]) : undefined;
      return m && amount ? [{ number: m[1].trim(), minor: fromMajor(amount, currency).minor }] : [];
    })
    .filter((a) => a.number && a.minor > 0);
}

/**
 * Applies each payment to the invoices or bills it settled, where those are already issued in Smart (a draft can't be
 * settled). A receipt goes in full to its invoices or not at all, as Smart requires; money paid may settle only part.
 * What cannot be applied stays an unapplied payment (an advance), which is still the right money in the right account.
 */
async function applyToDocuments(companyId: string, live: { index: number; body: Record<string, unknown> }[], against: Map<number, { number: string; minor: number }[] | undefined>): Promise<void> {
  const wanted = live.filter((t) => against.get(t.index)?.length);
  if (!wanted.length) return;
  // Only the side a payment is on: a business without Purchases cannot list bills, and has no payments made to settle them.
  const empty = new Map<string, { id: string; outstandingMinor: number }>();
  const sides = new Set(wanted.map((t) => (t.body.direction === 'paid' ? 'paid' : 'received')));
  // Both sides read side by side: neither waits on the other.
  const [received, paid] = await Promise.all([sides.has('received') ? loadOpenDocuments(companyId, 'invoice') : empty, sides.has('paid') ? loadOpenDocuments(companyId, 'purchaseBill') : empty]);
  const open = { received, paid };
  const left = new Map<string, number>();
  for (const t of wanted) {
    const direction = t.body.direction === 'paid' ? 'paid' : 'received';
    const docs = open[direction];
    const allocations: { documentId: string; amount: Money }[] = [];
    let total = 0;
    for (const a of against.get(t.index) ?? []) {
      const doc = docs.get(`${t.body.partyId as string}|${norm(a.number)}`);
      if (!doc) continue;
      const room = left.get(doc.id) ?? doc.outstandingMinor;
      const minor = Math.min(a.minor, room);
      if (minor <= 0) continue;
      left.set(doc.id, room - minor);
      allocations.push({ documentId: doc.id, amount: { minor, currency: (t.body.currency as string) ?? 'INR' } });
      total += minor;
    }
    const paying = (t.body.amount as Money).minor;
    if (allocations.length && (direction === 'paid' ? total <= paying : total === paying)) t.body.allocations = allocations;
    else for (const a of allocations) left.set(a.documentId, (left.get(a.documentId) ?? 0) + a.amount.minor);
  }
}

export const PAYMENTS: Entity = {
  id: 'payments',
  group: 'Transactions',
  title: 'Payments & receipts',
  blurb: 'Money you received from customers and paid to suppliers. A cash or bank account cannot go below zero, so give it an opening balance first.',
  sheetName: 'Payments',
  nameHint: /payment|receipt|collection|voucher|cash|bank/i,
  signature: ['date', 'party', 'amount'],
  fields: [
    { key: 'date', label: 'Date', required: true },
    { key: 'type', label: 'Type (Received / Paid)' },
    { key: 'party', label: 'Customer or supplier', required: true },
    { key: 'partyGstin', label: 'GSTIN' },
    { key: 'amount', label: 'Amount', required: true },
    { key: 'method', label: 'Method' },
    { key: 'account', label: 'Cash / bank account' },
    { key: 'reference', label: 'Reference' },
    { key: 'notes', label: 'Notes' },
    { key: 'against', label: 'Settles (number:amount; …)' },
  ],
  template: {
    name: 'Payments',
    columns: [
      col('Date', '(example) 31/03/2026', 'Required. Day/month/year.', { required: true, width: 20 }),
      col('Type', 'Received', 'Received (from a customer) or Paid (to a supplier). Left blank, Received.', { options: ['Received', 'Paid'] }),
      col('Party', 'Sharma Traders', 'Required. The contact’s name as in your contacts.', { required: true, width: 26 }),
      col('GSTIN', '', 'Used to find the contact when two share a name.', { width: 20 }),
      col('Amount', '25000', 'Required.', { required: true }),
      col('Method', 'Bank', 'Cash, Bank, UPI, Card, Cheque, Wallet or Other.', { options: ['Cash', 'Bank', 'UPI', 'Card', 'Cheque', 'Wallet', 'Other'] }),
      col('Account', '', 'The cash or bank account in Elixir Books. Left blank, the first that fits the method.', { width: 22 }),
      col('Reference', 'UTR 1234567', 'A cheque number, UTR or note to find it by.'),
      col('Notes', '', 'Anything else.', { width: 24 }),
      col('Against', '', 'The invoices or bills it settled, like INV-1:5000; INV-2:2000. They must already be issued in Smart; otherwise the money is recorded without being applied.', { width: 28 }),
    ],
  },
  guess: (header) =>
    matchColumns(header, {
      date: ['date', 'paymentdate', 'receiptdate', 'voucherdate', 'txndate', 'transactiondate'],
      type: ['type', 'direction', 'paymenttype', 'vouchertype', 'receiptpayment'],
      party: ['party', 'partyname', 'customer', 'supplier', 'customername', 'suppliername', 'vendor', 'ledger', 'ledgername', 'paidby', 'receivedfrom', 'paidto', 'name'],
      partyGstin: ['gstin', 'gstno', 'partygstin', 'gstinuin'],
      amount: ['amount', 'amt', 'paymentamount', 'receivedamount', 'paidamount'],
      method: ['method', 'paymentmethod', 'paymentmode', 'mode', 'modeofpayment'],
      account: ['account', 'paymentaccount', 'bank', 'bankaccount', 'depositto', 'paidfrom', 'cashbank'],
      reference: ['reference', 'refno', 'referenceno', 'chequeno', 'transactionid', 'utr', 'txnid', 'ref'],
      notes: ['notes', 'remarks', 'narration', 'description', 'memo'],
      against: ['against', 'settles', 'settled', 'allocations', 'adjusted', 'appliedto'],
    }) as Mapping,
  parse(rows, mapping, ctx) {
    const { rows: clean, lineOf } = withoutExamples(rows);
    const out: Parsed = { records: [], errors: [] };
    clean.slice(1).forEach((row, i) => {
      const line = lineOf.get(row) ?? i + 2;
      const problems: string[] = [];
      const date = toIsoDate(get(row, mapping, 'date'));
      if (!date) problems.push(`Date "${get(row, mapping, 'date')}" ${DATE_HELP}`);
      const typeRaw = norm(get(row, mapping, 'type'));
      const direction = !typeRaw || /receiv|receipt|^in$|inward|collect/.test(typeRaw) ? 'received' : /paid|pay|^out$|outward|made/.test(typeRaw) ? 'paid' : undefined;
      if (!direction) problems.push(`Type "${get(row, mapping, 'type')}" isn’t recognised. Use Received or Paid`);
      const party = get(row, mapping, 'party');
      const gstin = get(row, mapping, 'partyGstin');
      if (!party && !gstin) problems.push('No customer or supplier');
      const amount = amountOf(get(row, mapping, 'amount'), 'Amount', ctx, problems, { positive: true });
      if (!amount && !problems.some((p) => p.startsWith('Amount'))) problems.push('No amount');
      if (problems.length || !date || !direction || !amount) return void out.errors.push({ line, message: problems.join(' · ') });
      const method = methodOf(get(row, mapping, 'method'));
      out.records.push({
        line,
        value: { direction, party, ...(gstin && { gstin }), date, amount, ...(method && { method }), ...(get(row, mapping, 'account') && { account: get(row, mapping, 'account') }), ...(get(row, mapping, 'reference') && { reference: get(row, mapping, 'reference') }), ...(get(row, mapping, 'notes') && { notes: get(row, mapping, 'notes') }), ...(againstOf(get(row, mapping, 'against'), ctx.currency).length && { against: againstOf(get(row, mapping, 'against'), ctx.currency) }) } satisfies PaymentRecord,
      });
    });
    return out;
  },
  async send(values, dryRun, env): Promise<SendResult> {
    const recs = values as PaymentRecord[];
    const dates = recs.map((r) => r.date).sort();
    // What the business has, read side by side. The payments already there are counted for the check; the import
    // sends what the check accepted, and the server leaves out any that came in since, by the same count.
    const [parties, accounts, inBooks] = await Promise.all([loadParties(env.companyId), loadAccounts(env.companyId), dryRun && dates.length ? loadPaymentCounts(env.companyId, dates[0], dates[dates.length - 1]) : Promise.resolve(new Map<string, number>())]);
    const results: Outcome[] = [];
    const against = new Map<number, PaymentRecord['against']>();
    const todo: { index: number; body: Record<string, unknown> }[] = [];
    for (const [index, rec] of recs.entries()) {
      const found = findParty(parties, rec.party, rec.gstin);
      const pendingParty = env.pending.parties.has(partyKey(rec.party)) || (!!rec.gstin && env.pending.parties.has(normalizeGstin(rec.gstin)));
      if (!found.party && !(dryRun && pendingParty)) {
        results[index] = { index, status: 'invalid', message: missingParty(env, rec.party, rec.gstin, found.problem) };
        continue;
      }
      // Already in the books: the same money, day, contact and reference. Each earlier payment covers one row.
      if (found.party && takeMatch(inBooks, `${rec.direction}|${rec.date}|${rec.amount.minor}|${found.party.id}|${norm(rec.reference ?? '')}`)) {
        results[index] = { index, status: 'duplicate', message: 'A payment like this is already in the books.' };
        continue;
      }
      const chosen = pickAccount(accounts, rec.account, rec.method);
      if (!chosen.account && dryRun && (rec.account ? env.pending.accounts.has(norm(rec.account)) : env.pending.accounts.size > 0)) {
        // The accounts this same file adds are not there yet to be found; the import finds them.
        results[index] = { index, status: 'created' };
        continue;
      }
      if (!chosen.account) {
        results[index] = { index, status: 'invalid', message: chosen.problem };
        continue;
      }
      results[index] = { index, status: 'created' };
      todo.push({
        index,
        body: {
          direction: rec.direction,
          partyId: found.party?.id,
          date: rec.date,
          amount: rec.amount,
          currency: env.ctx.currency,
          method: chosen.method,
          accountId: chosen.account.id,
          ...(rec.reference && { reference: rec.reference }),
          ...(rec.notes && { notes: rec.notes }),
          allocations: [],
        },
      });
      against.set(index, rec.against);
    }
    // What the accounts can bear, worked out ahead so the check says what the import will find.
    const spent = overdrawn(env, todo.map((t) => ({ index: t.index, account: accounts.find((a) => a.id === t.body.accountId)!, out: t.body.direction === 'paid', minor: (t.body.amount as Money).minor, date: String(t.body.date) })));
    for (const t of todo) {
      const why = spent.get(t.index);
      if (why) results[t.index] = { index: t.index, status: 'invalid', message: why };
    }
    if (!dryRun) {
      // Money in is saved before money out, so an account holds what it needs by the time it is paid from.
      const live = todo.filter((t) => results[t.index].status === 'created').sort((a, b) => Number(a.body.direction === 'paid') - Number(b.body.direction === 'paid'));
      await applyToDocuments(env.companyId, live, against);
      await saveMany('payments', env.companyId, live.map((x) => ({ index: x.index, body: x.body })), results);
    }
    return tally(results);
  },
  planBlocks: (r) => ((r as PaymentRecord).direction === 'paid' ? { module: 'payables', what: 'Payments made to suppliers' } : undefined),
  planNeeds: (records, ctx) => needs(ctx, 'payables', 'Payments made to suppliers', (records as PaymentRecord[]).filter((r) => r.direction === 'paid').length),
  preview: [
    { label: 'Date', value: (p: PaymentRecord) => p.date },
    { label: 'Type', value: (p: PaymentRecord) => p.direction },
    { label: 'Party', value: (p: PaymentRecord) => p.party || p.gstin || '' },
    { label: 'Amount', value: (p: PaymentRecord) => inr(toMajor(p.amount)) },
    { label: 'Method', value: (p: PaymentRecord) => p.method ?? '' },
  ] as Entity['preview'],
};

/* ------------------------------------------------------------------------------------------------
 * Expenses: what the business spent, by category. A category that is not set up yet is added.
 * ---------------------------------------------------------------------------------------------- */

type ExpenseRecord = { date: string; category: string; amount: Money; method?: string; account?: string; supplier?: string; taxRate?: number; reference?: string; notes?: string };

export const EXPENSES: Entity = {
  id: 'expenses',
  group: 'Transactions',
  title: 'Expenses',
  blurb: 'Rent, fuel, salaries, travel and every other cost, by category. Paid from a cash or bank account, which cannot go below zero.',
  sheetName: 'Expenses',
  nameHint: /expense|spend|cost|payout/i,
  signature: ['date', 'category', 'amount'],
  fields: [
    { key: 'date', label: 'Date', required: true },
    { key: 'category', label: 'Category', required: true },
    { key: 'amount', label: 'Amount', required: true },
    { key: 'method', label: 'Method' },
    { key: 'account', label: 'Cash / bank account' },
    { key: 'supplier', label: 'Supplier' },
    { key: 'taxRate', label: 'GST % (in the amount)' },
    { key: 'reference', label: 'Reference' },
    { key: 'notes', label: 'Notes' },
  ],
  template: {
    name: 'Expenses',
    columns: [
      col('Date', '(example) 31/03/2026', 'Required. Day/month/year.', { required: true, width: 20 }),
      col('Category', 'Rent', 'Required. A category is added if you do not have it yet.', { required: true, width: 22 }),
      col('Amount', '25000', 'Required. The total paid.', { required: true }),
      col('Method', 'Bank', 'Cash, Bank, UPI, Card, Cheque, Wallet or Other.', { options: ['Cash', 'Bank', 'UPI', 'Card', 'Cheque', 'Wallet', 'Other'] }),
      col('Account', '', 'The cash or bank account in Elixir Books. Left blank, the first that fits the method.', { width: 22 }),
      col('Supplier', '', 'A supplier from your contacts. Left blank is fine.', { width: 22 }),
      col('GST %', '', 'If the amount includes GST, its rate.', { options: ['0', '5', '12', '18', '28'] }),
      col('Reference', 'Bill 4471', 'A bill number or note.'),
      col('Notes', '', 'Anything else.', { width: 24 }),
    ],
  },
  guess: (header) =>
    matchColumns(header, {
      date: ['date', 'expensedate', 'voucherdate', 'txndate', 'transactiondate'],
      category: ['category', 'expensecategory', 'head', 'expensehead', 'expenseaccount', 'accountname', 'ledger', 'ledgername', 'type', 'expensetype'],
      amount: ['amount', 'amt', 'total', 'expenseamount', 'paid', 'debit'],
      method: ['method', 'paymentmethod', 'paymentmode', 'mode', 'modeofpayment'],
      account: ['account', 'paymentaccount', 'bank', 'bankaccount', 'paidfrom', 'cashbank', 'paidthrough'],
      supplier: ['supplier', 'suppliername', 'vendor', 'vendorname', 'paidto', 'payee', 'party'],
      taxRate: ['gst', 'gstrate', 'taxrate', 'tax', 'gstpercent'],
      reference: ['reference', 'refno', 'referenceno', 'billno', 'invoiceno', 'ref'],
      notes: ['notes', 'remarks', 'narration', 'description', 'memo', 'details'],
    }) as Mapping,
  parse(rows, mapping, ctx) {
    const { rows: clean, lineOf } = withoutExamples(rows);
    const out: Parsed = { records: [], errors: [] };
    clean.slice(1).forEach((row, i) => {
      const line = lineOf.get(row) ?? i + 2;
      const problems: string[] = [];
      const date = toIsoDate(get(row, mapping, 'date'));
      if (!date) problems.push(`Date "${get(row, mapping, 'date')}" ${DATE_HELP}`);
      const category = get(row, mapping, 'category');
      if (!category) problems.push('No category');
      const amount = amountOf(get(row, mapping, 'amount'), 'Amount', ctx, problems, { positive: true });
      if (!amount && !problems.some((p) => p.startsWith('Amount'))) problems.push('No amount');
      const taxRaw = get(row, mapping, 'taxRate');
      const tax = rateOf(taxRaw);
      if (tax === null) problems.push(`GST "${taxRaw}" is not a rate`);
      else if (tax !== undefined && !taxByRate(ctx, tax)) problems.push(`GST ${tax}% isn’t set up. Use one of: ${ctx.taxCategories.map((c) => `${c.rate}%`).join(', ')}, or add ${tax}% in Smart under Settings, Tax rates, and import again`);
      if (problems.length || !date || !amount) return void out.errors.push({ line, message: problems.join(' · ') });
      const method = methodOf(get(row, mapping, 'method'));
      out.records.push({
        line,
        value: {
          date,
          category,
          amount,
          ...(method && { method }),
          ...(get(row, mapping, 'account') && { account: get(row, mapping, 'account') }),
          ...(get(row, mapping, 'supplier') && { supplier: get(row, mapping, 'supplier') }),
          ...(typeof tax === 'number' && tax > 0 && { taxRate: tax }),
          ...(get(row, mapping, 'reference') && { reference: get(row, mapping, 'reference') }),
          ...(get(row, mapping, 'notes') && { notes: get(row, mapping, 'notes') }),
        } satisfies ExpenseRecord,
      });
    });
    return out;
  },
  async send(values, dryRun, env): Promise<SendResult> {
    const recs = values as ExpenseRecord[];
    const dates = recs.map((r) => r.date).sort();
    // What the business has, read side by side. The expenses already there are counted for the check; the import
    // sends what the check accepted, and the server leaves out any that came in since, by the same count.
    const [parties, accounts, categories, inBooks] = await Promise.all([loadParties(env.companyId), loadAccounts(env.companyId), loadCategories(env.companyId), dryRun && dates.length ? loadExpenseCounts(env.companyId, dates[0], dates[dates.length - 1]) : Promise.resolve(new Map<string, number>())]);
    const categoryId = new Map(categories.map((c) => [norm(c.name), c.id]));
    const results: Outcome[] = [];
    const todo: { index: number; rec: ExpenseRecord; account: AccountRef; method: string }[] = [];
    for (const [index, rec] of recs.entries()) {
      // Already in the books: the same day, category, amount, reference and notes (as they would be saved).
      const unmatched = rec.supplier && !findParty(parties, rec.supplier).party ? `Supplier: ${rec.supplier}` : '';
      const saved = [rec.notes, unmatched].filter(Boolean).join(' · ');
      const cat = categoryId.get(norm(rec.category));
      if (cat && takeMatch(inBooks, `${rec.date}|${cat}|${rec.amount.minor}|${norm(rec.reference ?? '')}|${norm(saved)}`)) {
        results[index] = { index, status: 'duplicate', message: 'An expense like this is already in the books.' };
        continue;
      }
      const chosen = pickAccount(accounts, rec.account, rec.method);
      if (!chosen.account && dryRun && (rec.account ? env.pending.accounts.has(norm(rec.account)) : env.pending.accounts.size > 0)) {
        // The accounts this same file adds are not there yet to be found; the import finds them.
        results[index] = { index, status: 'created' };
        continue;
      }
      if (!chosen.account || !chosen.method) {
        results[index] = { index, status: 'invalid', message: chosen.problem };
        continue;
      }
      results[index] = { index, status: 'created' };
      todo.push({ index, rec, account: chosen.account, method: chosen.method });
    }
    for (const [index, why] of overdrawn(env, todo.map((t) => ({ index: t.index, account: t.account, out: true, minor: t.rec.amount.minor, date: t.rec.date })))) results[index] = { index, status: 'invalid', message: why };
    if (!dryRun) {
      // Categories the business does not have yet, added once each before the expenses that use them.
      const missing = new Map<string, string>();
      for (const t of todo) if (!categoryId.has(norm(t.rec.category)) && !missing.has(norm(t.rec.category))) missing.set(norm(t.rec.category), t.rec.category.trim());
      const names = [...missing.values()];
      const added = await inChunks(
        names,
        async ([name], key) => {
          const made = await api().POST('/companies/{companyId}/expense-categories', { params: { path: { companyId: env.companyId } }, body: { name } as never, ...keyed(key) });
          const id = (made.data as { id?: string } | undefined)?.id;
          if (id) categoryId.set(norm(name), id);
          return tally([{ index: 0, status: 'created' }]);
        },
        1,
      );
      for (const r of added.results) {
        if (r.status === 'created') continue;
        const name = names[r.index];
        for (const t of todo.filter((x) => norm(x.rec.category) === norm(name))) results[t.index] = { index: t.index, status: 'invalid', message: `The category ${name} could not be added: ${r.message}` };
      }
      const live = todo.filter((t) => results[t.index].status === 'created');
      await saveMany(
        'expenses',
        env.companyId,
        live.map((t) => {
          const { rec, account, method } = t;
          const supplier = rec.supplier ? findParty(parties, rec.supplier).party : undefined;
          const tax = rec.taxRate !== undefined ? taxByRate(env.ctx, rec.taxRate) : undefined;
          const notes = [rec.notes, rec.supplier && !supplier ? `Supplier: ${rec.supplier}` : ''].filter(Boolean).join(' · ');
          return {
            index: t.index,
            body: {
              categoryId: categoryId.get(norm(rec.category)),
              ...(supplier && { supplierId: supplier.id }),
              date: rec.date,
              amount: rec.amount,
              currency: env.ctx.currency,
              method,
              accountId: account.id,
              ...(tax && { taxCategoryId: tax.id, taxInclusive: true }),
              ...(rec.reference && { reference: rec.reference }),
              ...(notes && { notes }),
            },
          };
        }),
        results,
      );
    }
    return tally(results);
  },
  planBlocks: () => ({ module: 'expenses', what: 'Expenses' }),
  planNeeds: (records, ctx) => needs(ctx, 'expenses', 'Expenses', records.length),
  preview: [
    { label: 'Date', value: (e: ExpenseRecord) => e.date },
    { label: 'Category', value: (e: ExpenseRecord) => e.category },
    { label: 'Amount', value: (e: ExpenseRecord) => inr(toMajor(e.amount)) },
    { label: 'Method', value: (e: ExpenseRecord) => e.method ?? '' },
    { label: 'Supplier', value: (e: ExpenseRecord) => e.supplier ?? '' },
  ] as Entity['preview'],
};

/* ------------------------------------------------------------------------------------------------
 * Opening balances: what customers still owed, and what was still owed to suppliers, invoice by
 * invoice, when the books start here. They keep their original numbers and due dates and post only to
 * Opening balances, never to sales or GST. The server checks every row (a dry run) before saving.
 * ---------------------------------------------------------------------------------------------- */

type OpeningRecord = { kind: 'openingInvoice' | 'openingBill'; party: string; number: string; date: string; dueDate?: string; amount: Money };

export const OPENINGS: Entity = {
  id: 'openings',
  group: 'Opening balances',
  title: 'Outstanding invoices & bills',
  blurb: 'What customers still owe you and what you still owe suppliers, invoice by invoice.',
  sheetName: 'Opening Balances',
  nameHint: /opening|outstanding|receivable|payable|pending|due|ageing|aging/i,
  signature: ['party', 'number', 'amount'],
  fields: [
    { key: 'type', label: 'Type (Customer invoice / Supplier bill)' },
    { key: 'party', label: 'Customer or supplier', required: true },
    { key: 'partyGstin', label: 'GSTIN' },
    { key: 'number', label: 'Invoice or bill number', required: true },
    { key: 'date', label: 'Date', required: true },
    { key: 'dueDate', label: 'Due date' },
    { key: 'amount', label: 'Amount still outstanding', required: true },
  ],
  template: {
    name: 'Opening Balances',
    columns: [
      col('Type', 'Customer invoice', 'Customer invoice (they owe you) or Supplier bill (you owe them). Left blank, Customer invoice.', { options: ['Customer invoice', 'Supplier bill'] }),
      col('Party', '(example) Sharma Traders', 'Required. The contact’s name as in your contacts.', { required: true, width: 26 }),
      col('GSTIN', '', 'Used to find the contact. Better than a name.', { width: 20 }),
      col('Number', 'INV-0412', 'Required. The number it was raised under.', { required: true }),
      col('Date', '15/02/2026', 'Required. Day/month/year.', { required: true }),
      col('Due Date', '15/03/2026', 'Day/month/year.'),
      col('Amount', '25000', 'Required. What is still unpaid on it.', { required: true }),
    ],
  },
  guess: (header) =>
    matchColumns(header, {
      type: ['type', 'kind', 'documenttype', 'invoicetype', 'side'],
      party: ['party', 'partyname', 'customer', 'supplier', 'customername', 'suppliername', 'vendor', 'ledgername', 'name'],
      partyGstin: ['gstin', 'gstno', 'partygstin', 'gstinuin'],
      number: ['number', 'invoiceno', 'billno', 'invoicenumber', 'billnumber', 'voucherno', 'refno', 'documentno'],
      date: ['date', 'invoicedate', 'billdate', 'voucherdate'],
      dueDate: ['duedate', 'paymentdue', 'duedt'],
      amount: ['amount', 'outstanding', 'balance', 'pending', 'due', 'amountdue', 'outstandingamount', 'balancedue', 'pendingamount', 'openingbalance'],
    }) as Mapping,
  parse(rows, mapping, ctx) {
    const { rows: clean, lineOf } = withoutExamples(rows);
    const out: Parsed = { records: [], errors: [] };
    clean.slice(1).forEach((row, i) => {
      const line = lineOf.get(row) ?? i + 2;
      const problems: string[] = [];
      const typeRaw = norm(get(row, mapping, 'type'));
      const kind = /supplier|bill|vendor|payable|creditor|purchase/.test(typeRaw) ? 'openingBill' : 'openingInvoice';
      const gstin = get(row, mapping, 'partyGstin');
      const party = get(row, mapping, 'party');
      const partyKeyText = gstin && isValidGstin(normalizeGstin(gstin)) ? normalizeGstin(gstin) : party;
      if (!partyKeyText) problems.push('No customer or supplier');
      const number = get(row, mapping, 'number');
      if (!number) problems.push('No invoice or bill number');
      const date = toIsoDate(get(row, mapping, 'date'));
      if (!date) problems.push(`Date "${get(row, mapping, 'date')}" ${DATE_HELP}`);
      const dueRaw = get(row, mapping, 'dueDate');
      const dueDate = dueRaw ? toIsoDate(dueRaw) : undefined;
      if (dueRaw && !dueDate) problems.push(`Due date "${dueRaw}" ${DATE_HELP}`);
      const amount = amountOf(get(row, mapping, 'amount'), 'Amount', ctx, problems, { positive: true });
      if (!amount && !problems.some((p) => p.startsWith('Amount'))) problems.push('Nothing outstanding');
      if (problems.length || !date || !amount) return void out.errors.push({ line, message: problems.join(' · ') });
      out.records.push({ line, value: { kind, party: partyKeyText, number, date, ...(dueDate && { dueDate }), amount } satisfies OpeningRecord });
    });
    return out;
  },
  async send(values, dryRun, env): Promise<SendResult> {
    const recs = values as OpeningRecord[];
    const res = await inChunks(recs, async (chunk, key) => {
      const { data, error } = await api().POST('/companies/{companyId}/documents/openings/import', { params: { path: { companyId: env.companyId } }, body: { rows: chunk as never, dryRun }, ...keyed(key) });
      if (error || !data) throw error ?? new Error('No answer from the server');
      return shape(data as never);
    }, dryRun ? 500 : 50, dryRun ? 4 : 1);
    const results = res.results.map((r) => {
      const rec = recs[r.index];
      if (r.status !== 'invalid' || !/^No contact /.test(r.message ?? '')) return r;
      // In the check, a contact this same file is about to add does not exist yet: that is not a problem.
      // The party is a GSTIN when the row has a valid one, so a contact this file adds is known by that as well as by its name.
      if (dryRun && (env.pending.parties.has(partyKey(rec.party)) || env.pending.parties.has(normalizeGstin(rec.party)))) return { ...r, status: 'created' as const, message: undefined };
      return { ...r, message: missingParty(env, rec.party, undefined, r.message) };
    });
    return tally(results);
  },
  planBlocks: (r) => ((r as OpeningRecord).kind === 'openingBill' ? { module: 'purchases', what: 'Bills you owe suppliers' } : undefined),
  planNeeds: (records, ctx) => needs(ctx, 'purchases', 'Bills you owe suppliers', (records as OpeningRecord[]).filter((r) => r.kind === 'openingBill').length),
  preview: [
    { label: 'Type', value: (o: OpeningRecord) => (o.kind === 'openingBill' ? 'Supplier bill' : 'Customer invoice') },
    { label: 'Party', value: (o: OpeningRecord) => o.party },
    { label: 'Number', value: (o: OpeningRecord) => o.number },
    { label: 'Date', value: (o: OpeningRecord) => o.date },
    { label: 'Outstanding', value: (o: OpeningRecord) => inr(toMajor(o.amount)) },
  ] as Entity['preview'],
};

/* ------------------------------------------------------------------------------------------------
 * Journal entries: one row per line, rows with the same reference making one journal. Used for
 * opening balances of accounts, adjustments, anything that is not an invoice or a payment.
 * ---------------------------------------------------------------------------------------------- */

type VoucherKind = 'journal' | 'contra' | 'gstJournal' | 'gstChallan' | 'tdsChallan';
const voucherKindOf = (raw: string): VoucherKind => (/contra|transfer/i.test(raw) ? 'contra' : /gst.*journal/i.test(raw) ? 'gstJournal' : /gst.*challan|gst.*payment/i.test(raw) ? 'gstChallan' : /tds|tcs/i.test(raw) ? 'tdsChallan' : 'journal');
/** An account the same file adds is not in Smart's chart yet: its key is its name until the import has added it. */
export const PENDING = 'pending:';
type JournalRecord = { kind?: VoucherKind; reference: string; date: string; narration?: string; lines: { account: string; debitMinor: number; creditMinor: number; narration?: string }[] };

export const JOURNALS: Entity = {
  id: 'journals',
  group: 'Opening balances',
  title: 'Journal entries',
  blurb: 'Opening balances of accounts and any other journal, debit and credit.',
  sheetName: 'Journals',
  nameHint: /journal|voucher|ledger|trial|jv/i,
  signature: ['date', 'account'],
  options: [
    {
      key: 'save',
      label: 'Save them as',
      hint: 'Posted journals change your books straight away and must balance. Drafts can be looked over and posted in Elixir Books.',
      choices: [
        { value: 'post', label: 'Posted journals' },
        { value: 'draft', label: 'Drafts' },
      ],
      default: 'post',
    },
  ],
  fields: [
    { key: 'date', label: 'Date', required: true },
    { key: 'reference', label: 'Journal number' },
    { key: 'account', label: 'Account', required: true },
    { key: 'debit', label: 'Debit' },
    { key: 'credit', label: 'Credit' },
    { key: 'narration', label: 'Narration' },
    { key: 'kind', label: 'Type (Journal / Contra / GST journal / GST challan / TDS challan)' },
  ],
  template: {
    name: 'Journals',
    columns: [
      col('Date', '(example) 31/03/2026', 'Required. Day/month/year.', { required: true, width: 20 }),
      col('Journal No', 'JV-1', 'Rows with the same number are one journal.'),
      col('Account', 'Rent', 'Required. An account from your chart of accounts.', { required: true, width: 24 }),
      col('Debit', '25000', 'Each line is a debit or a credit.'),
      col('Credit', '', 'Each line is a debit or a credit.'),
      col('Narration', 'March rent', 'What it was for.', { width: 28 }),
      col('Type', 'Journal', 'Journal, Contra (between your cash and bank accounts), GST journal, GST challan or TDS challan. Left blank, Journal.', { width: 16, options: ['Journal', 'Contra', 'GST journal', 'GST challan', 'TDS challan'] }),
    ],
  },
  guess: (header) => {
    const kind = header.findIndex((h) => /^(voucher ?type|type|kind)$/i.test(h.trim()));
    return { ...(guessJournalColumns(header) as Mapping), ...(kind >= 0 && { kind }) };
  },
  parse(rows, mapping, ctx) {
    const { rows: clean } = withoutExamples(rows);
    const out: Parsed = { records: [], errors: [] };
    if (!ctx.accounts.length) {
      const lacks = !!ctx.modules && !ctx.modules.includes('books');
      out.errors.push({ line: 2, message: lacks ? `Journal entries need the Books feature, which ${ctx.planName ?? 'this plan'} does not include. Upgrade the plan to bring them.` : 'Journals need the Books feature, which this business does not have yet.', ...(lacks && { kind: 'plan' as const }) });
      if (lacks) out.blocked = { count: rows.length - 1, message: `Journal entries can’t be added: ${ctx.planName ?? 'this plan'} does not include books. The rest carries on; upgrade the plan to bring these.` };
      return out;
    }
    const names = ctx.accounts.map((a) => ({ key: a.key, name: a.name }));
    // The core reader knows a few date forms; hand it every form we know, as ISO.
    const dateAt = mapping.date;
    const normalised = dateAt === undefined ? clean : clean.map((r, i) => (i === 0 ? r : r.map((c, ci) => (ci === dateAt ? (toIsoDate(c) ?? c) : c))));
    for (const j of journalsFromCsv(normalised, mapping as Partial<Record<JournalField, number>>, names, ctx.currency)) {
      if (j.problems.length || !j.lines.length) out.errors.push({ line: j.line, message: `${j.reference ? `${j.reference}: ` : ''}${j.problems.join(' · ') || 'Nothing to import'}` });
      else out.records.push({ line: j.line, value: { kind: voucherKindOf(mapping.kind === undefined ? '' : (normalised[j.line - 1]?.[mapping.kind] ?? '')), reference: j.reference, date: j.date, ...(j.narration && { narration: j.narration }), lines: j.lines } satisfies JournalRecord });
    }
    return out;
  },
  async send(values, dryRun, env): Promise<SendResult> {
    const all = values as JournalRecord[];
    const asDrafts = env.options.save === 'draft';
    const waiting = (j: JournalRecord) => j.lines.some((l) => l.account.startsWith(PENDING));
    const results: Outcome[] = [];
    let todo = all.map((j, index) => ({ j, index }));
    if (all.some(waiting)) {
      // The accounts this file adds, as Smart knows them now: after the import has added them, they are checked like any other.
      const keys = await chartNow(env.companyId);
      todo = todo.map(({ j, index }) => ({ index, j: { ...j, lines: j.lines.map((l) => ({ ...l, account: l.account.startsWith(PENDING) ? (keys.get(l.account.slice(PENDING.length)) ?? l.account) : l.account })) } }));
      if (dryRun) {
        // A check before the import: an account the file adds is not in Smart yet to be checked against; the import adds it first.
        for (const t of todo.filter((x) => waiting(x.j))) results[t.index] = { index: t.index, status: 'created' };
        todo = todo.filter((x) => !waiting(x.j));
      }
    }
    const sent = await inChunks(
      todo.map((t) => t.j),
      async (chunk, key) => {
        const { data, error } = await api().POST('/companies/{companyId}/vouchers/import', {
          ...keyed(key),
          params: { path: { companyId: env.companyId } },
          body: {
            dryRun,
            asDrafts,
            vouchers: (chunk as JournalRecord[]).map((j) => ({
              kind: j.kind ?? 'journal',
              date: j.date,
              ...(j.reference && { reference: j.reference }),
              ...(j.narration && { narration: j.narration }),
              lines: j.lines.map((l) => ({ account: l.account, debit: money(l.debitMinor, env.ctx.currency), credit: money(l.creditMinor, env.ctx.currency), ...(l.narration && { narration: l.narration }) })),
            })),
          } as never,
        });
        if (error || !data) throw error ?? new Error('No answer from the server');
        return shape(data as never);
      },
      500,
      // A check writes nothing, so a few batches can be asked about at once, as for contacts and items; an import goes in order.
      dryRun ? 4 : 1,
    );
    for (const r of sent.results) {
      const at = todo[r.index]?.index;
      if (at !== undefined) results[at] = { ...r, index: at };
    }
    const out = tally(results);
    out.warnings = sent.warnings;
    return out;
  },
  planBlocks: () => ({ module: 'books', what: 'Journal entries' }),
  planNeeds: (records, ctx) => needs(ctx, 'books', 'Journal entries', records.length),
  preview: [
    { label: 'Date', value: (j: JournalRecord) => j.date },
    { label: 'Number', value: (j: JournalRecord) => j.reference },
    { label: 'Lines', value: (j: JournalRecord) => String(j.lines.length) },
    { label: 'Total', value: (j: JournalRecord) => inr(j.lines.reduce((n, l) => n + l.debitMinor, 0) / 100) },
    { label: 'Narration', value: (j: JournalRecord) => j.narration ?? '' },
  ] as Entity['preview'],
};

export { emptyResult };
