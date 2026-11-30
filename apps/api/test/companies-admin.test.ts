import { describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { schema } from '@esmart/db';
import { BANK, BENGALURU, MUMBAI, ownerWithCompany, setupApi } from './helpers';
import { joinTeam } from './team-helpers';

const t = setupApi();

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a1c4d6e30000000049454e44ae426082', 'hex');

function multipart(name: string, filename: string, type: string, bytes: Buffer) {
  const boundary = '----esmart-test-boundary';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

const branch = (over: Record<string, unknown> = {}) => ({ name: 'Bengaluru', code: 'blr', address: BENGALURU, ...over });

describe('company profile', () => {
  it('saves with a blank TAN, which clears it, and refuses a malformed one', async () => {
    const { token, company, c } = await ownerWithCompany(t);
    const withTan = await t.put(c, { ...company, tan: 'CHED12345A' }, { token });
    expect(withTan.status).toBe(200);
    expect(withTan.body.tan).toBe('CHED12345A');
    const cleared = await t.put(c, { ...withTan.body, tan: '' }, { token });
    expect(cleared.status).toBe(200);
    expect(cleared.body.tan).toBeUndefined();
    expect((await t.put(c, { ...company, tan: 'CHED123' }, { token })).status).toBe(422);
  });

  it('saves with If-Match, ignores plan, and keeps the primary branch address in step', async () => {
    const { token, company, c } = await ownerWithCompany(t);
    const next = { ...company, name: 'Vertex Traders LLP', plan: 'business', phone: '+919876543210', address: { ...MUMBAI, line1: '99 New Road' } };
    const saved = await t.put(c, next, { token, headers: { 'if-match': '"v1"' } });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ name: 'Vertex Traders LLP', plan: 'free', version: 2 });
    const [primary] = await t.deps.db.select().from(schema.branches).where(eq(schema.branches.companyId, company.id!));
    // The head office follows the business: address, GSTIN and phone.
    expect(primary).toMatchObject({ addressLine1: '99 New Road', gstin: company.taxRegistration!.identifier, phone: '+919876543210' });

    const stale = await t.put(c, { ...next, name: 'Lost' }, { token, headers: { 'if-match': '"v1"' } });
    expect(stale.status).toBe(412);

    const badGstin = await t.put(c, { ...next, taxRegistration: { ...company.taxRegistration, identifier: '27AAPFU0939F1ZX' } }, { token });
    expect(badGstin.status).toBe(422);
  });

  it('freezes the tax identity once entries are posted', async () => {
    const { token, company, c, user } = await ownerWithCompany(t);
    const party = await t.post(`${c}/parties`, { kind: 'customer', name: 'Sunrise', currency: 'INR', billingAddress: MUMBAI, openingBalance: { minor: 0, currency: 'INR' }, paymentTermsDays: 0 }, { token });
    const [b] = await t.deps.db.select().from(schema.branches).where(eq(schema.branches.companyId, company.id!));
    await t.deps.db.insert(schema.documents).values({
      id: 'doc_posted', companyId: company.id!, branchId: b.id, kind: 'invoice', number: 'INV/26-27/0001', status: 'issued', partyId: party.body.id,
      date: '2026-09-01', currency: 'INR', createdBy: user.id!,
    });
    const res = await t.put(c, { ...company, legalName: 'Changed Pvt Ltd', fiscalYearStartMonth: 1, taxRegistration: { ...company.taxRegistration, identifier: '29AABCG4321K1ZM' } }, { token });
    expect(res.status).toBe(200);
    expect(res.body.taxRegistration.identifier).toBe('27AAPFU0939F1ZV');
    expect(res.body.fiscalYearStartMonth).toBe(4);
    expect(res.body.legalName).toBeUndefined();
  });

  it('uploads, replaces and removes the logo', async () => {
    const { token, company, c } = await ownerWithCompany(t);
    const up = multipart('file', 'logo.png', 'image/png', PNG);
    const res = await t.put(`${c}/logo`, up.body, { token, headers: up.headers });
    expect(res.status).toBe(200);
    expect(res.body.logoUri).toMatch(/_storage/);
    expect(res.body.version).toBe(2);
    const [att] = await t.deps.db.select().from(schema.attachments).where(eq(schema.attachments.companyId, company.id!));
    expect(att).toMatchObject({ entityType: 'company', entityId: company.id, status: 'ready', mimeType: 'image/png', sizeBytes: PNG.length });
    const storage = t.providers.storage as unknown as { objects: Map<string, unknown> };
    expect(storage.objects.has(att.storageKey)).toBe(true);

    // Replacing drops the old file.
    await t.put(`${c}/logo`, up.body, { token, headers: up.headers });
    const atts = await t.deps.db.select().from(schema.attachments).where(eq(schema.attachments.companyId, company.id!));
    expect(atts).toHaveLength(1);
    expect(storage.objects.has(att.storageKey)).toBe(false);

    const notImage = multipart('file', 'logo.png', 'image/png', Buffer.from('hello'));
    expect((await t.put(`${c}/logo`, notImage.body, { token, headers: notImage.headers })).status).toBe(415);

    // A phone photo of a few MB goes through; past 5 MB it doesn't.
    const photo = multipart('file', 'logo.png', 'image/png', Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024)]));
    expect((await t.put(`${c}/logo`, photo.body, { token, headers: photo.headers })).status).toBe(200);
    const huge = multipart('file', 'logo.png', 'image/png', Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)]));
    const tooBig = await t.put(`${c}/logo`, huge.body, { token, headers: huge.headers });
    expect(tooBig.status).toBe(422);
    expect(tooBig.body.code).toBe('FILE_TOO_LARGE');

    expect((await t.del(`${c}/logo`, { token })).status).toBe(204);
    const got = await t.get(c, { token });
    expect(got.body.logoUri).toBeUndefined();
    expect(await t.deps.db.select().from(schema.attachments).where(eq(schema.attachments.companyId, company.id!))).toHaveLength(0);
  });

  it('uploads and removes the signature, next to the logo', async () => {
    const { token, company, c } = await ownerWithCompany(t);
    const logo = multipart('file', 'logo.png', 'image/png', PNG);
    await t.put(`${c}/logo`, logo.body, { token, headers: logo.headers });
    const sig = multipart('file', 'sign.png', 'image/png', PNG);
    const res = await t.put(`${c}/signature`, sig.body, { token, headers: sig.headers });
    expect(res.status).toBe(200);
    expect(res.body.signatureUri).toMatch(/_storage/);
    // The logo is still there: each image has its own slot.
    expect(res.body.logoUri).toMatch(/_storage/);
    const atts = await t.deps.db.select().from(schema.attachments).where(eq(schema.attachments.companyId, company.id!));
    expect(atts.map((a) => a.storageKey.split('/')[0]).sort()).toEqual(['logos', 'signatures']);

    expect((await t.del(`${c}/signature`, { token })).status).toBe(204);
    const got = await t.get(c, { token });
    expect(got.body.signatureUri).toBeUndefined();
    expect(got.body.logoUri).toMatch(/_storage/);
  });

  it('saves the bank account customers pay into, tidied, and clears it field by field', async () => {
    const { token, c } = await ownerWithCompany(t);
    const current = (await t.get(c, { token })).body;
    const bankDetails = { bankName: 'HDFC Bank', accountName: 'Vertex Traders', accountNumber: '5020 0012 3456 78', ifsc: 'hdfc0001234', branch: 'Andheri', upiId: 'Vertex@OKHDFC' };
    const saved = await t.put(c, { ...current, bankDetails }, { token });
    expect(saved.status).toBe(200);
    expect(saved.body.bankDetails).toEqual({ ...bankDetails, accountNumber: '50200012345678', ifsc: 'HDFC0001234', upiId: 'vertex@okhdfc' });

    // Saved without the field (an older client), the account stays.
    const { bankDetails: _kept, ...withoutBank } = saved.body;
    const kept = await t.put(c, withoutBank, { token });
    expect(kept.body.bankDetails).toEqual(saved.body.bankDetails);

    // An empty string clears that one field.
    const cleared = await t.put(c, { ...kept.body, bankDetails: { ...kept.body.bankDetails, upiId: '' } }, { token });
    expect(cleared.body.bankDetails.upiId).toBeUndefined();
    expect(cleared.body.bankDetails.ifsc).toBe('HDFC0001234');

    // A malformed IFSC doesn't get in.
    const bad = await t.put(c, { ...cleared.body, bankDetails: { ifsc: 'HDFC1234' } }, { token });
    expect(bad.status).toBe(422);
  });

  it('links the invoice bank details to a bank account in the books, and keeps that account while linked', async () => {
    const { token, c } = await ownerWithCompany(t);
    const bank = await t.post(`${c}/payment-accounts`, { name: 'HDFC current', type: 'bank', ...BANK, currency: 'INR', accountNumber: '50200012345678', openingBalance: { minor: 0, currency: 'INR' } }, { token });
    expect(bank.status).toBe(201);
    const wallet = await t.post(`${c}/payment-accounts`, { name: 'Paytm', type: 'wallet', currency: 'INR', openingBalance: { minor: 0, currency: 'INR' } }, { token });
    const current = (await t.get(c, { token })).body;

    // Only a bank account of this business can be linked.
    const notBank = await t.put(c, { ...current, bankDetails: { accountNumber: '50200012345678', paymentAccountId: wallet.body.id } }, { token });
    expect(notBank.status).toBe(422);

    const linked = await t.put(c, { ...current, bankDetails: { accountNumber: '50200012345678', paymentAccountId: bank.body.id } }, { token });
    expect(linked.status).toBe(200);
    expect(linked.body.bankDetails.paymentAccountId).toBe(bank.body.id);

    // An older client that doesn't send the link leaves it as it is.
    const older = await t.put(c, { ...linked.body, bankDetails: { accountNumber: '50200012345678' } }, { token });
    expect(older.body.bankDetails.paymentAccountId).toBe(bank.body.id);

    // While invoices print it, the account can't be deleted or stop being a bank account.
    const del = await t.del(`${c}/payment-accounts/${bank.body.id}`, { token });
    expect(del.status).toBe(409);

    // Unlinked, it can go.
    const unlinked = await t.put(c, { ...older.body, bankDetails: { ...older.body.bankDetails, paymentAccountId: '' } }, { token });
    expect(unlinked.body.bankDetails.paymentAccountId).toBeUndefined();
    expect((await t.del(`${c}/payment-accounts/${bank.body.id}`, { token })).status).toBe(204);
  });
});

describe('branches', () => {
  it('needs the branches module to add one', async () => {
    const free = await ownerWithCompany(t);
    const res = await t.post(`${free.c}/branches`, branch(), { token: free.token });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PLAN_UPGRADE_REQUIRED');
  });

  it('lets a Free business rename its one branch, and keeps the rest from its profile', async () => {
    const free = await ownerWithCompany(t);
    const [head] = (await t.get(`${free.c}/branches`, { token: free.token })).body.data;
    const res = await t.put(`${free.c}/branches/${head.id}`, { ...head, name: 'Main shop', code: 'XX', phone: '+911111111111', address: { ...head.address, line1: 'Elsewhere' } }, { token: free.token });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'Main shop', code: head.code, address: { line1: head.address.line1 } });
    expect(res.body.phone).toBe(head.phone);
  });

  it('keeps exactly one primary branch', async () => {
    const { token, c } = await ownerWithCompany(t, { plan: 'pro' });
    const created = await t.post(`${c}/branches`, branch(), { token });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ code: 'BLR', isPrimary: false, version: 1 });
    expect((await t.post(`${c}/branches`, branch({ name: 'Other' }), { token })).body.code).toBe('BRANCH_CODE_TAKEN');
    // The same place under another code: same name, or same street and PIN.
    expect((await t.post(`${c}/branches`, branch({ code: 'BL2' }), { token })).body.code).toBe('BRANCH_NAME_TAKEN');
    expect((await t.post(`${c}/branches`, branch({ name: 'Other', code: 'BL3' }), { token })).body.code).toBe('BRANCH_ADDRESS_TAKEN');

    const promoted = await t.put(`${c}/branches/${created.body.id}`, { ...created.body, isPrimary: true }, { token, headers: { 'if-match': '"v1"' } });
    expect(promoted.body.isPrimary).toBe(true);
    const list = await t.get(`${c}/branches`, { token });
    expect(list.body.data.filter((b: { isPrimary: boolean }) => b.isPrimary).map((b: { id: string }) => b.id)).toEqual([created.body.id]);

    const unset = await t.put(`${c}/branches/${created.body.id}`, { ...promoted.body, isPrimary: false }, { token });
    expect(unset.status).toBe(409);
    expect(unset.body.code).toBe('PRIMARY_BRANCH_REQUIRED');

    const stale = await t.put(`${c}/branches/${created.body.id}`, { ...promoted.body, name: 'X' }, { token, headers: { 'if-match': '"v1"' } });
    expect(stale.status).toBe(412);
  });

  it('refuses to delete the primary branch or one in use, and 404s other companies', async () => {
    const { token, c, company, user } = await ownerWithCompany(t, { plan: 'pro' });
    const other = await ownerWithCompany(t, { plan: 'pro' });
    const list = await t.get(`${c}/branches`, { token });
    const primary = list.body.data[0];
    expect((await t.del(`${c}/branches/${primary.id}`, { token })).body.code).toBe('BRANCH_IN_USE');

    const spare = await t.post(`${c}/branches`, branch(), { token });
    const used = await t.post(`${c}/branches`, branch({ code: 'PUN', name: 'Pune', address: { ...BENGALURU, line1: '12 Old Airport Road' } }), { token });
    const [account] = await t.deps.db.select().from(schema.paymentAccounts).where(eq(schema.paymentAccounts.companyId, company.id!));
    const party = await t.post(`${c}/parties`, { kind: 'customer', name: 'Sunrise', currency: 'INR', billingAddress: MUMBAI, openingBalance: { minor: 0, currency: 'INR' }, paymentTermsDays: 0 }, { token });
    await t.deps.db.insert(schema.payments).values({
      id: 'pay_b', companyId: company.id!, branchId: used.body.id, number: 'PAY-1', direction: 'received', partyId: party.body.id,
      date: '2026-09-01', amountMinor: 100, currency: 'INR', method: 'cash', accountId: account.id, unallocatedMinor: 100, createdBy: user.id!,
    });
    const inUse = await t.del(`${c}/branches/${used.body.id}`, { token });
    expect(inUse.status).toBe(409);
    expect(inUse.body.code).toBe('BRANCH_IN_USE');

    expect((await t.del(`${other.c}/branches/${spare.body.id}`, { token: other.token })).status).toBe(404);
    expect((await t.del(`${c}/branches/${spare.body.id}`, { token })).status).toBe(204);
    const left = await t.deps.db.select().from(schema.branches).where(and(eq(schema.branches.companyId, company.id!), eq(schema.branches.id, spare.body.id)));
    expect(left).toHaveLength(0);
    const audit = await t.deps.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.entityId, spare.body.id));
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['created', 'deleted']));
  });

  it('shows a branch-limited user only their branches', async () => {
    const { token, c, company } = await ownerWithCompany(t, { plan: 'pro' });
    const blr = await t.post(`${c}/branches`, branch(), { token });
    const member = await joinTeam(t, token, { role: 'sales', companyIds: [company.id!], branchIds: [blr.body.id] });
    const list = await t.get(`${c}/branches`, { token: member.token });
    expect(list.body.data.map((b: { id: string }) => b.id)).toEqual([blr.body.id]);
    const denied = await t.post(`${c}/branches`, branch({ code: 'X1' }), { token: member.token });
    expect(denied.status).toBe(403);
  });
});
