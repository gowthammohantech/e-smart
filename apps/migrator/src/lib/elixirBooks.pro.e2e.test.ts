/** Everything a Business plan can take from Elixir Books, end to end. Needs E2E_API, E2E_LEGACY_EMAIL and E2E_DB (plan is raised directly). */
import { describe, expect, it } from 'vitest';
import pg from 'pg';
import { api, setServerUrl, tokenStore } from './api';
import { loadBusiness } from './business';
import { connectSource, extractSource } from './connect';
import { canBring, defaultPicks, plansFromFindings } from './findings';
import { activeOf, parsePlans, runPlans } from './run';

const API = process.env.E2E_API;
const EMAIL = process.env.E2E_LEGACY_EMAIL;
const DB = process.env.E2E_DB;
const PLAN = process.env.E2E_PLAN ?? 'business';
const memory = new Map<string, string>();
(globalThis as { localStorage?: Storage }).localStorage = { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => void memory.set(k, v), removeItem: (k: string) => void memory.delete(k), clear: () => memory.clear(), key: () => null, length: 0 } as Storage;

describe.skipIf(!API || !EMAIL || !DB)('Elixir Books, every dataset a paid plan allows', () => {
  it('imports all, then finds it already there', async () => {
    setServerUrl(API!);
    const stamp = `${Date.now().toString(36)}`;
    const up = await api().POST('/auth/sign-up', { body: { name: 'Migrator Pro', email: `migrator.pro+${stamp}@example.com`, password: 'Test-pass-12345' } });
    tokenStore.set({ accessToken: up.data!.accessToken!, refreshToken: up.data!.refreshToken! });
    const company = await api().POST('/companies', { body: { name: `ZZ Pro ${stamp}`, businessType: 'retail', country: 'IN', baseCurrency: 'INR', address: { line1: '12 Market Road', city: 'Pune', state: 'Maharashtra', stateCode: '27', postalCode: '411001', country: 'IN' }, fiscalYearStartMonth: 4, taxRegistration: { regime: 'GST', identifierLabel: 'GSTIN', registered: true, identifier: '27AAPFU0939F1ZV', placeOfSupplyStateCode: '27' }, seedDefaults: true } as never });
    const id = (company.data as { id: string }).id;
    const c = new pg.Client({ connectionString: DB }); await c.connect(); await c.query('update companies set plan=$2 where id=$1', [id, PLAN]); await c.end();
    const business = await loadBusiness(id);
    console.log('business', id, business.plan);
    const connected = await connectSource(id, 'elixir-books', EMAIL!, 'x');
    const found = await extractSource(id, 'elixir-books', connected.accounts[0].id);
    console.log('available', found.datasets.filter(canBring).map((d) => `${d.id}:${d.count}`).join(' '));
    console.log('locked', found.datasets.filter((d) => !canBring(d)).map((d) => `${d.id}:${d.count}`).join(' '));
    const plans = plansFromFindings('Elixir Books', found.datasets, defaultPicks(found.datasets), business.ctx);
    const parsed = parsePlans(plans, business);
    const active = activeOf(plans, parsed);
    for (const a of active) console.log('PARSE', a.plan.entity, 'rows', a.parsed.records.length, 'errors', a.parsed.errors.length, a.parsed.errors.slice(0, 3).map((e) => e.message).join(' | ').slice(0, 300));
    const check = await runPlans({ business, active, dryRun: true });
    const done = await runPlans({ business, active, dryRun: false });
    for (const r of done.results) {
      const asked = check.results.find((x) => x.plan.id === r.plan.id)!;
      console.log('RUN', r.plan.entity, 'check', asked.sent.created, 'created', r.sent.created, 'skipped', r.sent.skipped, 'invalid', r.sent.invalid, 'rows', r.parsed.records.length, (r.sent as any).errors?.slice?.(0, 2)?.map?.((e: any) => e.message)?.join(' | ')?.slice(0, 300) ?? '');
      for (const st of ['invalid', 'duplicate'] as const) {
        const h = new Map<string, number>();
        for (const x of r.sent.results.filter((y) => y.status === st)) { const m = (x.message ?? '(none)').replace(/[A-Z0-9-]{6,}/g, '#').replace(/\d+/g, 'N').slice(0, 160); h.set(m, (h.get(m) ?? 0) + 1); }
        const top = [...h].sort((a, b) => b[1] - a[1]).slice(0, 4);
        if (top.length) console.log('WHY', r.plan.entity, st, top.map(([m, n]) => `${n}x ${m}`).join(' || '));
      }
      if (r.sent.invalid || r.sent.skipped) {
        const bad = r.sent.results.filter((y) => y.status !== 'created').slice(0, 400).map((y) => ({ status: y.status, message: y.message, rec: JSON.stringify(r.parsed.records[y.index] ?? null).slice(0, 700) }));
        (globalThis as any).__dump = { ...((globalThis as any).__dump ?? {}), [r.plan.entity + ':' + r.plan.id]: bad };
      }
      expect(r.sent.created).toBeLessThanOrEqual(asked.sent.created);
    }
    (await import('node:fs')).writeFileSync(process.env.E2E_DUMP ?? 'dump.json', JSON.stringify((globalThis as any).__dump, null, 1));
    const again = await runPlans({ business, active, dryRun: false });
    for (const r of again.results) expect(r.sent.created, `${r.plan.entity} twice`).toBe(0);
  }, 1_800_000);
});
