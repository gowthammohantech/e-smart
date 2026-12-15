import { api, errorMessage } from './api';
import type { Ctx } from './kit';
import type { Business } from '../types';

/** Reads what the business needs for an import: its currency, tax rates, chart of accounts and whether it keeps stock. */
export async function loadBusiness(id: string, { withChart = true }: { withChart?: boolean } = {}): Promise<Business> {
  const company = await api().GET('/companies/{companyId}', { params: { path: { companyId: id } } });
  if (!company.data) throw new Error('That business could not be opened.');
  const tax = await api().GET('/companies/{companyId}/tax-categories', { params: { path: { companyId: id } } });
  const c = company.data as { name: string; baseCurrency: string; disabledModules?: string[]; plan?: string; fiscalYearStartMonth?: number };
  const chart = withChart ? await readChart(id) : [];
  // What the plan includes, so a sheet it cannot import is said so before the check, not found out row by row.
  const tier = c.plan
    ? await api()
        .GET('/plans')
        .then((res) => ((res.data as { data?: { key: string; name: string; modules?: string[] }[] } | undefined)?.data ?? []).find((p) => p.key === c.plan))
        .catch(() => undefined)
    : undefined;
  const ctx: Ctx = {
    currency: c.baseCurrency,
    taxCategories: (tax.data?.data ?? []) as unknown as Ctx['taxCategories'],
    trackInventory: !(c.disabledModules ?? []).includes('inventory'),
    accounts: chart.map((a) => ({ key: a.key, name: a.name })),
    chartLoaded: withChart,
    fiscalYearStartMonth: c.fiscalYearStartMonth ?? 4,
    ...(tier?.modules && { modules: tier.modules.filter((m) => !(c.disabledModules ?? []).includes(m)), planName: `the ${tier.name} plan` }),
  };
  return { id, name: c.name, ctx, plan: c.plan };
}

/**
 * Tells the server this person's setup is finished, as the last step of setting up a business in the web
 * and mobile apps does. Without it a business made here still looks half set up there, and the next
 * sign-in on the web sends the owner through "Set up your business" again. It is only a marker (the
 * business already has its numbering, tax rates and defaults), so a failure here is noted and never stops the import.
 */
export async function markSetUp(): Promise<void> {
  try {
    await api().POST('/me/onboarding/complete', {});
  } catch (err) {
    console.warn('onboarding', errorMessage(err));
  }
}

/** The chart is the Books module's; without it journals can't be read, and the rest still works. */
export async function readChart(id: string): Promise<{ key: string; name: string }[]> {
  return api()
    .GET('/companies/{companyId}/books/{view}', { params: { path: { companyId: id, view: 'accounts' }, query: { to: new Date().toISOString().slice(0, 10), balances: false } as never } })
    .then((res) => (res.data as { accounts?: { key: string; name: string }[] } | undefined)?.accounts ?? [])
    .catch(() => []);
}

/**
 * The chart of accounts is only needed to read journals, and on a business with thousands of contacts it takes a
 * long while to come back. So it is read when a journals sheet is in play, not for everyone on the way in.
 */
const reading = new Map<string, Promise<void>>();
export function ensureChart(business: Business): Promise<void> {
  if (business.ctx.chartLoaded) return Promise.resolve();
  // Asked twice at once (a screen drawn again), it is read once.
  let pending = reading.get(business.id);
  if (!pending) {
    pending = readChart(business.id)
      .then((chart) => {
        business.ctx.accounts = chart;
        business.ctx.chartLoaded = true;
      })
      .finally(() => reading.delete(business.id));
    reading.set(business.id, pending);
  }
  return pending;
}
