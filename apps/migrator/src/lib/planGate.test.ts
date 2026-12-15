import { describe, expect, it } from 'vitest';
import { CONTACTS, ITEMS } from './entities';
import { withoutWhatThePlanLacks } from './run';
import type { Ctx } from './kit';

const ctx = (modules?: string[]): Ctx => ({ currency: 'INR', taxCategories: [], trackInventory: true, accounts: [], fiscalYearStartMonth: 4, ...(modules && { modules, planName: 'the Free plan' }) }) as Ctx;
const rows = [['Type', 'Name'], ['Customer', 'Asha Traders'], ['Supplier', 'Bolt Supplies'], ['Both', 'Cee Metals']];
const read = (c: Ctx) => {
  const parsed = CONTACTS.parse(rows, CONTACTS.guess(rows[0]), c, {});
  return withoutWhatThePlanLacks(CONTACTS, parsed, c);
};

describe('what the plan cannot hold is left out, the rest carries on', () => {
  it('on Free, suppliers are set aside with a reason and the customer stays', () => {
    const out = read(ctx([]));
    expect(out.records.map((r) => (r.value as { name: string }).name)).toEqual(['Asha Traders']);
    expect(out.errors).toHaveLength(2);
    expect(out.errors[0].message).toMatch(/Purchases feature.*Free plan/);
    expect(out.blocked?.count).toBe(2);
    expect(out.blocked?.message).toMatch(/Suppliers \(2 rows\)/);
  });
  it('on a plan with Purchases, nothing is set aside', () => {
    const out = read(ctx(['purchases']));
    expect(out.records).toHaveLength(3);
    expect(out.blocked).toBeUndefined();
  });
  it('a kind with no plan rule is never set aside', () => {
    const items = [['Name'], ['Widget']];
    const parsed = ITEMS.parse(items, ITEMS.guess(items[0]), ctx([]), {});
    expect(withoutWhatThePlanLacks(ITEMS, parsed, ctx([]))).toBe(parsed);
  });
});
