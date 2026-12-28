import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { schema } from '@esmart/db';
import { setupApi } from './helpers';
import { fundCash, invoiceBody, moneySetup, type Money } from './money-fixtures';

/**
 * A migration's batch may reach the server twice: the first answer was lost (a timeout, a dropped connection) and the
 * migrator sends it again. Whatever the books already hold is left out as a duplicate, so nothing is saved twice.
 */
const t = setupApi();
beforeEach(() => t.setNow('2026-09-29T10:00:00Z'));

const inr = (minor: number) => ({ minor, currency: 'INR' });
const statuses = (body: { results: { status: string }[] }) => body.results.map((r) => r.status);

async function countOf(table: typeof schema.documents | typeof schema.payments | typeof schema.expenses, companyId: string) {
  return (await t.deps.db.select({ id: table.id }).from(table).where(eq(table.companyId, companyId))).length;
}

describe('documents sent again', () => {
  const docs = (m: Money) => [
    invoiceBody(m, { reference: 'OLD-1', status: 'issued' }),
    invoiceBody(m, { reference: 'OLD-2' }),
    invoiceBody(m, { partyId: m.bengaluru.id, reference: 'OLD-1' }),
  ];

  it('a batch sent twice is saved once, drafts and issued alike', async () => {
    const m = await moneySetup(t);
    const first = await t.post(`${m.c}/documents/import`, { documents: docs(m) }, { token: m.token });
    expect(first.body).toMatchObject({ created: 3, skipped: 0, invalid: 0 });
    const held = await countOf(schema.documents, m.companyId);

    const again = await t.post(`${m.c}/documents/import`, { documents: docs(m) }, { token: m.token });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ created: 0, skipped: 3, invalid: 0 });
    expect(statuses(again.body)).toEqual(['duplicate', 'duplicate', 'duplicate']);
    expect(again.body.results[0].issues[0].message).toMatch(/OLD-1 is already in the books/);
    expect(await countOf(schema.documents, m.companyId)).toBe(held);
  });

  it('matches the reference without case, spaces or punctuation, and only for the same party and kind', async () => {
    const m = await moneySetup(t);
    await t.post(`${m.c}/documents/import`, { documents: [invoiceBody(m, { reference: 'INV/0001' })] }, { token: m.token });
    const res = await t.post(
      `${m.c}/documents/import`,
      {
        documents: [
          invoiceBody(m, { reference: 'inv 0001' }),
          invoiceBody(m, { partyId: m.bengaluru.id, reference: 'INV/0001' }),
          invoiceBody(m, { kind: 'quote', reference: 'INV/0001' }),
        ],
      },
      { token: m.token },
    );
    expect(statuses(res.body)).toEqual(['duplicate', 'created', 'created']);
  });

  it('the second of two alike in one batch is a duplicate; documents with no reference are never matched', async () => {
    const m = await moneySetup(t);
    const res = await t.post(`${m.c}/documents/import`, { documents: [invoiceBody(m, { reference: 'X-9' }), invoiceBody(m, { reference: 'X-9' }), invoiceBody(m), invoiceBody(m)] }, { token: m.token });
    expect(statuses(res.body)).toEqual(['created', 'duplicate', 'created', 'created']);
  });

  it('a cancelled document does not count, and a dry run reports duplicates without writing', async () => {
    const m = await moneySetup(t);
    const first = await t.post(`${m.c}/documents/import`, { documents: [invoiceBody(m, { reference: 'C-1' }), invoiceBody(m, { reference: 'C-2' })] }, { token: m.token });
    await t.deps.db.update(schema.documents).set({ status: 'cancelled' }).where(eq(schema.documents.id, first.body.results[0].id));
    const held = await countOf(schema.documents, m.companyId);

    const dry = await t.post(`${m.c}/documents/import`, { documents: [invoiceBody(m, { reference: 'C-1' }), invoiceBody(m, { reference: 'C-2' })], dryRun: true }, { token: m.token });
    expect(dry.body).toMatchObject({ created: 1, skipped: 1, invalid: 0 });
    expect(statuses(dry.body)).toEqual(['created', 'duplicate']);
    expect(await countOf(schema.documents, m.companyId)).toBe(held);
  });

  it('a supplier bill is matched by the supplier’s bill number', async () => {
    const m = await moneySetup(t);
    const bill = { ...invoiceBody(m, { partyId: m.supplier!.id }), kind: 'purchaseBill', supplierDocNumber: 'KS-77', supplierDocDate: '2026-09-28' };
    const first = await t.post(`${m.c}/documents/import`, { documents: [bill] }, { token: m.token });
    expect(statuses(first.body)).toEqual(['created']);
    const again = await t.post(`${m.c}/documents/import`, { documents: [bill] }, { token: m.token });
    expect(statuses(again.body)).toEqual(['duplicate']);
  });
});

describe('payments sent again', () => {
  const receipt = (m: Money, over: Record<string, unknown> = {}) => ({ direction: 'received', partyId: m.mumbai.id, date: '2026-09-20', amount: inr(50_000), currency: 'INR', method: 'cash', accountId: m.cash.id, allocations: [], ...over });

  it('a batch sent twice is saved once; two real payments alike are both kept', async () => {
    const m = await moneySetup(t);
    const batch = [receipt(m), receipt(m), receipt(m, { reference: 'UTR 1', amount: inr(70_000) })];
    const first = await t.post(`${m.c}/payments/import`, { payments: batch }, { token: m.token });
    expect(first.body).toMatchObject({ created: 3, skipped: 0, invalid: 0 });

    const again = await t.post(`${m.c}/payments/import`, { payments: batch }, { token: m.token });
    expect(again.body).toMatchObject({ created: 0, skipped: 3, invalid: 0 });
    expect(await countOf(schema.payments, m.companyId)).toBe(3);

    // The books hold two alike; a batch with three of them adds only the third.
    const three = await t.post(`${m.c}/payments/import`, { payments: [receipt(m), receipt(m), receipt(m)] }, { token: m.token });
    expect(statuses(three.body)).toEqual(['duplicate', 'duplicate', 'created']);
  });

  it('a different day, amount, contact or reference is a different payment', async () => {
    const m = await moneySetup(t);
    await t.post(`${m.c}/payments/import`, { payments: [receipt(m, { reference: 'R-1' })] }, { token: m.token });
    const res = await t.post(
      `${m.c}/payments/import`,
      { payments: [receipt(m, { reference: 'r 1' }), receipt(m, { reference: 'R-2' }), receipt(m, { reference: 'R-1', date: '2026-09-21' }), receipt(m, { reference: 'R-1', partyId: m.bengaluru.id }), receipt(m, { reference: 'R-1', amount: inr(1) })] },
      { token: m.token },
    );
    expect(statuses(res.body)).toEqual(['duplicate', 'created', 'created', 'created', 'created']);
  });
});

describe('expenses sent again', () => {
  it('a batch sent twice is saved once', async () => {
    const m = await moneySetup(t);
    await fundCash(t, m);
    const cat = (await t.post(`${m.c}/expense-categories`, { name: 'Migrated rent' }, { token: m.token })).body as { id: string };
    const expense = (over: Record<string, unknown> = {}) => ({ categoryId: cat.id, date: '2026-09-10', amount: inr(10_000), currency: 'INR', accountId: m.cash.id, method: 'cash', ...over });
    const batch = [expense(), expense({ reference: 'Bill 4471' }), expense({ notes: 'September' })];
    const first = await t.post(`${m.c}/expenses/import`, { expenses: batch }, { token: m.token });
    expect(first.body).toMatchObject({ created: 3, skipped: 0, invalid: 0 });

    const again = await t.post(`${m.c}/expenses/import`, { expenses: [...batch, expense({ notes: 'October' })] }, { token: m.token });
    expect(statuses(again.body)).toEqual(['duplicate', 'duplicate', 'duplicate', 'created']);
    expect(await countOf(schema.expenses, m.companyId)).toBe(4);
  });
});

describe('a batch resent with the same Idempotency-Key', () => {
  it('gets the first answer back, so the migrator counts what it created', async () => {
    const m = await moneySetup(t);
    const key = randomUUID();
    const body = { documents: [invoiceBody(m, { reference: 'K-1' }), invoiceBody(m, { reference: 'K-2' })] };
    const first = await t.post(`${m.c}/documents/import`, body, { token: m.token, headers: { 'idempotency-key': key } });
    const again = await t.post(`${m.c}/documents/import`, body, { token: m.token, headers: { 'idempotency-key': key } });
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body).toEqual(first.body);
    expect(again.body).toMatchObject({ created: 2, skipped: 0 });
  });
});
