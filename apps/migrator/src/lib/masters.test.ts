import { describe, expect, it } from 'vitest';
import { BRANCHES, FIXED_ASSETS, ITEM_CATEGORIES, LEDGER_ACCOUNTS, PENDING_RATE, TAX_RATES, TRANSPORTERS, groupOf } from './masters';
import { JOURNALS } from './transactions';
import { ITEMS } from './entities';
import { parsePlans } from './run';
import type { Ctx } from './kit';
import type { SheetPlan } from '../types';

const ctx: Ctx = { currency: 'INR', taxCategories: [{ id: 'tax18', rate: 18 }] as never, trackInventory: true, accounts: [{ key: 'sys:cash', name: 'Cash' }], fiscalYearStartMonth: 4, chartLoaded: true };
const read = (e: { parse: (r: string[][], m: never, c: Ctx, o: Record<string, string>) => { records: { value: unknown }[]; errors: { message: string }[] }; guess: (h: string[]) => unknown }, rows: string[][]) => e.parse(rows, e.guess(rows[0]) as never, ctx, {});

describe('the smaller masters read as people write them', () => {
  it('knows Smart’s groups by the words people use', () => {
    expect(groupOf('Indirect Expenses')).toBe('indirectExpenses');
    expect(groupOf('INDIRECT INCOMES')).toBe('indirectIncomes');
    expect(groupOf('Direct Expenses')).toBe('directExpenses');
    expect(groupOf('sundry debtors')).toBe('sundryDebtors');
    expect(groupOf('Fixed Asset')).toBe('fixedAssets');
    expect(groupOf('???')).toBeUndefined();
  });
  it('an account’s opening is a debit or a credit by its group, or by what the sheet says', () => {
    const out = read(LEDGER_ACCOUNTS, [['Account Name', 'Group', 'Opening Balance', 'Dr/Cr'], ['Rent', 'Indirect Expenses', '1000', ''], ['Loan', 'Loans', '500', ''], ['Odd', 'Capital', '50', 'Dr'], ['Bad', 'Nonsense', '', '']]);
    expect(out.records.map((r) => (r.value as { opening?: { minor: number } }).opening?.minor)).toEqual([100000, -50000, 5000]);
    expect(out.errors[0].message).toMatch(/isn’t one Smart has/);
  });
  it('checks what Smart will check: a colour, a transporter ID, a branch’s state and code', () => {
    expect(read(ITEM_CATEGORIES, [['Name', 'Colour'], ['Hardware', 'blue']]).errors[0].message).toMatch(/hex colour/);
    expect(read(TRANSPORTERS, [['Name', 'Transporter ID'], ['Safe', '123']]).errors[0].message).toMatch(/15 letters and digits/);
    const branch = read(BRANCHES, [['Name', 'City', 'State', 'PIN Code'], ['Pune Head Office', 'Pune', 'Maharashtra', '411001'], ['X', 'Y', 'Atlantis', '12']]);
    expect(branch.records).toHaveLength(1);
    expect(branch.records[0].value).toMatchObject({ code: 'PUNEHE', stateCode: '27' });
    expect(branch.errors[0].message).toMatch(/Indian state/);
  });
  it('a fixed asset needs a way to be written off', () => {
    const out = read(FIXED_ASSETS, [['Asset Name', 'Bought On', 'Cost', 'Method', 'Rate %', 'Life (Years)'], ['Van', '15/06/2024', '600000', 'WDV', '15', ''], ['Desk', '01/04/2024', '9000', 'SLM', '', ''], ['Lathe', '01/04/2024', '90000', 'SLM', '', '10']]);
    expect(out.records).toHaveLength(2);
    expect(out.records[1].value).toMatchObject({ method: 'slm', lifeMonths: 120 });
    expect(out.errors[0].message).toMatch(/needs its life in years/);
  });
  it('a rate is a percent, and one Smart has is skipped by key', () => {
    expect(read(TAX_RATES, [['Rate %'], ['3'], ['abc']]).errors[0].message).toMatch(/percent from 0 to 100/);
  });
});

describe('what the same file adds is known to the sheets that name it', () => {
  const plan = (id: string, entity: SheetPlan['entity'], rows: string[][], e: { guess: (h: string[]) => unknown }): SheetPlan => ({ id, fileName: 'f.xlsx', sheet: { name: id, rows }, entity, mapping: e.guess(rows[0]) as never, options: {} }) as SheetPlan;
  it('an item at a rate the file adds takes a stand-in rate, and a journal on an account the file adds takes its name as the key', () => {
    const plans = [
      plan('Tax Rates', 'taxRates', [['Rate %'], ['3']], TAX_RATES),
      plan('Chart', 'ledgerAccounts', [['Account Name', 'Group'], ['Rent', 'Indirect Expenses']], LEDGER_ACCOUNTS),
      plan('Items', 'items', [['Name', 'GST %'], ['Ring', '3']], ITEMS),
      plan('Journals', 'journals', [['Date', 'Journal No', 'Account', 'Debit', 'Credit'], ['01/05/2026', 'J1', 'Rent', '100', ''], ['01/05/2026', 'J1', 'Cash', '', '100']], JOURNALS),
    ];
    const [, , items, journals] = parsePlans(plans, { ctx });
    expect(items!.errors).toEqual([]);
    expect((items!.records[0].value as { taxCategoryId: string }).taxCategoryId).toBe(`${PENDING_RATE}3`);
    expect(journals!.errors).toEqual([]);
    expect((journals!.records[0].value as { lines: { account: string }[] }).lines.map((l) => l.account)).toEqual(['pending:rent', 'sys:cash']);
  });
});
