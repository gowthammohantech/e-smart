import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../config';
import { ReturnsError } from '../returns';
import { AdaequareReturns, parseGstr2b } from './returns';
import { GspRequestError, type GspRequest, type GspTransport } from './transport';

const config = () => loadConfig({ TAXATION_ADAEQUARE_BASE_URL: 'https://gsp.example.test/test/', TAXATION_ADAEQUARE_APP_ID: 'app', TAXATION_ADAEQUARE_APP_SECRET: 'secret' });

/** Records each request and answers from a queue. */
function fake(answers: (unknown | Error)[]) {
  const calls: { method: string; request: GspRequest }[] = [];
  const transport: GspTransport = {
    authenticate: async () => ({ accessToken: 'bearer', expiresInSeconds: 3600 }),
    get: async (request) => {
      calls.push({ method: 'get', request });
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return { success: true, result: next } as never;
    },
    post: async (request) => {
      calls.push({ method: 'post', request });
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return { success: true, result: next } as never;
    },
  };
  return { transport, calls };
}

const session = { authToken: 'tok', expiresAt: new Date('2026-10-01T12:00:00Z'), refreshableUntil: new Date('2026-10-30T00:00:00Z') };
const ctx = { gstin: '27AABCV1234F1ZO', username: 'vertex', session };

describe('GSTR-2B as GSTN publishes it', () => {
  it('flattens invoices, notes, amendments and imports into entries in paise', () => {
    const r = parseGstr2b({
      data: {
        gendt: '14-10-2026',
        docdata: {
          b2b: [{ ctin: '29AACFA9876P1ZH', trdnm: 'Anand Steel', supfildt: '11-10-2026', inv: [{ inum: 'AS/101', dt: '05-09-2026', val: 11800, pos: '27', rev: 'N', itcavl: 'Y', items: [{ txval: 10000, igst: 1800, cgst: 0, sgst: 0, cess: 0 }] }] }],
          b2ba: [{ ctin: '29AACFA9876P1ZH', inv: [{ inum: 'AS/099', oinum: 'AS/98', dt: '30-08-2026', rev: 'N', itcavl: 'N', rsn: 'P', txval: 500, igst: 90 }] }],
          cdnr: [{ ctin: '27AAACB1111C1ZZ', nt: [{ ntnum: 'CN-7', typ: 'C', dt: '20-09-2026', rev: 'Y', itcavl: 'Y', items: [{ txval: 1000, cgst: 90, sgst: 90 }] }] }],
          impg: [{ portcode: 'INNSA1', boenum: '1234567', boedt: '02-09-2026', txval: 50000, igst: 9000, cess: 0 }],
        },
      },
    });
    expect(r.status).toBe('generated');
    if (r.status !== 'generated') return;
    expect(r.generatedAt).toBe('2026-10-14');
    expect(r.entries).toEqual([
      expect.objectContaining({ section: 'b2b', supplierGstin: '29AACFA9876P1ZH', number: 'AS/101', date: '2026-09-05', taxableMinor: 1_000_000, igstMinor: 180_000, itcAvailable: true, supplierFiledOn: '2026-10-11' }),
      expect.objectContaining({ section: 'b2ba', number: 'AS/099', originalNumber: 'AS/98', taxableMinor: 50_000, itcAvailable: false, itcReason: 'P' }),
      expect.objectContaining({ section: 'cdnr', documentType: 'C', reverseCharge: true, cgstMinor: 9_000, sgstMinor: 9_000 }),
      expect.objectContaining({ section: 'impg', documentType: 'BOE', number: '1234567', igstMinor: 900_000 }),
    ]);
  });

  it('reads an empty answer as not generated', () => {
    expect(parseGstr2b({ data: {} })).toEqual({ status: 'notGenerated' });
  });
});

describe('Adaequare returns', () => {
  it('connects with the OTP by checking it on a GSTR-2B call through the Enriched API', async () => {
    const { transport, calls } = fake([{}, { chksum: 'X', data: { gendt: '14-09-2026', docdata: { b2b: [] } } }]);
    const gsp = new AdaequareReturns(config(), transport, () => Date.parse('2026-10-01T06:00:00Z'));
    await gsp.requestOtp(ctx.gstin, 'vertex');
    const s = await gsp.authenticate(ctx.gstin, 'vertex', '575757');
    expect(s.authToken).toBe('575757');
    expect(s.expiresAt.toISOString()).toBe('2026-10-01T12:00:00.000Z');
    expect(calls[1].method).toBe('get');
    expect(calls[1].request.path).toBe('/enriched/returns/gstr2b');
    expect(calls[1].request.query).toEqual({ action: 'GET2B', gstin: ctx.gstin, rtnprd: '092026' });
    expect(calls[1].request.headers).toMatchObject({ gstin: ctx.gstin, 'state-cd': '27', username: 'vertex', otp: '575757', ret_period: '092026' });
    expect(calls[1].request.headers).not.toHaveProperty('auth-token');
    expect(calls[1].request.token).toBe('bearer');
  });

  it('reads an AUTH code on connecting as a wrong OTP, and "not generated" as connected', async () => {
    const wrong = new GspRequestError('AUTH4033: invalid OTP', 'envelope', 422);
    const notYet = new GspRequestError('RET2B1016: GSTR-2B is not generated', 'envelope', 422);
    const { transport } = fake([wrong, notYet]);
    const gsp = new AdaequareReturns(config(), transport, () => Date.parse('2026-10-01T06:00:00Z'));
    await expect(gsp.authenticate(ctx.gstin, 'vertex', '111111')).rejects.toMatchObject({ code: 'PORTAL_REFUSED', portalCodes: ['AUTH4033'] });
    await expect(gsp.authenticate(ctx.gstin, 'vertex', '575757')).resolves.toMatchObject({ authToken: '575757' });
  });

  it('reads GSTR-2B with or without its envelope', async () => {
    const docdata = { b2b: [{ ctin: '29AACFA9876P1ZH', inv: [{ inum: 'AS/101', dt: '05-09-2026', rev: 'N', items: [{ txval: 100, igst: 18 }] }] }] };
    const { transport } = fake([{ chksum: 'X', data: { gendt: '14-10-2026', docdata } }, { gendt: '14-10-2026', docdata }]);
    const gsp = new AdaequareReturns(config(), transport);
    for (let i = 0; i < 2; i++) {
      const r = await gsp.getGstr2b(ctx, '092026');
      expect(r).toMatchObject({ status: 'generated', generatedAt: '2026-10-14', entries: [expect.objectContaining({ number: 'AS/101', taxableMinor: 10_000, igstMinor: 1_800 })] });
    }
  });

  it('renews a session without calling the portal, until its refresh window ends', async () => {
    const { transport, calls } = fake([]);
    const gsp = new AdaequareReturns(config(), transport, () => Date.parse('2026-10-01T13:00:00Z'));
    const renewed = await gsp.refresh(ctx.gstin, 'vertex', session);
    expect(renewed.expiresAt.toISOString()).toBe('2026-10-01T19:00:00.000Z');
    expect(renewed.refreshableUntil).toEqual(session.refreshableUntil);
    expect(calls).toHaveLength(0);
    await expect(gsp.refresh(ctx.gstin, 'vertex', { ...session, refreshableUntil: new Date('2026-10-01T12:59:00Z') })).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
  });

  it('sends the taxpayer headers on a returns call', async () => {
    const { transport, calls } = fake([{ reference_id: 'REF1' }]);
    const gsp = new AdaequareReturns(config(), transport);
    const saved = await gsp.save(ctx, 'gstr1', '092026', { b2b: [] });
    expect(saved.referenceId).toBe('REF1');
    expect(calls[0].request.method).toBe('PUT');
    expect(calls[0].request.path).toBe('/enriched/returns/gstr1');
    expect(calls[0].request.query).toEqual({ action: 'RETSAVE' });
    expect(calls[0].request.body).toEqual({ b2b: [] });
    expect(calls[0].request.headers).toMatchObject({ gstin: ctx.gstin, 'state-cd': '27', username: 'vertex', otp: 'tok', ret_period: '092026' });
    expect(calls[0].request.token).toBe('bearer');
  });

  it('reads a lost answer as unanswered and an AUTH code as an ended session', async () => {
    const lost = new GspRequestError('timeout', 'transport', undefined);
    const auth = new GspRequestError('AUTH4033: invalid session', 'envelope', 422);
    const refused = new GspRequestError('RET191175: return already filed', 'envelope', 422);
    const { transport } = fake([lost, auth, refused]);
    const gsp = new AdaequareReturns(config(), transport);
    await expect(gsp.save(ctx, 'gstr3b', '092026', {})).rejects.toMatchObject({ code: 'UNANSWERED' });
    await expect(gsp.save(ctx, 'gstr3b', '092026', {})).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    const e = await gsp.save(ctx, 'gstr3b', '092026', {}).catch((x) => x);
    expect(e).toBeInstanceOf(ReturnsError);
    expect(e).toMatchObject({ code: 'PORTAL_REFUSED', portalCodes: ['RET191175'] });
  });

  it('maps the portal tracker to returns, keeping GSTR-1 and 3B', async () => {
    const { transport } = fake([{ EFiledlist: [{ rtntype: 'GSTR1', ret_prd: '082026', status: 'Filed', arn: 'AA270826000001', dof: '11-09-2026' }, { rtntype: 'GSTR9', ret_prd: '032026', status: 'Filed' }] }]);
    const gsp = new AdaequareReturns(config(), transport);
    expect(await gsp.trackReturns(ctx, '2026-27')).toEqual([{ returnType: 'gstr1', period: '082026', status: 'filed', arn: 'AA270826000001', filedOn: '2026-09-11' }]);
  });
});
