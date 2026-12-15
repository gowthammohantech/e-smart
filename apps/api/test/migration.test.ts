import { describe, expect, it } from 'vitest';
import { sealConnection } from '../src/modules/migration/connection';
import { ownerWithCompany, setupApi, signUpOwner } from './helpers';

// Nothing here reaches a real legacy server: it is unset in most tests, and in one it points at a port nothing listens on.
const t = setupApi();
const down = setupApi({ LEGACY_BOOKS_DATABASE_URL: 'mysql://reader:hunter2-secret@127.0.0.1:1' });

const connect = (c: string) => `${c}/migration/elixir-books/connect`;
const extract = (c: string) => `${c}/migration/elixir-books/extract`;

describe('migration: reading from another platform', () => {
  it('needs a signed-in person', async () => {
    const { c } = await ownerWithCompany(t);
    expect((await t.post(connect(c), { email: 'a@b.in', password: 'x' }, { unchecked: true })).status).toBe(401);
    expect((await t.post(extract(c), { connection: 'x' }, { unchecked: true })).status).toBe(401);
  });

  it('says plainly that the source is not set up when the server has no address for it', async () => {
    const { c, token } = await ownerWithCompany(t);
    const res = await t.post(connect(c), { email: 'a@b.in', password: 'x' }, { token });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('FEATURE_UNAVAILABLE');
  });

  it('refuses a pass that was never issued, before touching the other platform', async () => {
    const { c, token } = await ownerWithCompany(t);
    const res = await t.post(extract(c), { connection: 'not-a-pass' }, { token });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('CONNECTION_EXPIRED');
  });

  it('refuses a pass made for someone else or for another business', async () => {
    const mine = await ownerWithCompany(t);
    const theirs = await signUpOwner(t, { email: 'other@example.com', phone: '9876500000' });
    const forOther = sealConnection(t.deps.config.JWT_SECRET, { source: 'elixir-books', ref: 'elxr_2_0_c047', email: 'x@y.in', scope: { companyId: mine.company.id!, userId: theirs.user.id! }, now: new Date() });
    expect((await t.post(extract(mine.c), { connection: forOther }, { token: mine.token })).body.code).toBe('CONNECTION_EXPIRED');
    const forAnotherBusiness = sealConnection(t.deps.config.JWT_SECRET, { source: 'elixir-books', ref: 'elxr_2_0_c047', email: 'x@y.in', scope: { companyId: 'cmp_someone_else', userId: mine.user.id! }, now: new Date() });
    expect((await t.post(extract(mine.c), { connection: forAnotherBusiness }, { token: mine.token })).body.code).toBe('CONNECTION_EXPIRED');
  });

  it('rejects a source the contract does not list', async () => {
    const { c, token } = await ownerWithCompany(t);
    const res = await t.post(`${c}/migration/not-a-platform/connect`, { email: 'a@b.in', password: 'x' }, { token, unchecked: true });
    expect(res.status).toBe(422);
  });

  it('answers a missing email or password as a validation failure', async () => {
    const { c, token } = await ownerWithCompany(t);
    expect((await t.post(connect(c), { email: 'a@b.in' }, { token, unchecked: true })).status).toBe(422);
    expect((await t.post(connect(c), { password: 'x' }, { token, unchecked: true })).status).toBe(422);
  });

  it('when the other platform cannot be reached, says so without giving away where it is or how to sign in to it', async () => {
    const { c, token } = await ownerWithCompany(down);
    const res = await down.post(connect(c), { email: 'a@b.in', password: 'x' }, { token });
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('LEGACY_UNREACHABLE');
    expect(res.raw).not.toContain('hunter2-secret');
    expect(res.raw).not.toContain('127.0.0.1');
    expect(res.raw).not.toContain('reader');
  });
});

describe('what the old books hold that Smart keeps too', () => {
  it('lays out ledgers with Smart’s groups, and an opening on the side it stood', async () => {
    const { ledgersSheet, smartGroup } = await import('../src/modules/migration/connectors/elixirBooks/shape');
    expect(smartGroup('SUNDRY DEBTORS', 'ASSETS')).toBe('Sundry Debtors');
    expect(smartGroup('', 'EXPENSES')).toBe('Indirect Expenses');
    expect(smartGroup('DIRECT EXPENSES', 'EXPENSES')).toBe('Direct Expenses');
    const sheet = ledgersSheet([
      { id: '1', name: 'Office Rent', group: 'INDIRECT EXPENSES', main: 'EXPENSES', opening: 0 },
      { id: '2', name: 'Bank Loan', group: 'LOANS', main: 'LIABILITIES', opening: -50000 },
    ]);
    expect(sheet.rows[0]).toEqual(['Account Name', 'Group', 'Opening Balance', 'Dr/Cr']);
    expect(sheet.rows[1]).toEqual(['Office Rent', 'Indirect Expenses', '', 'Dr']);
    expect(sheet.rows[2]).toEqual(['Bank Loan', 'Loans', '50000', 'Cr']);
  });

  it('lays out journals and transfers, one row for each line, leaving out a line whose account has no name', async () => {
    const { journalsSheet } = await import('../src/modules/migration/connectors/elixirBooks/shape');
    const names = new Map([['a', 'Office Rent'], ['b', 'Cash from Elixir Books']]);
    const sheet = journalsSheet(
      [
        { id: '9', number: 'JV-1', date: '2024-05-01', contra: false, narration: 'rent', lines: [{ account: 'a', debit: 1000, credit: 0, narration: '' }, { account: 'b', debit: 0, credit: 1000, narration: '' }] },
        { id: '10', number: 'CT-1', date: '2024-05-02', contra: true, narration: '', lines: [{ account: 'b', debit: 5, credit: 0, narration: '' }, { account: 'zz', debit: 0, credit: 5, narration: '' }] },
      ],
      (id) => names.get(id) ?? '',
    );
    expect(sheet.rows[0]).toEqual(['Date', 'Journal No', 'Account', 'Debit', 'Credit', 'Narration', 'Type']);
    expect(sheet.rows[1]).toEqual(['2024-05-01', 'JV-1', 'Office Rent', '1000', '', 'rent', 'Journal']);
    expect(sheet.rows[3]).toEqual(['2024-05-02', 'CT-1', 'Cash from Elixir Books', '5', '', '', 'Contra']);
    expect(sheet.rows).toHaveLength(4);
  });

  it('keeps only carriers with a GSTIN Smart will take, for its own transporter list', async () => {
    const { transportersSheet } = await import('../src/modules/migration/connectors/elixirBooks/shape');
    const sheet = transportersSheet([{ id: '1', name: 'Safe Express', gstin: '27AAPFU0939F1ZV' }, { id: '2', name: 'No GST Carrier', gstin: '' }, { id: '3', name: 'Bad GST', gstin: '27AAPFU0939F1ZX' }]);
    expect(sheet.rows).toEqual([['Name', 'Transporter ID', 'Phone'], ['Safe Express', '27AAPFU0939F1ZV', '']]);
  });
});
