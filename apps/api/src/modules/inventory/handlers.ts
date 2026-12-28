import { assertOpeningOpen } from '../books/usage';
import { and, asc, eq, exists, gte, ilike, inArray, lte, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { isLowStock, ledgerFor, stockMapOn, stockOnHand as coreStockOnHand, stockValue, valueStock } from '@esmart/core/domain/stockLedger';
import type { Schema } from '@esmart/api-contract';
import { schema } from '@esmart/db';
import { defineHandlers, type Ctx } from '../../context';
import { conflict, forbidden, invalid, notFound, unprocessable, type Issue } from '../../http/errors';
import { keyset } from '../../http/pagination';
import { recordChange, type DbOrTx } from '../../lib/audit';
import { newId } from '../../lib/ids';
import { compact } from '../../lib/wire';
import { notify } from '../../lib/notify';
import { stockOnHand } from '../catalog/stock';
import { assertPeriodOpen } from '../documents/lifecycle';
import { closedForIncoming, goesThroughTransit, transferRoute } from '@esmart/core/domain/warehouses';
import { coreMovements, levelAt, movementToWire, toCoreItem, type ItemRow, type MovementRow } from './ledger';
import { branchDefault, ensureTransit, usableByBranch, type WarehouseRow } from './warehouses';

const M = schema.stockMovements;
const I = schema.items;
const B = schema.branches;
const W = schema.warehouses;
const T = schema.stockTransfers;
type TransferRow = typeof T.$inferSelect;

function transferToWire(r: TransferRow, extra: { itemName?: string; route?: Schema<'StockTransfer'>['route'] } = {}): Schema<'StockTransfer'> {
  return compact({
    id: r.id,
    itemId: r.itemId,
    itemName: extra.itemName,
    quantity: Number(r.quantity),
    fromBranchId: r.fromBranchId,
    fromWarehouseId: r.fromWarehouseId,
    toBranchId: r.toBranchId,
    toWarehouseId: r.toWarehouseId,
    viaWarehouseId: r.viaWarehouseId,
    route: extra.route,
    status: r.status as Schema<'StockTransfer'>['status'],
    sentDate: r.sentDate,
    receivedDate: r.receivedDate,
    notes: r.notes,
    version: r.version,
  });
}

/** A warehouse the caller's branch may use, or 422 on `field`. */
async function warehouseOrFail(ctx: WriteCtx, db: DbOrTx, id: string, branchId: string, field: string): Promise<WarehouseRow> {
  const w = await usableByBranch(db, ctx.company.id, id, branchId);
  if (!w) throw invalid(field, 'No such warehouse in this branch');
  if (!w.active) throw invalid(field, `${w.code} is inactive`);
  return w;
}

/** What one warehouse holds of an item on a day (never more than the lowest after it), and now. */
async function heldAt(db: DbOrTx, companyId: string, itemIds: string[], warehouseId: string, date: string) {
  const here = await coreMovements(db, companyId, { itemIds, warehouseIds: [warehouseId] });
  const onDate = stockMapOn(here, date);
  return { here, available: (id: string) => Math.min(onDate[id] ?? 0, coreStockOnHand(id, here)) };
}
type WriteCtx = Pick<Ctx<'adjustStock'>, 'company' | 'user' | 'db' | 'now' | 'deps'>;

/** Branches the caller may see: all of the company's, or the ones they are limited to. */
async function visibleBranches(ctx: Pick<WriteCtx, 'company' | 'user' | 'db'>) {
  const rows = await ctx.db.select().from(B).where(eq(B.companyId, ctx.company.id)).orderBy(asc(B.createdAt), asc(B.id));
  return ctx.user.branchIds.length ? rows.filter((b) => ctx.user.branchIds.includes(b.id)) : rows;
}

async function branchOrFail(ctx: WriteCtx, db: DbOrTx, id: string, field: string) {
  const [b] = await db.select().from(B).where(and(eq(B.companyId, ctx.company.id), eq(B.id, id)));
  if (!b || (ctx.user.branchIds.length && !ctx.user.branchIds.includes(b.id))) throw invalid(field, 'No such branch in this company');
  return b;
}

/**
 * The tracked items being moved, locked `FOR UPDATE` in id order, so two
 * adjustments of one item serialise and the stock check below cannot race.
 */
async function lockItems(tx: DbOrTx, companyId: string, ids: string[]): Promise<Map<string, ItemRow>> {
  const rows = await tx
    .select()
    .from(I)
    .where(and(eq(I.companyId, companyId), inArray(I.id, [...new Set(ids)])))
    .orderBy(I.id)
    .for('update');
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * After a write, tells the company about each item whose stock at `branch`
 * just fell to its reorder level or under it (core `isLowStock`). Only the
 * crossing notifies, so an item that is already low does not nag on every
 * movement.
 */
async function notifyLow(tx: DbOrTx, ctx: WriteCtx, branch: { id: string; name: string }, items: ItemRow[], before: Map<string, number>, exceptWarehouseIds: string[] = []) {
  const after = await stockOnHand(tx, ctx.company.id, items.map((i) => i.id), branch.id, exceptWarehouseIds);
  for (const item of items) {
    const core = toCoreItem(item);
    const was = before.get(item.id) ?? 0;
    const now = after.get(item.id) ?? 0;
    if (isLowStock(core, now) && !isLowStock(core, was)) {
      await notify(tx, ctx.deps, {
        companyId: ctx.company.id,
        kind: 'lowStock',
        title: `Low stock: ${item.name}`,
        body: `${item.name} is down to ${now} ${item.unit} at ${branch.name} (reorder level ${core.reorderLevel}).`,
        entityType: 'item',
        entityId: item.id,
      });
    }
  }
}

/** Movements change what an item's GET returns (its stock), so the audit and sync record is the item's. */
async function auditMovements(tx: DbOrTx, ctx: WriteCtx, action: string, items: ItemRow[], rows: MovementRow[]) {
  for (const item of items) {
    await recordChange(tx, ctx.user, {
      companyId: ctx.company.id,
      action,
      entityType: 'item',
      entityId: item.id,
      entityLabel: item.name,
      version: item.version,
      after: rows.filter((r) => r.itemId === item.id).map(movementToWire),
    });
  }
}

const insufficient = (issues: Issue[]) => unprocessable(issues, 'INSUFFICIENT_STOCK');

/** Inventory: getStockLevels, listStockMovements, adjustStock, transferStock, listStockTransfers, receiveStockTransfer. */
export const inventoryHandlers = defineHandlers({
  async getItemLedger(ctx) {
    const [row] = await ctx.db.select().from(I).where(and(eq(I.companyId, ctx.company.id), eq(I.id, ctx.params.id)));
    if (!row) throw notFound('Item');
    const item = toCoreItem(row);
    // Someone limited to branches sees only theirs.
    if (ctx.query.branchId && ctx.user.branchIds.length && !ctx.user.branchIds.includes(ctx.query.branchId)) throw forbidden('BRANCH_NOT_ALLOWED', 'You do not work in this branch');
    const branchIds = ctx.query.branchId ? [ctx.query.branchId] : ctx.user.branchIds;
    const movements = await coreMovements(ctx.db, ctx.company.id, { itemIds: [item.id], branchIds });
    const base = ctx.company.baseCurrency.trim();
    const onHand = coreStockOnHand(item.id, movements);
    const D = schema.documents;
    const L = schema.documentLines;
    const [sold] = await ctx.db
      .select({ q: sql<string>`coalesce(sum(${L.quantity}), 0)` })
      .from(L)
      .innerJoin(D, eq(D.id, L.documentId))
      .where(and(eq(D.companyId, ctx.company.id), eq(D.kind, 'invoice'), notInArray(D.status, ['draft', 'cancelled']), eq(L.itemId, item.id), branchIds.length ? inArray(D.branchId, branchIds) : undefined));
    return {
      onHand,
      value: valueStock(item, movements, base, ctx.company.stockCosting as 'average' | 'fifo'),
      low: isLowStock(item, onHand),
      soldQuantity: Number(sold?.q ?? 0),
      // Newest first, as the screen lists them; the balance runs from the first movement.
      rows: ledgerFor(item.id, movements).reverse().slice(0, 200).map((r) => ({ movement: r.movement as never, delta: r.delta, balance: r.balance })),
    };
  },

  /**
   * One row per tracked item per branch (the caller's branches, or the one
   * asked for), including branches where it has never moved.
   */
  async getStockLevels(ctx) {
    const q = ctx.query;
    const base = ctx.company.baseCurrency.trim();
    if (q.warehouseId) {
      // One warehouse: one total for every branch it is shared with (WH-09).
      const [w] = await ctx.db.select().from(W).where(and(eq(W.companyId, ctx.company.id), eq(W.id, q.warehouseId)));
      if (!w) throw invalid('warehouseId', 'No such warehouse in this company');
      if (ctx.user.branchIds.length && !(await Promise.all(ctx.user.branchIds.map((b) => usableByBranch(ctx.db, ctx.company.id, w.id, b)))).some(Boolean)) {
        throw forbidden('BRANCH_NOT_ALLOWED', 'You do not work in a branch that uses this warehouse');
      }
      const filters: SQL[] = [eq(I.companyId, ctx.company.id), eq(I.trackInventory, true), eq(I.type, 'goods')];
      if (q.itemId) filters.push(eq(I.id, q.itemId));
      const items = (await ctx.db.select().from(I).where(and(...filters)).orderBy(I.name, I.id)).map(toCoreItem);
      if (!items.length) return { data: [] };
      const movements = await coreMovements(ctx.db, ctx.company.id, { itemIds: items.map((i) => i.id), warehouseIds: [w.id] });
      const on = q.asOf ? stockMapOn(movements, q.asOf) : null;
      const data = items.map((item) => {
        const here = movements.filter((m) => m.itemId === item.id);
        const onHand = on ? (on[item.id] ?? 0) : coreStockOnHand(item.id, here);
        return { itemId: item.id, branchId: w.branchId, warehouseId: w.id, onHand, reorderLevel: item.reorderLevel, low: isLowStock(item, onHand), value: valueStock(item, here, base, ctx.company.stockCosting as 'average' | 'fifo') };
      });
      return { data: q.lowStock === undefined ? data : data.filter((l) => l.low === q.lowStock) };
    }
    let branches = await visibleBranches(ctx);
    if (q.branchId) branches = branches.filter((b) => b.id === q.branchId);
    const filters: SQL[] = [eq(I.companyId, ctx.company.id), eq(I.trackInventory, true), eq(I.type, 'goods')];
    if (q.itemId) filters.push(eq(I.id, q.itemId));
    const items = (await ctx.db.select().from(I).where(and(...filters)).orderBy(I.name, I.id)).map(toCoreItem);
    if (!items.length || !branches.length) return { data: [] };
    const movements = await coreMovements(ctx.db, ctx.company.id, { itemIds: items.map((i) => i.id), branchIds: branches.map((b) => b.id) });
    let data = items.flatMap((item) => branches.map((b) => levelAt(item, b.id, movements, base, ctx.company.stockCosting as 'average' | 'fifo')));
    if (q.asOf) {
      // The same figure finalising checks a document against.
      const on = new Map(branches.map((b) => [b.id, stockMapOn(movements, q.asOf!, b.id)]));
      data = data.map((l) => ({ ...l, onHand: on.get(l.branchId!)?.[l.itemId!] ?? 0 }));
    }
    return { data: q.lowStock === undefined ? data : data.filter((l) => l.low === q.lowStock) };
  },

  async listStockMovements(ctx) {
    const q = ctx.query;
    const filters: (SQL | undefined)[] = [eq(M.companyId, ctx.company.id)];
    if (q.itemId) filters.push(eq(M.itemId, q.itemId));
    if (q.type) filters.push(eq(M.type, q.type));
    if (q.referenceId) filters.push(eq(M.referenceId, q.referenceId));
    if (q.branchId) filters.push(eq(M.branchId, q.branchId));
    if (ctx.user.branchIds.length) filters.push(inArray(M.branchId, ctx.user.branchIds));
    if (q.from) filters.push(gte(M.date, q.from));
    if (q.to) filters.push(lte(M.date, q.to));
    if (q.q) {
      // The item's name or SKU, the reference or the notes.
      const like = `%${q.q.trim()}%`;
      filters.push(or(ilike(M.referenceNumber, like), ilike(M.notes, like), exists(ctx.db.select({ one: sql`1` }).from(I).where(and(eq(I.id, M.itemId), or(ilike(I.name, like), ilike(I.sku, like)))))));
    }
    const k = keyset({ cursor: q.cursor, limit: q.limit, sort: M.date, id: M.id, order: 'desc' });
    const rows = await ctx.db
      .select()
      .from(M)
      .where(and(...filters, k.where))
      .orderBy(...k.orderBy)
      .limit(k.take);
    const page = rows.slice(0, k.take - 1);
    const ids = [...new Set(page.map((r) => r.itemId))];
    const names = new Map(ids.length ? (await ctx.db.select({ id: I.id, name: I.name, sku: I.sku }).from(I).where(inArray(I.id, ids))).map((i) => [i.id, i]) : []);
    return k.page(page.map((r) => ({ ...movementToWire(r), itemName: names.get(r.itemId)?.name, itemSku: names.get(r.itemId)?.sku })), rows);
  },

  /**
   * Adjustments carry their own sign; opening stock only adds. Neither may
   * take a tracked item below zero at the branch (core has no negative-stock
   * allowance), which is 422 INSUFFICIENT_STOCK.
   */
  async adjustStock(ctx) {
    const body = ctx.body;
    const type = body.type ?? 'adjustment';
    const base = ctx.company.baseCurrency.trim();
    const branch = await branchOrFail(ctx, ctx.db, body.branchId, 'branchId');
    // An adjustment posts to the books under perpetual stock, so a closed period stays closed.
    assertPeriodOpen(ctx.company, body.date);
    // Opening stock counts from the start of the books, whatever its date: inside closed books it
    // would change every closed balance sheet. A count found later is an adjustment, dated today.
    if (type === 'opening') assertOpeningOpen(ctx.company, undefined);

    const rows = await ctx.db.transaction(async (tx) => {
      const items = await lockItems(tx, ctx.company.id, body.lines.map((l) => l.itemId));
      const issues: Issue[] = [];
      const blocking = (field: string, message: string) => issues.push({ field, message, severity: 'blocking' });
      body.lines.forEach((l, i) => {
        const item = items.get(l.itemId);
        if (!item) return blocking(`lines[${i}].itemId`, 'No such item in this company');
        if (!item.trackInventory || item.type !== 'goods') blocking(`lines[${i}].itemId`, `${item.name} does not track stock`);
        if (!Number.isFinite(l.quantity) || l.quantity === 0) blocking(`lines[${i}].quantity`, 'Must not be zero');
        else if (type === 'opening' && l.quantity < 0) blocking(`lines[${i}].quantity`, 'Opening stock cannot be negative');
        if (Math.round(l.quantity * 1000) !== l.quantity * 1000) blocking(`lines[${i}].quantity`, 'At most three decimals');
        if (l.unitCost && l.unitCost.currency !== base) blocking(`lines[${i}].unitCost.currency`, `Must be in the base currency (${base})`);
        if (l.unitCost && l.unitCost.minor < 0) blocking(`lines[${i}].unitCost.minor`, 'Cannot be negative');
      });
      if (issues.length) throw unprocessable(issues);

      const touched = [...new Set(body.lines.map((l) => l.itemId))].map((id) => items.get(id)!);
      const companyWide = await coreMovements(tx, ctx.company.id, { itemIds: touched.map((i) => i.id) });
      const averageOf = new Map(
        touched.map((i) => {
          const held = coreStockOnHand(i.id, companyWide);
          return [i.id, held > 0 ? Math.round(stockValue(toCoreItem(i), companyWide, base).minor / held) : undefined] as const;
        }).filter((x): x is readonly [string, number] => x[1] !== undefined),
      );
      const before = await stockOnHand(tx, ctx.company.id, touched.map((i) => i.id), branch.id);
      // The warehouse counted in: the one named, else the branch's default for the direction.
      const named = body.warehouseId ? await warehouseOrFail(ctx, tx, body.warehouseId, branch.id, 'warehouseId') : null;
      const defaults = { in: await branchDefault(tx, ctx.company.id, branch.id, true), out: await branchDefault(tx, ctx.company.id, branch.id, false) };
      const placeOf = (quantity: number) => named?.id ?? (quantity > 0 ? defaults.in : defaults.out);
      if (named && body.lines.some((l) => l.quantity > 0) && closedForIncoming(named, body.date)) throw invalid('warehouseId', `${named.code} takes no goods in after ${named.validTill}`);
      const delta = new Map<string, number>();
      for (const l of body.lines) {
        const key = `${l.itemId}|${placeOf(l.quantity) ?? ''}`;
        delta.set(key, (delta.get(key) ?? 0) + l.quantity);
      }
      // Only stock there on the adjustment's date (and not used by a later movement) can be taken
      // out, as for a sale: a back-dated count can't take the stock below zero on its day.
      const issuesShort: Issue[] = [];
      for (const [key, change] of delta) {
        if (change >= 0) continue;
        const [itemId, place] = key.split('|');
        const i = items.get(itemId)!;
        const available = place
          ? (await heldAt(tx, ctx.company.id, [itemId], place, body.date)).available(itemId)
          : Math.min(stockMapOn(await coreMovements(tx, ctx.company.id, { itemIds: [itemId], branchIds: [branch.id] }), body.date, branch.id)[itemId] ?? 0, before.get(itemId) ?? 0);
        if (available + change < 0) {
          issuesShort.push({
            field: `lines[${body.lines.findIndex((l) => l.itemId === itemId)}].quantity`,
            message: `${i.name} has ${available} ${i.unit} at ${named?.code ?? branch.name} on ${body.date}; this would take it to ${available + change}`,
            severity: 'blocking' as const,
          });
        }
      }
      if (issuesShort.length) throw insufficient(issuesShort);

      const written = await tx
        .insert(M)
        .values(
          body.lines.map((l) => {
            const item = items.get(l.itemId)!;
            return {
              id: newId('stm'),
              companyId: ctx.company.id,
              branchId: branch.id,
              warehouseId: placeOf(l.quantity) ?? undefined,
              itemId: item.id,
              type,
              quantity: String(l.quantity),
              currency: base,
              // A count found more, with no cost given, comes in at what the stock is already worth
              // (its average), not the catalogue price, which could lift profit by a count alone.
              unitCostMinor: l.unitCost?.minor ?? (l.quantity > 0 && type === 'adjustment' ? (averageOf.get(item.id) ?? item.purchasePriceMinor) : item.purchasePriceMinor),
              date: body.date,
              referenceType: 'adjustment',
              adjustReason: type === 'adjustment' ? (body.reason ?? 'other') : null,
              notes: body.notes ?? null,
              createdBy: ctx.user.id,
              createdAt: ctx.now,
            };
          }),
        )
        .returning();
      await auditMovements(tx, ctx, type === 'opening' ? 'opening stock' : `stock adjusted (${body.reason ?? 'other'})`, touched, written);
      await notifyLow(tx, ctx, branch, touched, before);
      return written;
    });
    return { data: rows.map(movementToWire) };
  },

  /**
   * Stock from one warehouse to another (WH-06), at the sending warehouse's weighted-average cost
   * (core `stockValue`), so value travels with it. In one branch, or to and from a job worker, a paired
   * transferOut and transferIn written at once. Between two branches the goods go into the sending
   * branch's TRANSIT warehouse and wait there until the other branch receives them.
   */
  async transferStock(ctx) {
    const body = ctx.body;
    const base = ctx.company.baseCurrency.trim();
    if (Math.round(body.quantity * 1000) !== body.quantity * 1000) throw invalid('quantity', 'At most three decimals');
    // Transfers are dated stock movements like any other; a closed period stays closed.
    assertPeriodOpen(ctx.company, body.date);
    // Each end: the warehouse named (used by the branch named, else its owner), else the branch's default.
    const end = async (side: 'from' | 'to', warehouseId: string | undefined, branchId: string | undefined) => {
      if (!warehouseId) {
        if (!branchId) throw invalid(`${side}WarehouseId`, 'Pick a warehouse');
        const branch = await branchOrFail(ctx, ctx.db, branchId, `${side}BranchId`);
        const id = await branchDefault(ctx.db, ctx.company.id, branch.id, side === 'to');
        if (!id) throw invalid(`${side}WarehouseId`, `${branch.name} has no warehouse`);
        const [w] = await ctx.db.select().from(W).where(eq(W.id, id));
        return { branch, w };
      }
      const [owner] = await ctx.db.select({ branchId: W.branchId }).from(W).where(and(eq(W.companyId, ctx.company.id), eq(W.id, warehouseId)));
      if (!owner) throw invalid(`${side}WarehouseId`, 'No such warehouse in this company');
      const branch = await branchOrFail(ctx, ctx.db, branchId ?? owner.branchId, `${side}BranchId`);
      const w = await warehouseOrFail(ctx, ctx.db, warehouseId, branch.id, `${side}WarehouseId`);
      // TRANSIT is the system's to fill and empty.
      if (w.type === 'transit') throw invalid(`${side}WarehouseId`, 'Transit is filled in by transfers; pick another warehouse');
      return { branch, w };
    };
    const from = await end('from', body.fromWarehouseId, body.fromBranchId);
    const to = await end('to', body.toWarehouseId, body.toBranchId);
    if (from.w.id === to.w.id) throw invalid('toWarehouseId', 'Pick a different warehouse to transfer to');
    if (closedForIncoming(to.w, body.date)) throw invalid('toWarehouseId', `${to.w.code} takes no goods in after ${to.w.validTill}`);
    const gstinOf = (id: string) => (id === from.branch.id ? from.branch : to.branch).gstin ?? ctx.company.taxIdentifier;
    const route = transferRoute({ branchId: from.branch.id, type: from.w.type }, { branchId: to.branch.id, type: to.w.type }, gstinOf);
    const transit = goesThroughTransit(route);

    const out = await ctx.db.transaction(async (tx) => {
      const item = (await lockItems(tx, ctx.company.id, [body.itemId])).get(body.itemId);
      if (!item) throw invalid('itemId', 'No such item in this company');
      if (!item.trackInventory || item.type !== 'goods') throw invalid('itemId', `${item.name} does not track stock`);
      // Goods waiting in TRANSIT are on their way out: the sending branch no longer has them to sell.
      const transits = (await tx.select({ id: W.id }).from(W).where(and(eq(W.companyId, ctx.company.id), eq(W.branchId, from.branch.id), eq(W.type, 'transit')))).map((r) => r.id);
      const before = await stockOnHand(tx, ctx.company.id, [item.id], from.branch.id, transits);
      // Only stock in the sending warehouse on the transfer date can move, as for a sale.
      const held = await heldAt(tx, ctx.company.id, [item.id], from.w.id, body.date);
      const available = held.available(item.id);
      if (available < body.quantity) {
        throw insufficient([{ field: 'quantity', message: `${item.name} has ${available} ${item.unit} at ${from.w.code} on ${body.date}`, severity: 'blocking' }]);
      }
      const onHand = coreStockOnHand(item.id, held.here);
      const unitCostMinor = Math.round(stockValue(toCoreItem(item), held.here, base).minor / (onHand || available));
      const via = transit ? await ensureTransit(tx, ctx.user, ctx.company, from.branch) : null;

      const group = newId('trf');
      const common = {
        companyId: ctx.company.id,
        itemId: item.id,
        currency: base,
        unitCostMinor,
        date: body.date,
        referenceType: 'transfer',
        referenceId: group,
        transferGroupId: group,
        referenceNumber: `${from.w.code}→${to.w.code}`.slice(0, 40),
        notes: body.notes ?? null,
        createdBy: ctx.user.id,
        createdAt: ctx.now,
      };
      const written = await tx
        .insert(M)
        .values([
          { ...common, id: newId('stm'), branchId: from.branch.id, warehouseId: from.w.id, type: 'transferOut' as const, quantity: String(-body.quantity) },
          via
            ? { ...common, id: newId('stm'), branchId: from.branch.id, warehouseId: via.id, type: 'transferIn' as const, quantity: String(body.quantity) }
            : { ...common, id: newId('stm'), branchId: to.branch.id, warehouseId: to.w.id, type: 'transferIn' as const, quantity: String(body.quantity) },
        ])
        .returning();
      const [transfer] = await tx
        .insert(T)
        .values({
          id: group,
          companyId: ctx.company.id,
          itemId: item.id,
          quantity: String(body.quantity),
          fromBranchId: from.branch.id,
          fromWarehouseId: from.w.id,
          toBranchId: to.branch.id,
          toWarehouseId: to.w.id,
          viaWarehouseId: via?.id ?? null,
          status: via ? 'inTransit' : 'received',
          sentDate: body.date,
          receivedDate: via ? null : body.date,
          notes: body.notes ?? null,
          createdBy: ctx.user.id,
          receivedBy: via ? null : ctx.user.id,
          createdAt: ctx.now,
          updatedAt: ctx.now,
        })
        .returning();
      await auditMovements(tx, ctx, `stock ${via ? 'sent' : 'transferred'} ${from.w.code} → ${to.w.code}`, [item], written);
      await notifyLow(tx, ctx, from.branch, [item], before, via ? [...new Set([...transits, via.id])] : transits);
      return { written: written.sort((a, b) => (a.type === 'transferOut' ? -1 : b.type === 'transferOut' ? 1 : 0)), transfer, itemName: item.name };
    });
    return { data: out.written.map(movementToWire), transfer: transferToWire(out.transfer, { itemName: out.itemName, route }) };
  },

  async listStockTransfers(ctx) {
    const q = ctx.query;
    const filters: (SQL | undefined)[] = [eq(T.companyId, ctx.company.id)];
    if (q.status) filters.push(eq(T.status, q.status));
    if (q.branchId) filters.push(or(eq(T.fromBranchId, q.branchId), eq(T.toBranchId, q.branchId)));
    // Someone limited to branches sees what their branches sent or are to receive.
    if (ctx.user.branchIds.length) filters.push(or(inArray(T.fromBranchId, ctx.user.branchIds), inArray(T.toBranchId, ctx.user.branchIds)));
    const rows = await ctx.db
      .select({ t: T, itemName: I.name })
      .from(T)
      .innerJoin(I, eq(I.id, T.itemId))
      .where(and(...filters))
      .orderBy(sql`${T.createdAt} desc`, sql`${T.id} desc`)
      .limit(200);
    return { data: rows.map((r) => transferToWire(r.t, { itemName: r.itemName })) };
  },

  /** The receiving branch confirms: the goods leave TRANSIT for its warehouse, at the cost they were sent at. */
  async receiveStockTransfer(ctx) {
    const [t] = await ctx.db.select().from(T).where(and(eq(T.companyId, ctx.company.id), eq(T.id, ctx.params.id)));
    if (!t) throw notFound('Stock transfer');
    if (t.status !== 'inTransit' || !t.viaWarehouseId) throw conflict('TRANSFER_RECEIVED', 'This transfer has already been received');
    const date = ctx.body.date;
    if (date < t.sentDate) throw invalid('date', `Can't be before ${t.sentDate}, when it was sent`);
    assertPeriodOpen(ctx.company, date);
    const toBranch = await branchOrFail(ctx, ctx.db, t.toBranchId, 'toBranchId');
    const to = await warehouseOrFail(ctx, ctx.db, ctx.body.toWarehouseId ?? t.toWarehouseId, toBranch.id, 'toWarehouseId');
    if (to.type === 'transit') throw invalid('toWarehouseId', 'Transit is filled in by transfers; pick another warehouse');
    if (closedForIncoming(to, date)) throw invalid('toWarehouseId', `${to.code} takes no goods in after ${to.validTill}`);
    const viaId = t.viaWarehouseId;

    const out = await ctx.db.transaction(async (tx) => {
      const item = (await lockItems(tx, ctx.company.id, [t.itemId])).get(t.itemId)!;
      const [sent] = await tx.select().from(M).where(and(eq(M.transferGroupId, t.id), eq(M.warehouseId, viaId), eq(M.type, 'transferIn')));
      const [via] = await tx.select({ code: W.code }).from(W).where(eq(W.id, viaId));
      const common = {
        companyId: ctx.company.id,
        itemId: t.itemId,
        currency: sent?.currency ?? ctx.company.baseCurrency.trim(),
        unitCostMinor: sent?.unitCostMinor ?? 0,
        date,
        referenceType: 'transfer',
        referenceId: t.id,
        transferGroupId: t.id,
        referenceNumber: `${via?.code ?? ''}→${to.code}`.slice(0, 40),
        notes: t.notes,
        createdBy: ctx.user.id,
        createdAt: ctx.now,
      };
      const written = await tx
        .insert(M)
        .values([
          { ...common, id: newId('stm'), branchId: t.fromBranchId, warehouseId: viaId, type: 'transferOut' as const, quantity: String(-Number(t.quantity)) },
          { ...common, id: newId('stm'), branchId: toBranch.id, warehouseId: to.id, type: 'transferIn' as const, quantity: String(Number(t.quantity)) },
        ])
        .returning();
      const [updated] = await tx
        .update(T)
        .set({ status: 'received', receivedDate: date, receivedBy: ctx.user.id, toWarehouseId: to.id, version: t.version + 1, updatedAt: ctx.now })
        .where(and(eq(T.id, t.id), eq(T.version, t.version)))
        .returning();
      if (!updated) throw conflict('TRANSFER_RECEIVED', 'This transfer has already been received');
      await auditMovements(tx, ctx, `stock received ${via?.code ?? ''} → ${to.code}`, [item], written);
      return { updated, itemName: item.name };
    });
    return transferToWire(out.updated, { itemName: out.itemName });
  },
});

