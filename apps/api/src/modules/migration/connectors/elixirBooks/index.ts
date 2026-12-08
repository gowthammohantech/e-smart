import { ApiError, notFound, upstream } from '../../../../http/errors';
import { openConnection, sealConnection } from '../../connection';
import { wantedFor } from '../../plans';
import type { Connector, ConnectorContext, Dataset, Extraction } from '../types';
import { TENANT_DB, openLegacy, type Legacy } from './legacyDb';
import { contactsPreview, contactsSheet, invoicesPreview, itemsPreview, itemsSheet, openingsSheet, salesSheet, type LegacyInvoice, type LegacyItem, type LegacyLine, type LegacyParty } from './shape';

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

async function readParties(legacy: Legacy, db: string): Promise<LegacyParty[]> {
  const L = tenantTable(db, 'ledgercreation');
  const rows = await legacy.query<Row>(
    `SELECT l.ledgercreationid AS id, l.accountname AS name, l.gstno, l.panno, COALESCE(NULLIF(l.email, ''), l.emailid) AS email, l.mobileno AS phone,
            l.add1, l.add2, l.add3, l.pincode AS pin, c.cityname AS city, s.statesname AS state, l.creditamt, l.creditdays
       FROM ${L} l
       LEFT JOIN ${tenantTable(db, 'citydetail')} c ON c.citydetailid = l.cityname
       LEFT JOIN ${tenantTable(db, 'statedetail')} s ON s.statedetailid = l.statename
      WHERE (l.partycat = 'CUSTOMER' AND COALESCE(l.is_cancelled, 'F') <> 'T' AND COALESCE(l.activeyn, 'YES') = 'YES')
         OR l.ledgercreationid IN (SELECT partyid FROM ${tenantTable(db, 'dsalbasic')} WHERE COALESCE(is_cancelled, 'F') <> 'T')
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
  const rows = await legacy.query<Row>(
    `SELECT itemmasterid AS id, itemid AS code, itemdesc AS name, gsgroup AS kind, sellingrate, purchaserate
       FROM ${tenantTable(db, 'itemmaster')}
      WHERE COALESCE(is_cancelled, 'F') <> 'T' AND COALESCE(activeyn, 'YES') = 'YES'
      ORDER BY itemdesc`,
  );
  return rows.map((r) => ({ id: str(r.id), code: str(r.code), name: str(r.name), kind: str(r.kind), salePrice: num(r.sellingrate), purchasePrice: num(r.purchaserate) }));
}

async function readInvoices(legacy: Legacy, db: string): Promise<{ invoices: LegacyInvoice[]; lines: LegacyLine[]; cancelled: number; beyondCeiling: number }> {
  const B = tenantTable(db, 'dsalbasic');
  const headers = await legacy.query<Row>(
    `SELECT b.dsalbasicid AS id, b.docid AS number, DATE_FORMAT(b.docdate, '%Y-%m-%d') AS date, COALESCE(NULLIF(l.accountname, ''), b.partyname) AS party,
            COALESCE(NULLIF(b.gstno, ''), l.gstno) AS gstin, b.refno AS reference, b.typeofpay AS paymentType, l.creditdays, b.net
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

/** The platform's tables are a fixed set; a database that lacks one, or one of its columns, is not a business we can read. */
const isUnexpectedLayout = (err: unknown) => ['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'].includes((err as { code?: string })?.code ?? '');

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
    const wanted = wantedFor(plan);
    const legacy = await openLegacy(ctx.deps.config.LEGACY_BOOKS_DATABASE_URL, ctx.log);
    try {
      const datasets: Dataset[] = [];
      const skipped: Extraction['skipped'] = [];
      const parties = wanted.customers ? await readParties(legacy, db) : [];
      const invoices = wanted.salesInvoices ? await readInvoices(legacy, db) : { invoices: [], lines: [], cancelled: 0, beyondCeiling: 0 };
      const items = wanted.items ? await readItems(legacy, db) : [];

      if (wanted.customers) {
        datasets.push({
          id: 'customers',
          title: 'Customers',
          blurb: 'Names, GSTIN, contact details, addresses and credit terms.',
          count: parties.length,
          preview: contactsPreview(parties),
          targets: [{ entity: 'contacts', label: 'Customers', sheet: contactsSheet(parties) }],
        });
      }
      if (wanted.items) {
        const sheet = itemsSheet(items, invoices.lines);
        datasets.push({
          id: 'items',
          title: 'Items & services',
          blurb: 'Products and services with prices, GST and HSN, as they were last sold.',
          count: items.length,
          preview: itemsPreview(sheet),
          targets: [{ entity: 'items', label: 'Items & services', sheet }],
        });
      }
      if (wanted.salesInvoices) {
        datasets.push({
          id: 'invoices',
          title: 'Sales invoices',
          blurb: 'Every invoice you raised, with its lines, under its original number and date.',
          count: invoices.invoices.length,
          preview: invoicesPreview(invoices.invoices),
          targets: [
            {
              entity: 'sales',
              label: 'As normal invoices',
              hint: 'Saved as invoices with their original numbers, dates and lines. You can keep them as drafts to look over, or issue them.',
              sheet: salesSheet(invoices.invoices, invoices.lines),
            },
            {
              entity: 'openings',
              label: 'As opening balances',
              hint: 'Saved as what customers owe you, invoice by invoice, for the full invoice amount. Nothing is posted as a new sale.',
              sheet: openingsSheet(invoices.invoices),
            },
          ],
        });
        if (invoices.cancelled) skipped.push({ label: 'Cancelled invoices', count: invoices.cancelled, reason: 'They were cancelled in Elixir Books, so they are not brought over.' });
        if (invoices.beyondCeiling) skipped.push({ label: 'Invoices past the first 20,000', count: invoices.beyondCeiling, reason: 'Too many to read in one go.' });
      }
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

