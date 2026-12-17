import { beforeEach, describe, expect, it } from 'vitest';
import { setupApi } from './helpers';
import { documentRow, invoiceBody, moneySetup } from './money-fixtures';

const t = setupApi();
beforeEach(() => t.setNow('2026-09-29T10:00:00Z'));

describe('documents: importing many at once', () => {
  it('makes the same documents as creating them one by one, and leaves out only the one that is refused', async () => {
    const m = await moneySetup(t);
    const single = await t.post(`${m.c}/documents`, invoiceBody(m), { token: m.token });
    expect(single.status).toBe(201);

    const res = await t.post(`${m.c}/documents/import`, { documents: [invoiceBody(m), invoiceBody(m, { partyId: 'pty_missing' }), invoiceBody(m, { partyId: m.bengaluru.id })] }, { token: m.token });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ created: 2, invalid: 1 });
    expect(res.body.results.map((r: { status: string }) => r.status)).toEqual(['created', 'invalid', 'created']);
    expect(res.body.results[1].issues[0].message).toMatch(/No such party/);

    // The same totals and the same rows a single create writes.
    const first = await documentRow(t, res.body.results[0].id);
    const one = await documentRow(t, single.body.id);
    expect(first).toMatchObject({ status: one.status, subtotalMinor: one.subtotalMinor, totalTaxMinor: one.totalTaxMinor, grandTotalMinor: one.grandTotalMinor, number: 'INVOICE-DRAFT' });
    const detail = await t.get(`${m.c}/documents/${res.body.results[2].id}`, { token: m.token });
    expect(detail.body.totals.taxLines[0].components[0].type).toBe('IGST');
  });

  it('writes nothing on a dry run', async () => {
    const m = await moneySetup(t);
    const before = await t.get(`${m.c}/documents`, { token: m.token });
    const res = await t.post(`${m.c}/documents/import`, { documents: [invoiceBody(m)], dryRun: true }, { token: m.token });
    expect(res.body).toMatchObject({ created: 1, invalid: 0 });
    const after = await t.get(`${m.c}/documents`, { token: m.token });
    expect(after.body.data).toHaveLength(before.body.data.length);
  });

  it('is refused to someone who may not create documents', async () => {
    const m = await moneySetup(t);
    const res = await t.post(`${m.c}/documents/import`, { documents: [invoiceBody(m)] });
    expect([401, 403]).toContain(res.status);
  });
});
