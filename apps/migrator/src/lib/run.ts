import { normalizeGstin } from '@esmart/core/domain/gstin';
import { errorMessage } from './api';
import { failureOf } from './kit';
import { ENTITIES, emptyResult, norm, pool, runControl, STOPPED_MESSAGE, tally, type Entity, type Env, type Outcome, type Parsed, type SendResult } from './entities';
import { forgetLookups, partyKey } from './lookups';
import { PENDING } from './transactions';
import { PENDING_RATE, setPendingRates, squash } from './masters';
import type { Business, PlanResult, SheetPlan } from '../types';

export type Active = { plan: SheetPlan; parsed: Parsed; entity: Entity };

/**
 * Sends a sheet's records. A sheet the business can't use (its plan lacks the feature) or that the
 * server refuses as a whole has every row rejected with the reason, so the other sheets carry on.
 */
export async function sendSheet(entity: Entity, values: unknown[], dryRun: boolean, env: Env): Promise<SendResult> {
  try {
    return await entity.send(values, dryRun, env);
  } catch (err) {
    const message = errorMessage(err);
    const retry = failureOf(err) !== 'rows';
    return tally(values.map((_, index) => ({ index, status: 'invalid' as const, message, ...(retry && { retry: true }) })));
  }
}

/** What each sheet read as last time, so changing one sheet (typing a bank detail, say) does not read every other again. */
const readBefore = new WeakMap<SheetPlan, { ctx: Business['ctx']; chart: boolean | undefined; parsed: Parsed | null }>();

/** The sheets that add what other sheets then refer to by name or rate. They are read first. */
const ADDS_WHAT_OTHERS_USE = new Set(['taxRates', 'contacts', 'accounts', 'ledgerAccounts']);

/**
 * The business's context as the later sheets should see it: with the tax rates and accounts the same file adds, which
 * are not in Smart yet. A rate is known by an id of its own, and an account by its name, until the import has added it.
 */
const derived = new WeakMap<Business['ctx'], Map<string, Business['ctx']>>();
function withWhatTheFileAdds(ctx: Business['ctx'], rates: number[], names: string[]): Business['ctx'] {
  if (!rates.length && !names.length) return ctx;
  const signature = `${rates.join(',')}|${names.join('|')}`;
  const memo = derived.get(ctx) ?? new Map<string, Business['ctx']>();
  derived.set(ctx, memo);
  let out = memo.get(signature);
  if (!out) {
    out = {
      ...ctx,
      taxCategories: [...ctx.taxCategories, ...rates.map((rate) => ({ id: `${PENDING_RATE}${rate}`, name: `GST ${rate}%`, rate, type: 'GST', effectiveFrom: '2017-07-01', status: 'active' }) as unknown as Business['ctx']['taxCategories'][number])],
      accounts: [...ctx.accounts, ...names.map((name) => ({ key: `${PENDING}${squash(name)}`, name }))],
    };
    memo.set(signature, out);
  }
  return out;
}

export function parsePlans(plans: SheetPlan[], business: Pick<Business, 'ctx'>): (Parsed | null)[] {
  const readOne = (p: SheetPlan, ctx: Business['ctx']) => {
    const before = readBefore.get(p);
    if (before && before.ctx === ctx && before.chart === ctx.chartLoaded) return before.parsed;
    const entity = ENTITIES.find((e) => e.id === p.entity);
    const parsed = entity?.parse(p.sheet.rows, p.mapping, ctx, p.options) ?? null;
    const gated = entity && parsed ? withoutWhatThePlanLacks(entity, parsed, ctx) : parsed;
    readBefore.set(p, { ctx, chart: ctx.chartLoaded, parsed: gated });
    return gated;
  };
  const read: (Parsed | null)[] = new Array(plans.length).fill(null);
  // First the sheets that add what the others name.
  plans.forEach((p, i) => {
    if (ADDS_WHAT_OTHERS_USE.has(p.entity)) read[i] = readOne(p, business.ctx);
  });
  const known = new Set(business.ctx.taxCategories.map((c) => Number(c.rate)));
  const rates = [...new Set(plans.flatMap((p, i) => (p.entity === 'taxRates' ? (read[i]?.records ?? []).map((r) => (r.value as { rate: number }).rate) : [])))].filter((rate) => !known.has(rate)).sort((a, b) => a - b);
  const names = plans.flatMap((p, i) => (['contacts', 'accounts', 'ledgerAccounts'].includes(p.entity) ? (read[i]?.records ?? []).map((r) => (r.value as { name: string }).name) : []));
  const later = withWhatTheFileAdds(business.ctx, rates, [...new Set(names)].sort());
  plans.forEach((p, i) => {
    if (!ADDS_WHAT_OTHERS_USE.has(p.entity)) read[i] = readOne(p, later);
  });
  setPendingRates(rates);
  return stockCountedFromOldestDocument(plans, read);
}

/** The documents that move stock: Smart will not take one dated before the day its item's stock is counted from. */
const MOVES_STOCK = new Set(['sales', 'purchases', 'salesReturns']);

/**
 * History is the point of a move, so an item added by this same file has its stock counted from the day before
 * its oldest document, when that is earlier than the day chosen. Otherwise every document older than the
 * financial year would be refused when the import saved it.
 */
function stockCountedFromOldestDocument(plans: SheetPlan[], read: (Parsed | null)[]): (Parsed | null)[] {
  let oldest: string | undefined;
  plans.forEach((p, i) => {
    if (!MOVES_STOCK.has(p.entity)) return;
    for (const r of read[i]?.records ?? []) {
      const date = (r.value as { date?: string }).date;
      if (date && (!oldest || date < oldest)) oldest = date;
    }
  });
  if (!oldest) return read;
  const earliest = oldest;
  return read.map((parsed, i) => {
    if (!parsed || plans[i].entity !== 'items') return parsed;
    return {
      ...parsed,
      records: parsed.records.map((r) => {
        const item = r.value as { trackInventory?: boolean; openingStockDate?: string };
        return item.trackInventory && item.openingStockDate && earliest < item.openingStockDate ? { ...r, value: { ...item, openingStockDate: earliest } } : r;
      }),
    };
  });
}

/**
 * Rows the plan cannot hold (suppliers on Free, say) are told so and set aside, not sent. Whatever else the
 * file has carries on; a sheet that is all of that kind is simply left with nothing to add.
 */
export function withoutWhatThePlanLacks(entity: Entity, parsed: Parsed, ctx: Business['ctx']): Parsed {
  const modules = ctx.modules;
  if (!entity.planBlocks || !modules) return parsed;
  const keep: Parsed['records'] = [];
  const errors = [...parsed.errors];
  const lacking = new Map<string, { module: string; count: number }>();
  for (const r of parsed.records) {
    const need = entity.planBlocks(r.value);
    if (!need || modules.includes(need.module)) {
      keep.push(r);
      continue;
    }
    const seen = lacking.get(need.what) ?? { module: need.module, count: 0 };
    lacking.set(need.what, { module: need.module, count: seen.count + 1 });
    const feature = `${need.module[0].toUpperCase()}${need.module.slice(1)}`;
    errors.push({ line: r.line, message: `${need.what} need the ${feature} feature, which ${ctx.planName ?? 'this plan'} does not include. Upgrade the plan to bring them.`, kind: 'plan' });
  }
  if (!lacking.size) return parsed;
  const count = [...lacking.values()].reduce((n, l) => n + l.count, 0);
  const parts = [...lacking].map(([what, l]) => `${what} (${l.count} ${l.count === 1 ? 'row' : 'rows'})`);
  errors.sort((a, b) => a.line - b.line);
  return {
    records: keep,
    errors,
    blocked: { count, message: `${parts.join(', ')} can’t be added: ${ctx.planName ?? 'this plan'} does not include ${[...new Set([...lacking.values()].map((l) => l.module))].join(' or ')}. The rest carries on; upgrade the plan to bring these.` },
  };
}

/** The sheets that are read as something, in import order: contacts and items first, then what refers to them. */
export function activeOf(plans: SheetPlan[], parsed: (Parsed | null)[]): Active[] {
  return plans
    .map((plan, i) => ({ plan, parsed: parsed[i], entity: ENTITIES.find((e) => e.id === plan.entity) }))
    .filter((a): a is Active => !!a.parsed && !!a.entity)
    .sort((a, b) => ENTITIES.indexOf(a.entity) - ENTITIES.indexOf(b.entity));
}

/** The names a contact or an item record adds, which later sheets in the same file may refer to. */
export function addedBy(entityId: string, value: unknown): { set: 'parties' | 'items' | 'accounts'; keys: string[] } | undefined {
  if (entityId === 'contacts') {
    const p = value as { name: string; taxId?: string };
    return { set: 'parties', keys: [partyKey(p.name), ...(p.taxId ? [normalizeGstin(p.taxId)] : [])] };
  }
  if (entityId === 'items') {
    const i = value as { name: string; sku?: string };
    return { set: 'items', keys: [norm(i.name), ...(i.sku ? [norm(i.sku)] : [])] };
  }
  if (entityId === 'accounts') return { set: 'accounts', keys: [norm((value as { name: string }).name)] };
  return undefined;
}

/** Everything the file's contacts and items would add. */
export function expectedNames(active: Active[]) {
  const sets = { parties: new Set<string>(), items: new Set<string>(), accounts: new Set<string>() };
  for (const a of active) {
    for (const r of a.parsed.records) {
      const added = addedBy(a.entity.id, r.value);
      if (added) for (const k of added.keys) sets[added.set].add(k);
    }
  }
  return sets;
}

/**
 * The check (`dryRun`, nothing saved) or the import, sheet by sheet in order. A contact or item that is
 * refused is not counted on by the sheets after it, and the reason is kept so they can say why.
 * `results` covers every sheet with something to report, including one where every row needs a fix;
 * `answers` holds the server's reply, so only the sheets that were sent.
 */
export type Progress = { step: number; title: string; done: number; total: number };

export async function runPlans(args: {
  business: Business;
  active: Active[];
  dryRun: boolean;
  onStep?: (message: string) => void;
  /** How far the sheet being sent has got, in rows. */
  onProgress?: (p: Progress) => void;
  /** The check's answers: an import then sends only the rows the check said would be added. */
  prior?: Record<string, SendResult>;
  /** Asked to stop: the rows in flight finish, the rest are left out and said so. */
  signal?: AbortSignal;
  /**
   * The server cannot be reached even after waiting: the run holds here until the person answers, true to send the
   * same batch again, false to stop. Without it, the batch's rows carry the error and the run goes on.
   */
  onPause?: (message: string) => Promise<boolean>;
}): Promise<{ results: PlanResult[]; answers: Record<string, SendResult> }> {
  const { business, active, dryRun, onStep, onProgress, prior, signal, onPause } = args;
  const sendable = active.filter((a) => a.parsed.records.length > 0);
  const expected = expectedNames(active);
  const rejected = { parties: new Map<string, string>() };
  const results: PlanResult[] = [];
  const answers: Record<string, SendResult> = {};
  // A check writes nothing, so what does not feed the sheets after it is checked side by side. Contacts, items and
  // accounts go first, one at a time: the sheets after them are told which of those were refused. An import
  // goes sheet by sheet in order, because what it saves is what the next sheet refers to.
  const feeds = (a: Active) => ['contacts', 'items', 'accounts'].includes(a.entity.id);
  const lanes = dryRun ? [active.filter(feeds), active.filter((a) => !feeds(a))] : [active];
  const done = new Map<Active, PlanResult>();
  let step = -1;
  const balances = new Map<string, number>();

  const runOne = async (a: Active) => {
    // A sheet with no row good enough to send isn't sent, but its rows still count as left out:
    // the done screen and the file of rows to fix must list them like any other.
    if (!sendable.includes(a)) {
      if (a.parsed.errors.length) done.set(a, { plan: a.plan, parsed: a.parsed, sent: emptyResult() });
      return;
    }
    if (signal?.aborted) {
      const left = tally(a.parsed.records.map((_, index) => ({ index, status: 'invalid' as const, message: STOPPED_MESSAGE, retry: true })));
      answers[a.plan.id] = left;
      done.set(a, { plan: a.plan, parsed: a.parsed, sent: left });
      return;
    }
    onStep?.(`${dryRun ? 'Checking' : 'Importing'} ${a.entity.title.toLowerCase()} (${a.parsed.records.length})…`);
    const env: Env = { companyId: business.id, ctx: business.ctx, pending: expected, rejected, options: a.plan.options, balances };
    // An import sends what the check said would go in; a row it said was already there or wrong is not asked again.
    const before = !dryRun ? prior?.[a.plan.id] : undefined;
    const all = a.parsed.records.map((r) => r.value);
    const send = before ? all.map((value, index) => ({ value, index })).filter(({ index }) => !before.results[index] || before.results[index].status === 'created') : all.map((value, index) => ({ value, index }));
    const known = before ? before.results.filter((r) => r.status !== 'created') : [];
    step += 1;
    let doneRows = 0;
    const title = a.entity.title;
    const report = () => onProgress?.({ step, title, done: doneRows, total: send.length });
    report();
    runControl.tick = (n) => {
      doneRows = Math.min(send.length, doneRows + n);
      report();
    };
    const started = performance.now();
    const fresh = await sendSheet(a.entity, send.map((x) => x.value), dryRun, env);
    const ms = Math.round(performance.now() - started);
    runControl.tick = undefined;
    const sent = before ? putBack(fresh, send.map((x) => x.index), known, all.length) : fresh;
    for (const r of sent.results) {
      if (r.status !== 'invalid') continue;
      const added = addedBy(a.entity.id, a.parsed.records[r.index]?.value);
      if (!added) continue;
      for (const k of added.keys) {
        if (dryRun) expected[added.set].delete(k);
        if (added.set === 'parties') rejected.parties.set(k, r.message ?? 'it was refused');
      }
    }
    answers[a.plan.id] = sent;
    done.set(a, { plan: a.plan, parsed: a.parsed, sent, ms });
    // What this sheet added changes what the next one finds.
    if (['contacts', 'items', 'accounts'].includes(a.entity.id)) forgetLookups();
  };

  runControl.signal = signal;
  runControl.pause = onPause;
  forgetLookups();
  try {
    for (const [i, lane] of lanes.entries()) {
      // The first lane is in order; the second (a check only) is spread over a few at a time.
      await pool(lane, i === 0 ? 1 : 3, runOne);
    }
  } finally {
    runControl.signal = undefined;
    runControl.pause = undefined;
    runControl.tick = undefined;
    forgetLookups();
  }
  // Reported in the order the sheets were given, whichever finished first.
  for (const a of active) {
    const r = done.get(a);
    if (r) results.push(r);
  }
  return { results, answers };
}

/** The answer for a whole sheet, from the rows that were sent and what was already known of the others. */
function putBack(fresh: SendResult, sentAt: number[], known: Outcome[], total: number): SendResult {
  const results: Outcome[] = new Array(total);
  for (const k of known) results[k.index] = k;
  for (const r of fresh.results) results[sentAt[r.index]] = { ...r, index: sentAt[r.index] };
  for (let i = 0; i < total; i += 1) results[i] ??= { index: i, status: 'invalid', message: STOPPED_MESSAGE, retry: true };
  const out = tally(results);
  out.warnings = fresh.warnings;
  return out;
}
