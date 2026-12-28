import { describe, expect, it } from 'vitest';
import { setupApi } from './helpers';
import { invoiceBody, moneySetup, type Money } from './money-fixtures';

const t = setupApi();

const issue = (m: Money, over: Record<string, unknown> = {}) => t.post(`${m.c}/documents`, invoiceBody(m, { status: 'issued', ...over }), { token: m.token });

/** Turns branch-wise numbering on with one Domestic invoice voucher type. */
async function branchWise(m: Money) {
  const on = await t.put(`${m.c}/branch-numbering`, { enabled: true }, { token: m.token });
  expect(on.status).toBe(200);
  const vt = await t.post(`${m.c}/voucher-types`, { kind: 'invoice', name: 'Domestic' }, { token: m.token });
  expect(vt.status).toBe(201);
  const row = (over: Record<string, unknown> = {}) => ({ branchId: m.branch.id, yearStart: '2026-04-01', kind: 'invoice', voucherTypeId: vt.body.id, prefix: 'EBS/', digits: 4, suffix: '/26-27', ...over });
  return { voucherTypeId: vt.body.id as string, row };
}

async function branch(m: Money, name: string, code: string) {
  const res = await t.post(`${m.c}/branches`, { name, code, address: { line1: `1 ${name} Road`, city: name, state: 'Maharashtra', stateCode: '27', postalCode: '411004', country: 'IN' } }, { token: m.token });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

describe('branch-wise numbering', () => {
  it('is for Pro and Business', async () => {
    const m = await moneySetup(t, 'basic');
    const res = await t.put(`${m.c}/branch-numbering`, { enabled: true }, { token: m.token });
    expect(res.status).toBe(403);
  });

  it('numbers from the branch row once on, from Last No. Used, and blocks a branch without one', async () => {
    const m = await moneySetup(t);
    // Off, the company-wide series numbers it, as before.
    expect((await issue(m)).status).toBe(201);
    const { voucherTypeId, row } = await branchWise(m);
    const missing = await issue(m);
    expect(missing.status).toBe(409);
    expect(missing.body.code).toBe('NUMBERING_SERIES_MISSING');

    const made = await t.post(`${m.c}/numbering-rows`, row({ prefix: 'ebs/', lastNoUsed: 250 }), { token: m.token });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ prefix: 'EBS/', lastIssued: null, isDefault: false });

    const options = await t.get(`${m.c}/numbering-options`, { token: m.token, query: { branchId: m.branch.id, kind: 'invoice', date: '2026-09-29' } });
    expect(options.body).toMatchObject({ enabled: true, mode: 'only', voucherTypeId });
    expect(options.body.voucherTypes[0]).toMatchObject({ next: 'EBS/0251/26-27', state: 'ok' });

    const first = await issue(m);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ number: 'EBS/0251/26-27', voucherTypeId });
    expect((await issue(m)).body.number).toBe('EBS/0252/26-27');

    // Once a number is given, its pattern and Last No. Used stay; the digits may still go up.
    const [current] = (await t.get(`${m.c}/numbering-rows`, { token: m.token, query: { year: '2026-04-01' } })).body.data;
    const locked = await t.put(`${m.c}/numbering-rows/${current.id}`, row({ prefix: 'MDU/', lastNoUsed: 250 }), { token: m.token, headers: { 'if-match': `"v${current.version}"` } });
    expect(locked.status).toBe(422);
    expect(locked.body.code).toBe('NUMBERING_IN_USE');
    const wider = await t.put(`${m.c}/numbering-rows/${current.id}`, row({ digits: 5, lastNoUsed: 250 }), { token: m.token, headers: { 'if-match': `"v${current.version}"` } });
    expect(wider.status).toBe(200);
    expect((await issue(m)).body.number).toBe('EBS/00253/26-27');
    const removed = await t.del(`${m.c}/numbering-rows/${current.id}`, { token: m.token });
    expect(removed.status).toBe(409);
  });

  it('checks a row as GST reads the number, and keeps a branch to one series', async () => {
    const m = await moneySetup(t);
    const { row } = await branchWise(m);
    const long = await t.post(`${m.c}/numbering-rows`, row({ prefix: 'CHENNAI/SI/' }), { token: m.token });
    expect(long.status).toBe(422);
    expect(long.body.code).toBe('NUMBER_TOO_LONG');
    const start = await t.post(`${m.c}/numbering-rows`, row({ prefix: '' }), { token: m.token });
    expect(start.body.code).toBe('NUMBERING_START');
    const odd = await t.post(`${m.c}/numbering-rows`, row({ prefix: 'EBS_' }), { token: m.token });
    expect(odd.body.code).toBe('NUMBERING_CHARACTER');
    expect((await t.post(`${m.c}/numbering-rows`, row(), { token: m.token })).status).toBe(201);
    const twice = await t.post(`${m.c}/numbering-rows`, row({ prefix: 'NEW/' }), { token: m.token });
    expect(twice.status).toBe(422);
    expect(twice.body.code).toBe('NUMBERING_DUPLICATE');
  });

  it('shares a count with a branch of the same GSTIN, and copies it to one that counts apart', async () => {
    const m = await moneySetup(t);
    const pune = await branch(m, 'Pune', 'PNQ');
    const nagpur = await branch(m, 'Nagpur', 'NGP');
    const { row } = await branchWise(m);
    // Under the same GSTIN a separate count needs its own prefix.
    const same = await t.post(`${m.c}/numbering-rows`, row({ sharedWith: [{ branchId: nagpur, count: 'separate' }] }), { token: m.token });
    expect(same.status).toBe(422);
    expect(same.body.code).toBe('NUMBERING_SAME_PATTERN');
    const made = await t.post(
      `${m.c}/numbering-rows`,
      row({ sharedWith: [{ branchId: pune, count: 'shared' }, { branchId: nagpur, count: 'separate', prefix: 'NGP/' }] }),
      { token: m.token },
    );
    expect(made.status).toBe(201);
    expect(made.body.sharedWith).toEqual(expect.arrayContaining([{ branchId: pune, count: 'shared' }, expect.objectContaining({ branchId: nagpur, count: 'separate', prefix: 'NGP/' })]));

    expect((await issue(m)).body.number).toBe('EBS/0001/26-27');
    expect((await issue(m, { branchId: pune })).body.number).toBe('EBS/0002/26-27');
    expect((await issue(m, { branchId: nagpur })).body.number).toBe('NGP/0001/26-27');
    expect((await issue(m)).body.number).toBe('EBS/0003/26-27');
  });

  it('warns on the last number and blocks after it', async () => {
    const m = await moneySetup(t);
    const { row } = await branchWise(m);
    expect((await t.post(`${m.c}/numbering-rows`, row({ digits: 1, suffix: '', lastNoUsed: 8 }), { token: m.token })).status).toBe(201);
    const options = await t.get(`${m.c}/numbering-options`, { token: m.token, query: { branchId: m.branch.id, kind: 'invoice', date: '2026-09-29' } });
    expect(options.body.voucherTypes[0]).toMatchObject({ next: 'EBS/9', state: 'last' });
    expect((await issue(m)).body.number).toBe('EBS/9');
    const full = await issue(m);
    expect(full.status).toBe(409);
    expect(full.body.code).toBe('NUMBERING_FULL');
  });

  it('copies a branch’s rows to the new year, shown first and once', async () => {
    const m = await moneySetup(t);
    const { row } = await branchWise(m);
    expect((await t.post(`${m.c}/numbering-rows`, row({ lastNoUsed: 40, isDefault: true }), { token: m.token })).status).toBe(201);
    const dry = await t.post(`${m.c}/numbering-rows/copy-year`, { branchId: m.branch.id, fromYear: '2026-04-01', dryRun: true }, { token: m.token });
    expect(dry.status).toBe(200);
    expect(dry.body).toMatchObject({ skipped: 0, data: [expect.objectContaining({ yearStart: '2027-04-01', prefix: 'EBS/', suffix: '/27-28', lastNoUsed: 0, isDefault: true })] });
    expect((await t.get(`${m.c}/numbering-rows`, { token: m.token, query: { year: '2027-04-01' } })).body.data).toHaveLength(0);
    const done = await t.post(`${m.c}/numbering-rows/copy-year`, { branchId: m.branch.id, fromYear: '2026-04-01' }, { token: m.token });
    expect(done.body.data).toHaveLength(1);
    const again = await t.post(`${m.c}/numbering-rows/copy-year`, { branchId: m.branch.id, fromYear: '2026-04-01' }, { token: m.token });
    expect(again.body).toMatchObject({ data: [], skipped: 1 });
  });
});
