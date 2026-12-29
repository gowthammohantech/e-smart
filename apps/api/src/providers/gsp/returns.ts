import { randomUUID } from 'node:crypto';
import type { Config } from '../../config';
import { gspBaseUrl } from '../../config';
import {
  PORTAL_OTP_SENT,
  ReturnsError,
  type Ctx,
  type Gstr2bEntry,
  type Gstr2bResult,
  type Ledgers,
  type PortalSession,
  type ReturnStatus,
  type ReturnType,
  type ReturnsProvider,
  type TrackedReturn,
} from '../returns';
import { baseUrlOf } from './common';
import { asCode } from './envelope';
import { GSP_TOKEN_EXPIRY_SKEW_MS } from './constants';
import { defaultGspTarget, gspApplication, type GspTarget } from './provider-name';
import { FetchGspTransport, GspAuthError, GspConfigError, GspRequestError, type GspTransport } from './transport';

/**
 * Adaequare's GST returns ("taxpayer") API, joined onto `TAXATION_GSP_BASE_URL`.
 *
 * Every call follows Adaequare's Enriched taxpayer API document and Postman collection: `/enriched/…`
 * routes with the taxpayer's `username` and `otp` headers, and Adaequare keeps the portal session. The
 * Enriched API has no OTP call: a call without the `otp` header makes the portal send one to the
 * taxpayer's registered mobile and email, and answers `errorCode: "RETOTPREQUEST"`.
 *
 * None of it has run against Adaequare's sandbox yet (see README.md): keep GST_FILING_ENABLED off for
 * anyone's real GSTIN until it has.
 */
const PATHS = {
  /** GET2B: GET /enriched/returns/gstr2b?action=GET2B&gstin=…&rtnprd=MMYYYY. */
  gstr2b: '/enriched/returns/gstr2b',
  /** RETSAVE (PUT), RETSUM (GET) and RETFILE (POST, EVC in the `st`, `pan` and `evcotp` headers); GSTR-3B also RETOFFSET (PUT). */
  gstr1: '/enriched/returns/gstr1',
  gstr3b: '/enriched/returns/gstr3b',
  /** RETNEWPTF (POST), with `rtn_typ` and `userrole` headers. */
  proceed: '/enriched/returns/gstrptf',
  /** RETSTATUS and RETTRACK, for every return. */
  enrichedReturns: '/enriched/returns',
  /** EVCOTP, for every return (form_type R1 or R3B). */
  evc: '/enriched/authenticate',
  /** BAL: the cash and credit ledger balances. */
  ledgers: '/enriched/ledgers',
} as const;

/** Portal session tokens last 6 hours unless the portal says otherwise. */
const SESSION_MS = 6 * 3_600_000;
/** The taxpayer chooses up to 30 days of refresh when switching API access on. */
const REFRESH_MS = 30 * 24 * 3_600_000;

/** Last month as the portal writes a return period (MMYYYY), in India time. */
const lastMonth = (now: number) => {
  const ist = new Date(now + 330 * 60_000);
  const prev = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() - 1, 1));
  return `${String(prev.getUTCMonth() + 1).padStart(2, '0')}${prev.getUTCFullYear()}`;
};

const r = (rupees: unknown) => Math.round(Number(rupees ?? 0) * 100);
/** dd-mm-yyyy → yyyy-mm-dd */
const iso = (dmy: unknown) => {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(dmy ?? ''));
  return m ? `${m[3]}-${m[2]}-${m[1]}` : String(dmy ?? '');
};

type Item = { txval?: number; igst?: number; cgst?: number; sgst?: number; cess?: number };
const sumItems = (items: Item[] | undefined, single: Item) => {
  const list = items?.length ? items : [single];
  return list.reduce(
    (a, i) => ({ taxableMinor: a.taxableMinor + r(i.txval), igstMinor: a.igstMinor + r(i.igst), cgstMinor: a.cgstMinor + r(i.cgst), sgstMinor: a.sgstMinor + r(i.sgst), cessMinor: a.cessMinor + r(i.cess) }),
    { taxableMinor: 0, igstMinor: 0, cgstMinor: 0, sgstMinor: 0, cessMinor: 0 },
  );
};

/**
 * GSTR-2B as GSTN publishes it (`data.docdata.b2b`, `b2ba`, `cdnr`, `cdnra`, `impg`, `impgsez`, `isd`), flattened into
 * one entry per supplier document. Amounts are rupees there, paise here. The JSON a taxpayer downloads from
 * the portal (Returns → GSTR-2B → Download JSON) has the same shape, so an uploaded file is read here too.
 */
export function parseGstr2b(json: unknown): Gstr2bResult {
  const data = (json as { data?: { gendt?: string; docdata?: Record<string, unknown[]> } })?.data;
  if (!data?.docdata) return { status: 'notGenerated' };
  const d = data.docdata;
  const entries: Gstr2bEntry[] = [];
  type Supplier = { ctin: string; trdnm?: string; supfildt?: string; inv?: Record<string, unknown>[]; nt?: Record<string, unknown>[] };
  for (const section of ['b2b', 'b2ba'] as const) {
    for (const s of (d[section] ?? []) as Supplier[]) {
      for (const inv of s.inv ?? []) {
        entries.push({
          section,
          supplierGstin: s.ctin,
          supplierName: s.trdnm,
          documentType: 'I',
          number: String(inv.inum),
          date: iso(inv.dt),
          placeOfSupply: inv.pos as string | undefined,
          reverseCharge: inv.rev === 'Y',
          ...sumItems(inv.items as Item[] | undefined, inv as Item),
          itcAvailable: inv.itcavl !== 'N',
          itcReason: (inv.rsn as string | undefined) || undefined,
          supplierFiledOn: s.supfildt ? iso(s.supfildt) : undefined,
          originalNumber: (inv.oinum as string | undefined) || undefined,
        });
      }
    }
  }
  for (const section of ['cdnr', 'cdnra'] as const) {
    for (const s of (d[section] ?? []) as Supplier[]) {
      for (const nt of s.nt ?? []) {
        entries.push({
          section,
          supplierGstin: s.ctin,
          supplierName: s.trdnm,
          documentType: nt.typ === 'D' ? 'D' : 'C',
          number: String(nt.ntnum),
          date: iso(nt.dt),
          placeOfSupply: nt.pos as string | undefined,
          reverseCharge: nt.rev === 'Y',
          ...sumItems(nt.items as Item[] | undefined, nt as Item),
          itcAvailable: nt.itcavl !== 'N',
          itcReason: (nt.rsn as string | undefined) || undefined,
          supplierFiledOn: s.supfildt ? iso(s.supfildt) : undefined,
          originalNumber: (nt.ontnum as string | undefined) || undefined,
        });
      }
    }
  }
  // Imports from overseas (impg) and from a SEZ (impgsez, grouped under the SEZ unit): both by bill of entry.
  const boes = [...((d.impg ?? []) as Record<string, unknown>[]), ...((d.impgsez ?? []) as { boe?: Record<string, unknown>[] }[]).flatMap((s) => s.boe ?? [])];
  for (const boe of boes) {
    entries.push({
      section: 'impg',
      supplierGstin: String(boe.portcode ?? ''),
      documentType: 'BOE',
      number: String(boe.boenum),
      date: iso(boe.boedt),
      reverseCharge: false,
      taxableMinor: r(boe.txval),
      igstMinor: r(boe.igst),
      cgstMinor: 0,
      sgstMinor: 0,
      cessMinor: r(boe.cess),
      itcAvailable: true,
    });
  }
  // Credit an Input Service Distributor passed on: invoices only (an ISD credit note reduces it).
  type IsdSupplier = { ctin: string; trdnm?: string; supfildt?: string; doclist?: Record<string, unknown>[] };
  for (const s of (d.isd ?? []) as IsdSupplier[]) {
    for (const doc of s.doclist ?? []) {
      const credit = doc.doctyp === 'C' ? -1 : 1;
      entries.push({
        section: 'isd',
        supplierGstin: s.ctin,
        supplierName: s.trdnm,
        documentType: 'ISD',
        number: String(doc.docnum),
        date: iso(doc.docdt),
        reverseCharge: false,
        taxableMinor: 0,
        igstMinor: credit * r(doc.igst),
        cgstMinor: credit * r(doc.cgst),
        sgstMinor: credit * r(doc.sgst),
        cessMinor: credit * r(doc.cess),
        itcAvailable: doc.itcelg !== 'N',
        supplierFiledOn: s.supfildt ? iso(s.supfildt) : undefined,
      });
    }
  }
  return { status: 'generated', generatedAt: iso(data.gendt), entries };
}

/** The portal's reference for a save or proceed, when the answer is more than a sentence. */
const referenceOf = (res: { reference_id?: string } | string | null | undefined) => (typeof res === 'object' && res?.reference_id ? String(res.reference_id) : '');

/** A portal error code in a message: AUTH4033, RET191106, RET2B1016 (2B not generated yet), RT-EVC-01. */
const CODES = /\b(AUTH\d+|RET2B\d+|RET\d+|RT-[A-Z0-9-]+)\b/g;

export class AdaequareReturns implements ReturnsProvider {
  readonly name = 'gsp';
  private bearer: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly config: Config,
    private readonly transport: GspTransport = new FetchGspTransport(undefined, { gateway: 'adaequare', environment: defaultGspTarget(config).environment }),
    private readonly clock: () => number = Date.now,
  ) {}

  /** Returns go through Adaequare, in the environment the deployment's default target is in. */
  private get target(): GspTarget {
    return { gateway: 'adaequare', environment: defaultGspTarget(this.config).environment };
  }

  private async token(): Promise<string> {
    if (!this.config.TAXATION_GSP_AUTH_REQUIRED) return '';
    if (this.bearer && this.bearer.expiresAt - GSP_TOKEN_EXPIRY_SKEW_MS > this.clock()) return this.bearer.value;
    const app = gspApplication(this.config, this.target, 'TAXPAYER');
    if (!app.clientId || !app.clientSecret) throw new GspConfigError(`${app.variable} must be set for GST returns.`);
    const minted = await this.transport.authenticate({ baseUrl: baseUrlOf(gspBaseUrl(this.config, this.target)), clientId: app.clientId, clientSecret: app.clientSecret });
    this.bearer = { value: minted.accessToken, expiresAt: this.clock() + minted.expiresInSeconds * 1000 };
    return this.bearer.value;
  }

  /** One call: the GSP bearer, the taxpayer's headers, and the portal's failures in our terms. */
  private async call<T>(
    method: 'get' | 'post' | 'put',
    path: string,
    gstin: string,
    opts: { username?: string; otp?: string; period?: string; headers?: Record<string, string>; query?: Record<string, string>; body?: unknown } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      gstin,
      'state-cd': gstin.slice(0, 2),
      requestid: randomUUID(),
      ...(opts.username && { username: opts.username }),
      ...(opts.otp && { otp: opts.otp }),
      ...(opts.period && { ret_period: opts.period }),
      ...opts.headers,
    };
    try {
      const request = { baseUrl: baseUrlOf(gspBaseUrl(this.config, this.target)), path, token: await this.token(), headers, query: opts.query, body: opts.body };
      const envelope = method === 'get' ? await this.transport.get<T>(request) : await this.transport.post<T>(method === 'put' ? { ...request, method: 'PUT' } : request);
      return (envelope.result ?? (envelope as unknown as { data: T }).data) as T;
    } catch (error) {
      if (error instanceof GspAuthError || error instanceof GspConfigError) throw new ReturnsError('NOT_CONFIGURED', error.message);
      if (error instanceof GspRequestError) {
        // Before "unavailable": this answer comes with status 500. The portal wants an OTP, and has sent one.
        if (asCode(error.envelope?.errorCode) === PORTAL_OTP_SENT) throw new ReturnsError('SESSION_EXPIRED', 'The GST portal has sent a new OTP', [PORTAL_OTP_SENT]);
        if (error.isUnavailable) throw new ReturnsError('UNANSWERED', 'No answer from the GST portal');
        const codes = [...new Set(error.message.match(CODES) ?? [])];
        if (codes.some((c) => c.startsWith('AUTH'))) throw new ReturnsError('SESSION_EXPIRED', 'The GST portal session has expired', codes);
        throw new ReturnsError('PORTAL_REFUSED', error.message, codes);
      }
      throw error;
    }
  }

  /**
   * The Enriched API has no OTP call: a GSTR-2B call for last month without the `otp` header makes the
   * portal send one, and answers RETOTPREQUEST. An answer without it (2B, or "not generated" RET2B…)
   * means Adaequare still holds an open portal session for this username: no OTP is sent, and that
   * session is the connection. Its token is blank, so later calls go without an `otp` header too.
   */
  async requestOtp(gstin: string, username: string): Promise<PortalSession | null> {
    const now = this.clock();
    const period = lastMonth(now);
    const open: PortalSession = { authToken: '', expiresAt: new Date(now + SESSION_MS), refreshableUntil: new Date(now + REFRESH_MS) };
    try {
      await this.call('get', PATHS.gstr2b, gstin, { username, period, query: { action: 'GET2B', gstin, rtnprd: period } });
      return open;
    } catch (error) {
      if (error instanceof ReturnsError && error.portalCodes.includes(PORTAL_OTP_SENT)) return null;
      if (error instanceof ReturnsError && error.portalCodes.some((c) => c.startsWith('RET2B'))) return open;
      throw error;
    }
  }
  /**
   * The Enriched API has no login call: Adaequare opens the portal session from the `username` and
   * `otp` headers of the first call and keeps it. So the OTP is what's kept as the session, and one
   * GSTR-2B call for last month checks it: an AUTH code is a wrong OTP or username, while "not
   * generated yet" still means the portal let us in.
   */
  async authenticate(gstin: string, username: string, otp: string) {
    const now = this.clock();
    const session: PortalSession = { authToken: otp, expiresAt: new Date(now + SESSION_MS), refreshableUntil: new Date(now + REFRESH_MS) };
    try {
      await this.getGstr2b({ gstin, username, session }, lastMonth(now));
    } catch (error) {
      if (error instanceof ReturnsError && error.code === 'SESSION_EXPIRED') throw new ReturnsError('PORTAL_REFUSED', 'The GST portal did not accept this OTP or username', error.portalCodes);
      throw error;
    }
    return session;
  }
  /**
   * Adaequare renews the portal session on its side, so nothing is called here: the next call
   * says whether it still stands (an AUTH code ends it and asks for a new OTP).
   */
  async refresh(_gstin: string, _username: string, session: PortalSession) {
    const now = this.clock();
    if (session.refreshableUntil.getTime() <= now) throw new ReturnsError('SESSION_EXPIRED', 'Ask for a new OTP');
    return { ...session, expiresAt: new Date(now + SESSION_MS) };
  }

  /** Every call: the OTP the session was opened with, in the `otp` header. */
  private enriched(ctx: Ctx, period?: string) {
    return { username: ctx.username, otp: ctx.session.authToken, period };
  }

  async getGstr2b(ctx: Ctx, period: string): Promise<Gstr2bResult> {
    try {
      const json = await this.call<unknown>('get', PATHS.gstr2b, ctx.gstin, { username: ctx.username, otp: ctx.session.authToken, period, query: { action: 'GET2B', gstin: ctx.gstin, rtnprd: period } });
      // The document's answer is { chksum, data: { gendt, docdata } }; read it whether the envelope
      // came off (just the data) or not.
      const whole = (json as { data?: { docdata?: unknown } } | null)?.data?.docdata ? json : { data: json };
      return parseGstr2b(whole);
    } catch (error) {
      // RET2B1016 and kin: not generated for the period yet.
      if (error instanceof ReturnsError && error.portalCodes.some((c) => c.startsWith('RET2B'))) return { status: 'notGenerated' };
      throw error;
    }
  }
  /**
   * PUT /enriched/returns/gstr1|gstr3b?action=RETSAVE with the return's JSON as the body. The document's
   * answer is only "GSTR1 saved successfully", with no reference: then the reference is blank.
   */
  async save(ctx: Ctx, returnType: ReturnType, period: string, payload: unknown) {
    const res = await this.call<{ reference_id?: string } | string>('put', PATHS[returnType], ctx.gstin, { ...this.enriched(ctx, period), query: { action: 'RETSAVE' }, body: payload });
    return { referenceId: referenceOf(res) };
  }
  /**
   * PUT /enriched/returns/gstr3b?action=RETOFFSET. The document's body is GSTN's `{ pdcash, pditc }`, each
   * line keyed by the portal's `liab_ldg_id` (from GETTAXPAYABLE); what goes here is the set-off as the
   * books worked it out, not yet in that shape.
   */
  async offset(ctx: Ctx, period: string, utilization: unknown) {
    const res = await this.call<{ reference_id?: string } | string>('put', PATHS.gstr3b, ctx.gstin, { ...this.enriched(ctx, period), query: { action: 'RETOFFSET' }, body: utilization });
    return { referenceId: referenceOf(res) };
  }
  /**
   * GET /enriched/returns?action=RETSTATUS&gstin=…&ret_period=…&ref_id=…. A save that gave no reference
   * was taken as it was sent (the Enriched API answers "saved successfully"), so there is nothing to ask.
   * The document's `error_report` is by section ({ b2b: [{ error_msg, error_cd, … }] }); a list is read too.
   */
  async returnStatus(ctx: Ctx, period: string, referenceId: string): Promise<ReturnStatus> {
    if (!referenceId) return { status: 'processed' };
    type Err = { error_msg?: string };
    const res = await this.call<{ status_cd?: string; error_report?: Err[] | Record<string, Err[] | unknown> }>('get', PATHS.enrichedReturns, ctx.gstin, {
      ...this.enriched(ctx, period),
      query: { action: 'RETSTATUS', gstin: ctx.gstin, ret_period: period, ref_id: referenceId },
    });
    const map: Record<string, ReturnStatus['status']> = { P: 'processed', PE: 'processedWithErrors', IP: 'inProgress', ER: 'error' };
    const report = res?.error_report;
    const errors = (Array.isArray(report) ? report : Object.values(report ?? {}).flatMap((v) => (Array.isArray(v) ? (v as Err[]) : [])))
      .map((e) => e.error_msg ?? '')
      .filter(Boolean);
    return { status: map[res?.status_cd ?? ''] ?? 'inProgress', errors: errors.length ? errors : undefined };
  }
  /** GET /enriched/returns/gstr1|gstr3b?action=RETSUM&gstin=…&ret_period=…: the portal's copy of the return. */
  private async retsum<T>(ctx: Ctx, returnType: ReturnType, period: string) {
    return this.call<T>('get', PATHS[returnType], ctx.gstin, { ...this.enriched(ctx, period), query: { action: 'RETSUM', gstin: ctx.gstin, ret_period: period } });
  }
  /**
   * The portal's summary. GSTR-1's answer carries its totals by section (`sec_sum`), added up when the
   * top has none. GSTR-3B's answer is the whole return: its outward supplies (`sup_details.osup_det`).
   */
  async summary(ctx: Ctx, returnType: ReturnType, period: string) {
    type Tax = { txval?: number; iamt?: number; camt?: number; samt?: number; csamt?: number };
    type Sum = { ttl_tax?: number; ttl_txval?: number; chksum?: string; sec_sum?: { ttl_tax?: number; ttl_txval?: number }[]; sup_details?: { osup_det?: Tax } };
    const res = await this.retsum<Sum>(ctx, returnType, period);
    if (returnType === 'gstr3b') {
      const o = res?.sup_details?.osup_det ?? {};
      return { taxableMinor: r(o.txval), taxMinor: r(o.iamt) + r(o.camt) + r(o.samt) + r(o.csamt), hash: String(res?.chksum ?? '') };
    }
    const sections = res?.sec_sum ?? [];
    const total = (key: 'ttl_tax' | 'ttl_txval') => res?.[key] ?? sections.reduce((a, s) => a + Number(s[key] ?? 0), 0);
    return { taxableMinor: r(total('ttl_txval')), taxMinor: r(total('ttl_tax')), hash: String(res?.chksum ?? '') };
  }
  /** POST /enriched/returns/gstrptf?action=RETNEWPTF, `rtn_typ` and `userrole` headers, body { gstin, ret_period }. */
  async proceedToFile(ctx: Ctx, returnType: ReturnType, period: string) {
    const form = returnType.toUpperCase();
    const res = await this.call<{ reference_id?: string } | string>('post', PATHS.proceed, ctx.gstin, {
      ...this.enriched(ctx, period),
      headers: { rtn_typ: form, userrole: form },
      query: { action: 'RETNEWPTF' },
      body: { gstin: ctx.gstin, ret_period: period },
    });
    return { referenceId: referenceOf(res) };
  }
  /** GET /enriched/authenticate?action=EVCOTP&gstin=…&pan=…&form_type=R1|R3B, with `st: EVC` and `pan` headers. */
  async requestEvc(ctx: Ctx, returnType: ReturnType, pan: string) {
    await this.call('get', PATHS.evc, ctx.gstin, {
      ...this.enriched(ctx),
      headers: { st: 'EVC', pan },
      query: { action: 'EVCOTP', gstin: ctx.gstin, pan, form_type: returnType === 'gstr1' ? 'R1' : 'R3B' },
    });
  }
  /**
   * Filing by EVC: POST /enriched/returns/gstr1|gstr3b?action=RETFILE with `st: EVC`, `pan` and `evcotp`
   * headers, as the Postman collection's GSTR-1 "EVC file" (no body). GSTR-3B's RETFILE carries the return
   * in its body (`{ data: … }`, the portal's RETSUM copy); its EVC headers are assumed to be GSTR-1's, as
   * the documents show no GSTR-3B EVC filing. The answer is only "filed successfully": without an
   * acknowledgement number it is settled from the return tracker.
   */
  async file(ctx: Ctx, returnType: ReturnType, period: string, pan: string, evcOtp: string, _summaryHash: string) {
    const body = returnType === 'gstr3b' ? { data: await this.retsum<unknown>(ctx, 'gstr3b', period) } : undefined;
    const res = await this.call<{ ack_num?: string } | string>('post', PATHS[returnType], ctx.gstin, {
      ...this.enriched(ctx, period),
      headers: { st: 'EVC', pan, evcotp: evcOtp },
      query: { action: 'RETFILE' },
      body,
    });
    const arn = typeof res === 'object' && res ? res.ack_num : undefined;
    if (!arn) throw new ReturnsError('UNANSWERED', 'Filed without an acknowledgement number; check the return status');
    return { arn };
  }
  /** GET /enriched/returns?action=RETTRACK&gstin=…&fy=…. */
  async trackReturns(ctx: Ctx, fy: string): Promise<TrackedReturn[]> {
    const res = await this.call<{ EFiledlist?: { rtntype?: string; ret_prd?: string; status?: string; arn?: string; dof?: string }[] }>('get', PATHS.enrichedReturns, ctx.gstin, { ...this.enriched(ctx), query: { action: 'RETTRACK', gstin: ctx.gstin, fy } });
    return (res?.EFiledlist ?? [])
      .filter((x) => x.rtntype === 'GSTR1' || x.rtntype === 'GSTR3B')
      .map((x) => ({
        returnType: x.rtntype === 'GSTR1' ? ('gstr1' as const) : ('gstr3b' as const),
        period: String(x.ret_prd),
        status: x.status === 'Filed' ? ('filed' as const) : x.status === 'Submitted' ? ('submitted' as const) : ('notFiled' as const),
        arn: x.arn || undefined,
        filedOn: x.dof ? iso(x.dof) : undefined,
      }));
  }
  /** GET /enriched/ledgers?action=BAL&gstin=…&ret_period=…. The document names the credit `itc_bal`; GSTN's `itc_blnc` is read too. */
  async ledgers(ctx: Ctx, period: string): Promise<Ledgers> {
    type Bal = { igst?: { tx?: number }; cgst?: { tx?: number }; sgst?: { tx?: number }; cess?: { tx?: number } };
    type Itc = { igst_bal?: number; cgst_bal?: number; sgst_bal?: number; cess_bal?: number };
    const res = await this.call<{ cash_bal?: Bal; itc_bal?: Itc; itc_blnc?: Itc }>('get', PATHS.ledgers, ctx.gstin, { ...this.enriched(ctx, period), query: { action: 'BAL', gstin: ctx.gstin, ret_period: period } });
    const c = res?.cash_bal ?? {};
    const i = res?.itc_bal ?? res?.itc_blnc ?? {};
    return {
      cash: { igst: r(c.igst?.tx), cgst: r(c.cgst?.tx), sgst: r(c.sgst?.tx), cess: r(c.cess?.tx) },
      credit: { igst: r(i.igst_bal), cgst: r(i.cgst_bal), sgst: r(i.sgst_bal), cess: r(i.cess_bal) },
    };
  }
}
