import { normalizeGstin } from '@esmart/core/domain/gstin';
import { api } from './api';
import { norm, type Env } from './kit';

export type PartyRef = { id: string; name: string; taxId?: string; kind: string };
export type ItemRef = { id: string; sku: string; name: string; unit: string; taxCategoryId: string; hsnCode?: string; trackInventory?: boolean; openingStockDate?: string | null };
export type AccountRef = { id: string; name: string; type: string; balanceMinor?: number };
export type CategoryRef = { id: string; name: string };

type Page<T> = { data?: T[]; nextCursor?: string | null };

/** Every page of a list the server hands out in pages. */
export async function all<T>(get: (cursor: string | undefined) => Promise<Page<T> | undefined>): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 500; guard++) {
    const page = await get(cursor);
    out.push(...(page?.data ?? []));
    if (!page?.nextCursor) break;
    cursor = page.nextCursor;
  }
  return out;
}

/**
 * A run checks or saves several sheets in one business, and most of them want the same long lists (every contact,
 * every item). They are read once for the run and shared; the run clears them at its start and after a sheet that adds
 * contacts, items or accounts, so what a later sheet sees is what is really there.
 */
const memo = new Map<string, Promise<unknown>>();
export const forgetLookups = () => memo.clear();
function once<T>(key: string, load: () => Promise<T>): Promise<T> {
  let p = memo.get(key) as Promise<T> | undefined;
  if (!p) {
    p = load().catch((err) => {
      memo.delete(key);
      throw err;
    });
    memo.set(key, p);
  }
  return p;
}

export const loadParties = (companyId: string): Promise<PartyRef[]> => once(`parties|${companyId}`, () => readParties(companyId));
async function readParties(companyId: string): Promise<PartyRef[]> {
  const rows = await all<PartyRef>(async (cursor) => (await api().GET('/companies/{companyId}/parties', { params: { path: { companyId }, query: { limit: 200, cursor } } })).data as Page<PartyRef> | undefined);
  return rows.map((p) => ({ id: p.id, name: p.name, taxId: p.taxId, kind: p.kind }));
}

export const loadItems = (companyId: string): Promise<ItemRef[]> => once(`items|${companyId}`, () => readItems(companyId));
async function readItems(companyId: string): Promise<ItemRef[]> {
  const rows = await all<ItemRef>(async (cursor) => (await api().GET('/companies/{companyId}/items', { params: { path: { companyId }, query: { limit: 200, cursor } } })).data as Page<ItemRef> | undefined);
  return rows.map((i) => ({ id: i.id, sku: i.sku, name: i.name, unit: i.unit, taxCategoryId: i.taxCategoryId, hsnCode: i.hsnCode, trackInventory: i.trackInventory, openingStockDate: i.openingStockDate }));
}

export async function loadAccounts(companyId: string): Promise<AccountRef[]> {
  const res = await api().GET('/companies/{companyId}/payment-accounts', { params: { path: { companyId } } });
  return ((res.data as { data?: (AccountRef & { currentBalance?: { minor?: number } })[] } | undefined)?.data ?? []).map((a) => ({ id: a.id, name: a.name, type: a.type, balanceMinor: a.currentBalance?.minor }));
}

export async function loadCategories(companyId: string): Promise<CategoryRef[]> {
  const res = await api().GET('/companies/{companyId}/expense-categories', { params: { path: { companyId } } });
  return ((res.data as { data?: CategoryRef[] } | undefined)?.data ?? []).map((c) => ({ id: c.id, name: c.name }));
}

/**
 * Whether the books already hold a document of this kind with this number for this contact. The list does not
 * show the number a document had where it came from, so a contact that has documents is searched by number
 * and each hit is opened to compare. A contact with none costs nothing. Cancelled ones don't count.
 */
export async function documentChecker(companyId: string, kind: 'invoice' | 'purchaseBill' | 'quote' | 'creditNote' | 'purchaseOrder' | 'salesOrder' | 'proforma' | 'delivery' | 'goodsReceipt' | 'purchaseReturn' | 'debitNote' | 'supplierDebitNote' | 'supplierCreditNote'): Promise<(partyId: string, number: string) => Promise<boolean>> {
  type Row = { id: string; number?: string; partyId?: string; reference?: string; supplierDocNumber?: string; status?: string };
  const rows = await all<Row>(async (cursor) => (await api().GET('/companies/{companyId}/documents', { params: { path: { companyId }, query: { kind: [kind], limit: 200, cursor } as never } })).data as Page<Row> | undefined);
  const byParty = new Map<string, Row[]>();
  for (const r of rows) {
    if (!r.partyId || r.status === 'cancelled' || r.status === 'rejected') continue;
    byParty.set(r.partyId, [...(byParty.get(r.partyId) ?? []), r]);
  }
  // The list carries the number a document had where it came from, so every check is made here, in memory. An older
  // server leaves it out: then a contact's documents are searched and opened one by one, as before.
  const listHasReference = rows.some((r) => r.reference !== undefined);
  return async (partyId, number) => {
    const mine = byParty.get(partyId);
    if (!mine?.length) return false;
    const n = norm(number);
    if (mine.some((d) => norm(d.number ?? '') === n || (d.reference && norm(d.reference) === n) || (d.supplierDocNumber && norm(d.supplierDocNumber) === n))) return true;
    if (listHasReference) return false;
    const found = (await api().GET('/companies/{companyId}/documents', { params: { path: { companyId }, query: { kind: [kind], partyId, q: number, limit: 100 } as never } })).data as Page<Row> | undefined;
    for (const hit of found?.data ?? []) {
      if (hit.status === 'cancelled' || hit.status === 'rejected') continue;
      const full = (await api().GET('/companies/{companyId}/documents/{id}', { params: { path: { companyId, id: hit.id } } })).data as { reference?: string } | undefined;
      if (full?.reference && norm(full.reference) === n) return true;
    }
    return false;
  };
}

type Counted = Map<string, number>;
const bump = (m: Counted, key: string) => m.set(key, (m.get(key) ?? 0) + 1);

/** Uses up one earlier match for a key: true while the books still hold one the file's row can be. */
export function takeMatch(m: Counted, key: string): boolean {
  const n = m.get(key) ?? 0;
  if (n <= 0) return false;
  m.set(key, n - 1);
  return true;
}

/**
 * How many payments the books already hold for each "direction | date | amount | contact | reference", between
 * two dates. A count, not a yes/no: two real payments alike in every way are two rows, and a file holding both
 * is only called imported once the books hold both.
 */
export async function loadPaymentCounts(companyId: string, from: string, to: string): Promise<Counted> {
  type Row = { direction: string; partyId: string; date: string; amount: { minor: number }; reference?: string };
  const rows = await all<Row>(async (cursor) => (await api().GET('/companies/{companyId}/payments', { params: { path: { companyId }, query: { from, to, limit: 200, cursor } as never } })).data as Page<Row> | undefined);
  const out: Counted = new Map();
  for (const r of rows) bump(out, `${r.direction}|${r.date}|${r.amount.minor}|${r.partyId}|${norm(r.reference ?? '')}`);
  return out;
}

/** The same for expenses: "date | category | amount | reference | notes". */
export async function loadExpenseCounts(companyId: string, from: string, to: string): Promise<Counted> {
  type Row = { categoryId: string; date: string; amount: { minor: number }; reference?: string; notes?: string };
  const rows = await all<Row>(async (cursor) => (await api().GET('/companies/{companyId}/expenses', { params: { path: { companyId }, query: { from, to, limit: 200, cursor } as never } })).data as Page<Row> | undefined);
  const out: Counted = new Map();
  for (const r of rows) bump(out, `${r.date}|${r.categoryId}|${r.amount.minor}|${norm(r.reference ?? '')}|${norm(r.notes ?? '')}`);
  return out;
}

/** A name or GSTIN in a sheet, found among the business's contacts. A GSTIN wins; a name must match only one. */
/**
 * The contacts by GSTIN (the first with each, as a search from the top finds it) and by name (every one with it, in
 * order), made once for each list, so finding the contact for each of many thousand rows does not look through every
 * contact each time. A list is never changed once read, so its index stays true.
 */
const partyIndex = new WeakMap<PartyRef[], { byGstin: Map<string, PartyRef>; byName: Map<string, PartyRef[]> }>();
function indexOf(parties: PartyRef[]) {
  let index = partyIndex.get(parties);
  if (!index) {
    index = { byGstin: new Map(), byName: new Map() };
    for (const p of parties) {
      const g = p.taxId ? normalizeGstin(p.taxId) : '';
      if (g && !index.byGstin.has(g)) index.byGstin.set(g, p);
      const key = p.name.trim().toLowerCase();
      index.byName.set(key, [...(index.byName.get(key) ?? []), p]);
    }
    partyIndex.set(parties, index);
  }
  return index;
}

export function findParty(parties: PartyRef[], name: string, gstin?: string): { party?: PartyRef; problem?: string } {
  const index = indexOf(parties);
  const g = gstin ? normalizeGstin(gstin) : '';
  if (g) {
    const hit = index.byGstin.get(g);
    if (hit) return { party: hit };
  }
  const n = name.trim().toLowerCase();
  if (!n) return { problem: 'No customer or supplier named' };
  const named = index.byName.get(n) ?? [];
  if (named.length === 1) return { party: named[0] };
  if (named.length > 1) return { problem: `More than one contact is called ${name}. Add the GSTIN column to tell them apart` };
  return { problem: `No contact called ${name}` };
}

/** What the run adds, in the form lookups compare: lower-case names and upper-case GSTINs. */
export const partyKey = (name: string) => name.trim().toLowerCase();

/**
 * Why a contact a sheet refers to could not be found. If the same file's contacts sheet tried to add it
 * and was refused, that is the reason; otherwise the plain "no contact called".
 */
export function missingParty(env: Env, name: string, gstin: string | undefined, problem: string | undefined): string {
  const why = env.rejected.parties.get(partyKey(name)) ?? (gstin ? env.rejected.parties.get(normalizeGstin(gstin)) : undefined);
  if (why) return `${name || gstin} was not added from the Contacts sheet: ${why}`;
  return problem ?? 'The contact was not found';
}

/**
 * The issued invoices (or bills) of a business that still have something owing, by contact and the number they carry
 * or the number they had where they came from. A draft cannot be settled by a payment, so it is not here.
 */
export async function loadOpenDocuments(companyId: string, kind: 'invoice' | 'purchaseBill'): Promise<Map<string, { id: string; outstandingMinor: number }>> {
  type Row = { id: string; number?: string; partyId?: string; reference?: string; status?: string; outstanding?: { minor?: number } };
  const rows = await all<Row>(async (cursor) => (await api().GET('/companies/{companyId}/documents', { params: { path: { companyId }, query: { kind: [kind], limit: 200, cursor } as never } })).data as Page<Row> | undefined);
  const out = new Map<string, { id: string; outstandingMinor: number }>();
  for (const r of rows) {
    if (!r.partyId || r.status === 'draft' || r.status === 'cancelled' || r.status === 'rejected') continue;
    const outstandingMinor = r.outstanding?.minor ?? 0;
    if (outstandingMinor <= 0) continue;
    for (const key of [r.reference, r.number]) if (key) out.set(`${r.partyId}|${norm(key)}`, { id: r.id, outstandingMinor });
  }
  return out;
}
