import type { DocumentKind } from '../types';

/**
 * Warehouses: the places stock is received into and delivered from. A branch can have many; each has
 * one owner branch and can be shared with other branches of the same GSTIN, which then see one stock
 * total. Its type decides which documents may use it (WH-01) and its storage type whether it is a
 * real place (WH-02).
 *
 * These are the rules both the server and the app apply; the server is the one that moves stock.
 */

export const WAREHOUSE_TYPES = ['general', 'packing', 'quarantine', 'reject', 'scrap', 'bonded', 'transit', 'service', 'internal', 'external'] as const;
export type WarehouseType = (typeof WAREHOUSE_TYPES)[number];

export const STORAGE_TYPES = ['main', 'temporary', 'logical'] as const;
export type StorageType = (typeof STORAGE_TYPES)[number];

/** What a document does with a warehouse's stock. Production issue and receipt come later. */
export type WarehouseRole = 'receipt' | 'delivery' | 'salesReturn' | 'purchaseReturn';

/** A warehouse as the rules see it. */
export type WarehouseLike = {
  id: string;
  branchId: string;
  code: string;
  name: string;
  type: WarehouseType;
  storage: StorageType;
  validTill?: string | null;
  partyId?: string | null;
  active: boolean;
};

/** A branch that may use a warehouse (its owner included), with that branch's own default ticks. */
export type WarehouseLink = { warehouseId: string; branchId: string; receiving: boolean; delivery: boolean };

/**
 * WH-01: which documents each type may be picked on. Kept as data, so production (and any later role)
 * is a new column, not new screens. `imports` / `exports` mark a type allowed only on an import
 * receipt or an export delivery.
 */
type Allowed = boolean | 'imports' | 'exports';
export const WAREHOUSE_RULES: Record<WarehouseType, Record<WarehouseRole, Allowed>> = {
  general: { receipt: true, delivery: true, salesReturn: true, purchaseReturn: true },
  packing: { receipt: false, delivery: true, salesReturn: false, purchaseReturn: false },
  // Goods held on a receipt wait here for their quality check.
  quarantine: { receipt: true, delivery: false, salesReturn: true, purchaseReturn: true },
  reject: { receipt: false, delivery: false, salesReturn: true, purchaseReturn: true },
  // Scrap goes out only as a scrap sale.
  scrap: { receipt: false, delivery: true, salesReturn: false, purchaseReturn: false },
  bonded: { receipt: 'imports', delivery: 'exports', salesReturn: false, purchaseReturn: false },
  // Picked by hand only on an import receipt; otherwise the system moves stock through it.
  transit: { receipt: 'imports', delivery: false, salesReturn: false, purchaseReturn: false },
  service: { receipt: false, delivery: false, salesReturn: true, purchaseReturn: false },
  internal: { receipt: true, delivery: false, salesReturn: false, purchaseReturn: true },
  external: { receipt: true, delivery: true, salesReturn: true, purchaseReturn: true },
};

/** The documents that carry a warehouse, and what each does with it. */
const ROLE_OF: Partial<Record<DocumentKind, WarehouseRole>> = {
  purchaseOrder: 'receipt',
  goodsReceipt: 'receipt',
  purchaseBill: 'receipt',
  salesOrder: 'delivery',
  delivery: 'delivery',
  invoice: 'delivery',
  debitNote: 'delivery',
  salesReturn: 'salesReturn',
  purchaseReturn: 'purchaseReturn',
};

export const WAREHOUSE_KINDS = Object.keys(ROLE_OF) as DocumentKind[];

export function warehouseRole(kind: DocumentKind | string): WarehouseRole | null {
  return ROLE_OF[kind as DocumentKind] ?? null;
}

/** Whether stock comes into the warehouse on this role. */
export const isIncoming = (role: WarehouseRole) => role === 'receipt' || role === 'salesReturn';

/** WH-01: may a warehouse of this type be picked for this role? Import receipts and export deliveries open BONDED (and TRANSIT on an import). */
export function typeAllowed(type: WarehouseType, role: WarehouseRole, trade: { imports?: boolean; exports?: boolean } = {}): boolean {
  const rule = WAREHOUSE_RULES[type][role];
  if (rule === 'imports') return !!trade.imports;
  if (rule === 'exports') return !!trade.exports;
  return rule;
}

/** WH-02: the storage types a warehouse type may have. TRANSIT is LOGICAL only; LOGICAL fits only places that exist in the system alone. */
const LOGICAL_TYPES: WarehouseType[] = ['transit', 'quarantine', 'reject', 'scrap', 'packing', 'service', 'internal'];
export function storageAllowed(type: WarehouseType, storage: StorageType): boolean {
  if (type === 'transit') return storage === 'logical';
  return storage === 'logical' ? LOGICAL_TYPES.includes(type) : true;
}

/** WH-02: TRANSIT is set to LOGICAL and locked; any other type keeps what it has if that still fits, else MAIN. */
export function storageFor(type: WarehouseType, current: StorageType): { storage: StorageType; locked: boolean } {
  if (type === 'transit') return { storage: 'logical', locked: true };
  return { storage: storageAllowed(type, current) ? current : 'main', locked: false };
}

/** A real place needs its address; a LOGICAL one prints its branch's. */
export const needsAddress = (storage: StorageType) => storage !== 'logical';

/** WH-02: after Valid Till a TEMPORARY place takes no more goods in. Goods can still go out. */
export function closedForIncoming(w: Pick<WarehouseLike, 'storage' | 'validTill'>, date: string): boolean {
  return w.storage === 'temporary' && !!w.validTill && date > w.validTill;
}

/** WH-10: only an EXTERNAL warehouse has a party, and it must. */
export const needsParty = (type: WarehouseType) => type === 'external';

/** The warehouses a branch may use: those it owns and those shared with it, active ones only. */
export function usableBy<W extends WarehouseLike>(warehouses: W[], links: WarehouseLink[], branchId: string): W[] {
  const linked = new Set(links.filter((l) => l.branchId === branchId).map((l) => l.warehouseId));
  return warehouses.filter((w) => w.active && (w.branchId === branchId || linked.has(w.id)));
}

/**
 * The warehouses offered on a document: the branch's, of a type its role allows (WH-01), never TRANSIT
 * by hand except on an import receipt (WH-06), and for stock coming in not a TEMPORARY place past its
 * Valid Till (WH-02).
 */
export function warehousesFor<W extends WarehouseLike>(args: { warehouses: W[]; links: WarehouseLink[]; branchId: string; kind: DocumentKind | string; date?: string; imports?: boolean; exports?: boolean }): W[] {
  const role = warehouseRole(args.kind);
  if (!role) return [];
  return usableBy(args.warehouses, args.links, args.branchId).filter(
    (w) => typeAllowed(w.type, role, args) && !(args.date && isIncoming(role) && closedForIncoming(w, args.date)),
  );
}

/**
 * WH-03: the warehouse a document opens with, the first found of:
 * - receipt: the order line's, the branch's default for receiving, the only one allowed, blank;
 * - delivery: the branch's default for delivery, the only one allowed, blank.
 * Returns take the default of their direction the same way.
 */
export function defaultWarehouse(args: { allowed: WarehouseLike[]; links: WarehouseLink[]; branchId: string; kind: DocumentKind | string; orderLineWarehouseId?: string | null }): string | null {
  const role = warehouseRole(args.kind);
  if (!role) return null;
  const ids = new Set(args.allowed.map((w) => w.id));
  if (role === 'receipt' && args.orderLineWarehouseId && ids.has(args.orderLineWarehouseId)) return args.orderLineWarehouseId;
  const tick = isIncoming(role) ? 'receiving' : 'delivery';
  const ticked = args.links.find((l) => l.branchId === args.branchId && l[tick] && ids.has(l.warehouseId));
  if (ticked) return ticked.warehouseId;
  return args.allowed.length === 1 ? args.allowed[0].id : null;
}

/** WH-06: how stock gets from one warehouse to another. */
export type TransferRoute = 'internal' | 'jobWorker' | 'sameGstin' | 'otherGstin';
export function transferRoute(from: Pick<WarehouseLike, 'branchId' | 'type'>, to: Pick<WarehouseLike, 'branchId' | 'type'>, gstinOf: (branchId: string) => string | null | undefined): TransferRoute {
  if (to.type === 'external' || from.type === 'external') return 'jobWorker';
  if (from.branchId === to.branchId) return 'internal';
  return (gstinOf(from.branchId) ?? '') === (gstinOf(to.branchId) ?? '') ? 'sameGstin' : 'otherGstin';
}

/** Between two branches goods wait in TRANSIT until the other branch confirms. */
export const goesThroughTransit = (route: TransferRoute) => route === 'sameGstin' || route === 'otherGstin';

/** WH-09: a warehouse is shared only with branches of its owner's GSTIN. */
export function canShare(ownerGstin: string | null | undefined, branchGstin: string | null | undefined): boolean {
  return (ownerGstin ?? '') === (branchGstin ?? '');
}

/** What the editor needs to know about a warehouse in use (WH-08). */
export type WarehouseUse = { used: boolean; stock: number; openDocuments: number; isDefault: boolean };

export type WarehouseIssue = { field: string; code: 'WAREHOUSE_IN_USE' | 'WAREHOUSE_HAS_STOCK'; message: string };

/**
 * WH-08: what a used warehouse may no longer change. Branch and Warehouse Id. never; type and storage
 * only with no stock and no open document; the party only with no stock; making it inactive only with
 * no stock, no open document and no default tick. Name, phone and address always (new documents only:
 * issued ones keep their copy).
 */
export function lockedWarehouseChanges(
  before: Pick<WarehouseLike, 'branchId' | 'code' | 'type' | 'storage' | 'partyId' | 'active'>,
  after: Pick<WarehouseLike, 'branchId' | 'code' | 'type' | 'storage' | 'partyId' | 'active'>,
  use: WarehouseUse,
): WarehouseIssue[] {
  if (!use.used) return [];
  const issues: WarehouseIssue[] = [];
  if (after.branchId !== before.branchId) issues.push({ field: 'branchId', code: 'WAREHOUSE_IN_USE', message: 'This warehouse is in use: its branch can no longer change' });
  if (after.code.trim().toUpperCase() !== before.code.trim().toUpperCase()) issues.push({ field: 'code', code: 'WAREHOUSE_IN_USE', message: 'This warehouse is in use: its Warehouse Id. can no longer change' });
  const busy = use.stock !== 0 || use.openDocuments > 0;
  if ((after.type !== before.type || after.storage !== before.storage) && busy) {
    issues.push({ field: after.type !== before.type ? 'type' : 'storage', code: 'WAREHOUSE_HAS_STOCK', message: 'Change the type only when its stock is 0 and no document using it is open' });
  }
  if ((after.partyId ?? null) !== (before.partyId ?? null) && before.partyId && use.stock !== 0) {
    issues.push({ field: 'partyId', code: 'WAREHOUSE_HAS_STOCK', message: 'Change the party only when its stock is 0' });
  }
  if (before.active && !after.active) {
    if (busy) issues.push({ field: 'active', code: 'WAREHOUSE_HAS_STOCK', message: 'Make it inactive only when its stock is 0 and no document using it is open' });
    else if (use.isDefault) issues.push({ field: 'active', code: 'WAREHOUSE_IN_USE', message: 'This is a default warehouse: tick another one first' });
  }
  return issues;
}

/** The pieces of a warehouse code: letters, digits and dashes, at most 20. */
export const WAREHOUSE_CODE = /^[A-Z0-9][A-Z0-9-]{0,19}$/;
export const cleanWarehouseCode = (code: string) => code.trim().toUpperCase();
