import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { schema } from '@esmart/db';
import { MUMBAI, setupApi } from './helpers';
import { invoiceBody, line, moneySetup, type Money } from './money-fixtures';

const t = setupApi();

type Wh = { id: string; code: string; branchId: string; type: string; storage: string; active: boolean; used?: boolean; stock?: number; version: number; branches: { branchId: string; receiving: boolean; delivery: boolean }[] };

async function warehouses(m: Money): Promise<Wh[]> {
  const res = await t.get(`${m.c}/warehouses`, { token: m.token });
  expect(res.status).toBe(200);
  return res.body.data;
}

async function addWarehouse(m: Money, over: Record<string, unknown>) {
  return t.post(`${m.c}/warehouses`, { branchId: m.branch.id, type: 'general', storage: 'main', address: MUMBAI, ...over }, { token: m.token });
}

async function stockAt(m: Money, itemId: string, warehouseId: string) {
  const res = await t.get(`${m.c}/stock/levels`, { token: m.token, query: { warehouseId, itemId } });
  return res.body.data[0]?.onHand as number;
}

describe('warehouses', () => {
  it('gives each branch a GENERAL + MAIN warehouse, ticked for receiving and delivery', async () => {
    const m = await moneySetup(t);
    const [main] = await warehouses(m);
    expect(main).toMatchObject({ branchId: m.branch.id, type: 'general', storage: 'main', active: true, used: false });
    expect(main.code).toMatch(/-MAIN$/);
    expect(main.branches).toEqual([{ branchId: m.branch.id, receiving: true, delivery: true }]);
  });

  it('receives and delivers per line warehouse, and points at others in the branch when one is short', async () => {
    const m = await moneySetup(t);
    const rod = await m.item();
    const [main] = await warehouses(m);
    const second = await addWarehouse(m, { code: 'main2', name: 'Second godown' });
    expect(second.status).toBe(201);
    expect(second.body.code).toBe('MAIN2');

    // 100 received: 60 into the main warehouse (the header's), 40 into the second (the line's own).
    const grn = await t.post(
      `${m.c}/documents`,
      invoiceBody(m, {
        kind: 'purchaseBill',
        partyId: m.supplier!.id,
        supplierDocNumber: 'KS-1',
        status: 'issued',
        date: '2026-09-05',
        warehouseId: main.id,
        lines: [line(m.gst(18), { itemId: rod, quantity: 60 }), line(m.gst(18), { itemId: rod, quantity: 40, warehouseId: second.body.id })],
      }),
      { token: m.token },
    );
    expect(grn.status).toBe(201);
    expect(grn.body.warehouseAddress).toMatchObject({ code: main.code, city: 'Mumbai' });
    expect(await stockAt(m, rod, main.id)).toBe(60);
    expect(await stockAt(m, rod, second.body.id)).toBe(40);

    // 70 from the main warehouse is more than it has: the second's 40 is named.
    const short = await t.post(`${m.c}/documents`, invoiceBody(m, { status: 'issued', date: '2026-09-10', lines: [line(m.gst(18), { itemId: rod, quantity: 70 })] }), { token: m.token });
    expect(short.status).toBe(422);
    expect(short.body.code).toBe('INSUFFICIENT_STOCK');
    expect(short.body.issues[0].message).toContain('MAIN2 has 40');

    // Used now: its Warehouse Id. is locked, and it can't be deleted.
    const used = (await warehouses(m)).find((w) => w.code === 'MAIN2')!;
    expect(used).toMatchObject({ code: 'MAIN2', used: true, stock: 40 });
    const renamed = await t.put(`${m.c}/warehouses/${used.id}`, { ...used, code: 'MAIN3' }, { token: m.token, headers: { 'if-match': `"v${used.version}"` } });
    expect(renamed.status).toBe(422);
    expect(renamed.body.code).toBe('WAREHOUSE_IN_USE');
    const closing = await t.put(`${m.c}/warehouses/${used.id}`, { ...used, active: false }, { token: m.token, headers: { 'if-match': `"v${used.version}"` } });
    expect(closing.body.code).toBe('WAREHOUSE_HAS_STOCK');
    expect((await t.del(`${m.c}/warehouses/${used.id}`, { token: m.token })).status).toBe(409);
  });

  it('moves the default tick, and keeps a type to the documents it allows', async () => {
    const m = await moneySetup(t);
    const [main] = await warehouses(m);
    const packing = await addWarehouse(m, { code: 'PACK', name: 'Packing', type: 'packing', storage: 'logical', branches: [{ branchId: m.branch.id, delivery: true }] });
    expect(packing.status).toBe(201);
    expect(packing.body.branches).toEqual([{ branchId: m.branch.id, receiving: false, delivery: true }]);
    const after = (await warehouses(m)).find((w) => w.id === main.id)!;
    expect(after.branches).toEqual([{ branchId: m.branch.id, receiving: true, delivery: false }]);

    // A packing area receives nothing.
    const asReceiving = await addWarehouse(m, { code: 'PACK2', name: 'Packing 2', type: 'packing', storage: 'logical', branches: [{ branchId: m.branch.id, receiving: true }] });
    expect(asReceiving.status).toBe(422);
    const rod = await m.item();
    const bill = await t.post(
      `${m.c}/documents`,
      invoiceBody(m, { kind: 'purchaseBill', partyId: m.supplier!.id, supplierDocNumber: 'KS-2', status: 'issued', date: '2026-09-05', warehouseId: packing.body.id, lines: [line(m.gst(18), { itemId: rod })] }),
      { token: m.token },
    );
    expect(bill.status).toBe(422);
    expect(bill.body.issues.map((i: { field: string }) => i.field)).toContain('warehouseId');

    // Transit is always logical, and an external warehouse needs its party.
    const transit = await addWarehouse(m, { code: 'TRN', name: 'Transit', type: 'transit', storage: 'main' });
    expect(transit.body.storage).toBe('logical');
    expect((await addWarehouse(m, { code: 'EXT', name: 'Job worker', type: 'external' })).status).toBe(422);
    const external = await addWarehouse(m, { code: 'EXT', name: 'Job worker', type: 'external', partyId: m.supplier!.id });
    expect(external.status).toBe(201);
  });

  it('takes no goods into a temporary place after its Valid Till', async () => {
    const m = await moneySetup(t);
    const rod = await m.item();
    expect((await addWarehouse(m, { code: 'FEST', name: 'Festival godown', storage: 'temporary' })).status).toBe(422);
    const fest = await addWarehouse(m, { code: 'FEST', name: 'Festival godown', storage: 'temporary', validTill: '2026-09-30' });
    expect(fest.status).toBe(201);
    const inTime = await t.post(`${m.c}/stock/adjustments`, { branchId: m.branch.id, warehouseId: fest.body.id, date: '2026-09-20', reason: 'found', lines: [{ itemId: rod, quantity: 5 }] }, { token: m.token });
    expect(inTime.status).toBe(201);
    expect(inTime.body.data[0].warehouseId).toBe(fest.body.id);
    t.setNow('2026-10-02T10:00:00Z');
    const late = await t.post(`${m.c}/stock/adjustments`, { branchId: m.branch.id, warehouseId: fest.body.id, date: '2026-10-01', reason: 'found', lines: [{ itemId: rod, quantity: 1 }] }, { token: m.token });
    expect(late.status).toBe(422);
    // Goods still go out.
    const out = await t.post(`${m.c}/stock/adjustments`, { branchId: m.branch.id, warehouseId: fest.body.id, date: '2026-10-01', reason: 'damaged', lines: [{ itemId: rod, quantity: -2 }] }, { token: m.token });
    expect(out.status).toBe(201);
  });

  it('moves stock between two warehouses of one branch at once', async () => {
    const m = await moneySetup(t);
    const rod = await m.item();
    const [main] = await warehouses(m);
    const rej = await addWarehouse(m, { code: 'REJ', name: 'Rejected', type: 'reject', storage: 'logical' });
    await t.post(`${m.c}/stock/adjustments`, { branchId: m.branch.id, date: '2026-09-15', reason: 'found', lines: [{ itemId: rod, quantity: 20 }] }, { token: m.token });
    const moved = await t.post(`${m.c}/stock/transfers`, { itemId: rod, fromWarehouseId: main.id, toWarehouseId: rej.body.id, quantity: 15, date: '2026-09-20' }, { token: m.token });
    expect(moved.status).toBe(201);
    expect(moved.body.transfer).toMatchObject({ status: 'received', route: 'internal' });
    expect(moved.body.transfer.viaWarehouseId).toBeUndefined();
    expect(await stockAt(m, rod, main.id)).toBe(5);
    expect(await stockAt(m, rod, rej.body.id)).toBe(15);
    const rows = await t.deps.db.select().from(schema.stockTransfers).where(and(eq(schema.stockTransfers.companyId, m.companyId), eq(schema.stockTransfers.id, moved.body.transfer.id)));
    expect(rows).toHaveLength(1);
  });
});
