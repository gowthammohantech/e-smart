import { describe, expect, it } from 'vitest';
import { ENTITIES, type Ctx } from './entities';
import { runPlans, type Active } from './run';
import type { Business, SheetPlan } from '../types';

const journals = ENTITIES.find((e) => e.id === 'journals')!;
const business: Business = { id: 'company-1', name: 'Test business', ctx: {} as Ctx };
const plan = (id: string): SheetPlan => ({ id, fileName: 'book.xlsx', sheet: { name: id, rows: [['Date', 'Account']] }, entity: 'journals', mapping: {}, options: {} });

describe('runPlans', () => {
  it('reports a sheet where every row needs a fix, so its rows are counted as left out', async () => {
    const active: Active[] = [{ plan: plan('Journals'), entity: journals, parsed: { records: [], errors: [{ line: 2, message: 'Journals need the Books feature.' }] } }];
    const { results, answers } = await runPlans({ business, active, dryRun: true });
    expect(results).toHaveLength(1);
    expect(results[0].plan.id).toBe('Journals');
    expect(results[0].sent).toEqual({ created: 0, skipped: 0, invalid: 0, results: [], warnings: [] });
    expect(results[0].parsed.errors).toHaveLength(1);
    // Nothing was sent, so there is no answer from the server for it.
    expect(answers).toEqual({});
  });

  it('leaves out a sheet with no rows and nothing wrong', async () => {
    const active: Active[] = [{ plan: plan('Empty'), entity: journals, parsed: { records: [], errors: [] } }];
    const { results } = await runPlans({ business, active, dryRun: false });
    expect(results).toEqual([]);
  });
});
