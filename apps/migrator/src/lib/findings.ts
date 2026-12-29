import { ENTITIES, type Ctx } from './entities';
import type { Dataset } from './connect';
import { toIsoDate } from './kit';
import { defaultOptions } from './options';
import type { SheetPlan } from '../types';

/** What the person chose for one kind of record: whether to bring it, and which of its ways to save it. */
export type Pick = { include: boolean; target: number };
export type Picks = Record<string, Pick>;

/** Whether the person can bring a dataset over. One the plan lacks, or that can't be moved yet, is only shown. */
export const canBring = (d: Dataset) => (d.access?.state ?? 'available') === 'available' && d.targets.length > 0;

/** Everything that can be brought is selected, each saved the first way the server suggests. A kind with nothing found, or that can't be brought, starts off. */
export function defaultPicks(datasets: Dataset[]): Picks {
  return Object.fromEntries(datasets.map((d) => [d.id, { include: canBring(d) && d.count > 0, target: 0 }]));
}

/** The way a dataset is to be saved, the first if the choice is out of range. */
export const targetOf = (d: Dataset, picks: Picks) => d.targets[picks[d.id]?.target ?? 0] ?? d.targets[0];

/** The kinds of data that are documents using items: an item can't be used by one dated before its opening stock. */
const USES_ITEMS = new Set(['sales', 'purchases']);

/** The day before the oldest document among these plans, as YYYY-MM-DD; undefined when they hold none. */
function dayBeforeOldestDocument(plans: SheetPlan[]): string | undefined {
  let oldest: string | undefined;
  for (const plan of plans) {
    if (!USES_ITEMS.has(plan.entity)) continue;
    const at = plan.sheet.rows[0]?.findIndex((h) => h.trim().toLowerCase() === 'date') ?? -1;
    if (at < 0) continue;
    for (const row of plan.sheet.rows.slice(1)) {
      const day = toIsoDate(row[at] ?? '');
      if (day && (!oldest || day < oldest)) oldest = day;
    }
  }
  if (!oldest) return undefined;
  const d = new Date(`${oldest}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * What was found, as the same sheet plans a spreadsheet gives. From here the review, the check and the
 * import are the ones every source shares: they never learn where the rows came from. Each sheet's kind of
 * data is already known, so only its columns are matched, by the same rule a file's are.
 */
export function plansFromFindings(sourceName: string, datasets: Dataset[], picks: Picks, ctx: Ctx): SheetPlan[] {
  const plans: SheetPlan[] = [];
  for (const d of datasets) {
    if (!picks[d.id]?.include || !canBring(d)) continue;
    const target = targetOf(d, picks);
    const entity = ENTITIES.find((e) => e.id === target.entity);
    if (!entity || target.sheet.rows.length < 2) continue;
    plans.push({
      id: `${sourceName}:${d.id}`,
      fileName: sourceName,
      sheet: { name: target.sheet.name, rows: target.sheet.rows },
      entity: entity.id,
      mapping: entity.guess(target.sheet.rows[0]),
      options: defaultOptions(entity, ctx),
      sourceCount: d.count,
    });
  }
  // Items are counted as of the start of this financial year unless told otherwise, and an invoice dated before that
  // can't use them. These invoices come from the same place as the items, so the items start the day before the oldest.
  const before = dayBeforeOldestDocument(plans);
  if (before) {
    for (const plan of plans) {
      if (plan.entity === 'items' && before < (plan.options.stockDate ?? '9999')) plan.options = { ...plan.options, stockDate: before };
    }
  }
  return plans;
}

/** How many records the choices bring over, for the button. */
export const recordsChosen = (datasets: Dataset[], picks: Picks) => datasets.reduce((n, d) => n + (picks[d.id]?.include && canBring(d) ? d.count : 0), 0);
