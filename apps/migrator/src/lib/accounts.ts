import { cleanAmount, matchColumns } from '@esmart/core/lib/csv';
import { fromMajor, type Money } from '@esmart/core/lib/money';
import { api, errorMessage } from './api';
import { col, financialYearStart, norm, pool, STOPPED_MESSAGE, tally, tick, withoutExamples, type Entity, type Mapping, type Outcome, type Parsed, type SendResult } from './kit';
import { loadAccounts } from './lookups';

/* ------------------------------------------------------------------------------------------------
 * Cash and bank accounts: where money is kept. They start at zero (the opening balance is the books' own
 * to set), and payments and receipts that name no account go to the first that fits.
 * ---------------------------------------------------------------------------------------------- */

type AccountRecord = { name: string; type: 'cash' | 'bank' | 'wallet'; opening?: Money; holder?: string; bank?: string; branch?: string; number?: string; ifsc?: string; upi?: string };

const get = (row: string[], mapping: Mapping, key: string) => (mapping[key] !== undefined ? (row[mapping[key]!] ?? '').trim() : '');
const IFSC = /^[A-Za-z]{4}0[A-Za-z0-9]{6}$/;
const kindOf = (raw: string): AccountRecord['type'] | undefined => (!raw ? 'bank' : /cash|hand/i.test(raw) ? 'cash' : /wallet|upi|paytm|phonepe/i.test(raw) ? 'wallet' : /bank|current|saving|od|cc|loan/i.test(raw) ? 'bank' : undefined);

export const ACCOUNTS: Entity = {
  id: 'accounts',
  group: 'Masters',
  title: 'Cash & bank accounts',
  blurb: 'The bank, cash and wallet accounts you keep money in. Each starts at the opening balance you give it, or zero.',
  sheetName: 'Bank Accounts',
  nameHint: /bank|account|cash ?bank/i,
  signature: ['name'],
  fields: [
    { key: 'name', label: 'Account name', required: true },
    { key: 'type', label: 'Type (Bank / Cash / Wallet)' },
    { key: 'holder', label: 'Account holder' },
    { key: 'bank', label: 'Bank name' },
    { key: 'branch', label: 'Branch' },
    { key: 'number', label: 'Account number' },
    { key: 'ifsc', label: 'IFSC' },
    { key: 'upi', label: 'UPI ID' },
    { key: 'opening', label: 'Opening balance' },
  ],
  template: {
    name: 'Bank Accounts',
    columns: [
      col('Account Name', '(example) HDFC Current', 'Required. How you call it.', { required: true, width: 26 }),
      col('Type', 'Bank', 'Bank, Cash or Wallet. Left blank, Bank.', { options: ['Bank', 'Cash', 'Wallet'] }),
      col('Account Holder', 'Sharma Traders', 'A bank account needs the name it is held in.', { width: 26 }),
      col('Bank Name', 'HDFC Bank', 'A bank account needs it.', { width: 22 }),
      col('Branch', 'Andheri', 'A bank account needs it.'),
      col('Account Number', '50200012345678', 'A bank account needs it.', { width: 22 }),
      col('IFSC', 'HDFC0001234', 'A bank account needs it.'),
      col('UPI ID', '', 'Optional.'),
      col('Opening Balance', '', 'What the account held when you start here. A cash or bank account cannot go below zero, so this is what its payments are paid out of. Left blank, zero.'),
    ],
  },
  guess: (header) =>
    matchColumns(header, {
      name: ['accountname', 'name', 'account', 'bankaccount', 'title'],
      type: ['type', 'accounttype', 'kind'],
      holder: ['accountholder', 'holder', 'holdername', 'accountholdername', 'nameinaccount'],
      bank: ['bankname', 'bank'],
      branch: ['branch', 'branchname', 'bankbranch'],
      number: ['accountnumber', 'accountno', 'acno', 'number'],
      ifsc: ['ifsc', 'ifsccode'],
      upi: ['upi', 'upiid', 'vpa'],
      opening: ['openingbalance', 'opening', 'openingbal', 'balance'],
    }) as Mapping,
  parse(rows, mapping, ctx): Parsed {
    const { rows: clean, lineOf } = withoutExamples(rows);
    const out: Parsed = { records: [], errors: [] };
    clean.slice(1).forEach((row, i) => {
      const line = lineOf.get(row) ?? i + 2;
      const name = get(row, mapping, 'name');
      const type = kindOf(get(row, mapping, 'type'));
      const problems: string[] = [];
      if (!name) problems.push('No account name');
      if (!type) problems.push(`Type "${get(row, mapping, 'type')}" isn’t recognised. Use Bank, Cash or Wallet`);
      const holder = get(row, mapping, 'holder');
      const bank = get(row, mapping, 'bank');
      const branch = get(row, mapping, 'branch');
      const number = get(row, mapping, 'number');
      const ifsc = get(row, mapping, 'ifsc').toUpperCase();
      if (type === 'bank') {
        // Smart keeps a bank account's details because customers pay into it, so all of them are needed.
        const missing = [!holder && 'the account holder', !bank && 'the bank name', !branch && 'the branch', !number && 'the account number', !ifsc && 'the IFSC'].filter(Boolean);
        if (missing.length) problems.push(`A bank account needs ${missing.join(', ')}. Add ${missing.length === 1 ? 'it' : 'them'} in the sheet, or leave this account out`);
        else if (!IFSC.test(ifsc)) problems.push(`IFSC "${ifsc}" isn’t valid`);
      }
      if (problems.length || !name || !type) return void out.errors.push({ line, message: problems.join(' · ') });
      const upi = get(row, mapping, 'upi');
      const openingRaw = get(row, mapping, 'opening');
      const openingAmount = openingRaw ? cleanAmount(openingRaw) : undefined;
      if (openingRaw && openingAmount === null) return void out.errors.push({ line, message: `Opening balance "${openingRaw}" is not an amount` });
      const opening = openingAmount && Number(openingAmount) > 0 ? fromMajor(openingAmount, ctx.currency) : undefined;
      out.records.push({ line, value: { name, type, ...(opening && { opening }), ...(type === 'bank' && { holder, bank, branch, number, ifsc }), ...(type === 'wallet' && holder && { holder }), ...(upi && { upi }) } satisfies AccountRecord });
    });
    return out;
  },
  async send(values, dryRun, env): Promise<SendResult> {
    const recs = values as AccountRecord[];
    const existing = new Set((await loadAccounts(env.companyId)).map((a) => norm(a.name)));
    const results: Outcome[] = [];
    const todo: { index: number; rec: AccountRecord }[] = [];
    const seen = new Set<string>();
    for (const [index, rec] of recs.entries()) {
      const key = norm(rec.name);
      if (existing.has(key) || seen.has(key)) {
        results[index] = { index, status: 'duplicate', message: `An account called ${rec.name} is already there.` };
        continue;
      }
      seen.add(key);
      results[index] = { index, status: 'created' };
      todo.push({ index, rec });
    }
    if (!dryRun) {
      await pool(todo, 4, async ({ index, rec }) => {
        try {
          await api().POST('/companies/{companyId}/payment-accounts', {
            params: { path: { companyId: env.companyId } },
            body: {
              name: rec.name,
              type: rec.type,
              currency: env.ctx.currency,
              openingBalance: rec.opening ?? { minor: 0, currency: env.ctx.currency },
              ...(rec.opening && { openingBalanceDate: financialYearStart(env.ctx.fiscalYearStartMonth) }),
              ...(rec.holder && { accountHolderName: rec.holder }),
              ...(rec.bank && { bankName: rec.bank }),
              ...(rec.branch && { branchName: rec.branch }),
              ...(rec.number && { accountNumber: rec.number }),
              ...(rec.ifsc && { ifsc: rec.ifsc }),
              ...(rec.upi && { upiId: rec.upi }),
            } as never,
          });
        } catch (err) {
          results[index] = { index, status: 'invalid', message: errorMessage(err) };
        }
        tick(1);
      }, ({ index }) => void (results[index] = { index, status: 'invalid', message: STOPPED_MESSAGE }));
    }
    return tally(results);
  },
  preview: [
    { label: 'Name', value: (a: AccountRecord) => a.name },
    { label: 'Type', value: (a: AccountRecord) => a.type },
    { label: 'Bank', value: (a: AccountRecord) => a.bank ?? '' },
    { label: 'Number', value: (a: AccountRecord) => a.number ?? '' },
  ] as Entity['preview'],
};
