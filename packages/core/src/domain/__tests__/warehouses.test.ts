import {
  closedForIncoming,
  defaultWarehouse,
  goesThroughTransit,
  lockedWarehouseChanges,
  storageAllowed,
  storageFor,
  transferRoute,
  typeAllowed,
  warehousesFor,
  type WarehouseLike,
  type WarehouseLink,
} from '../warehouses';

const wh = (id: string, over: Partial<WarehouseLike> = {}): WarehouseLike => ({ id, branchId: 'chn', code: id.toUpperCase(), name: id, type: 'general', storage: 'main', active: true, ...over });

describe('warehouse rules', () => {
  it('keeps each type to the documents WH-01 allows', () => {
    expect(typeAllowed('packing', 'delivery')).toBe(true);
    expect(typeAllowed('packing', 'receipt')).toBe(false);
    expect(typeAllowed('reject', 'salesReturn')).toBe(true);
    expect(typeAllowed('bonded', 'receipt')).toBe(false);
    expect(typeAllowed('bonded', 'receipt', { imports: true })).toBe(true);
    expect(typeAllowed('transit', 'delivery', { exports: true })).toBe(false);
  });

  it('locks TRANSIT to logical storage and keeps logical to places only in the system', () => {
    expect(storageFor('transit', 'main')).toEqual({ storage: 'logical', locked: true });
    expect(storageFor('general', 'logical')).toEqual({ storage: 'main', locked: false });
    expect(storageAllowed('quarantine', 'logical')).toBe(true);
    expect(storageAllowed('external', 'logical')).toBe(false);
  });

  it('closes a temporary place to goods coming in after Valid Till', () => {
    const fest = { storage: 'temporary' as const, validTill: '2027-03-31' };
    expect(closedForIncoming(fest, '2027-03-31')).toBe(false);
    expect(closedForIncoming(fest, '2027-04-01')).toBe(true);
  });

  it('fills the warehouse in WH-03 order', () => {
    const list = [wh('main'), wh('main2'), wh('pack', { type: 'packing' }), wh('trn', { type: 'transit', storage: 'logical' }), wh('mdu', { branchId: 'mdu' })];
    const links: WarehouseLink[] = [
      { warehouseId: 'main', branchId: 'chn', receiving: true, delivery: false },
      { warehouseId: 'pack', branchId: 'chn', receiving: false, delivery: true },
    ];
    const receipt = warehousesFor({ warehouses: list, links, branchId: 'chn', kind: 'goodsReceipt' });
    expect(receipt.map((w) => w.id)).toEqual(['main', 'main2']);
    expect(defaultWarehouse({ allowed: receipt, links, branchId: 'chn', kind: 'goodsReceipt', orderLineWarehouseId: 'main2' })).toBe('main2');
    expect(defaultWarehouse({ allowed: receipt, links, branchId: 'chn', kind: 'goodsReceipt' })).toBe('main');
    const delivery = warehousesFor({ warehouses: list, links, branchId: 'chn', kind: 'delivery' });
    expect(defaultWarehouse({ allowed: delivery, links, branchId: 'chn', kind: 'delivery' })).toBe('pack');
    expect(defaultWarehouse({ allowed: [wh('only')], links: [], branchId: 'chn', kind: 'delivery' })).toBe('only');
    expect(defaultWarehouse({ allowed: receipt, links: [], branchId: 'chn', kind: 'goodsReceipt' })).toBeNull();
  });

  it('routes a transfer through TRANSIT only between branches', () => {
    const gstin = (b: string) => (b === 'blr' ? '29AAAAA0000A1Z5' : '33AAAAA0000A1Z5');
    expect(transferRoute({ branchId: 'chn', type: 'general' }, { branchId: 'chn', type: 'reject' }, gstin)).toBe('internal');
    expect(transferRoute({ branchId: 'chn', type: 'general' }, { branchId: 'chn', type: 'external' }, gstin)).toBe('jobWorker');
    expect(transferRoute({ branchId: 'chn', type: 'general' }, { branchId: 'mdu', type: 'general' }, gstin)).toBe('sameGstin');
    expect(transferRoute({ branchId: 'chn', type: 'general' }, { branchId: 'blr', type: 'general' }, gstin)).toBe('otherGstin');
    expect(goesThroughTransit('sameGstin')).toBe(true);
    expect(goesThroughTransit('internal')).toBe(false);
  });

  it('locks what a used warehouse may change (WH-08)', () => {
    const before = { branchId: 'chn', code: 'CHN-MAIN', type: 'general' as const, storage: 'main' as const, partyId: null, active: true };
    const free = { used: false, stock: 0, openDocuments: 0, isDefault: true };
    expect(lockedWarehouseChanges(before, { ...before, code: 'X' }, free)).toEqual([]);
    const used = { used: true, stock: 10, openDocuments: 0, isDefault: false };
    expect(lockedWarehouseChanges(before, { ...before, code: 'X' }, used).map((i) => i.field)).toEqual(['code']);
    expect(lockedWarehouseChanges(before, { ...before, type: 'reject' }, used).map((i) => i.code)).toEqual(['WAREHOUSE_HAS_STOCK']);
    expect(lockedWarehouseChanges(before, { ...before, type: 'reject' }, { ...used, stock: 0 })).toEqual([]);
    expect(lockedWarehouseChanges(before, { ...before, active: false }, { ...used, stock: 0, isDefault: true }).map((i) => i.code)).toEqual(['WAREHOUSE_IN_USE']);
  });
});
