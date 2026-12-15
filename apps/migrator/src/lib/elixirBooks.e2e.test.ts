/**
 * The "Elixir Books" source, end to end, against a live server that can reach the legacy platform:
 *   E2E_API=http://localhost:4000 E2E_LEGACY_EMAIL=someone@their-account.example npx vitest run elixirBooks.e2e
 * Skipped unless both are set. It signs up a throwaway account with a new Free business each time, connects with the
 * email, reads what a Free business can use, and imports it, once with the invoices as normal invoices and once as
 * opening balances. A second run of the same data must find it all already there.
 */
import { describe, expect, it } from 'vitest';
import { api, setServerUrl, tokenStore } from './api';
import { loadBusiness } from './business';
import { connectSource, extractSource } from './connect';
import { canBring, defaultPicks, plansFromFindings } from './findings';
import { activeOf, parsePlans, runPlans } from './run';

const API = process.env.E2E_API;
const EMAIL = process.env.E2E_LEGACY_EMAIL;

const memory = new Map<string, string>();
(globalThis as { localStorage?: Storage }).localStorage = {
  getItem: (k: string) => memory.get(k) ?? null,
  setItem: (k: string, v: string) => void memory.set(k, v),
  removeItem: (k: string) => void memory.delete(k),
  clear: () => memory.clear(),
  key: () => null,
  length: 0,
} as Storage;

/** A new account with a new Free business, signed in. */
async function freshBusiness(label: string) {
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  const up = await api().POST('/auth/sign-up', { body: { name: `Migrator ${label}`, email: `migrator.eb+${stamp}@example.com`, password: 'Test-pass-12345' } });
  tokenStore.set({ accessToken: up.data!.accessToken!, refreshToken: up.data!.refreshToken! });
  const company = await api().POST('/companies', {
    body: {
      name: `EB ${label} ${stamp}`, businessType: 'retail', country: 'IN', baseCurrency: 'INR',
      address: { line1: '12 Market Road', city: 'Chennai', state: 'Tamil Nadu', stateCode: '33', postalCode: '600001', country: 'IN' },
      fiscalYearStartMonth: 4,
      taxRegistration: { regime: 'GST', identifierLabel: 'GSTIN', registered: false, placeOfSupplyStateCode: '33' },
      seedDefaults: true,
    } as never,
  });
  const id = (company.data as { id: string }).id;
  return loadBusiness(id);
}

describe.skipIf(!API || !EMAIL)('the Elixir Books source against a live server', () => {
  for (const [label, target] of [['normal invoices', 0], ['opening balances', 1]] as const) {
    it(`connects, reads what a Free business can use, imports it with the invoices as ${label}, then finds it all already there`, async () => {
      setServerUrl(API!);
      const business = await freshBusiness(label.split(' ')[0]);
      expect(business.plan ?? 'free').toBe('free');

      // Connect: an unknown email is turned away, a known one finds its business.
      await expect(connectSource(business.id, 'elixir-books', 'nobody-at-all@example.invalid', 'x')).rejects.toThrow();
      const connected = await connectSource(business.id, 'elixir-books', EMAIL!, 'not-checked-yet');
      expect(connected.accounts.length).toBeGreaterThan(0);

      // Read: only what the Free plan holds, laid out for the Migrator's own parsers.
      const found = await extractSource(business.id, 'elixir-books', connected.accounts[0].id);
      expect(found.datasets.filter(canBring).map((d) => d.id)).toEqual(['customers', 'items', 'invoices', 'quotations', 'salesReturns', 'salesOrders', 'proformas', 'deliveries', 'creditNotes', 'debitNotes', 'receipts', 'bankAccounts', 'transporters', 'taxRates', 'brands']);
      // Everything it holds is listed, nothing left out: what the Free plan lacks is marked and can't be selected.
      const lockedIds = found.datasets.filter((d) => d.access?.state === 'locked').map((d) => d.id);
      expect(lockedIds).toEqual(['suppliers', 'purchaseBills', 'purchaseOrders', 'goodsReceipts', 'purchaseReturns', 'supplierDebitNotes', 'supplierCreditNotes', 'paymentsMade', 'expenses', 'branches', 'ledgerAccounts', 'journals']);
      for (const d of found.datasets.filter((x) => !canBring(x))) expect(d.targets, `${d.id} has no way to be saved`).toEqual([]);
      const counts = Object.fromEntries(found.datasets.map((d) => [d.id, d.count]));
      expect(counts.customers).toBeGreaterThan(0);
      expect(counts.invoices).toBeGreaterThan(0);
      const invoices = found.datasets.find((d) => d.id === 'invoices')!;
      expect(invoices.targets.map((t) => t.entity)).toEqual(['sales', 'openings']);
      expect(invoices.preview?.rows).toHaveLength(counts.invoices);

      // Review and check: the same path a spreadsheet takes. Real businesses have rows that cannot come over (a GSTIN
      // that isn't one, a rate the business hasn't set up); those are listed, never thrown. What must always hold:
      // every row is either sent or listed, and the check says what the import then does.
      const picks = { ...defaultPicks(found.datasets), invoices: { include: true, target } };
      const plans = plansFromFindings('Elixir Books', found.datasets, picks, business.ctx);
      const parsed = parsePlans(plans, business);
      const active = activeOf(plans, parsed);
      for (const a of active) {
        for (const e of a.parsed.errors) expect(e.message.length, `${a.plan.entity} line ${e.line} says what is wrong`).toBeGreaterThan(0);
      }
      const check = await runPlans({ business, active, dryRun: true });
      const done = await runPlans({ business, active, dryRun: false });
      for (const r of done.results) {
        const asked = check.results.find((c) => c.plan.id === r.plan.id)!;
        // The check writes nothing, so it cannot see a row that repeats one in an earlier batch of 500; the import can, and skips it.
        // So the import may add fewer than the check promised, never more.
        expect(r.sent.created, `${r.plan.entity}: the import adds no more than the check said`).toBeLessThanOrEqual(asked.sent.created);
        expect(r.sent.created + r.sent.skipped + r.sent.invalid, `${r.plan.entity}: every row sent is accounted for`).toBe(r.parsed.records.length);
      }
      const created = Object.fromEntries(done.results.map((r) => [r.plan.entity, r.sent.created]));
      const placed = target === 0 ? 'sales' : 'openings';
      expect(created.contacts).toBeGreaterThan(0);
      expect(created[placed]).toBeGreaterThan(0);
      // A tidy business comes over whole.
      const tidy = active.every((a) => a.parsed.errors.length === 0) && done.results.every((r) => r.sent.invalid === 0 && r.sent.skipped === 0);
      if (tidy) {
        expect(created.contacts).toBe(counts.customers);
        expect(created.items).toBe(counts.items);
        expect(created[placed]).toBe(counts.invoices);
      }

      // Saved in the business, as customers.
      const parties = (await api().GET('/companies/{companyId}/parties', { params: { path: { companyId: business.id }, query: { limit: 200 } } })).data as { data: { kind: string }[] };
      expect(parties.data.length).toBeGreaterThan(0);
      expect(parties.data.every((p) => p.kind === 'customer')).toBe(true);

      // A second run adds nothing.
      const again = await runPlans({ business, active, dryRun: false });
      for (const r of again.results) expect(r.sent.created, `${r.plan.entity} is not added twice`).toBe(0);
    }, 900_000);
  }

  it('turns away a connection made for another business', async () => {
    setServerUrl(API!);
    const first = await freshBusiness('a');
    const connected = await connectSource(first.id, 'elixir-books', EMAIL!, 'x');
    const second = await freshBusiness('b');
    await expect(extractSource(second.id, 'elixir-books', connected.accounts[0].id)).rejects.toThrow(/connect again|expired/i);
  }, 120_000);
});
