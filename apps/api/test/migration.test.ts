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
