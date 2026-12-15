import { ApiError, notFound, upstream } from '../../../../http/errors';
import { openConnection, sealConnection } from '../../connection';
import { accessFor } from '../../plans';
import type { Connector, ConnectorContext, Dataset, EntityId, Extraction, Sheet } from '../types';
import { TENANT_DB, openLegacy, type Legacy } from './legacyDb';
import { gstinOf, taxPercent, accountName, accountsPreview, accountsSheet, documentsSheet, expensesPreview, expensesSheet, billsPreview, contactsPreview, contactsSheet, documentsPreview, invoicesPreview, itemsPreview, itemsSheet, openingsSheet, paymentsPreview, paymentsSheet, purchaseOrdersSheet, purchasesSheet, quotesSheet, salesReturnsSheet, salesSheet, type LegacyAccount, type LegacyExpense, type LegacyLedger, type LegacyVoucher, brandsSheet, branchesPreview, branchesSheet, costCentresPreview, costCentresSheet, journalsPreview, journalsSheet, ledgersPreview, ledgersSheet, namesPreview, ratesPreview, taxRatesSheet, transportersSheet, vehiclesPreview, vehiclesSheet, type LegacyPayment, type LegacyInvoice, type LegacyItem, type LegacyLine, type LegacyParty } from './shape';

const SOURCE = 'elixir-books';
/** The platform's control database: which business (a database of its own) belongs to which email. */
const ADMIN_DB = 'elixir_booksadmin';
/** A ceiling so one enormous business can't hold the server: far above what a Free business has. */
const MAX_INVOICES = 20_000;

type Row = Record<string, unknown>;
const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const num = (v: unknown) => (v === null || v === undefined || v === '' ? 0 : Number(v) || 0);

/** A database name that has already passed `TENANT_DB`, quoted for use as an identifier. */
const tenantTable = (db: string, table: string) => {
  if (!TENANT_DB.test(db)) throw notFound('Elixir Books account');
  return `\`${db}\`.\`${table}\``;
};

/** Every business the email can open: the one set up under it, and any it was added to as a user. */
async function findBusinesses(legacy: Legacy, email: string): Promise<{ db: string; product?: string; since?: string }[]> {
  const owned = await legacy.query<Row>(
    `SELECT as_schemaname AS db, as_product AS product, DATE_FORMAT(as_alloted_on, '%Y-%m-%d') AS since
       FROM \`${ADMIN_DB}\`.pp_available_schemas
      WHERE LOWER(TRIM(as_clientname)) = ? AND as_status = 'active'`,
    [email],
  );
  const added = await legacy.query<Row>(
    `SELECT DISTINCT t.dbname AS db
       FROM \`${ADMIN_DB}\`.euser u
       JOIN \`${ADMIN_DB}\`.tenantconfig t ON t.projectid = u.projectid
      WHERE u.enabled = 'T' AND (LOWER(TRIM(u.emailid)) = ? OR LOWER(TRIM(u.username)) = ?)`,
    [email, email],
  );
  const seen = new Map<string, { db: string; product?: string; since?: string }>();
  for (const r of [...owned, ...added]) {
    const db = str(r.db);
    if (TENANT_DB.test(db) && !seen.has(db)) seen.set(db, { db, product: str(r.product) || undefined, since: str(r.since) || undefined });
  }
  return [...seen.values()].sort((a, b) => a.db.localeCompare(b.db));
}

const businessLabel = (db: string) => {
  const number = /^elxr_2_0_c(\d{3})$/.exec(db)?.[1];
  return number ? `Business ${number}` : 'Elixir Books main business';
};

type PartyKind = 'customer' | 'supplier' | 'transporter';

async function readParties(legacy: Legacy, db: string, kind: PartyKind = 'customer'): Promise<LegacyParty[]> {
  // A customer is anyone listed as one, or billed on an invoice; a supplier, anyone listed as one, or on a purchase bill.
  const category = kind === 'customer' ? 'CUSTOMER' : kind === 'supplier' ? 'SUPPLIER' : 'TRANSPORTER';
  const billed = kind === 'customer' ? tenantTable(db, 'dsalbasic') : kind === 'supplier' ? tenantTable(db, 'pbillbasic') : undefined;
  const L = tenantTable(db, 'ledgercreation');
  const rows = await legacy.query<Row>(
    `SELECT l.ledgercreationid AS id, l.accountname AS name, l.gstno, l.panno, COALESCE(NULLIF(l.email, ''), l.emailid) AS email, l.mobileno AS phone,
            l.add1, l.add2, l.add3, l.pincode AS pin, c.cityname AS city, s.statesname AS state, l.creditamt, l.creditdays
       FROM ${L} l
       LEFT JOIN ${tenantTable(db, 'citydetail')} c ON c.citydetailid = l.cityname
       LEFT JOIN ${tenantTable(db, 'statedetail')} s ON s.statedetailid = l.statename
      WHERE (l.partycat = '${category}' AND COALESCE(l.is_cancelled, 'F') <> 'T' AND COALESCE(l.activeyn, 'YES') = 'YES')
         ${billed ? `OR l.ledgercreationid IN (SELECT partyid FROM ${billed} WHERE COALESCE(is_cancelled, 'F') <> 'T')` : ''}
      ORDER BY l.accountname`,
  );
  return rows.map((r) => ({
    id: str(r.id),
    name: str(r.name),
    gstin: str(r.gstno),
    pan: str(r.panno),
    email: str(r.email),
    phone: str(r.phone),
    line1: str(r.add1),
    line2: str(r.add2),
    line3: str(r.add3),
    city: str(r.city),
    state: str(r.state),
    pin: str(r.pin),
    creditLimit: num(r.creditamt),
    creditDays: num(r.creditdays),
  }));
}

async function readItems(legacy: Legacy, db: string): Promise<LegacyItem[]> {
  // What each item holds now: what came in, less what went out, from the stock ledger. A business without that ledger has none to carry.
  const onHand = new Map<string, number>();
  try {
    const stock = await legacy.query<Row>(
      `SELECT itemid AS id, SUM(CASE WHEN LOWER(plusorminus) = 'p' THEN qty ELSE -qty END) AS onhand
         FROM ${tenantTable(db, 'stockvalue')} WHERE COALESCE(is_cancelled, 'F') <> 'T' GROUP BY itemid`,
    );
    for (const r of stock) onHand.set(str(r.id), num(r.onhand));
  } catch (err) {
    if (!isUnexpectedLayout(err)) throw err;
  }
  const rows = await legacy.query<Row>(
    `SELECT i.itemmasterid AS id, i.itemid AS code, i.itemdesc AS name, i.gsgroup AS kind, i.sellingrate, i.purchaserate, i.stock AS tracked, i.minordlvl AS reorder, u.unitid AS unit
       FROM ${tenantTable(db, 'itemmaster')} i
       LEFT JOIN ${tenantTable(db, 'unitmast')} u ON u.unitmastid = i.priunit
      WHERE COALESCE(i.is_cancelled, 'F') <> 'T' AND COALESCE(i.activeyn, 'YES') = 'YES'
      ORDER BY i.itemdesc`,
  ).catch((err: unknown) => {
    // A business without the unit table: the unit comes from what the item was last sold in.
    if (!isUnexpectedLayout(err)) throw err;
    return legacy.query<Row>(`SELECT itemmasterid AS id, itemid AS code, itemdesc AS name, gsgroup AS kind, sellingrate, purchaserate, stock AS tracked, minordlvl AS reorder, '' AS unit FROM ${tenantTable(db, 'itemmaster')} WHERE COALESCE(is_cancelled, 'F') <> 'T' AND COALESCE(activeyn, 'YES') = 'YES' ORDER BY itemdesc`);
  });
  const list: LegacyItem[] = rows.map((r) => ({
    id: str(r.id), code: str(r.code), name: str(r.name), kind: str(r.kind), salePrice: num(r.sellingrate), purchasePrice: num(r.purchaserate),
    unit: str(r.unit), reorder: num(r.reorder), onHand: /^y/i.test(str(r.tracked)) ? Math.max(0, onHand.get(str(r.id)) ?? 0) : 0,
  }));
  return withDistinctNames(legacy, list);
}

/**
 * Elixir Books keeps many products under one description and tells them apart by their code. Smart holds one item
 * to a name, so an item whose name another shares is named "name - code" (and numbered if even that repeats), in the
 * list of items and on every document line, so each product comes over, with its own price and stock.
 */
const distinctNames = new WeakMap<Legacy, Map<string, string>>();
function withDistinctNames(legacy: Legacy, list: LegacyItem[]): LegacyItem[] {
  const key = (n: string | null | undefined) => (n ?? '').trim().toLowerCase();
  const count = new Map<string, number>();
  for (const i of list) count.set(key(i.name || i.code), (count.get(key(i.name || i.code)) ?? 0) + 1);
  const taken = new Set<string>();
  const byId = new Map<string, string>();
  for (const i of list) {
    const base = i.name || i.code || '';
    let name = base;
    if ((count.get(key(base)) ?? 0) > 1 && i.code && key(i.code) !== key(base)) name = `${base} - ${i.code}`.slice(0, 200);
    let n = 1, candidate = name;
    while (taken.has(key(candidate))) candidate = `${name.slice(0, 190)} (${++n})`;
    taken.add(key(candidate));
    if (candidate !== i.name) byId.set(i.id, candidate);
    i.name = candidate;
  }
  distinctNames.set(legacy, byId);
  return list;
}
/** A document's lines name the item the way the list of items now does, and its party the way the list of contacts does. */
function renamed<T extends { lines: LegacyLine[] }>(legacy: Legacy, read: T): T {
  const byId = distinctNames.get(legacy);
  if (byId?.size) for (const l of read.lines) if (l.itemId && byId.has(l.itemId)) l.item = byId.get(l.itemId);
  const parties = partyAliases.get(legacy);
  if (parties?.size) {
    const r = read as unknown as { invoices?: LegacyInvoice[]; bills?: LegacyInvoice[]; docs?: LegacyInvoice[] };
    for (const d of [...(r.invoices ?? []), ...(r.bills ?? []), ...(r.docs ?? [])]) {
      const to = parties.get((d.party ?? '').trim().toLowerCase());
      if (to) d.party = to;
    }
  }
  return read;
}

/**
 * Smart keeps one contact to a GSTIN. Elixir Books often holds the same business twice under two names; the first one
 * stays, the later ones are left out of the lists, and their documents are made out to the one that stays, so none is lost.
 */
const partyAliases = new WeakMap<Legacy, Map<string, string>>();
function mergeSameGstin(legacy: Legacy, lists: LegacyParty[][]): number {
  const survivor = new Map<string, string>();
  const alias = new Map<string, string>();
  let merged = 0;
  for (const list of lists) {
    for (let k = 0; k < list.length; k++) {
      const p = list[k];
      const g = gstinOf(p.gstin);
      if (!g) continue;
      const kept = survivor.get(g);
      if (!kept) {
        survivor.set(g, p.name);
        continue;
      }
      if (kept.trim().toLowerCase() === p.name.trim().toLowerCase()) continue;
      alias.set(p.name.trim().toLowerCase(), kept);
      list.splice(k--, 1);
      merged++;
    }
  }
  partyAliases.set(legacy, alias);
  return merged;
}

async function readInvoices(legacy: Legacy, db: string): Promise<{ invoices: LegacyInvoice[]; lines: LegacyLine[]; cancelled: number; beyondCeiling: number }> {
  const B = tenantTable(db, 'dsalbasic');
  const headers = await legacy.query<Row>(
    `SELECT b.dsalbasicid AS id, b.docid AS number, DATE_FORMAT(b.docdate, '%Y-%m-%d') AS date, COALESCE(NULLIF(l.accountname, ''), b.partyname) AS party,
            COALESCE(NULLIF(b.gstno, ''), l.gstno) AS gstin, b.refno AS reference, b.typeofpay AS paymentType, l.creditdays, b.net,
            CASE WHEN b.revchargeyn = 'YES' AND b.net - b.gross < 1 THEN 'YES' ELSE 'NO' END AS rc
       FROM ${B} b
       LEFT JOIN ${tenantTable(db, 'ledgercreation')} l ON l.ledgercreationid = b.partyid
      WHERE COALESCE(b.is_cancelled, 'F') <> 'T'
      ORDER BY b.docdate, b.docid
      LIMIT ${MAX_INVOICES + 1}`,
  );
  const beyondCeiling = Math.max(0, headers.length - MAX_INVOICES);
  const kept = headers.slice(0, MAX_INVOICES);
  const cancelledRow = await legacy.query<Row>(`SELECT COUNT(*) AS n FROM ${B} WHERE is_cancelled = 'T'`);
  const invoices: LegacyInvoice[] = kept.map((r) => ({
    id: str(r.id),
    number: str(r.number),
    date: str(r.date),
    party: str(r.party),
    gstin: str(r.gstin),
    reference: str(r.reference),
    paymentType: str(r.paymentType),
    creditDays: num(r.creditdays),
    net: num(r.net),
    reverseCharge: /^y/i.test(str(r.rc)),
  }));
  if (!invoices.length) return { invoices, lines: [], cancelled: num(cancelledRow[0]?.n), beyondCeiling };
  const lineRows = await legacy.query<Row>(
    `SELECT d.dsalbasicid AS invoiceId, d.dsaldetailrow AS lineNo, d.itemid AS itemId, i.itemdesc AS item, d.serdesc AS description, d.qty, d.unit, d.rate,
            d.discamount, d.discper, d.hsnper AS taxText, d.igstper, d.cgstper, d.sgstper, h.hsncode AS hsn
       FROM ${tenantTable(db, 'dsaldetail')} d
       LEFT JOIN ${tenantTable(db, 'itemmaster')} i ON i.itemmasterid = d.itemid
       LEFT JOIN ${tenantTable(db, 'hsncodes')} h ON h.hsncodesid = d.hsncode
      WHERE d.dsalbasicid IN (SELECT dsalbasicid FROM ${B} WHERE COALESCE(is_cancelled, 'F') <> 'T')
      ORDER BY d.dsalbasicid, d.dsaldetailrow`,
  );
  const keep = new Set(invoices.map((i) => i.id));
  const lines: LegacyLine[] = lineRows
    .filter((r) => keep.has(str(r.invoiceId)))
    .map((r) => ({
      invoiceId: str(r.invoiceId),
      row: num(r.lineNo),
      itemId: str(r.itemId),
      // A line may name a thing the item list no longer has: its own description then stands in.
      item: str(r.item) || str(r.description),
      description: str(r.description),
      qty: num(r.qty),
      unit: str(r.unit),
      rate: num(r.rate),
      discountAmount: num(r.discamount),
      discountPercent: num(r.discper),
      taxText: str(r.taxText),
      igst: num(r.igstper),
      cgst: num(r.cgstper),
      sgst: num(r.sgstper),
      hsn: str(r.hsn),
    }));
  return { invoices, lines, cancelled: num(cancelledRow[0]?.n), beyondCeiling };
}

/** Purchase bills and their lines, in the same shape as sales invoices so one layout reads both. */
async function readPurchaseBills(legacy: Legacy, db: string): Promise<{ bills: LegacyInvoice[]; lines: LegacyLine[]; cancelled: number }> {
  const B = tenantTable(db, 'pbillbasic');
  const headers = await legacy.query<Row>(
    `SELECT b.pbillbasicid AS id, b.docid AS number, DATE_FORMAT(b.docdate, '%Y-%m-%d') AS date, COALESCE(NULLIF(l.accountname, ''), '') AS party,
            COALESCE(NULLIF(b.gstno, ''), l.gstno) AS gstin, b.refno AS reference, b.net
       FROM ${B} b
       LEFT JOIN ${tenantTable(db, 'ledgercreation')} l ON l.ledgercreationid = b.partyid
      WHERE COALESCE(b.is_cancelled, 'F') <> 'T'
      ORDER BY b.docdate, b.docid
      LIMIT ${MAX_INVOICES}`,
  );
  const cancelledRow = await legacy.query<Row>(`SELECT COUNT(*) AS n FROM ${B} WHERE is_cancelled = 'T'`);
  const bills: LegacyInvoice[] = headers.map((r) => ({ id: str(r.id), number: str(r.number), date: str(r.date), party: str(r.party), gstin: str(r.gstin), reference: str(r.reference), net: num(r.net) }));
  // The business's everyday purchase bills are kept in another table ("direct purchase"): read together with these.
  const direct = await readDocuments(legacy, db, DIRECT_PURCHASES);
  const directCancelled = await legacy.query<Row>(`SELECT COUNT(*) AS n FROM ${tenantTable(db, 'dpbasic')} WHERE is_cancelled = 'T'`).catch(() => [{ n: 0 }] as Row[]);
  const cancelledTotal = num(cancelledRow[0]?.n) + num(directCancelled[0]?.n);
  if (!bills.length) return { bills: direct.docs, lines: direct.lines, cancelled: cancelledTotal };
  const lineRows = await legacy.query<Row>(
    `SELECT d.pbillbasicid AS invoiceId, d.pbilldetailrow AS lineNo, d.itemid AS itemId, i.itemdesc AS item, d.description, d.qty, '' AS unit, d.rate,
            d.discamount, d.discper, d.igstper, d.cgstper, d.sgstper, h.hsncode AS hsn
       FROM ${tenantTable(db, 'pbilldetail')} d
       LEFT JOIN ${tenantTable(db, 'itemmaster')} i ON i.itemmasterid = d.itemid
       LEFT JOIN ${tenantTable(db, 'hsncodes')} h ON h.hsncodesid = d.hsncode
      WHERE d.pbillbasicid IN (SELECT pbillbasicid FROM ${B} WHERE COALESCE(is_cancelled, 'F') <> 'T')
      ORDER BY d.pbillbasicid, d.pbilldetailrow`,
  );
  const keep = new Set(bills.map((b) => b.id));
  const lines: LegacyLine[] = lineRows
    .filter((r) => keep.has(str(r.invoiceId)))
    .map((r) => ({
      invoiceId: str(r.invoiceId),
      row: num(r.lineNo),
      itemId: str(r.itemId),
      item: str(r.item) || str(r.description),
      description: str(r.description),
      qty: num(r.qty),
      unit: str(r.unit),
      rate: num(r.rate),
      discountAmount: num(r.discamount),
      discountPercent: num(r.discper),
      igst: num(r.igstper),
      cgst: num(r.cgstper),
      sgst: num(r.sgstper),
      hsn: str(r.hsn),
    }));
  const all = [...bills, ...direct.docs].sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
  return { bills: all, lines: [...lines, ...direct.lines], cancelled: cancelledTotal };
}

type DocSpec = {
  basic: string;
  id: string;
  detail: string;
  fk: string;
  rowCol: string;
  party: string;
  net: string;
  qty: string;
  rate: string;
  /** SQL for the line's discount amount and percent, tax text and the three tax rates, in this table's own columns. */
  extra: string;
  /** SQL giving the line's unit, HSN and description columns. */
  unit: string;
  hsn: (db: string) => string;
  description: string;
  /** SQL for the header's reference text (a return's reason), if any. */
  reference?: string;
  /** SQL for the number and date of the invoice a return is against, if the document has them. */
  original?: { number: string; date: string };
  /** SQL for the Y/N a document is under reverse charge, if it keeps one. */
  reverseCharge?: string;
  /** SQL that keeps only some of the table's documents (one kind of note, say), in the table's own column names. */
  filter?: string;
  /** SQL for the line quantity and rate when they are not plain columns. */
  qtyExpr?: string;
  rateExpr?: string;
  partyName?: string;
};

/** Quotations, sales returns and purchase orders: documents with lines, read in the one shape every document uses. */
async function readDocuments(legacy: Legacy, db: string, spec: DocSpec): Promise<{ docs: LegacyInvoice[]; lines: LegacyLine[] }> {
  const B = tenantTable(db, spec.basic);
  const headers = await legacy.query<Row>(
    `SELECT b.${spec.id} AS id, b.docid AS number, DATE_FORMAT(b.docdate, '%Y-%m-%d') AS date, ${spec.partyName ?? `COALESCE(NULLIF(l.accountname, ''), '')`} AS party,
            COALESCE(NULLIF(l.gstno, ''), '') AS gstin, ${spec.reference ?? `''`} AS reference, b.${spec.net} AS net,
            ${spec.original ? `${spec.original.number} AS originalNumber, DATE_FORMAT(${spec.original.date}, '%Y-%m-%d') AS originalDate` : `'' AS originalNumber, '' AS originalDate`}, ${spec.reverseCharge ?? `''`} AS rc
       FROM ${B} b
       LEFT JOIN ${tenantTable(db, 'ledgercreation')} l ON l.ledgercreationid = b.${spec.party}
      WHERE COALESCE(b.is_cancelled, 'F') <> 'T'${spec.filter ? ` AND ${spec.filter}` : ''}
      ORDER BY b.docdate, b.docid
      LIMIT ${MAX_INVOICES}`,
  );
  const docs: LegacyInvoice[] = headers.map((r) => ({ id: str(r.id), number: str(r.number), date: str(r.date), party: str(r.party), gstin: str(r.gstin), reference: str(r.reference), net: num(r.net), originalNumber: str(r.originalNumber), originalDate: str(r.originalDate), reverseCharge: /^y/i.test(str(r.rc)) }));
  if (!docs.length) return { docs, lines: [] };
  const lineRows = await legacy.query<Row>(
    `SELECT d.${spec.fk} AS invoiceId, d.${spec.rowCol} AS lineNo, d.itemid AS itemId, i.itemdesc AS item, ${spec.description} AS description, ${spec.qtyExpr ?? `d.${spec.qty}`} AS qty, ${spec.unit} AS unit, ${spec.rateExpr ?? `d.${spec.rate}`} AS rate,
            ${spec.extra}, ${spec.hsn(db)} AS hsn
       FROM ${tenantTable(db, spec.detail)} d
       LEFT JOIN ${tenantTable(db, 'itemmaster')} i ON i.itemmasterid = d.itemid
      WHERE d.${spec.fk} IN (SELECT ${spec.id} FROM ${B} WHERE COALESCE(is_cancelled, 'F') <> 'T'${spec.filter ? ` AND ${spec.filter}` : ''})
      ORDER BY d.${spec.fk}, d.${spec.rowCol}`,
  );
  const keep = new Set(docs.map((d) => d.id));
  const lines: LegacyLine[] = lineRows
    .filter((r) => keep.has(str(r.invoiceId)))
    .map((r) => ({
      invoiceId: str(r.invoiceId),
      row: num(r.lineNo),
      itemId: str(r.itemId),
      item: str(r.item) || str(r.description),
      description: str(r.description),
      qty: num(r.qty),
      unit: str(r.unit),
      rate: num(r.rate),
      discountAmount: num(r.discamount),
      discountPercent: num(r.discper),
      taxText: str(r.taxText),
      igst: num(r.igstper),
      cgst: num(r.cgstper),
      sgst: num(r.sgstper),
      hsn: str(r.hsn),
    }));
  return { docs, lines };
}

/** "Direct purchase": the purchase bills a business enters day to day, with the supplier's own bill number in `refno`. */
const DIRECT_PURCHASES: DocSpec = {
  basic: 'dpbasic', id: 'dpbasicid', detail: 'dpdetail', fk: 'dpbasicid', rowCol: 'dpdetailrow', party: 'partyid', net: 'net', qty: 'qty', rate: 'rate',
  extra: 'd.discamount, d.discper, d.hsnper AS taxText, d.igstper, d.cgstper, d.sgstper', unit: 'd.unit', hsn: () => 'd.hsncode', description: 'd.serdesc',
  reference: 'b.refno',
  reverseCharge: "CASE WHEN b.revchargeyn = 'YES' AND b.net - b.gross < 1 THEN 'YES' ELSE 'NO' END",
  partyName: `COALESCE(NULLIF(l.accountname, ''), NULLIF(b.suppliername, ''), '')`,
};
/** The columns every sales-side detail table shares for tax and discount; each spec names its own where they differ. */
const TAX_COLS = 'd.hsnper AS taxText, d.igstper, d.cgstper, d.sgstper';
const RC_NET = "CASE WHEN b.revchargeyn = 'YES' AND b.net - b.gross < 1 THEN 'YES' ELSE 'NO' END";
const SALES_ORDERS: DocSpec = { basic: 'salordbaisc', id: 'salordbaiscid', detail: 'salorddetail', fk: 'salordbaiscid', rowCol: 'salorddetailrow', party: 'partyid', net: 'net', qty: 'soqty', rate: 'rate', extra: `d.discamount, 0 AS discper, ${TAX_COLS}`, unit: 'd.unit', hsn: () => 'd.hsncode', description: 'd.serdesc', partyName: `COALESCE(NULLIF(l.accountname, ''), NULLIF(b.partyname, ''), '')` };
const PROFORMAS: DocSpec = { basic: 'salproinvbasic', id: 'salproinvbasicid', detail: 'salproinvdet', fk: 'salproinvbasicid', rowCol: 'salproinvdetrow', party: 'partyid', net: 'gross', qty: 'qty', rate: 'rate', extra: `d.discamount, d.discper, ${TAX_COLS}`, unit: 'd.unit', hsn: () => 'd.hsncode', description: `''` };
const DELIVERIES: DocSpec = { basic: 'rdelbasic', id: 'rdelbasicid', detail: 'rdeldetail', fk: 'rdelbasicid', rowCol: 'rdeldetailrow', party: 'partyid', net: 'gross', qty: 'qty', rate: 'rate', extra: `0 AS discamount, 0 AS discper, ${TAX_COLS}`, unit: 'd.unit', hsn: () => 'd.hsncode', description: `''`, partyName: `COALESCE(NULLIF(l.accountname, ''), NULLIF(b.partyname, ''), '')` };
const GOODS_RECEIPTS: DocSpec = { basic: 'grnbasic', id: 'grnbasicid', detail: 'grndetail', fk: 'grnbasicid', rowCol: 'grndetailrow', party: 'partyid', net: 'gross', qty: 'accqty', rate: 'rate', qtyExpr: 'CASE WHEN d.accqty > 0 THEN d.accqty ELSE d.recqty END', extra: `0 AS discamount, 0 AS discper, '' AS taxText, 0 AS igstper, 0 AS cgstper, 0 AS sgstper`, unit: 'd.unit', hsn: () => `''`, description: `''` };
const PURCHASE_RETURNS: DocSpec = { basic: 'pretbasic', id: 'pretbasicid', detail: 'pretdetail', fk: 'pretbasicid', rowCol: 'pretdetailrow', party: 'partyid', net: 'net', qty: 'qty', rate: 'rate', extra: `d.discamount, d.discper, ${TAX_COLS}`, unit: 'd.unit', hsn: () => 'd.hsncode', description: `''`, original: { number: 'b.refno', date: 'LEAST(COALESCE(b.refdt, b.docdate), b.docdate)' }, reverseCharge: RC_NET };
/** Customer and supplier debit and credit notes: a note that changes only the value (no quantity) is one line of one at its taxable value. */
const NOTE_QTY = 'CASE WHEN d.qty = 0 THEN 1 ELSE d.qty END';
const noteSpec = (basic: string, detail: string, kind: 'dn' | 'cn', supplier: boolean): DocSpec => ({
  basic, id: `${basic}id`, detail, fk: `${basic}id`, rowCol: `${detail}row`, party: 'partyid', net: 'net', qty: 'qty', rate: 'rate',
  qtyExpr: NOTE_QTY, rateExpr: 'CASE WHEN d.qty = 0 THEN d.gstassvalue ELSE d.rate END',
  extra: `d.discamt AS discamount, d.discper, ${TAX_COLS}`, unit: 'd.unit', hsn: () => 'd.hsncode', description: `''`, reference: 'b.reasondesc',
  original: { number: 'b.refno', date: 'LEAST(COALESCE(b.refdt, b.docdate), b.docdate)' }, reverseCharge: RC_NET,
  filter: kind === 'dn' ? `dnctrl = 'T'` : `cnctrl = 'T'`,
  ...(supplier && { partyName: `COALESCE(NULLIF(l.accountname, ''), NULLIF(b.partyname, ''), '')` }),
});
const CUSTOMER_DEBIT_NOTES = noteSpec('sdcnbasic', 'sdcndetail', 'dn', false);
const CUSTOMER_CREDIT_NOTES = noteSpec('sdcnbasic', 'sdcndetail', 'cn', false);
const SUPPLIER_DEBIT_NOTES = noteSpec('pdcnbasic', 'pdcndetail', 'dn', true);
const SUPPLIER_CREDIT_NOTES = noteSpec('pdcnbasic', 'pdcndetail', 'cn', true);

/** A table some businesses lack is simply empty for them. */
const readOptional = (legacy: Legacy, db: string, spec: DocSpec) =>
  readDocuments(legacy, db, spec).catch((err: unknown) => {
    if (isUnexpectedLayout(err)) return { docs: [] as LegacyInvoice[], lines: [] as LegacyLine[] };
    throw err;
  });

const QUOTES: DocSpec = {
  basic: 'quotbasic', id: 'quotbasicid', detail: 'quotdetail', fk: 'quotbasicid', rowCol: 'quotdetailrow', party: 'custname', net: 'netamt', qty: 'qty', rate: 'rate',
  extra: 'd.discamount, d.discper, d.hsnper AS taxText, d.igstper, d.cgstper, d.sgstper', unit: 'd.unit', hsn: (db) => `COALESCE((SELECT h.hsncode FROM ${tenantTable(db, 'hsncodes')} h WHERE h.hsncodesid = d.hsncode), '')`, description: `''`,
};
const RETURNS: DocSpec = {
  basic: 'saleretbasic', id: 'saleretbasicid', detail: 'saleretdetail', fk: 'saleretbasicid', rowCol: 'saleretdetailrow', party: 'partyid', net: 'net', qty: 'qty', rate: 'rate',
  extra: 'd.discamount, d.discper, d.hsnper AS taxText, d.igstper, d.cgstper, d.sgstper', unit: 'd.unit', hsn: () => 'd.hsncode', description: `''`, reference: 'b.reasondesc',
  // The invoice the return is against, as typed on it.
  original: { number: 'b.refno', date: 'LEAST(COALESCE(b.refdt, b.invoicedt, b.docdate), b.docdate)' },
  // Marked reverse charge AND the total carries no tax: some documents carry the mark yet charge the tax on the total.
  reverseCharge: "CASE WHEN b.revchargeyn = 'YES' AND b.net - b.gross < 1 THEN 'YES' ELSE 'NO' END",
};
const ORDERS: DocSpec = {
  basic: 'purordbasic', id: 'purordbasicid', detail: 'purorddetails', fk: 'purordbasicid', rowCol: 'purorddetailsrow', party: 'partyid', net: 'net', qty: 'poqty', rate: 'porate',
  extra: `d.discamt AS discamount, d.discper, '' AS taxText, d.igstper, d.cgstper, d.sgstper`, unit: 'd.unit', hsn: () => 'd.hsnsaccode', description: 'd.servicedesc',
  partyName: `COALESCE(NULLIF(l.accountname, ''), NULLIF(b.suppliername, ''), '')`,
};

/**
 * The business's receipt and payment vouchers. A line to a customer is money received, a line to a supplier money paid;
 * a payment to a cost ledger (rent, salaries, fuel) is an expense. Anything else (a loan, a tax, a transfer) is not
 * something Smart takes as a payment or an expense, and is left out. The invoices and bills each settled are listed
 * with it, so that the amounts still owing can be worked out.
 */
type Vouchers = { receipts: LegacyPayment[]; payments: LegacyPayment[]; expenses: LegacyExpense[]; accountIds: Set<string> };
async function readVouchers(legacy: Legacy, db: string): Promise<Vouchers> {
  const out: Vouchers = { receipts: [], payments: [], expenses: [], accountIds: new Set() };
  try {
    const rows = await legacy.query<Row>(
      `SELECT r.rebasicid AS id, r.t1vchno AS number, DATE_FORMAT(r.t1vchdt, '%Y-%m-%d') AS date, r.transid AS kind, r.typename AS method, r.cbacc AS accountId,
              r.t1narr AS narration, d.redetailrow AS lineNo, d.cramount AS amount, l.accountname AS ledger, l.gstno AS gstin, l.partycat AS cat, l.maingroup AS grp
         FROM ${tenantTable(db, 'rebasic')} r
         JOIN ${tenantTable(db, 'redetail')} d ON d.rebasicid = r.rebasicid
         LEFT JOIN ${tenantTable(db, 'ledgercreation')} l ON l.masterid = d.mid
        WHERE COALESCE(r.is_cancelled, 'F') <> 'T'
        ORDER BY r.t1vchdt, r.t1vchno, d.redetailrow`,
    );
    // What each voucher settled: the invoice or bill number, and how much of it.
    const settled = new Map<string, string[]>();
    try {
      const adj = await legacy.query<Row>(`SELECT docid AS voucher, maindocid AS doc, ABS(adjamount) AS amount FROM ${tenantTable(db, 'rpdetailsnew')} WHERE COALESCE(is_cancelled, 'F') <> 'T' AND maindocid IS NOT NULL AND maindocid <> ''`);
      for (const a of adj) {
        const k = str(a.voucher);
        settled.set(k, [...(settled.get(k) ?? []), `${str(a.doc)}:${num(a.amount).toFixed(2)}`]);
      }
    } catch (err) {
      if (!isUnexpectedLayout(err)) throw err;
    }
    for (const r of rows) {
      const kind = str(r.kind);
      const cat = str(r.cat).toUpperCase();
      const amount = num(r.amount);
      if (amount <= 0) continue;
      const base = { id: `${str(r.id)}-${str(r.lineNo)}`, number: str(r.number), date: str(r.date), amount, method: str(r.method), remarks: str(r.narration), account: str(r.accountId) };
      if (kind === 'receipt_entry' && cat === 'CUSTOMER') out.receipts.push({ ...base, party: str(r.ledger), gstin: str(r.gstin), against: (settled.get(str(r.number)) ?? []).join('; ') });
      else if (kind === 'payment_entry' && cat === 'SUPPLIER') out.payments.push({ ...base, party: str(r.ledger), gstin: str(r.gstin), against: (settled.get(str(r.number)) ?? []).join('; ') });
      else if (kind === 'payment_entry' && !cat && str(r.grp).toUpperCase() === 'EXPENSES' && str(r.ledger)) out.expenses.push({ ...base, category: str(r.ledger) });
      else continue;
      if (base.account) out.accountIds.add(base.account);
    }
  } catch (err) {
    if (!isUnexpectedLayout(err)) throw err;
  }
  return out;
}

/** The bank accounts the business keeps, and the cash boxes and bank ledgers its vouchers went through that have no bank record. */
async function readAccounts(legacy: Legacy, db: string, usedIds: string[] = []): Promise<LegacyAccount[]> {
  let accounts: LegacyAccount[] = [];
  try {
    const rows = await legacy.query<Row>(
      `SELECT bankaccdetailsid AS id, masterid AS masterId, bankname AS bank, bankbranch AS branch, acno AS number, ifsccode AS ifsc, typename AS kind
         FROM ${tenantTable(db, 'bankaccdetails')} WHERE COALESCE(is_cancelled, 'F') <> 'T'`,
    );
    accounts = rows.map((r) => ({ id: str(r.id), masterId: str(r.masterId), bank: str(r.bank), branch: str(r.branch), number: str(r.number), ifsc: str(r.ifsc), kind: str(r.kind) }));
  } catch (err) {
    if (!isUnexpectedLayout(err)) throw err;
  }
  // What each held when the books began: debit is money in hand, credit an overdraft.
  const opening = new Map<string, number>();
  try {
    const ops = await legacy.query<Row>(`SELECT masterid AS id, SUM(CASE WHEN bdbcr = 'Dr' THEN opbalbc ELSE -opbalbc END) AS ob FROM ${tenantTable(db, 'branchaccop')} WHERE COALESCE(is_cancelled, 'F') <> 'T' GROUP BY masterid`);
    for (const o of ops) opening.set(str(o.id), num(o.ob));
  } catch (err) {
    if (!isUnexpectedLayout(err)) throw err;
  }
  for (const a of accounts) if (a.masterId) a.opening = opening.get(a.masterId);
  const known = new Set(accounts.map((a) => a.masterId));
  const missing = usedIds.filter((id) => !known.has(id));
  if (missing.length) {
    try {
      const rows = await legacy.query<Row>(`SELECT masterid AS masterId, accountname AS name, bankname AS bank FROM ${tenantTable(db, 'ledgercreation')} WHERE masterid IN (${missing.map(() => '?').join(',')})`, missing);
      for (const r of rows) {
        const name = str(r.name);
        if (!name) continue;
        // A ledger called Cash, Petty Cash and so on is a cash box; one with a bank name is a bank account whose details are not on file.
        const cash = /cash/i.test(name) && !str(r.bank);
        accounts.push({ id: `ledger-${str(r.masterId)}`, masterId: str(r.masterId), opening: opening.get(str(r.masterId)), name, cash, bank: cash ? '' : str(r.bank) || name, kind: cash ? 'CASH' : '' });
      }
    } catch (err) {
      if (!isUnexpectedLayout(err)) throw err;
    }
  }
  return accounts;
}

/** The platform's tables are a fixed set; a database that lacks one, or one of its columns, is not a business we can read. */
const isUnexpectedLayout = (err: unknown) => ['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'].includes((err as { code?: string })?.code ?? '');

/* ---- Everything else Smart keeps that the old books hold too ---- */

type Named = { id: string; name: string };

/** A table some businesses lack is simply empty for them. */
async function optional<T>(read: () => Promise<T[]>): Promise<T[]> {
  try {
    return await read();
  } catch (err) {
    if (isUnexpectedLayout(err)) return [];
    throw err;
  }
}

/** The brands the business's items are made by. */
const readBrands = (legacy: Legacy, db: string) =>
  optional<Named>(async () => {
    const rows = await legacy.query<Row>(`SELECT brandmasterid AS id, brandname AS name FROM ${tenantTable(db, 'brandmaster')} WHERE COALESCE(is_cancelled, 'F') <> 'T' ORDER BY brandname`);
    return rows.map((r) => ({ id: str(r.id), name: str(r.name) })).filter((b) => b.name);
  });

/**
 * Whatever a small master table holds, by the words its columns use: the old books name their columns in many ways, and a
 * table that does not have what a record needs (a name, say) gives nothing, rather than a record made of the wrong columns.
 */
async function readLoose(legacy: Legacy, db: string, table: string, want: Record<string, RegExp>, require: string[]): Promise<Record<string, string>[]> {
  return optional(async () => {
    const rows = await legacy.query<Row>(`SELECT * FROM ${tenantTable(db, table)} WHERE COALESCE(is_cancelled, 'F') <> 'T' LIMIT 5000`);
    if (!rows.length) return [];
    const columns = Object.keys(rows[0]);
    const pick = Object.fromEntries(Object.entries(want).map(([k, re]) => [k, columns.find((c) => re.test(c))]));
    if (require.some((k) => !pick[k])) return [];
    return rows
      .map((r) => Object.fromEntries(Object.entries(pick).map(([k, c]) => [k, c ? str(r[c]).trim() : ''])))
      .filter((r) => require.every((k) => r[k]));
  });
}

const readVehicles = (legacy: Legacy, db: string) => readLoose(legacy, db, 'vehiclemast', { registration: /^(vehicleno|vehno|vehiclenumber|regno|registration(no|number)?|vehicleregno)$/i, name: /^(vehiclename|vehicledesc|description|name|model)$/i }, ['registration']);
const readBranches = (legacy: Legacy, db: string) =>
  readLoose(legacy, db, 'branchmast', { name: /^(branchname|branchdesc|branchnames?|name|branch)$/i, code: /^(branchcode|shortname|branchshortname|code)$/i, line1: /^(address1|addressline1|address|branchaddress1)$/i, line2: /^(address2|addressline2|branchaddress2)$/i, city: /^(city|cityname|branchcity)$/i, state: /^(state|statename|branchstate)$/i, pin: /^(pincode|pin|zip|postalcode)$/i, gstin: /^(gstno|gstin|branchgstin)$/i, phone: /^(phone|phoneno|mobile|contactno)$/i }, ['name']);
const readCostCentres = (legacy: Legacy, db: string) => readLoose(legacy, db, 'ncostmaster', { name: /^(ncostname|costcentrename|costcentre|costname|name|description|ncostdesc)$/i, category: /^(costtype|category|type)$/i }, ['name']);

/** The tax rates the business's items and documents use, so the ones Smart lacks can be added first. */
function ratesUsed(items: LegacyLine[][]): number[] {
  const seen = new Set<number>();
  for (const lines of items) {
    for (const l of lines) {
      const rate = taxPercent(l);
      if (rate !== undefined && rate > 0 && rate <= 100) seen.add(Math.round(rate * 1000) / 1000);
    }
  }
  return [...seen].sort((a, b) => a - b);
}

const JOURNAL_TYPES = /^(OTHERS?|CORRECTIVE|JOURNAL)$/i;
const TRANSFER_TYPES = /^(BANK TO BANK TRANSFER|CASH TO CASH TRANSFER|CASH DEPOSIT|CASH WITHDRAWAL|CASH TO BANK TRANSFER|BANK TO CASH TRANSFER)$/i;

/**
 * The accounts that are not a customer, supplier, transporter, bank or cash box: expenses, incomes, assets, liabilities,
 * as the old books keep them, each with its group and what it held when the books began.
 */
async function readLedgers(legacy: Legacy, db: string, exclude: Set<string>): Promise<LegacyLedger[]> {
  return optional(async () => {
    const opening = new Map<string, number>();
    try {
      const ops = await legacy.query<Row>(`SELECT masterid AS id, SUM(CASE WHEN bdbcr = 'Dr' THEN opbalbc ELSE -opbalbc END) AS ob FROM ${tenantTable(db, 'branchaccop')} WHERE COALESCE(is_cancelled, 'F') <> 'T' GROUP BY masterid`);
      for (const o of ops) opening.set(str(o.id), num(o.ob));
    } catch (err) {
      if (!isUnexpectedLayout(err)) throw err;
    }
    const rows = await legacy.query<Row>(
      `SELECT masterid AS id, accountname AS name, maingroup, groupaccount, categoryname, partycat, cbtype
         FROM ${tenantTable(db, 'ledgercreation')}
        WHERE COALESCE(partycat, '') = '' AND COALESCE(cbtype, '') = '' AND accountname IS NOT NULL AND accountname <> ''`,
    );
    const seen = new Set<string>();
    const out: LegacyLedger[] = [];
    for (const r of rows) {
      const id = str(r.id);
      const key = str(r.name).trim().toLowerCase();
      if (!id || exclude.has(id) || seen.has(key)) continue;
      seen.add(key);
      out.push({ id, name: str(r.name).trim(), group: `${str(r.groupaccount)} ${str(r.categoryname)}`.trim(), main: str(r.maingroup), opening: opening.get(id) ?? 0 });
    }
    return out;
  });
}

/**
 * Journal vouchers, and the transfers between the business's own cash and bank accounts (contra), each with its lines.
 * The postings that invoices, bills, receipts and payments make by themselves are not entered by anyone and are not read.
 */
async function readVouchers2(legacy: Legacy, db: string): Promise<{ vouchers: LegacyVoucher[]; accountIds: Set<string>; cashBankIds: Set<string>; names: Map<string, string> }> {
  const out = { vouchers: [] as LegacyVoucher[], accountIds: new Set<string>(), cashBankIds: new Set<string>(), names: new Map<string, string>() };
  try {
    const heads = await legacy.query<Row>(
      `SELECT trans1id AS id, COALESCE(NULLIF(voucherno, ''), docid) AS number, DATE_FORMAT(t1vchdt, '%Y-%m-%d') AS date, typename AS type, t1narr AS narration
         FROM ${tenantTable(db, 'trans1')}
        WHERE COALESCE(is_cancelled, 'F') <> 'T' AND docid IS NOT NULL AND t1vchdt IS NOT NULL
        ORDER BY t1vchdt, docid`,
    );
    const wanted = heads.filter((h) => JOURNAL_TYPES.test(str(h.type).trim()) || TRANSFER_TYPES.test(str(h.type).trim()));
    if (!wanted.length) return out;
    const lines = await legacy.query<Row>(
      `SELECT t2.trans1id AS voucher, t2.masterid AS account, t2.dbamount AS dr, t2.cramount AS cr, t2.t2narr AS narration, l.cbtype AS cb
         FROM ${tenantTable(db, 'trans2')} t2
         LEFT JOIN ${tenantTable(db, 'ledgercreation')} l ON l.masterid = t2.masterid
        WHERE t2.trans1id IN (SELECT trans1id FROM ${tenantTable(db, 'trans1')} WHERE COALESCE(is_cancelled, 'F') <> 'T' AND typename IN ('OTHERS','Others','CORRECTIVE','BANK TO BANK TRANSFER','CASH TO CASH TRANSFER','CASH DEPOSIT','CASH WITHDRAWAL','CASH TO BANK TRANSFER','BANK TO CASH TRANSFER'))
        ORDER BY t2.trans1id, t2.trans2row`,
    );
    const byVoucher = new Map<string, LegacyVoucher['lines']>();
    for (const l of lines) {
      const id = str(l.voucher);
      const dr = num(l.dr);
      const cr = num(l.cr);
      if (!dr && !cr) continue;
      byVoucher.set(id, [...(byVoucher.get(id) ?? []), { account: str(l.account), debit: dr, credit: cr, narration: str(l.narration) }]);
      out.accountIds.add(str(l.account));
      if (str(l.cb)) out.cashBankIds.add(str(l.account));
    }
    // What each account is called, for the lines that name one.
    const ids = [...out.accountIds];
    for (let at = 0; at < ids.length; at += 500) {
      const chunk = ids.slice(at, at + 500);
      const names = await legacy.query<Row>(`SELECT masterid AS id, accountname AS name FROM ${tenantTable(db, 'ledgercreation')} WHERE masterid IN (${chunk.map(() => '?').join(',')})`, chunk);
      for (const n of names) if (str(n.name).trim()) out.names.set(str(n.id), str(n.name).trim());
    }
    for (const h of wanted) {
      const own = byVoucher.get(str(h.id));
      if (own && own.length >= 2) out.vouchers.push({ id: str(h.id), number: str(h.number), date: str(h.date), contra: TRANSFER_TYPES.test(str(h.type).trim()), narration: str(h.narration), lines: own });
    }
  } catch (err) {
    if (!isUnexpectedLayout(err)) throw err;
  }
  return out;
}

export const elixirBooks: Connector = {
  id: SOURCE,

  async connect({ email }, ctx: ConnectorContext) {
    const legacy = await openLegacy(ctx.deps.config.LEGACY_BOOKS_DATABASE_URL, ctx.log);
    try {
      const found = await findBusinesses(legacy, email);
      // TODO(auth): the password is not checked yet. Until it is, this proves only that the email is known.
      if (!found.length) throw new ApiError(404, 'NOT_FOUND', 'We couldn’t find an Elixir Books account for that email. Check it is the email you sign in to Elixir Books with.');
      const now = ctx.deps.now();
      return {
        accounts: found.map((b) => ({
          id: sealConnection(ctx.deps.config.JWT_SECRET, { source: SOURCE, ref: b.db, email, scope: ctx.scope, now }),
          name: businessLabel(b.db),
          detail: b.since ? `Set up ${b.since}` : undefined,
        })),
      };
    } finally {
      await legacy.close();
    }
  },

  async extract({ connection, plan }, ctx: ConnectorContext): Promise<Extraction> {
    const { ref: db } = openConnection(ctx.deps.config.JWT_SECRET, connection, { source: SOURCE, scope: ctx.scope, now: ctx.deps.now() });
    const legacy = await openLegacy(ctx.deps.config.LEGACY_BOOKS_DATABASE_URL, ctx.log);
    try {
      // Everything the business holds is read and listed. What its plan lacks is marked, not left out, so the person sees it all.
      const datasets: Dataset[] = [];
      const skipped: Extraction['skipped'] = [];
      const sales = accessFor(plan);
      const buying = accessFor(plan, 'purchases');
      // A kind the person cannot bring is still counted and listed, but it has no way to be saved, so it cannot be picked.
      const ready = (access: Dataset['access'], targets: Dataset['targets']) => (access.state === 'available' ? targets : []);

      const parties = await readParties(legacy, db, 'customer');
      const suppliers = await readParties(legacy, db, 'supplier');
      const items = await readItems(legacy, db);
      const merged = mergeSameGstin(legacy, [parties, suppliers]);
      if (merged) skipped.push({ label: 'Contacts sharing a GSTIN', count: merged, reason: 'Smart keeps one contact to a GSTIN, so each is merged into the first contact with that GSTIN, and its documents are made out to that one.' });
      const invoices = renamed(legacy, await readInvoices(legacy, db));
      const bills = renamed(legacy, await readPurchaseBills(legacy, db));

      datasets.push({
        id: 'customers',
        title: 'Customers',
        blurb: 'Names, GSTIN, contact details, addresses and credit terms.',
        count: parties.length,
        preview: contactsPreview(parties),
        access: sales,
        targets: ready(sales, [{ entity: 'contacts', label: 'Customers', sheet: contactsSheet(parties) }]),
      });
      const itemsSheetRows = itemsSheet(items, invoices.lines);
      datasets.push({
        id: 'items',
        title: 'Items & services',
        blurb: 'Products and services with prices, GST and HSN, as they were last sold.',
        count: items.length,
        preview: itemsPreview(itemsSheetRows),
        access: sales,
        targets: ready(sales, [{ entity: 'items', label: 'Items & services', sheet: itemsSheetRows }]),
      });
      datasets.push({
        id: 'invoices',
        title: 'Sales invoices',
        blurb: 'Every invoice you raised, with its lines, under its original number and date.',
        count: invoices.invoices.length,
        preview: invoicesPreview(invoices.invoices),
        access: sales,
        targets: ready(sales, [
          {
            entity: 'sales',
            label: 'As normal invoices',
            hint: 'Saved as invoices with their original numbers, dates and lines. You can keep them as drafts to look over, or issue them.',
            sheet: salesSheet(invoices.invoices, invoices.lines),
          },
          {
            entity: 'openings',
            label: 'As opening invoices',
            hint: 'Saved as opening invoices: what customers still owe you, invoice by invoice, for the full invoice amount. Nothing is posted as a new sale.',
            sheet: openingsSheet(invoices.invoices),
          },
        ]),
      });
      if (invoices.cancelled) skipped.push({ label: 'Cancelled invoices', count: invoices.cancelled, reason: 'They were cancelled in Elixir Books, so they are not brought over.' });
      if (invoices.beyondCeiling) skipped.push({ label: 'Invoices past the first 20,000', count: invoices.beyondCeiling, reason: 'Too many to read in one go.' });

      datasets.push({
        id: 'suppliers',
        title: 'Suppliers',
        blurb: 'The people and businesses you buy from, with GSTIN, contact details and addresses.',
        count: suppliers.length,
        preview: contactsPreview(suppliers),
        access: buying,
        targets: ready(buying, [{ entity: 'contacts', label: 'Suppliers', sheet: contactsSheet(suppliers, 'Supplier') }]),
      });
      datasets.push({
        id: 'purchaseBills',
        title: 'Purchase bills',
        blurb: 'Bills from your suppliers, with their lines, under their original numbers and dates.',
        count: bills.bills.length,
        preview: billsPreview(bills.bills),
        access: buying,
        targets: ready(buying, [{ entity: 'purchases', label: 'As purchase bills', sheet: purchasesSheet(bills.bills, bills.lines) }]),
      });
      if (bills.cancelled) skipped.push({ label: 'Cancelled purchase bills', count: bills.cancelled, reason: 'They were cancelled in Elixir Books, so they are not brought over.' });

      // The rest of what the account holds. Each can be brought over; what the plan lacks is marked, not hidden.
      const payables = accessFor(plan, 'payables');
      const others = accessFor(plan, 'otherContacts');
      const quotes = renamed(legacy, await readDocuments(legacy, db, QUOTES));
      const returns = renamed(legacy, await readDocuments(legacy, db, RETURNS));
      const orders = renamed(legacy, await readDocuments(legacy, db, ORDERS));
      const vouchers = await readVouchers(legacy, db);
      const received = vouchers.receipts;
      const paid = vouchers.payments;
      const journalsRead = await readVouchers2(legacy, db);
      const accounts = await readAccounts(legacy, db, [...vouchers.accountIds, ...journalsRead.cashBankIds]);
      // A cash box is topped up in Elixir Books by transfers from the bank and between boxes, which Smart does not take as such.
      // Without them a box paid out of would go below zero, and Smart refuses that, so such a box opens with what its
      // receipts and payments need beyond what it held: the money that came in by transfer, as one opening balance.
      const net = new Map<string, number>();
      for (const r of received) net.set(r.account ?? '', (net.get(r.account ?? '') ?? 0) - r.amount);
      for (const p of [...paid, ...vouchers.expenses]) net.set(p.account ?? '', (net.get(p.account ?? '') ?? 0) + p.amount);
      for (const a of accounts) {
        if (!a.cash || !a.masterId) continue;
        const short = (net.get(a.masterId) ?? 0) - Math.max(0, a.opening ?? 0);
        if (short > 0) a.opening = Math.max(0, a.opening ?? 0) + Math.ceil(short);
      }
      // The name each cash box or bank account goes by in Smart, so a payment names the account it went through.
      const names = new Map(accounts.filter((a) => a.masterId).map((a) => [a.masterId as string, accountName(a)]));
      const accountOf = (id: string | null | undefined) => (id ? (names.get(id) ?? '') : '');
      const transporters = await readParties(legacy, db, 'transporter');

      const doc = (id: string, title: string, blurb: string, access: Dataset['access'], list: { docs: LegacyInvoice[]; lines: LegacyLine[] }, first: string, who: string, entity: EntityId, sheet: Sheet): Dataset => ({
        id,
        title,
        blurb,
        count: list.docs.length,
        preview: documentsPreview(first, who, list.docs),
        access,
        targets: ready(access, [{ entity, label: title, sheet }]),
      });
      datasets.push(doc('quotations', 'Quotations', 'Quotes you sent to customers, with their lines, saved as drafts.', sales, quotes, 'Quotation', 'Customer', 'quotes', quotesSheet(quotes.docs, quotes.lines)));
      datasets.push(doc('salesReturns', 'Sales returns', 'Goods and credit given back to customers, saved as credit notes with the reason kept in the notes.', sales, returns, 'Return', 'Customer', 'salesReturns', salesReturnsSheet(returns.docs, returns.lines)));
      datasets.push(doc('purchaseOrders', 'Purchase orders', 'Orders you placed with suppliers, with their lines, saved as drafts.', buying, orders, 'Order', 'Supplier', 'purchaseOrders', purchaseOrdersSheet(orders.docs, orders.lines)));
      // The rest of the documents Smart keeps, each read from its own table.
      const more = async (spec: DocSpec) => renamed(legacy, await readOptional(legacy, db, spec));
      const [salesOrders, proformas, deliveries, debitNotes, creditNotes, goodsReceipts, purchaseReturns, supplierDebits, supplierCredits] = [
        await more(SALES_ORDERS),
        await more(PROFORMAS),
        await more(DELIVERIES),
        await more(CUSTOMER_DEBIT_NOTES),
        await more(CUSTOMER_CREDIT_NOTES),
        await more(GOODS_RECEIPTS),
        await more(PURCHASE_RETURNS),
        await more(SUPPLIER_DEBIT_NOTES),
        await more(SUPPLIER_CREDIT_NOTES),
      ];
      datasets.push(doc('salesOrders', 'Sales orders', 'Orders customers placed with you, with their lines, saved as drafts.', sales, salesOrders, 'Order', 'Customer', 'salesOrders', documentsSheet('Sales Orders', 'Order No', 'Customer', salesOrders.docs, salesOrders.lines)));
      datasets.push(doc('proformas', 'Proforma invoices', 'Advance invoices you sent before the sale, saved as drafts.', sales, proformas, 'Proforma', 'Customer', 'proformas', documentsSheet('Proforma Invoices', 'Proforma No', 'Customer', proformas.docs, proformas.lines)));
      datasets.push(doc('deliveries', 'Delivery challans', 'Goods sent to customers, with their lines, saved as drafts.', sales, deliveries, 'Challan', 'Customer', 'deliveries', documentsSheet('Delivery Challans', 'Challan No', 'Customer', deliveries.docs, deliveries.lines)));
      datasets.push(doc('creditNotes', 'Credit notes', 'Credit given to customers on an invoice, with the invoice each adjusts.', sales, creditNotes, 'Credit note', 'Customer', 'salesReturns', documentsSheet('Credit Notes', 'Credit Note No', 'Customer', creditNotes.docs, creditNotes.lines, true)));
      datasets.push(doc('debitNotes', 'Debit notes', 'Extra charged to customers on an invoice, with the invoice each adjusts.', sales, debitNotes, 'Debit note', 'Customer', 'debitNotes', documentsSheet('Debit Notes', 'Debit Note No', 'Customer', debitNotes.docs, debitNotes.lines, true)));
      datasets.push(doc('goodsReceipts', 'Goods receipt notes', 'Goods received from suppliers, with their lines, saved as drafts.', buying, goodsReceipts, 'GRN', 'Supplier', 'goodsReceipts', documentsSheet('Goods Receipts', 'GRN No', 'Supplier', goodsReceipts.docs, goodsReceipts.lines)));
      datasets.push(doc('purchaseReturns', 'Purchase returns', 'Goods sent back to suppliers, with their lines.', buying, purchaseReturns, 'Return', 'Supplier', 'purchaseReturns', documentsSheet('Purchase Returns', 'Return No', 'Supplier', purchaseReturns.docs, purchaseReturns.lines)));
      datasets.push(doc('supplierDebitNotes', 'Supplier debit notes', 'Debit notes you raised on a supplier’s bill, with the bill each adjusts.', buying, supplierDebits, 'Debit note', 'Supplier', 'supplierDebitNotes', documentsSheet('Supplier Debit Notes', 'Debit Note No', 'Supplier', supplierDebits.docs, supplierDebits.lines, true)));
      datasets.push(doc('supplierCreditNotes', 'Supplier credit notes', 'Credit notes a supplier gave you on a bill, with the bill each adjusts.', buying, supplierCredits, 'Credit note', 'Supplier', 'supplierCreditNotes', documentsSheet('Supplier Credit Notes', 'Credit Note No', 'Supplier', supplierCredits.docs, supplierCredits.lines, true)));
      datasets.push({
        id: 'receipts',
        title: 'Receipts',
        blurb: 'Money received from customers. Each is matched to its customer by name; one whose customer can’t be found is listed on review with the reason.',
        count: received.length,
        preview: paymentsPreview(received),
        access: sales,
        targets: ready(sales, [{ entity: 'payments', label: 'Receipts', sheet: paymentsSheet('Received', received, accountOf) }]),
      });
      datasets.push({
        id: 'paymentsMade',
        title: 'Payments made',
        blurb: 'Money paid to suppliers. Each is matched to its supplier by name; one whose supplier can’t be found is listed on review with the reason.',
        count: paid.length,
        preview: paymentsPreview(paid),
        access: payables,
        targets: ready(payables, [{ entity: 'payments', label: 'Payments made', sheet: paymentsSheet('Paid', paid, accountOf) }]),
      });
      const costs = accessFor(plan, 'expenses');
      datasets.push({
        id: 'expenses',
        title: 'Expenses',
        blurb: 'What the business paid out for its own costs (rent, salaries, fuel and the like), from the payment vouchers made to a cost ledger. Each keeps the cost ledger as its category and the cash or bank account it was paid from.',
        count: vouchers.expenses.length,
        preview: expensesPreview(vouchers.expenses),
        access: costs,
        targets: ready(costs, [{ entity: 'expenses', label: 'Expenses', sheet: expensesSheet(vouchers.expenses, accountOf) }]),
      });
      datasets.push({
        id: 'bankAccounts',
        title: 'Bank accounts',
        blurb: 'The bank accounts and cash boxes you keep, with every one your receipts and payments went through. Elixir Books doesn’t record the account holder, so the account’s name is used; you can correct it in Smart. A bank account missing its branch or IFSC can be completed on the review screen. A cash box opens with what it held, plus what came into it by transfers (which are not brought over), so its payments never take it below zero.',
        count: accounts.filter((a) => accountName(a)).length,
        preview: accountsPreview(accounts),
        access: sales,
        targets: ready(sales, [{ entity: 'accounts', label: 'Bank accounts', sheet: accountsSheet(accounts) }]),
      });
      const nameless = accounts.filter((a) => !accountName(a)).length;
      if (nameless) skipped.push({ label: 'Bank accounts with no bank name or number', count: nameless, reason: 'There is nothing to name them by, so they are not brought over.' });
      // Smart's own transporter list: a carrier with a valid GSTIN or transporter ID, for e-way bills.
      const carriers = transportersSheet(transporters);
      if (carriers.rows.length > 1) {
        datasets.push({
          id: 'transporters',
          title: 'Transporters',
          blurb: 'The carriers you ship with, for e-way bills. Only those with a valid GSTIN can be brought over.',
          count: carriers.rows.length - 1,
          preview: contactsPreview(transporters),
          access: sales,
          targets: ready(sales, [{ entity: 'transporters', label: 'Transporters', sheet: carriers }]),
        });
      }
      // The rest of what Smart keeps and the old books hold. Each is offered only when there is something to bring.
      const books = accessFor(plan, 'books');
      const branchAccess = accessFor(plan, 'branches');
      const offer = (id: string, title: string, blurb: string, count: number, preview: Dataset['preview'], access: Dataset['access'], entity: EntityId, sheet: Sheet) => {
        if (count > 0) datasets.push({ id, title, blurb, count, preview, access, targets: ready(access, [{ entity, label: title, sheet }]) });
      };
      const rates = ratesUsed([invoices.lines, bills.lines, quotes.lines, returns.lines, orders.lines, salesOrders.lines, proformas.lines, deliveries.lines, goodsReceipts.lines, purchaseReturns.lines, creditNotes.lines, debitNotes.lines, supplierDebits.lines, supplierCredits.lines]);
      const standard = new Set([0, 5, 12, 18, 28]);
      const unusual = rates.filter((r) => !standard.has(r));
      offer('taxRates', 'Tax rates', 'GST rates your data uses that Smart may not have (3%, say). They are added first, so the items and documents that use them are not left out.', unusual.length, ratesPreview(unusual), sales, 'taxRates', taxRatesSheet(unusual));
      // Brands and vehicles are the Smart plans' own (the retail item fields; vehicles on an invoice), not Free's.
      const retail = accessFor(plan, 'pos');
      const brands = await readBrands(legacy, db);
      offer('brands', 'Item brands', 'The brands your items are made by.', brands.length, namesPreview(brands), retail, 'brands', brandsSheet(brands));
      const vehicles = await readVehicles(legacy, db);
      offer('vehicles', 'Vehicles', 'The vehicles you send goods in, by registration number.', vehicles.length, vehiclesPreview(vehicles), retail, 'vehicles', vehiclesSheet(vehicles));
      const branches = await readBranches(legacy, db);
      offer('branches', 'Branches', 'Your places of business, each with its address.', branches.length, branchesPreview(branches), branchAccess, 'branches', branchesSheet(branches));
      const centres = await readCostCentres(legacy, db);
      offer('costCentres', 'Cost centres', 'Projects and departments you work profit out for.', centres.length, costCentresPreview(centres), books, 'costCentres', costCentresSheet(centres));
      const ledgers = await readLedgers(legacy, db, new Set(accounts.map((a) => a.masterId ?? '').filter(Boolean)));
      offer('ledgerAccounts', 'Chart of accounts', 'The accounts your books keep beyond customers, suppliers and bank accounts (expenses, incomes, assets, liabilities), each with its group and opening balance.', ledgers.length, ledgersPreview(ledgers), books, 'ledgerAccounts', ledgersSheet(ledgers));
      const labelOf = (id: string) => names.get(id) ?? journalsRead.names.get(id) ?? '';
      const journalLines = journalsSheet(journalsRead.vouchers, labelOf);
      offer('journals', 'Journals and transfers', 'Journal vouchers, and the transfers between your own cash and bank accounts. Each keeps its number, date and lines.', journalsRead.vouchers.length, journalsPreview(journalsRead.vouchers), books, 'journals', journalLines);

      // Someone a document names who is not on the customer or supplier list (a "Cash Sales" ledger, say) is still a contact
      // Smart needs, or every document naming them would be left out. They are added to the contacts that are brought over.
      const key = (name: string) => name.trim().toLowerCase();
      const known = new Set([...parties, ...suppliers, ...transporters].map((p) => key(p.name)));
      const walkIns = (docs: LegacyInvoice[][]) => {
        const seen = new Map<string, LegacyParty>();
        for (const list of docs) for (const d of list) if (d.party && !known.has(key(d.party)) && !seen.has(key(d.party))) seen.set(key(d.party), { id: `walk-in-${seen.size}`, name: d.party });
        return [...seen.values()];
      };
      const addContacts = (datasetId: string, extra: LegacyParty[], kind: 'Customer' | 'Supplier') => {
        const dataset = datasets.find((d) => d.id === datasetId);
        const target = dataset?.targets[0];
        if (!dataset || !extra.length) return;
        dataset.count += extra.length;
        if (target) target.sheet.rows.push(...contactsSheet(extra, kind).rows.slice(1));
      };
      // A contact used on both sides (a customer a bill is also made out to, a supplier an invoice is also raised to) is one
      // contact that is both. Smart keeps one record for it, and refuses a bill to a plain customer. Only where the plan
      // can hold a "both" (it takes the Purchases feature).
      if (buying.state === 'available') {
        const named = (lists: LegacyInvoice[][]) => new Set(lists.flatMap((l) => l.map((d) => key(d.party))).filter(Boolean));
        const bothOf = (datasetId: string, names: Set<string>) => {
          for (const row of datasets.find((d) => d.id === datasetId)?.targets[0]?.sheet.rows.slice(1) ?? []) if (names.has(key(row[1] ?? ''))) row[0] = 'Both';
        };
        bothOf('customers', named([bills.bills, orders.docs, goodsReceipts.docs, purchaseReturns.docs, supplierDebits.docs, supplierCredits.docs]));
        bothOf('suppliers', named([invoices.invoices, quotes.docs, returns.docs, salesOrders.docs, proformas.docs, deliveries.docs, creditNotes.docs, debitNotes.docs]));
      }
      addContacts('customers', walkIns([invoices.invoices, quotes.docs, returns.docs, salesOrders.docs, proformas.docs, deliveries.docs, creditNotes.docs, debitNotes.docs]), 'Customer');
      addContacts('suppliers', walkIns([bills.bills, orders.docs, goodsReceipts.docs, purchaseReturns.docs, supplierDebits.docs, supplierCredits.docs]), 'Supplier');

      return { business: businessLabel(db), datasets, skipped };
    } catch (err) {
      if (isUnexpectedLayout(err)) {
        ctx.log.error({ db, code: (err as { code?: string }).code, message: (err as Error).message }, 'legacy Elixir Books: not laid out as expected');
        throw upstream('LEGACY_UNREADABLE', 'That Elixir Books business is not laid out the way we expected, so it can’t be read. Contact support.');
      }
      throw err;
    } finally {
      await legacy.close();
    }
  },
};

