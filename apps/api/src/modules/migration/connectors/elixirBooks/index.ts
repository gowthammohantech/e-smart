import { ApiError, notFound, upstream } from '../../../../http/errors';
import { openConnection, sealConnection } from '../../connection';
import { accessFor } from '../../plans';
import type { PlanTier } from '@esmart/core/types';
import type { Connector, ConnectorContext, Dataset, EntityId, Extraction, Sheet, Target } from '../types';
import { TENANT_DB, openLegacy, type Legacy } from './legacyDb';
import { PAGE_SIZE, decodeCursor, encodeCursor, keyOf, pageOrder, readPage, type Cursor, type Stream } from './paging';
import { gstinOf, taxPercent, accountName, accountsPreview, accountsSheet, documentsSheet, expensesPreview, expensesSheet, billsPreview, contactsPreview, contactsSheet, documentsPreview, invoicesPreview, itemsPreview, itemsSheet, openingsSheet, paymentsPreview, paymentsSheet, purchaseOrdersSheet, purchasesSheet, quotesSheet, salesReturnsSheet, salesSheet, type LegacyAccount, type LegacyExpense, type LegacyLedger, type LegacyVoucher, brandsSheet, branchesPreview, branchesSheet, costCentresPreview, costCentresSheet, journalsPreview, journalsSheet, ledgersPreview, ledgersSheet, namesPreview, ratesPreview, taxRatesSheet, transportersSheet, vehiclesPreview, vehiclesSheet, type LegacyPayment, type LegacyInvoice, type LegacyItem, type LegacyLine, type LegacyParty } from './shape';

const SOURCE = 'elixir-books';
/** The platform's control database: which business (a database of its own) belongs to which email. */
const ADMIN_DB = 'elixir_booksadmin';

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

/**
 * The business's items. `withStock`: also what each holds now, which only the item list needs; a later page of
 * documents reads the items only for the names their lines go by, and leaves the stock ledger alone.
 */
async function readItems(legacy: Legacy, db: string, withStock = true): Promise<LegacyItem[]> {
  // What each item holds now: what came in, less what went out, from the stock ledger. A business without that ledger has none to carry.
  const onHand = new Map<string, number>();
  if (withStock) {
    try {
      const stock = await legacy.query<Row>(
        `SELECT itemid AS id, SUM(CASE WHEN LOWER(plusorminus) = 'p' THEN qty ELSE -qty END) AS onhand
           FROM ${tenantTable(db, 'stockvalue')} WHERE COALESCE(is_cancelled, 'F') <> 'T' GROUP BY itemid`,
      );
      for (const r of stock) onHand.set(str(r.id), num(r.onhand));
    } catch (err) {
      if (!isUnexpectedLayout(err)) throw err;
    }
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

/** A document and its lines, as one page holds them. */
type Doc = { doc: LegacyInvoice; lines: LegacyLine[] };
/** A page of a dataset's documents, with their lines; `next` when there are more. */
export type DocPage = { docs: LegacyInvoice[]; lines: LegacyLine[]; next?: Cursor };

/** The lines that belong to each document of a page, put with it. */
function withLines(docs: LegacyInvoice[], lines: LegacyLine[]): Doc[] {
  const byDoc = new Map<string, LegacyLine[]>();
  for (const l of lines) byDoc.set(l.invoiceId, [...(byDoc.get(l.invoiceId) ?? []), l]);
  return docs.map((doc) => ({ doc, lines: byDoc.get(doc.id) ?? [] }));
}

/** One page of a dataset, from its tables in turn. */
async function pageOf(streams: Stream<Doc>[], at: Cursor | undefined, size = PAGE_SIZE): Promise<DocPage> {
  const { items, next } = await readPage(streams, at, size);
  return { docs: items.map((i) => i.doc), lines: items.flatMap((i) => i.lines), ...(next && { next }) };
}

/** How many documents a table holds that are not cancelled (and pass its filter): the real total, whatever a page holds. */
async function countOf(legacy: Legacy, db: string, table: string, filter?: string): Promise<number> {
  const [row] = await legacy.query<Row>(`SELECT COUNT(*) AS n FROM ${tenantTable(db, table)} WHERE COALESCE(is_cancelled, 'F') <> 'T'${filter ? ` AND ${filter}` : ''}`);
  return num(row?.n);
}

/** How many a table holds that were cancelled, to say why they are not brought over. */
const cancelledIn = async (legacy: Legacy, db: string, table: string) => num((await legacy.query<Row>(`SELECT COUNT(*) AS n FROM ${tenantTable(db, table)} WHERE is_cancelled = 'T'`))[0]?.n);

/** Sales invoices, a page at a time in date order, each with its lines. */
const invoiceStream = (legacy: Legacy, db: string): Stream<Doc> => async (after, limit) => {
  const B = tenantTable(db, 'dsalbasic');
  const order = pageOrder({ date: 'b.docdate', number: 'b.docid', id: 'b.dsalbasicid' });
  const from = order.after(after);
  const headers = await legacy.query<Row>(
    `SELECT b.dsalbasicid AS id, b.docid AS number, DATE_FORMAT(b.docdate, '%Y-%m-%d') AS date, COALESCE(NULLIF(l.accountname, ''), b.partyname) AS party,
            COALESCE(NULLIF(b.gstno, ''), l.gstno) AS gstin, b.refno AS reference, b.typeofpay AS paymentType, l.creditdays, b.net,
            CASE WHEN b.revchargeyn = 'YES' AND b.net - b.gross < 1 THEN 'YES' ELSE 'NO' END AS rc, ${order.select}
       FROM ${B} b
       LEFT JOIN ${tenantTable(db, 'ledgercreation')} l ON l.ledgercreationid = b.partyid
      WHERE COALESCE(b.is_cancelled, 'F') <> 'T' AND ${from.sql}
      ORDER BY ${order.orderBy}
      LIMIT ${limit + 1}`,
    from.params,
  );
  const kept = headers.slice(0, limit);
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
  if (!invoices.length) return { items: [], more: false };
  const lineRows = await legacy.query<Row>(
    `SELECT d.dsalbasicid AS invoiceId, d.dsaldetailrow AS lineNo, d.itemid AS itemId, i.itemdesc AS item, d.serdesc AS description, d.qty, d.unit, d.rate,
            d.discamount, d.discper, d.hsnper AS taxText, d.igstper, d.cgstper, d.sgstper, h.hsncode AS hsn
       FROM ${tenantTable(db, 'dsaldetail')} d
       LEFT JOIN ${tenantTable(db, 'itemmaster')} i ON i.itemmasterid = d.itemid
       LEFT JOIN ${tenantTable(db, 'hsncodes')} h ON h.hsncodesid = d.hsncode
      WHERE d.dsalbasicid IN (?)
      ORDER BY d.dsalbasicid, d.dsaldetailrow`,
    [invoices.map((i) => i.id)],
  );
  const lines: LegacyLine[] = lineRows.map((r) => ({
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
  return { items: withLines(invoices, lines), last: keyOf(kept[kept.length - 1]), more: headers.length > limit };
};

/** Purchase bills from the bill table, a page at a time, in the same shape as sales invoices so one layout reads both. */
const billStream = (legacy: Legacy, db: string): Stream<Doc> => async (after, limit) => {
  const B = tenantTable(db, 'pbillbasic');
  const order = pageOrder({ date: 'b.docdate', number: 'b.docid', id: 'b.pbillbasicid' });
  const from = order.after(after);
  const headers = await legacy.query<Row>(
    `SELECT b.pbillbasicid AS id, b.docid AS number, DATE_FORMAT(b.docdate, '%Y-%m-%d') AS date, COALESCE(NULLIF(l.accountname, ''), '') AS party,
            COALESCE(NULLIF(b.gstno, ''), l.gstno) AS gstin, b.refno AS reference, b.net, ${order.select}
       FROM ${B} b
       LEFT JOIN ${tenantTable(db, 'ledgercreation')} l ON l.ledgercreationid = b.partyid
      WHERE COALESCE(b.is_cancelled, 'F') <> 'T' AND ${from.sql}
      ORDER BY ${order.orderBy}
      LIMIT ${limit + 1}`,
    from.params,
  );
  const kept = headers.slice(0, limit);
  const bills: LegacyInvoice[] = kept.map((r) => ({ id: str(r.id), number: str(r.number), date: str(r.date), party: str(r.party), gstin: str(r.gstin), reference: str(r.reference), net: num(r.net) }));
  if (!bills.length) return { items: [], more: false };
  const lineRows = await legacy.query<Row>(
    `SELECT d.pbillbasicid AS invoiceId, d.pbilldetailrow AS lineNo, d.itemid AS itemId, i.itemdesc AS item, d.description, d.qty, '' AS unit, d.rate,
            d.discamount, d.discper, d.igstper, d.cgstper, d.sgstper, h.hsncode AS hsn
       FROM ${tenantTable(db, 'pbilldetail')} d
       LEFT JOIN ${tenantTable(db, 'itemmaster')} i ON i.itemmasterid = d.itemid
       LEFT JOIN ${tenantTable(db, 'hsncodes')} h ON h.hsncodesid = d.hsncode
      WHERE d.pbillbasicid IN (?)
      ORDER BY d.pbillbasicid, d.pbilldetailrow`,
    [bills.map((b) => b.id)],
  );
  const lines: LegacyLine[] = lineRows.map((r) => ({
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
  return { items: withLines(bills, lines), last: keyOf(kept[kept.length - 1]), more: headers.length > limit };
};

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

/** Any other kind of document, a page at a time in date order, read in the one shape every document uses. */
const docStream = (legacy: Legacy, db: string, spec: DocSpec): Stream<Doc> => async (after, limit) => {
  const B = tenantTable(db, spec.basic);
  const order = pageOrder({ date: 'b.docdate', number: 'b.docid', id: `b.${spec.id}` });
  const from = order.after(after);
  const headers = await legacy.query<Row>(
    `SELECT b.${spec.id} AS id, b.docid AS number, DATE_FORMAT(b.docdate, '%Y-%m-%d') AS date, ${spec.partyName ?? `COALESCE(NULLIF(l.accountname, ''), '')`} AS party,
            COALESCE(NULLIF(l.gstno, ''), '') AS gstin, ${spec.reference ?? `''`} AS reference, b.${spec.net} AS net,
            ${spec.original ? `${spec.original.number} AS originalNumber, DATE_FORMAT(${spec.original.date}, '%Y-%m-%d') AS originalDate` : `'' AS originalNumber, '' AS originalDate`}, ${spec.reverseCharge ?? `''`} AS rc, ${order.select}
       FROM ${B} b
       LEFT JOIN ${tenantTable(db, 'ledgercreation')} l ON l.ledgercreationid = b.${spec.party}
      WHERE COALESCE(b.is_cancelled, 'F') <> 'T'${spec.filter ? ` AND ${spec.filter}` : ''} AND ${from.sql}
      ORDER BY ${order.orderBy}
      LIMIT ${limit + 1}`,
    from.params,
  );
  const kept = headers.slice(0, limit);
  const docs: LegacyInvoice[] = kept.map((r) => ({ id: str(r.id), number: str(r.number), date: str(r.date), party: str(r.party), gstin: str(r.gstin), reference: str(r.reference), net: num(r.net), originalNumber: str(r.originalNumber), originalDate: str(r.originalDate), reverseCharge: /^y/i.test(str(r.rc)) }));
  if (!docs.length) return { items: [], more: false };
  const lineRows = await legacy.query<Row>(
    `SELECT d.${spec.fk} AS invoiceId, d.${spec.rowCol} AS lineNo, d.itemid AS itemId, i.itemdesc AS item, ${spec.description} AS description, ${spec.qtyExpr ?? `d.${spec.qty}`} AS qty, ${spec.unit} AS unit, ${spec.rateExpr ?? `d.${spec.rate}`} AS rate,
            ${spec.extra}, ${spec.hsn(db)} AS hsn
       FROM ${tenantTable(db, spec.detail)} d
       LEFT JOIN ${tenantTable(db, 'itemmaster')} i ON i.itemmasterid = d.itemid
      WHERE d.${spec.fk} IN (?)
      ORDER BY d.${spec.fk}, d.${spec.rowCol}`,
    [docs.map((d) => d.id)],
  );
  const lines: LegacyLine[] = lineRows.map((r) => ({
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
  return { items: withLines(docs, lines), last: keyOf(kept[kept.length - 1]), more: headers.length > limit };
};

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

/** A kind of document some businesses have no table for: for them there is simply none. */
const optionalStream = (stream: Stream<Doc>): Stream<Doc> => (after, limit) =>
  stream(after, limit).catch((err: unknown) => {
    if (isUnexpectedLayout(err)) return { items: [], more: false };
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
/** Every kind of document read in the one shape, for what is worked out across all of them. */
const ALL_DOC_SPECS = [DIRECT_PURCHASES, QUOTES, RETURNS, ORDERS, SALES_ORDERS, PROFORMAS, DELIVERIES, CUSTOMER_DEBIT_NOTES, CUSTOMER_CREDIT_NOTES, GOODS_RECEIPTS, PURCHASE_RETURNS, SUPPLIER_DEBIT_NOTES, SUPPLIER_CREDIT_NOTES];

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
    const rows = await legacy.query<Row>(`SELECT * FROM ${tenantTable(db, table)} WHERE COALESCE(is_cancelled, 'F') <> 'T'`);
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

/* ---- What is worked out across every document, however many pages they come in ---- */

/** A table of documents, as the counts and the names across every page read it. */
type DocTable = { basic: string; party: string; partyName: string; filter?: string };
const tableOf = (spec: DocSpec): DocTable => ({ basic: spec.basic, party: spec.party, partyName: spec.partyName ?? `COALESCE(NULLIF(l.accountname, ''), '')`, filter: spec.filter });
const INVOICE_TABLE: DocTable = { basic: 'dsalbasic', party: 'partyid', partyName: `COALESCE(NULLIF(l.accountname, ''), b.partyname)` };
const BILL_TABLE: DocTable = { basic: 'pbillbasic', party: 'partyid', partyName: `COALESCE(NULLIF(l.accountname, ''), '')` };

/** A query on a table some businesses lack gives nothing for them. */
const orNone = (err: unknown): Row[] => {
  if (isUnexpectedLayout(err)) return [];
  throw err;
};

/** How many documents the tables hold, not cancelled: the real total, however many pages they take. */
async function totalOf(legacy: Legacy, db: string, tables: DocTable[]): Promise<number> {
  let n = 0;
  for (const t of tables) n += await countOf(legacy, db, t.basic, t.filter).catch((err: unknown) => (orNone(err), 0));
  return n;
}

/** Every name the tables' documents are made out to, as the contact lists name them (after merging contacts that share a GSTIN). */
async function partyNamesOf(legacy: Legacy, db: string, tables: DocTable[]): Promise<string[]> {
  const aliases = partyAliases.get(legacy);
  const names = new Set<string>();
  for (const t of tables) {
    const rows = await legacy
      .query<Row>(
        `SELECT DISTINCT ${t.partyName} AS party
           FROM ${tenantTable(db, t.basic)} b
           LEFT JOIN ${tenantTable(db, 'ledgercreation')} l ON l.ledgercreationid = b.${t.party}
          WHERE COALESCE(b.is_cancelled, 'F') <> 'T'${t.filter ? ` AND ${t.filter}` : ''}`,
      )
      .catch(orNone);
    for (const r of rows) {
      const name = str(r.party);
      if (name) names.add(aliases?.get(name.trim().toLowerCase()) ?? name);
    }
  }
  return [...names];
}

/**
 * Each item's last sale: its line on the latest invoice it is on (the last such line), for the item list's price, unit,
 * GST and HSN when the item itself does not say. Read across every invoice, not only one page of them.
 */
async function readLastSold(legacy: Legacy, db: string): Promise<LegacyLine[]> {
  const D = tenantTable(db, 'dsaldetail');
  const rows = await legacy.query<Row>(
    `SELECT d.dsalbasicid AS invoiceId, d.dsaldetailrow AS lineNo, d.itemid AS itemId, d.unit, d.rate, d.hsnper AS taxText, d.igstper, d.cgstper, d.sgstper, h.hsncode AS hsn
       FROM ${D} d
       JOIN (SELECT x.itemid, MAX(x.dsalbasicid) AS lastId
               FROM ${D} x
               JOIN ${tenantTable(db, 'dsalbasic')} b ON b.dsalbasicid = x.dsalbasicid
              WHERE COALESCE(b.is_cancelled, 'F') <> 'T' AND x.itemid IS NOT NULL
              GROUP BY x.itemid) m ON m.itemid = d.itemid AND m.lastId = d.dsalbasicid
       LEFT JOIN ${tenantTable(db, 'hsncodes')} h ON h.hsncodesid = d.hsncode
      ORDER BY d.dsalbasicid, d.dsaldetailrow`,
  );
  return rows.map((r) => ({ invoiceId: str(r.invoiceId), row: num(r.lineNo), itemId: str(r.itemId), qty: 0, unit: str(r.unit), rate: num(r.rate), taxText: str(r.taxText), igst: num(r.igstper), cgst: num(r.cgstper), sgst: num(r.sgstper), hsn: str(r.hsn) }));
}

/** The tax rates the business's documents use, across every document of every kind, so the ones Smart lacks can be added first. */
async function readRatesUsed(legacy: Legacy, db: string): Promise<number[]> {
  const live = (basic: string, id: string, filter?: string) => `IN (SELECT ${id} FROM ${tenantTable(db, basic)} WHERE COALESCE(is_cancelled, 'F') <> 'T'${filter ? ` AND ${filter}` : ''})`;
  const queries = [
    `SELECT DISTINCT d.hsnper AS taxText, d.igstper, d.cgstper, d.sgstper FROM ${tenantTable(db, 'dsaldetail')} d WHERE d.dsalbasicid ${live('dsalbasic', 'dsalbasicid')}`,
    `SELECT DISTINCT '' AS taxText, d.igstper, d.cgstper, d.sgstper FROM ${tenantTable(db, 'pbilldetail')} d WHERE d.pbillbasicid ${live('pbillbasic', 'pbillbasicid')}`,
    ...ALL_DOC_SPECS.map((spec) => `SELECT DISTINCT x.taxText, x.igstper, x.cgstper, x.sgstper FROM (SELECT ${spec.extra} FROM ${tenantTable(db, spec.detail)} d WHERE d.${spec.fk} ${live(spec.basic, spec.id, spec.filter)}) x`),
  ];
  const seen = new Set<number>();
  for (const q of queries) {
    for (const r of await legacy.query<Row>(q).catch(orNone)) {
      const rate = taxPercent({ taxText: str(r.taxText), igst: num(r.igstper), cgst: num(r.cgstper), sgst: num(r.sgstper) });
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

/* ---- The kinds of document, each read a page at a time ---- */

/**
 * A kind of document the business may bring over. The first read returns its first page with everything else; a
 * dataset with more says `next`, and each later read returns that kind alone, a page at a time, until there is none.
 */
type DocKind = {
  id: string;
  title: string;
  blurb: string;
  /** Sales documents come with every plan; buying ones need the Purchases feature. */
  side: 'sales' | 'buying';
  /** The tables it is read from, in turn. */
  streams: (legacy: Legacy, db: string) => Stream<Doc>[];
  tables: DocTable[];
  preview: (docs: LegacyInvoice[]) => Dataset['preview'];
  targets: (docs: LegacyInvoice[], lines: LegacyLine[]) => Target[];
};

const plainKind = (id: string, title: string, blurb: string, side: DocKind['side'], spec: DocSpec, first: string, who: string, entity: EntityId, sheet: (docs: LegacyInvoice[], lines: LegacyLine[]) => Sheet, optional = false): DocKind => ({
  id,
  title,
  blurb,
  side,
  streams: (legacy, db) => [optional ? optionalStream(docStream(legacy, db, spec)) : docStream(legacy, db, spec)],
  tables: [tableOf(spec)],
  preview: (docs) => documentsPreview(first, who, docs),
  targets: (docs, lines) => [{ entity, label: title, sheet: sheet(docs, lines) }],
});

const DOC_KINDS: DocKind[] = [
  {
    id: 'invoices',
    title: 'Sales invoices',
    blurb: 'Every invoice you raised, with its lines, under its original number and date.',
    side: 'sales',
    streams: (legacy, db) => [invoiceStream(legacy, db)],
    tables: [INVOICE_TABLE],
    preview: invoicesPreview,
    targets: (docs, lines) => [
      {
        entity: 'sales',
        label: 'As normal invoices',
        hint: 'Saved as invoices with their original numbers, dates and lines. You can keep them as drafts to look over, or issue them.',
        sheet: salesSheet(docs, lines),
      },
      {
        entity: 'openings',
        label: 'As opening invoices',
        hint: 'Saved as opening invoices: what customers still owe you, invoice by invoice, for the full invoice amount. Nothing is posted as a new sale.',
        sheet: openingsSheet(docs),
      },
    ],
  },
  {
    id: 'purchaseBills',
    title: 'Purchase bills',
    blurb: 'Bills from your suppliers, with their lines, under their original numbers and dates.',
    side: 'buying',
    // The business's everyday purchase bills are kept in another table ("direct purchase"): read after the bill table.
    streams: (legacy, db) => [billStream(legacy, db), docStream(legacy, db, DIRECT_PURCHASES)],
    tables: [BILL_TABLE, tableOf(DIRECT_PURCHASES)],
    preview: billsPreview,
    targets: (docs, lines) => [{ entity: 'purchases', label: 'As purchase bills', sheet: purchasesSheet(docs, lines) }],
  },
  plainKind('quotations', 'Quotations', 'Quotes you sent to customers, with their lines, saved as drafts.', 'sales', QUOTES, 'Quotation', 'Customer', 'quotes', quotesSheet),
  plainKind('salesReturns', 'Sales returns', 'Goods and credit given back to customers, saved as credit notes with the reason kept in the notes.', 'sales', RETURNS, 'Return', 'Customer', 'salesReturns', salesReturnsSheet),
  plainKind('purchaseOrders', 'Purchase orders', 'Orders you placed with suppliers, with their lines, saved as drafts.', 'buying', ORDERS, 'Order', 'Supplier', 'purchaseOrders', purchaseOrdersSheet),
  // The rest of the documents Smart keeps, each read from its own table, which some businesses lack.
  plainKind('salesOrders', 'Sales orders', 'Orders customers placed with you, with their lines, saved as drafts.', 'sales', SALES_ORDERS, 'Order', 'Customer', 'salesOrders', (d, l) => documentsSheet('Sales Orders', 'Order No', 'Customer', d, l), true),
  plainKind('proformas', 'Proforma invoices', 'Advance invoices you sent before the sale, saved as drafts.', 'sales', PROFORMAS, 'Proforma', 'Customer', 'proformas', (d, l) => documentsSheet('Proforma Invoices', 'Proforma No', 'Customer', d, l), true),
  plainKind('deliveries', 'Delivery challans', 'Goods sent to customers, with their lines, saved as drafts.', 'sales', DELIVERIES, 'Challan', 'Customer', 'deliveries', (d, l) => documentsSheet('Delivery Challans', 'Challan No', 'Customer', d, l), true),
  plainKind('creditNotes', 'Credit notes', 'Credit given to customers on an invoice, with the invoice each adjusts.', 'sales', CUSTOMER_CREDIT_NOTES, 'Credit note', 'Customer', 'salesReturns', (d, l) => documentsSheet('Credit Notes', 'Credit Note No', 'Customer', d, l, true), true),
  plainKind('debitNotes', 'Debit notes', 'Extra charged to customers on an invoice, with the invoice each adjusts.', 'sales', CUSTOMER_DEBIT_NOTES, 'Debit note', 'Customer', 'debitNotes', (d, l) => documentsSheet('Debit Notes', 'Debit Note No', 'Customer', d, l, true), true),
  plainKind('goodsReceipts', 'Goods receipt notes', 'Goods received from suppliers, with their lines, saved as drafts.', 'buying', GOODS_RECEIPTS, 'GRN', 'Supplier', 'goodsReceipts', (d, l) => documentsSheet('Goods Receipts', 'GRN No', 'Supplier', d, l), true),
  plainKind('purchaseReturns', 'Purchase returns', 'Goods sent back to suppliers, with their lines.', 'buying', PURCHASE_RETURNS, 'Return', 'Supplier', 'purchaseReturns', (d, l) => documentsSheet('Purchase Returns', 'Return No', 'Supplier', d, l), true),
  plainKind('supplierDebitNotes', 'Supplier debit notes', 'Debit notes you raised on a supplier’s bill, with the bill each adjusts.', 'buying', SUPPLIER_DEBIT_NOTES, 'Debit note', 'Supplier', 'supplierDebitNotes', (d, l) => documentsSheet('Supplier Debit Notes', 'Debit Note No', 'Supplier', d, l, true), true),
  plainKind('supplierCreditNotes', 'Supplier credit notes', 'Credit notes a supplier gave you on a bill, with the bill each adjusts.', 'buying', SUPPLIER_CREDIT_NOTES, 'Credit note', 'Supplier', 'supplierCreditNotes', (d, l) => documentsSheet('Supplier Credit Notes', 'Credit Note No', 'Supplier', d, l, true), true),
];

const accessOf = (plan: PlanTier, side: DocKind['side']) => (side === 'sales' ? accessFor(plan) : accessFor(plan, 'purchases'));

/** One page of a kind of document, with the names its lines and parties go by in the lists of items and contacts. */
async function readKind(legacy: Legacy, db: string, kind: DocKind, at?: Cursor): Promise<DocPage> {
  return renamed(legacy, await pageOf(kind.streams(legacy, db), at));
}

/** A kind of document as a dataset: one page of it in its sheets, the real total as its count, and `next` when there is more. */
async function kindDataset(legacy: Legacy, db: string, kind: DocKind, page: DocPage, plan: PlanTier): Promise<Dataset> {
  const access = accessOf(plan, kind.side);
  const open = access.state === 'available';
  return {
    id: kind.id,
    title: kind.title,
    blurb: kind.blurb,
    count: await totalOf(legacy, db, kind.tables),
    preview: kind.preview(page.docs),
    access,
    // A kind the person cannot bring is still counted and listed, but it has no way to be saved, so it cannot be picked.
    targets: open ? kind.targets(page.docs, page.lines) : [],
    ...(open && page.next && { next: encodeCursor(page.next) }),
  };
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

  async extract({ connection, plan, dataset, cursor }, ctx: ConnectorContext): Promise<Extraction> {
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
      // A later page of documents needs the items only for their names, not what they hold.
      const items = await readItems(legacy, db, !dataset);
      const merged = mergeSameGstin(legacy, [parties, suppliers]);
      if (merged) skipped.push({ label: 'Contacts sharing a GSTIN', count: merged, reason: 'Smart keeps one contact to a GSTIN, so each is merged into the first contact with that GSTIN, and its documents are made out to that one.' });

      // A later page of one kind of document: that kind alone. The contacts and items are read all the same, for the
      // names its lines and parties go by.
      if (dataset) {
        const kind = DOC_KINDS.find((k) => k.id === dataset);
        if (!kind) throw notFound('dataset');
        const page = await readKind(legacy, db, kind, decodeCursor(cursor));
        return { business: businessLabel(db), datasets: [await kindDataset(legacy, db, kind, page, plan)], skipped: [] };
      }

      // The first page of each kind of document; the rest come a page at a time, as the Migrator asks for them.
      const pages = new Map<string, DocPage>();
      for (const kind of DOC_KINDS) pages.set(kind.id, await readKind(legacy, db, kind));
      const kindNamed = (id: string) => DOC_KINDS.find((k) => k.id === id) as DocKind;
      const pushKind = async (id: string) => void datasets.push(await kindDataset(legacy, db, kindNamed(id), pages.get(id) as DocPage, plan));

      datasets.push({
        id: 'customers',
        title: 'Customers',
        blurb: 'Names, GSTIN, contact details, addresses and credit terms.',
        count: parties.length,
        preview: contactsPreview(parties),
        access: sales,
        targets: ready(sales, [{ entity: 'contacts', label: 'Customers', sheet: contactsSheet(parties) }]),
      });
      // Each item as it was last sold, across every invoice.
      const itemsSheetRows = itemsSheet(items, await readLastSold(legacy, db));
      datasets.push({
        id: 'items',
        title: 'Items & services',
        blurb: 'Products and services with prices, GST and HSN, as they were last sold.',
        count: items.length,
        preview: itemsPreview(itemsSheetRows),
        access: sales,
        targets: ready(sales, [{ entity: 'items', label: 'Items & services', sheet: itemsSheetRows }]),
      });
      await pushKind('invoices');
      const invoicesCancelled = await cancelledIn(legacy, db, 'dsalbasic');
      if (invoicesCancelled) skipped.push({ label: 'Cancelled invoices', count: invoicesCancelled, reason: 'They were cancelled in Elixir Books, so they are not brought over.' });

      datasets.push({
        id: 'suppliers',
        title: 'Suppliers',
        blurb: 'The people and businesses you buy from, with GSTIN, contact details and addresses.',
        count: suppliers.length,
        preview: contactsPreview(suppliers),
        access: buying,
        targets: ready(buying, [{ entity: 'contacts', label: 'Suppliers', sheet: contactsSheet(suppliers, 'Supplier') }]),
      });
      await pushKind('purchaseBills');
      const billsCancelled = (await cancelledIn(legacy, db, 'pbillbasic')) + (await cancelledIn(legacy, db, 'dpbasic').catch(() => 0));
      if (billsCancelled) skipped.push({ label: 'Cancelled purchase bills', count: billsCancelled, reason: 'They were cancelled in Elixir Books, so they are not brought over.' });

      // The rest of what the account holds. Each can be brought over; what the plan lacks is marked, not hidden.
      const payables = accessFor(plan, 'payables');
      const others = accessFor(plan, 'otherContacts');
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

      for (const kind of DOC_KINDS) if (kind.id !== 'invoices' && kind.id !== 'purchaseBills') await pushKind(kind.id);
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
      const rates = await readRatesUsed(legacy, db);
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
      // Who the documents of each side are made out to, across every page of them.
      const SELLING = ['invoices', 'quotations', 'salesReturns', 'salesOrders', 'proformas', 'deliveries', 'creditNotes', 'debitNotes'];
      const BUYING = ['purchaseBills', 'purchaseOrders', 'goodsReceipts', 'purchaseReturns', 'supplierDebitNotes', 'supplierCreditNotes'];
      const namedOn = async (ids: string[]) => partyNamesOf(legacy, db, ids.flatMap((id) => kindNamed(id).tables));
      const sellingNames = await namedOn(SELLING);
      const buyingNames = await namedOn(BUYING);
      const walkIns = (names: string[]) => {
        const seen = new Map<string, LegacyParty>();
        for (const name of names) if (!known.has(key(name)) && !seen.has(key(name))) seen.set(key(name), { id: `walk-in-${seen.size}`, name });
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
        const bothOf = (datasetId: string, names: Set<string>) => {
          for (const row of datasets.find((d) => d.id === datasetId)?.targets[0]?.sheet.rows.slice(1) ?? []) if (names.has(key(row[1] ?? ''))) row[0] = 'Both';
        };
        bothOf('customers', new Set(buyingNames.map(key)));
        bothOf('suppliers', new Set(sellingNames.map(key)));
      }
      addContacts('customers', walkIns(sellingNames), 'Customer');
      addContacts('suppliers', walkIns(buyingNames), 'Supplier');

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

