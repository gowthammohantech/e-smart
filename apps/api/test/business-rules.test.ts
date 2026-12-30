import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { schema } from '@esmart/db';
import { MUMBAI, ownerWithCompany, setupApi } from './helpers';

const t = setupApi();

const customer = (name = 'Sunrise') => ({ kind: 'customer', name, currency: 'INR', billingAddress: MUMBAI, openingBalance: { minor: 0, currency: 'INR' }, paymentTermsDays: 30 });

async function book() {
  t.setNow('2026-09-29T10:00:00Z');
  const o = await ownerWithCompany(t);
  const taxes = await t.deps.db.select().from(schema.taxCategories).where(eq(schema.taxCategories.companyId, o.company.id!));
  const tax = taxes.find((x) => Number(x.rate) === 18)!;
  const party = (await t.post(`${o.c}/parties`, customer(), { token: o.token })).body;
  const invoice = async (quantity = 2, status = 'issued', date = '2026-09-20') =>
    (await t.post(`${o.c}/documents`, { kind: 'invoice', status, partyId: party.id, date, currency: 'INR', lines: [{ name: 'Rod', quantity, unit: 'NOS', unitPrice: { minor: 10000, currency: 'INR' }, taxCategoryId: tax.id }] }, { token: o.token }));
  // A return made from the invoice, saying why the goods came back (needed before it is finalised).
  const convert = async (id: string) => {
    const ret = (await t.post(`${o.c}/documents/${id}/convert`, { targetKind: 'salesReturn' }, { token: o.token })).body;
    type Line = { name: string; quantity: number; unit: string; taxCategoryId: string };
    const lines = ret.lines.map((l: Line) => ({ name: l.name, quantity: l.quantity, unit: l.unit, unitPrice: { minor: 0, currency: 'INR' }, taxCategoryId: l.taxCategoryId }));
    await t.patch(`${o.c}/documents/${ret.id}`, { kind: 'salesReturn', partyId: party.id, date: ret.date, currency: 'INR', sourceDocumentId: id, returnReason: 'damaged', lines }, { token: o.token });
    return ret;
  };
  // The credit note made from a finalised return: a return brings the goods back, its credit note the money.
  // Given its reason, as a credit note says why it is raised before it is issued.
  const credit = async (returnId: string) => {
    const draft = (await t.post(`${o.c}/documents/${returnId}/convert`, { targetKind: 'creditNote' }, { token: o.token })).body;
    return (await t.patch(`${o.c}/documents/${draft.id}`, { ...draft, noteReason: 'deficiency' }, { token: o.token })).body;
  };
  const finalize = (id: string) => t.post(`${o.c}/documents/${id}/finalize`, {}, { token: o.token });
  const get = async (id: string) => (await t.get(`${o.c}/documents/${id}`, { token: o.token })).body;
  return { ...o, tax, party, invoice, convert, credit, finalize, get };
}

describe('credit notes', () => {
  it('C1: a return brings goods back only; its credit note reduces what the invoice owes, and cancelling that restores it', async () => {
    const b = await book();
    const inv = (await b.invoice()).body;
    const ret = await b.convert(inv.id);
    expect((await b.finalize(ret.id)).status).toBe(200);
    expect((await b.get(ret.id)).status).toBe('approved');
    // Stock-only: the invoice still owes all of it.
    expect((await b.get(inv.id)).status).toBe('issued');

    const cn = await b.credit(ret.id);
    expect((await b.finalize(cn.id)).status).toBe(200);
    expect((await b.get(inv.id)).status).toBe('paid');
    expect((await t.post(`${b.c}/documents/${cn.id}/status`, { status: 'cancelled' }, { token: b.token })).status).toBe(200);
    expect((await b.get(inv.id)).status).toBe('issued');
  });

  it('C3: returns cannot add up to more than was sold', async () => {
    const b = await book();
    const inv = (await b.invoice()).body;
    const first = await b.convert(inv.id);
    expect((await b.finalize(first.id)).status).toBe(200);
    const second = await b.convert(inv.id);
    const res = await b.finalize(second.id);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('RETURN_EXCEEDS_SOURCE');
  });

  it('C3: an invoice with a live return cannot be cancelled', async () => {
    const b = await book();
    const inv = (await b.invoice()).body;
    const ret = await b.convert(inv.id);
    await b.finalize(ret.id);
    const res = await t.post(`${b.c}/documents/${inv.id}/status`, { status: 'cancelled' }, { token: b.token });
    expect(res.body.code).toBe('DOCUMENT_HAS_RETURNS');
  });

  it('C2: the credit note made from a return keeps the rate charged, after the category changes', async () => {
    const b = await book();
    const inv = (await b.invoice()).body;
    await t.deps.db.update(schema.taxCategories).set({ rate: '28' }).where(eq(schema.taxCategories.id, b.tax.id));
    const ret = await b.convert(inv.id);
    await b.finalize(ret.id);
    const cn = await b.credit(ret.id);
    await b.finalize(cn.id);
    expect((await b.get(cn.id)).totals.totalTax.minor).toBe(inv.totals.totalTax.minor);
  });
});

describe('rates', () => {
  it('C2: a document dated before a rate change charges the rate then', async () => {
    const b = await book();
    const cat = (await t.get(`${b.c}/tax-categories`, { token: b.token })).body.data.find((x: { id: string }) => x.id === b.tax.id);
    const save = await t.put(`${b.c}/tax-categories/${b.tax.id}`, { ...cat, rate: 28, effectiveFrom: '2026-09-25' }, { token: b.token });
    expect(save.status).toBe(200);
    const old = (await b.invoice(1, 'issued', '2026-09-20')).body;
    const now = (await b.invoice(1, 'issued', '2026-09-28')).body;
    expect(old.lines[0].taxRate).toBe(18);
    expect(now.lines[0].taxRate).toBe(28);
  });
});

describe('numbering', () => {
  it('C4: an old-year document leaves the current sequence alone', async () => {
    const b = await book();
    const first = (await b.invoice(1, 'issued', '2026-09-20')).body;
    expect(first.number).toBe('INV/26-27/0001');
    t.setNow('2027-05-02T10:00:00Z');
    const fresh = (await b.invoice(1, 'issued', '2027-05-01')).body;
    expect(fresh.number).toBe('INV/27-28/0001');
    const late = (await b.invoice(1, 'issued', '2027-03-20')).body;
    expect(late.number).toBe('INV/26-27/0002');
    const next = (await b.invoice(1, 'issued', '2027-05-02')).body;
    expect(next.number).toBe('INV/27-28/0002');
  });

  it('an old-year document takes the first free number, however many that year already holds', async () => {
    const b = await book();
    const first = (await b.invoice(1, 'issued', '2026-09-20')).body;
    expect(first.number).toBe('INV/26-27/0001');
    // The year 26-27 holds 0001 to 0150, all but 0077 (as a migration of an old year leaves it).
    const [row] = await t.deps.db.select().from(schema.documents).where(eq(schema.documents.id, first.id));
    const numbers = Array.from({ length: 149 }, (_, i) => i + 2).filter((n) => n !== 77);
    await t.deps.db.insert(schema.documents).values(numbers.map((n) => ({ ...row, id: `doc_${randomUUID().replace(/-/g, "").slice(0, 26)}`, number: `INV/26-27/${String(n).padStart(4, '0')}` })));
    t.setNow('2027-05-02T10:00:00Z');
    expect((await b.invoice(1, 'issued', '2027-05-01')).body.number).toBe('INV/27-28/0001');
    // Past the first number and past the first 64 looked at together: the gap, then the one after the run.
    expect((await b.invoice(1, 'issued', '2027-03-20')).body.number).toBe('INV/26-27/0077');
    expect((await b.invoice(1, 'issued', '2027-03-21')).body.number).toBe('INV/26-27/0151');
    // The current year's counter is left where it was.
    expect((await b.invoice(1, 'issued', '2027-05-02')).body.number).toBe('INV/27-28/0002');
  });

  it('C10: refuses a series whose numbers would be too long for a tax invoice', async () => {
    const b = await book();
    const [s] = await t.deps.db.select().from(schema.numberingSeries).where(and(eq(schema.numberingSeries.companyId, b.company.id!), eq(schema.numberingSeries.kind, 'invoice')));
    const res = await t.put(`${b.c}/numbering-series/${s.id}`, { prefix: 'LONGPREFIX', nextNumber: 1, padding: 6, includeFiscalYear: true }, { token: b.token });
    expect(res.status).toBe(422);
  });
});

describe('periods and dates', () => {
  it('C5: closed books refuse finalising and cancelling, until an owner reopens them', async () => {
    const b = await book();
    const inv = (await b.invoice(1, 'issued', '2026-09-20')).body;
    const draft = (await b.invoice(1, 'draft', '2026-09-21')).body;
    await t.deps.db.update(schema.companies).set({ lockedThroughDate: '2026-09-30' }).where(eq(schema.companies.id, b.company.id!));

    expect((await b.finalize(draft.id)).body.code).toBe('PERIOD_LOCKED');
    expect((await t.post(`${b.c}/documents/${inv.id}/status`, { status: 'cancelled' }, { token: b.token })).body.code).toBe('PERIOD_LOCKED');

    await t.deps.db.update(schema.companies).set({ lockedThroughDate: null }).where(eq(schema.companies.id, b.company.id!));
    expect((await b.finalize(draft.id)).status).toBe(200);
  });

  it('C5: a tax document cannot be dated in the future', async () => {
    const b = await book();
    const res = await b.invoice(1, 'issued', '2026-10-05');
    expect(res.body.code).toBe('DOCUMENT_DATED_IN_FUTURE');
  });

  it('C9: the business date is IST: at 20:00 UTC it is already tomorrow', async () => {
    const b = await book();
    t.setNow('2026-09-29T20:00:00Z');
    expect((await b.invoice(1, 'issued', '2026-09-30')).status).toBe(201);
    const inv = (await b.invoice(1, 'draft', '2026-09-30')).body;
    expect(inv.date).toBe('2026-09-30');
  });
});

describe('plan cap', () => {
  async function atLimit() {
    const b = await book();
    await t.deps.db.update(schema.companies).set({ plan: 'free' }).where(eq(schema.companies.id, b.company.id!));
    for (let i = 0; i < 20; i++) expect((await b.invoice(1)).status).toBe(201);
    return b;
  }

  it('C8: refuses the 21st invoice of the month on the free plan', async () => {
    const b = await atLimit();
    const res = await b.invoice(1);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PLAN_LIMIT_REACHED');
  });

  it('C8: lets through one that had been waiting in an offline queue', async () => {
    const b = await atLimit();
    const body = { kind: 'invoice', status: 'issued', partyId: b.party.id, date: '2026-09-20', currency: 'INR', lines: [{ name: 'Rod', quantity: 1, unit: 'NOS', unitPrice: { minor: 10000, currency: 'INR' }, taxCategoryId: b.tax.id }] };
    const res = await t.post('/sync/push', { mutations: [{ id: randomUUID(), method: 'POST', path: `${b.c}/documents`, body, queuedAt: '2026-09-29T08:00:00Z' }] }, { token: b.token });
    expect(res.body.results[0].status).toBe('applied');
    const fresh = await t.post('/sync/push', { mutations: [{ id: randomUUID(), method: 'POST', path: `${b.c}/documents`, body, queuedAt: '2026-09-29T09:59:00Z' }] }, { token: b.token });
    expect(fresh.body.results[0].error.code).toBe('PLAN_LIMIT_REACHED');
  });
});
