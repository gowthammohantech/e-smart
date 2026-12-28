import { and, asc, eq, inArray, isNotNull, ne, or, sql } from 'drizzle-orm';
import type { Schema } from '@esmart/api-contract';
import {
  WAREHOUSE_CODE,
  WAREHOUSE_TYPES,
  canShare,
  cleanWarehouseCode,
  closedForIncoming,
  isIncoming,
  lockedWarehouseChanges,
  needsAddress,
  needsParty,
  storageAllowed,
  typeAllowed,
  warehouseRole,
  type StorageType,
  type WarehouseType,
} from '@esmart/core/domain/warehouses';
import { schema } from '@esmart/db';
import { defineHandlers, type AuthUser } from '../../context';
import { checkIfMatch, setEtag } from '../../http/etag';
import { conflict, invalid, notFound, preconditionFailed, unprocessable, type Issue } from '../../http/errors';
import type { DbOrTx } from '../../lib/audit';
import { newId } from '../../lib/ids';
import { addressFrom, addressTo, compact, requiredAddressFrom, versioned } from '../../lib/wire';
import { audit } from '../settings/shared';

const W = schema.warehouses;
const WB = schema.warehouseBranches;
const B = schema.branches;
const M = schema.stockMovements;
const D = schema.documents;
const L = schema.documentLines;
export type WarehouseRow = typeof W.$inferSelect;
type LinkRow = typeof WB.$inferSelect;
type BranchRow = typeof B.$inferSelect;
type CompanyLike = { id: string; taxIdentifier: string | null };

export function warehouseToWire(row: WarehouseRow, links: LinkRow[], extra: { used?: boolean; stock?: number } = {}): Schema<'Warehouse'> {
  return compact({
    id: row.id,
    companyId: row.companyId,
    branchId: row.branchId,
    code: row.code,
    name: row.name,
    type: row.type,
    storage: row.storage,
    validTill: row.validTill,
    partyId: row.partyId,
    phone: row.phone,
    address: addressFrom(row, 'address'),
    active: row.active,
    branches: links.filter((l) => l.warehouseId === row.id).map((l) => ({ branchId: l.branchId, receiving: l.receiving, delivery: l.delivery })),
    used: extra.used,
    stock: extra.stock,
    ...versioned(row),
  });
}

/** Warehouses (any, or these) that stock has moved through or a document names: WH-08 locks them. */
async function usedIds(db: DbOrTx, companyId: string, ids?: string[]): Promise<Set<string>> {
  if (ids && !ids.length) return new Set();
  const [moved, headers, lines, transfers] = await Promise.all([
    db.selectDistinct({ id: M.warehouseId }).from(M).where(and(eq(M.companyId, companyId), ids ? inArray(M.warehouseId, ids) : undefined)),
    db.selectDistinct({ id: D.warehouseId }).from(D).where(and(eq(D.companyId, companyId), isNotNull(D.warehouseId), ids ? inArray(D.warehouseId, ids) : undefined)),
    db
      .selectDistinct({ id: L.warehouseId })
      .from(L)
      .innerJoin(D, eq(D.id, L.documentId))
      .where(and(eq(D.companyId, companyId), isNotNull(L.warehouseId), ids ? inArray(L.warehouseId, ids) : undefined)),
    db
      .selectDistinct({ id: schema.stockTransfers.toWarehouseId })
      .from(schema.stockTransfers)
      .where(and(eq(schema.stockTransfers.companyId, companyId), ids ? inArray(schema.stockTransfers.toWarehouseId, ids) : undefined)),
  ]);
  return new Set([...moved, ...headers, ...lines, ...transfers].map((r) => r.id).filter((x): x is string => !!x));
}

/** Units on hand per warehouse, every item together. */
async function stockByWarehouse(db: DbOrTx, companyId: string, ids?: string[]): Promise<Map<string, number>> {
  if (ids && !ids.length) return new Map();
  const rows = await db
    .select({ id: M.warehouseId, q: sql<string>`coalesce(sum(${M.quantity}), 0)` })
    .from(M)
    .where(and(eq(M.companyId, companyId), ids ? inArray(M.warehouseId, ids) : undefined))
    .groupBy(M.warehouseId);
  return new Map(rows.map((r) => [r.id, Number(r.q)]));
}

/** Drafts that name the warehouse, on the header or a line: it can't change type or close under them. */
async function openDocuments(db: DbOrTx, companyId: string, id: string): Promise<number> {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(D)
    .where(and(eq(D.companyId, companyId), eq(D.status, 'draft'), or(eq(D.warehouseId, id), sql`exists (select 1 from document_lines l where l.document_id = ${D.id} and l.warehouse_id = ${id})`)));
  return r?.n ?? 0;
}

async function linksOf(db: DbOrTx, companyId: string, warehouseIds?: string[]): Promise<LinkRow[]> {
  if (warehouseIds && !warehouseIds.length) return [];
  return db
    .select()
    .from(WB)
    .where(and(eq(WB.companyId, companyId), warehouseIds ? inArray(WB.warehouseId, warehouseIds) : undefined));
}

async function find(db: DbOrTx, companyId: string, id: string): Promise<WarehouseRow> {
  const [row] = await db.select().from(W).where(and(eq(W.companyId, companyId), eq(W.id, id)));
  if (!row) throw notFound('Warehouse');
  return row;
}

async function wireOf(db: DbOrTx, companyId: string, row: WarehouseRow): Promise<Schema<'Warehouse'>> {
  const [links, used, stock] = await Promise.all([linksOf(db, companyId, [row.id]), usedIds(db, companyId, [row.id]), stockByWarehouse(db, companyId, [row.id])]);
  return warehouseToWire(row, links, { used: used.has(row.id), stock: stock.get(row.id) ?? 0 });
}

/** The GSTIN a branch works under: its own, else the company's. */
const gstinOf = (branch: Pick<BranchRow, 'gstin'>, company: CompanyLike) => branch.gstin ?? company.taxIdentifier ?? null;

/**
 * The columns a warehouse body asks for, checked against WH-01, WH-02, WH-10 and the country rules:
 * TRANSIT is always LOGICAL; a real place needs its address (a LOGICAL one takes its branch's); TEMPORARY
 * needs Valid Till; EXTERNAL needs its party; in India the address is in the state of the branch's GSTIN
 * (a job worker's may be elsewhere).
 */
async function columns(db: DbOrTx, company: CompanyLike, body: Schema<'Warehouse'>) {
  const code = cleanWarehouseCode(body.code ?? '');
  if (!WAREHOUSE_CODE.test(code)) throw invalid('code', 'Use up to 20 letters, digits and dashes, like CHN-MAIN');
  const name = body.name?.trim() ?? '';
  if (!name) throw invalid('name', 'Name is required');
  if (name.length > 100) throw invalid('name', 'At most 100 characters');
  const type = body.type as WarehouseType;
  if (!WAREHOUSE_TYPES.includes(type)) throw invalid('type', 'Choose a warehouse type from the list');
  const storage: StorageType = type === 'transit' ? 'logical' : (body.storage as StorageType);
  if (!storageAllowed(type, storage)) {
    throw invalid('storage', storage === 'logical' ? 'Logical storage is only for Transit, Quarantine, Reject, Scrap, Packing, Service and Internal' : 'Transit is always logical storage');
  }
  const [branch] = await db.select().from(B).where(and(eq(B.companyId, company.id), eq(B.id, body.branchId)));
  if (!branch) throw invalid('branchId', 'No such branch in this company');

  const validTill = storage === 'temporary' ? (body.validTill ?? null) : null;
  if (storage === 'temporary' && !validTill) throw invalid('validTill', 'Temporary storage needs a Valid Till date');

  let partyId: string | null = null;
  if (needsParty(type)) {
    if (!body.partyId) throw invalid('partyId', 'Pick who holds the stock: an external warehouse is run by a job worker or a landlord');
    const [party] = await db.select({ id: schema.parties.id }).from(schema.parties).where(and(eq(schema.parties.companyId, company.id), eq(schema.parties.id, body.partyId)));
    if (!party) throw invalid('partyId', 'No such party in this company');
    partyId = party.id;
  }

  let address = needsAddress(storage) ? body.address : requiredAddressFrom(branch, 'address');
  if (needsAddress(storage)) {
    if (!address?.line1?.trim() || !address.city?.trim() || !address.postalCode?.trim() || !address.state?.trim()) {
      throw invalid('address.line1', 'A real place needs its address: line 1, city, state and postal code');
    }
    address = { ...address, country: address.country || branch.addressCountry.trim() };
    const gstin = gstinOf(branch, company);
    // A job worker's or landlord's place may be in another state; ours must be in the branch's registration.
    if (type !== 'external' && address.country === 'IN' && gstin && address.stateCode && gstin.slice(0, 2) !== address.stateCode) {
      throw invalid('address.stateCode', "The warehouse must be in the state of the branch's GSTIN; one in another state needs a branch with its own GSTIN");
    }
  }
  return {
    branch,
    cols: {
      branchId: branch.id,
      code,
      name,
      type,
      storage,
      validTill,
      partyId,
      phone: body.phone?.trim() || null,
      ...addressTo('address', address ?? null),
      active: body.active ?? true,
    },
  };
}

type Wanted = { branchId: string; receiving: boolean; delivery: boolean };

/**
 * The branches a warehouse is to have: the owner always; others only of the owner's GSTIN (WH-09). A
 * default tick is only for a role the type allows (WH-01) and only on an active warehouse.
 */
async function wantedLinks(db: DbOrTx, company: CompanyLike, owner: BranchRow, type: WarehouseType, active: boolean, sent: Schema<'Warehouse'>['branches'], kept: LinkRow[] | null): Promise<Wanted[]> {
  const list: Wanted[] = sent
    ? sent.map((b) => ({ branchId: b.branchId, receiving: !!b.receiving, delivery: !!b.delivery }))
    : (kept?.map((l) => ({ branchId: l.branchId, receiving: l.receiving, delivery: l.delivery })) ?? []);
  if (!list.some((l) => l.branchId === owner.id)) list.unshift({ branchId: owner.id, receiving: false, delivery: false });
  const ids = [...new Set(list.map((l) => l.branchId))];
  const branches = await db.select().from(B).where(and(eq(B.companyId, company.id), inArray(B.id, ids)));
  const out: Wanted[] = [];
  for (const [i, l] of list.entries()) {
    if (out.some((o) => o.branchId === l.branchId)) continue;
    const b = branches.find((x) => x.id === l.branchId);
    if (!b) throw invalid(`branches[${i}].branchId`, 'No such branch in this company');
    if (b.id !== owner.id && !canShare(gstinOf(owner, company), gstinOf(b, company))) {
      throw invalid(`branches[${i}].branchId`, `${b.name} has another GSTIN: a warehouse is shared only within one registration`, 'WAREHOUSE_SHARED_GSTIN');
    }
    if (l.receiving && !(active && typeAllowed(type, 'receipt', { imports: false }))) throw invalid(`branches[${i}].receiving`, 'Only an active warehouse that takes goods in can be the default for receiving');
    if (l.delivery && !(active && typeAllowed(type, 'delivery', { exports: false }))) throw invalid(`branches[${i}].delivery`, 'Only an active warehouse that sends goods out can be the default for delivery');
    out.push(l);
  }
  return out;
}

/**
 * Writes a warehouse's branches. A tick unticks the branch's old default of that kind (WH-08), and that
 * warehouse is recorded as changed too, so every device sees the move.
 */
async function writeLinks(tx: DbOrTx, user: AuthUser, companyId: string, warehouseId: string, wanted: Wanted[]) {
  const touched = new Set<string>();
  for (const tick of ['receiving', 'delivery'] as const) {
    const branchIds = wanted.filter((w) => w[tick]).map((w) => w.branchId);
    if (!branchIds.length) continue;
    const old = await tx
      .update(WB)
      .set(tick === 'receiving' ? { receiving: false } : { delivery: false })
      .where(and(eq(WB.companyId, companyId), inArray(WB.branchId, branchIds), eq(WB[tick], true), ne(WB.warehouseId, warehouseId)))
      .returning({ warehouseId: WB.warehouseId });
    old.forEach((o) => touched.add(o.warehouseId));
  }
  await tx.delete(WB).where(eq(WB.warehouseId, warehouseId));
  if (wanted.length) await tx.insert(WB).values(wanted.map((w) => ({ warehouseId, branchId: w.branchId, companyId, receiving: w.receiving, delivery: w.delivery })));
  for (const id of touched) {
    const [before] = await tx.select().from(W).where(eq(W.id, id));
    if (!before) continue;
    const [after] = await tx.update(W).set({ version: before.version + 1, updatedAt: new Date() }).where(eq(W.id, id)).returning();
    await audit(tx, user, companyId, 'warehouse', 'updated', after, after.code, { after: warehouseToWire(after, await linksOf(tx, companyId, [id])) });
  }
}

async function assertCodeFree(db: DbOrTx, companyId: string, code: string, exceptId?: string) {
  const [dupe] = await db
    .select({ id: W.id })
    .from(W)
    .where(and(eq(W.companyId, companyId), sql`upper(${W.code}) = ${code}`, exceptId ? ne(W.id, exceptId) : undefined));
  if (dupe) throw conflict('WAREHOUSE_CODE_TAKEN', `Another warehouse already uses the Warehouse Id. ${code}`);
}

/**
 * The warehouse a branch's stock goes to when a document or count names none: its default for the
 * direction, else the first it owns (never TRANSIT).
 */
export async function branchDefault(db: DbOrTx, companyId: string, branchId: string, incoming: boolean): Promise<string | null> {
  const [ticked] = await db
    .select({ id: WB.warehouseId })
    .from(WB)
    .innerJoin(W, eq(W.id, WB.warehouseId))
    .where(and(eq(WB.companyId, companyId), eq(WB.branchId, branchId), eq(incoming ? WB.receiving : WB.delivery, true), eq(W.active, true)));
  if (ticked) return ticked.id;
  const [owned] = await db
    .select({ id: W.id })
    .from(W)
    .where(and(eq(W.companyId, companyId), eq(W.branchId, branchId), ne(W.type, 'transit'), eq(W.active, true)))
    .orderBy(asc(W.createdAt), asc(W.id))
    .limit(1);
  return owned?.id ?? null;
}

/** Whether a branch may use a warehouse: it owns it, or it is shared with it. */
export async function usableByBranch(db: DbOrTx, companyId: string, warehouseId: string, branchId: string): Promise<WarehouseRow | null> {
  const [row] = await db.select().from(W).where(and(eq(W.companyId, companyId), eq(W.id, warehouseId)));
  if (!row) return null;
  if (row.branchId === branchId) return row;
  const [link] = await db.select({ id: WB.warehouseId }).from(WB).where(and(eq(WB.warehouseId, warehouseId), eq(WB.branchId, branchId)));
  return link ? row : null;
}

/** The branch's TRANSIT warehouse, made the first time a transfer needs it (WH-06). */
export async function ensureTransit(tx: DbOrTx, user: AuthUser, company: CompanyLike, branch: BranchRow): Promise<WarehouseRow> {
  const [have] = await tx
    .select()
    .from(W)
    .where(and(eq(W.companyId, company.id), eq(W.branchId, branch.id), eq(W.type, 'transit'), eq(W.active, true)))
    .orderBy(asc(W.createdAt))
    .limit(1);
  if (have) return have;
  let code = `${branch.code}-TRN`;
  for (let n = 2; ; n++) {
    const [taken] = await tx.select({ id: W.id }).from(W).where(and(eq(W.companyId, company.id), sql`upper(${W.code}) = ${code}`));
    if (!taken) break;
    code = `${branch.code}-TRN${n}`;
  }
  const [created] = await tx
    .insert(W)
    .values({ id: newId('whs'), companyId: company.id, branchId: branch.id, code, name: `${branch.name.slice(0, 90)} Transit`, type: 'transit', storage: 'logical', ...addressTo('address', requiredAddressFrom(branch, 'address')) })
    .returning();
  await tx.insert(WB).values({ warehouseId: created.id, branchId: branch.id, companyId: company.id });
  await audit(tx, user, company.id, 'warehouse', 'created', created, created.code, { after: warehouseToWire(created, await linksOf(tx, company.id, [created.id])) });
  return created;
}

/** Records the warehouses a new branch was given (by the database, as it was inserted), for every device to sync. */
export async function auditBranchWarehouses(tx: DbOrTx, user: AuthUser, companyId: string, branchId: string) {
  const rows = await tx.select().from(W).where(and(eq(W.companyId, companyId), eq(W.branchId, branchId)));
  const links = await linksOf(tx, companyId, rows.map((r) => r.id));
  for (const r of rows) await audit(tx, user, companyId, 'warehouse', 'created', r, r.code, { after: warehouseToWire(r, links) });
}

/**
 * Before a branch goes: its warehouses and its places on shared ones. Refused (a name for the 409) when
 * stock has moved through a warehouse it owns, or a document names one.
 */
export async function releaseBranchWarehouses(tx: DbOrTx, companyId: string, branchId: string): Promise<string | null> {
  const owned = await tx.select({ id: W.id }).from(W).where(and(eq(W.companyId, companyId), eq(W.branchId, branchId)));
  if ((await usedIds(tx, companyId, owned.map((o) => o.id))).size) return 'warehouses in use';
  await tx.delete(WB).where(and(eq(WB.companyId, companyId), eq(WB.branchId, branchId)));
  if (owned.length) await tx.delete(W).where(inArray(W.id, owned.map((o) => o.id)));
  return null;
}

/**
 * The warehouses a document names, on its header and lines, checked: this company's, the branch's own or
 * shared with it, active, of a type its role allows (WH-01: TRANSIT never by hand but on an import
 * receipt), and for goods coming in not a temporary place past its Valid Till (WH-02).
 */
export async function documentWarehouseIssues(
  db: DbOrTx,
  companyId: string,
  a: { kind: string; branchId: string | null; date: string; imports: boolean; exports: boolean; headerId: string | null; lineIds: (string | null | undefined)[] },
): Promise<Issue[]> {
  const named: [field: string, id: string][] = [
    ...(a.headerId ? [['warehouseId', a.headerId] as [string, string]] : []),
    ...a.lineIds.flatMap((id, i) => (id ? [[`lines[${i}].warehouseId`, id] as [string, string]] : [])),
  ];
  if (!named.length) return [];
  const role = warehouseRole(a.kind);
  // One that moves no stock keeps none: a warehouse copied from its source is dropped when it is saved.
  if (!role) return [];
  const ids = [...new Set(named.map(([, id]) => id))];
  const rows = await db.select().from(W).where(and(eq(W.companyId, companyId), inArray(W.id, ids)));
  const links = a.branchId ? await db.select().from(WB).where(and(eq(WB.branchId, a.branchId), inArray(WB.warehouseId, ids))) : [];
  const issues: Issue[] = [];
  for (const [field, id] of named) {
    const w = rows.find((r) => r.id === id);
    const say = (message: string) => issues.push({ field, message, severity: 'blocking' });
    if (!w) say('No such warehouse in this company');
    else if (a.branchId && w.branchId !== a.branchId && !links.some((l) => l.warehouseId === id)) say(`${w.code} is not a warehouse of this branch`);
    else if (!w.active) say(`${w.code} is inactive`);
    else if (!typeAllowed(w.type, role, a)) say(w.type === 'transit' ? 'Transit is filled in by transfers; pick another warehouse' : `A ${w.type} warehouse can't be used on this document`);
    else if (isIncoming(role) && closedForIncoming(w, a.date)) say(`${w.code} takes no goods in after ${w.validTill}`);
  }
  return issues;
}

/** The address a document prints for its warehouse (WH-07), kept on it as it was: a LOGICAL one gives its branch's. */
type Snapshot = NonNullable<(typeof D.$inferSelect)['warehouseAddress']>;
export async function warehouseSnapshot(db: DbOrTx, companyId: string, warehouseId: string | null): Promise<Snapshot | null> {
  if (!warehouseId) return null;
  const [w] = await db.select().from(W).where(and(eq(W.companyId, companyId), eq(W.id, warehouseId)));
  if (!w) return null;
  let a = addressFrom(w, 'address');
  if (!needsAddress(w.storage) || !a) {
    const [b] = await db.select().from(B).where(eq(B.id, w.branchId));
    a = b ? requiredAddressFrom(b, 'address') : a;
  }
  return compact({ code: w.code, name: w.name, line1: a?.line1, line2: a?.line2, city: a?.city, state: a?.state, stateCode: a?.stateCode, postalCode: a?.postalCode, country: a?.country, phone: w.phone ?? undefined }) as Snapshot;
}

/** Warehouses: listWarehouses, createWarehouse, saveWarehouse, removeWarehouse. */
export const warehouseHandlers = defineHandlers({
  async listWarehouses(ctx) {
    const rows = await ctx.db.select().from(W).where(eq(W.companyId, ctx.company.id)).orderBy(asc(W.code), asc(W.id));
    const [links, used, stock] = await Promise.all([linksOf(ctx.db, ctx.company.id), usedIds(ctx.db, ctx.company.id), stockByWarehouse(ctx.db, ctx.company.id)]);
    return { data: rows.map((r) => warehouseToWire(r, links, { used: used.has(r.id), stock: stock.get(r.id) ?? 0 })) };
  },

  async createWarehouse(ctx) {
    const { branch, cols } = await columns(ctx.db, ctx.company, ctx.body);
    const row = await ctx.db.transaction(async (tx) => {
      await assertCodeFree(tx, ctx.company.id, cols.code);
      const wanted = await wantedLinks(tx, ctx.company, branch, cols.type, cols.active, ctx.body.branches, null);
      const [created] = await tx.insert(W).values({ id: newId('whs'), companyId: ctx.company.id, ...cols }).returning();
      await writeLinks(tx, ctx.user, ctx.company.id, created.id, wanted);
      await audit(tx, ctx.user, ctx.company.id, 'warehouse', 'created', created, created.code, { after: warehouseToWire(created, await linksOf(tx, ctx.company.id, [created.id])) });
      return created;
    });
    setEtag(ctx.reply, row.version);
    return wireOf(ctx.db, ctx.company.id, row);
  },

  async saveWarehouse(ctx) {
    const current = await find(ctx.db, ctx.company.id, ctx.params.id);
    checkIfMatch(ctx.req, current.version);
    const { branch, cols } = await columns(ctx.db, ctx.company, ctx.body);
    const row = await ctx.db.transaction(async (tx) => {
      const kept = await linksOf(tx, ctx.company.id, [current.id]);
      const used = (await usedIds(tx, ctx.company.id, [current.id])).has(current.id);
      const stock = (await stockByWarehouse(tx, ctx.company.id, [current.id])).get(current.id) ?? 0;
      const locked = lockedWarehouseChanges(current, cols, {
        used,
        stock,
        openDocuments: used ? await openDocuments(tx, ctx.company.id, current.id) : 0,
        isDefault: kept.some((l) => l.receiving || l.delivery),
      });
      if (locked.length) throw unprocessable(locked.map((i) => ({ field: i.field, message: i.message, severity: 'blocking' as const })), locked[0].code);
      if (cols.code !== cleanWarehouseCode(current.code)) await assertCodeFree(tx, ctx.company.id, cols.code, current.id);
      // A warehouse made inactive stops being anyone's default.
      const sent = cols.active ? ctx.body.branches : (ctx.body.branches ?? kept).map((l) => ({ branchId: l.branchId, receiving: false, delivery: false }));
      const wanted = await wantedLinks(tx, ctx.company, branch, cols.type, cols.active, sent, kept);
      const [updated] = await tx
        .update(W)
        .set({ ...cols, version: current.version + 1, updatedAt: ctx.now })
        .where(and(eq(W.id, current.id), eq(W.version, current.version)))
        .returning();
      if (!updated) throw preconditionFailed();
      await writeLinks(tx, ctx.user, ctx.company.id, updated.id, wanted);
      await audit(tx, ctx.user, ctx.company.id, 'warehouse', 'updated', updated, updated.code, {
        before: warehouseToWire(current, kept),
        after: warehouseToWire(updated, await linksOf(tx, ctx.company.id, [updated.id])),
      });
      return updated;
    });
    setEtag(ctx.reply, row.version);
    return wireOf(ctx.db, ctx.company.id, row);
  },

  /** Only one never used, and never a branch's last place to keep stock. */
  async removeWarehouse(ctx) {
    const current = await find(ctx.db, ctx.company.id, ctx.params.id);
    if ((await usedIds(ctx.db, ctx.company.id, [current.id])).size) throw conflict('WAREHOUSE_IN_USE', `${current.code} is in use: make it inactive instead`);
    if (current.type !== 'transit') {
      const [{ n }] = await ctx.db
        .select({ n: sql<number>`count(*)::int` })
        .from(W)
        .where(and(eq(W.companyId, ctx.company.id), eq(W.branchId, current.branchId), ne(W.type, 'transit'), ne(W.id, current.id)));
      if (n === 0) throw conflict('WAREHOUSE_LAST', 'A branch keeps at least one warehouse');
    }
    await ctx.db.transaction(async (tx) => {
      const kept = await linksOf(tx, ctx.company.id, [current.id]);
      await tx.delete(W).where(eq(W.id, current.id));
      await audit(tx, ctx.user, ctx.company.id, 'warehouse', 'deleted', current, current.code, { before: warehouseToWire(current, kept) });
    });
    return undefined;
  },
});
