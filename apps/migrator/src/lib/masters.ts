import { cleanAmount, matchColumns } from '@esmart/core/lib/csv';
import { stateCodeOf } from '@esmart/core/domain/partyImport';
import { fromMajor, type Money } from '@esmart/core/lib/money';
import { api, errorMessage } from './api';
import { readChart } from './business';
import { all } from './lookups';
import { col, norm, pool, STOPPED_MESSAGE, tally, tick, toIsoDate, withoutExamples, type Ctx, type Entity, type EntityId, type Mapping, type Outcome, type Parsed, type SendResult } from './kit';

/* ------------------------------------------------------------------------------------------------
 * The smaller things Smart keeps beside contacts, items and documents: item categories and brands, vehicles and
 * transporters, branches, cost centres, the chart's own accounts, fixed assets and tax rates. Each is a sheet of names
 * and a few details. They share one way of reading, of telling what is already there, and of sending.
 * ---------------------------------------------------------------------------------------------- */

type Column = { key: string; label: string; required?: boolean; aliases: string[]; sample: string; hint: string; width?: number; options?: string[] };

type Master<R> = {
  id: EntityId;
  group: Entity['group'];
  title: string;
  blurb: string;
  sheetName: string;
  nameHint: RegExp;
  columns: Column[];
  /** The Smart feature this needs, when the plan can lack it. */
  module?: 'books' | 'branches';
  /** What one row says, as a record; problems are pushed for a row that cannot be read. */
  read: (cell: (key: string) => string, ctx: Ctx, problems: string[]) => R | undefined;
  /** What makes two rows the same thing. */
  key: (record: R) => string;
  /** The list of what Smart already has, and the key of each. */
  existing: { path: string; keyOf: (item: Record<string, unknown>) => string };
  /** Where one is saved, and with what. */
  post: { path: string; body: (record: R, env: { companyId: string; ctx: Ctx }) => unknown };
  /** A record is sent after the ones it depends on (a cost centre after its parent). */
  order?: (records: R[]) => R[];
  /** Told what Smart already has, and what each one saved came back as (a cost centre's id, for the ones under it). */
  seed?: (existing: Record<string, unknown>[]) => void;
  after?: (record: R, saved: Record<string, unknown> | undefined) => void;
  /** Run once the records have been saved: what the rest of the import should now see (the rates Smart now has). */
  finished?: (env: { companyId: string; ctx: Ctx }) => Promise<void>;
  preview: { label: string; value: (record: R) => string }[];
  /** Said for a record that is a duplicate of one already there. */
  dupWhat?: string;
};

const get = (row: string[], mapping: Mapping, key: string) => (mapping[key] !== undefined ? (row[mapping[key]!] ?? '').trim() : '');
export const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

type Page = { data?: Record<string, unknown>[]; nextCursor?: string | null };

function master<R extends object>(m: Master<R>): Entity {
  return {
    id: m.id,
    group: m.group,
    title: m.title,
    blurb: m.blurb,
    sheetName: m.sheetName,
    nameHint: m.nameHint,
    signature: m.columns.filter((c) => c.required).map((c) => c.key).slice(0, 1),
    fields: m.columns.map((c) => ({ key: c.key, label: c.label, ...(c.required && { required: true }) })),
    template: { name: m.sheetName, columns: m.columns.map((c) => col(c.label, c.sample, c.hint, { ...(c.required && { required: true }), ...(c.width && { width: c.width }), ...(c.options && { options: c.options }) })) },
    guess: (header) => matchColumns(header, Object.fromEntries(m.columns.map((c) => [c.key, [squash(c.label), ...c.aliases]]))) as Mapping,
    parse(rows, mapping, ctx): Parsed {
      const { rows: clean, lineOf } = withoutExamples(rows);
      const out: Parsed = { records: [], errors: [] };
      const seen = new Set<string>();
      clean.slice(1).forEach((row, i) => {
        const line = lineOf.get(row) ?? i + 2;
        const problems: string[] = [];
        const record = m.read((key) => get(row, mapping, key), ctx, problems);
        if (!record && !problems.length) return;
        if (!record || problems.length) return void out.errors.push({ line, message: problems.join(' · ') || 'This row could not be read' });
        const k = m.key(record);
        if (seen.has(k)) return void out.errors.push({ line, message: `${m.title} “${k}” appears twice in this file` });
        seen.add(k);
        out.records.push({ line, value: record });
      });
      return out;
    },
    async send(values, dryRun, env): Promise<SendResult> {
      const recs = values as R[];
      const there = await all<Record<string, unknown>>(async (cursor) => ((await api().GET(m.existing.path as never, { params: { path: { companyId: env.companyId }, query: { limit: 200, cursor } } } as never)) as { data?: Page }).data);
      const existing = new Set(there.map((x) => m.existing.keyOf(x)));
      m.seed?.(there);
      const results: Outcome[] = [];
      const todo: { index: number; rec: R }[] = [];
      for (const [index, rec] of recs.entries()) {
        if (existing.has(m.key(rec))) {
          results[index] = { index, status: 'duplicate', message: m.dupWhat ?? 'Already in your business, so it is skipped.' };
          continue;
        }
        results[index] = { index, status: 'created' };
        todo.push({ index, rec });
      }
      if (!dryRun) {
        const post = async ({ index, rec }: { index: number; rec: R }) => {
          try {
            const saved = (await api().POST(m.post.path as never, { params: { path: { companyId: env.companyId } }, body: m.post.body(rec, { companyId: env.companyId, ctx: env.ctx }) } as never)) as { data?: Record<string, unknown> };
            m.after?.(rec, saved.data);
          } catch (err) {
            results[index] = { index, status: 'invalid', message: errorMessage(err) };
          }
          tick(1);
        };
        const stop = ({ index }: { index: number }) => void (results[index] = { index, status: 'invalid', message: STOPPED_MESSAGE });
        if (m.order) {
          // One that sits under another goes after it, so they are sent one at a time in that order.
          const byRec = new Map(todo.map((t) => [t.rec, t]));
          for (const rec of m.order(todo.map((t) => t.rec))) await pool([byRec.get(rec)!], 1, post, stop);
        } else await pool(todo, 4, post, stop);
        await m.finished?.({ companyId: env.companyId, ctx: env.ctx });
      }
      return tally(results);
    },
    ...(m.module && {
      planBlocks: () => ({ module: m.module as string, what: m.title }),
      planNeeds: (records: unknown[], ctx: Ctx) => (records.length && ctx.modules && !ctx.modules.includes(m.module!) ? `${m.title} need the ${m.module![0].toUpperCase()}${m.module!.slice(1)} feature, which ${ctx.planName ?? 'this plan'} does not include. Upgrade the plan, or leave them out.` : undefined),
    }),
    preview: m.preview as Entity['preview'],
  };
}

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const amountOf = (raw: string, label: string, problems: string[], currency: string, { required = false } = {}): Money | undefined => {
  if (!raw) {
    if (required) problems.push(`${label} is required`);
    return undefined;
  }
  const v = cleanAmount(raw);
  if (v === null || v === undefined) {
    problems.push(`${label} "${raw}" is not an amount`);
    return undefined;
  }
  return fromMajor(v, currency);
};
const longEnough = (label: string, value: string, max: number, problems: string[]) => {
  if (value.length > max) problems.push(`${label} is ${value.length} characters; keep it to ${max} or fewer`);
};

/* ---- Item categories and brands ---- */

type Named = { name: string; color?: string };

export const ITEM_CATEGORIES = master<Named>({
  id: 'itemCategories',
  group: 'Masters',
  title: 'Item categories',
  blurb: 'The groups you sort items into, like Hardware or Stationery.',
  sheetName: 'Item Categories',
  nameHint: /item ?categor|product ?categor|item ?group|^categories$/i,
  columns: [
    { key: 'name', label: 'Name', required: true, aliases: ['category', 'categoryname', 'group', 'groupname'], sample: '(example) Hardware', hint: 'Required. Up to 100 characters.', width: 28 },
    { key: 'color', label: 'Colour', aliases: ['color', 'hex'], sample: '#4DA3FF', hint: 'A hex colour like #4DA3FF. Left blank, grey.' },
  ],
  read(cell, _ctx, problems) {
    const name = cell('name');
    if (!name) return void problems.push('No name');
    longEnough('Name', name, 100, problems);
    const color = cell('color');
    if (color && !/^#[0-9a-f]{6}$/i.test(color)) problems.push(`Colour "${color}" should be a hex colour like #4DA3FF`);
    return problems.length ? undefined : { name, ...(color && { color }) };
  },
  key: (r) => norm(r.name),
  existing: { path: '/companies/{companyId}/item-categories', keyOf: (x) => norm(text(x.name)) },
  post: { path: '/companies/{companyId}/item-categories', body: (r) => ({ name: r.name, ...(r.color && { color: r.color }) }) },
  preview: [{ label: 'Name', value: (r) => r.name }],
});

export const BRANDS = master<Named>({
  id: 'brands',
  group: 'Masters',
  title: 'Item brands',
  blurb: 'The brands your items are made by.',
  sheetName: 'Brands',
  nameHint: /brand|make|manufacturer/i,
  columns: [{ key: 'name', label: 'Name', required: true, aliases: ['brand', 'brandname', 'make', 'manufacturer'], sample: '(example) Bosch', hint: 'Required. Up to 100 characters.', width: 28 }],
  read(cell, _ctx, problems) {
    const name = cell('name');
    if (!name) return void problems.push('No name');
    longEnough('Name', name, 100, problems);
    return problems.length ? undefined : { name };
  },
  key: (r) => norm(r.name),
  existing: { path: '/companies/{companyId}/brands', keyOf: (x) => norm(text(x.name)) },
  post: { path: '/companies/{companyId}/brands', body: (r) => ({ name: r.name }) },
  preview: [{ label: 'Name', value: (r) => r.name }],
});

/* ---- Vehicles and transporters ---- */

type Vehicle = { registration: string; name?: string };
export const VEHICLES = master<Vehicle>({
  id: 'vehicles',
  group: 'Masters',
  title: 'Vehicles',
  blurb: 'The vehicles you send goods in, by registration number.',
  sheetName: 'Vehicles',
  nameHint: /vehicle|truck|lorry|fleet/i,
  columns: [
    { key: 'registration', label: 'Registration', required: true, aliases: ['registrationno', 'registrationnumber', 'vehicleno', 'vehiclenumber', 'number', 'regno'], sample: '(example) TN09AB1234', hint: 'Required. As on the RC; spaces and dashes are dropped.', width: 22 },
    { key: 'name', label: 'Name', aliases: ['description', 'vehiclename', 'model'], sample: 'Tata Ace', hint: 'What you call it.', width: 24 },
  ],
  read(cell, _ctx, problems) {
    const registration = cell('registration').replace(/[\s-]/g, '').toUpperCase();
    if (!registration) return void problems.push('No registration number');
    const name = cell('name');
    longEnough('Name', name, 100, problems);
    return problems.length ? undefined : { registration, ...(name && { name }) };
  },
  key: (r) => r.registration,
  existing: { path: '/companies/{companyId}/vehicles', keyOf: (x) => text(x.registration).replace(/[\s-]/g, '').toUpperCase() },
  post: { path: '/companies/{companyId}/vehicles', body: (r) => ({ registration: r.registration, ...(r.name && { name: r.name }), status: 'active' }) },
  preview: [{ label: 'Registration', value: (r) => r.registration }, { label: 'Name', value: (r) => r.name ?? '' }],
});

type Transporter = { name: string; transporterId: string; phone?: string };
export const TRANSPORTERS = master<Transporter>({
  id: 'transporters',
  group: 'Masters',
  title: 'Transporters',
  blurb: 'The carriers you ship with, for e-way bills: a name and their GSTIN or transporter ID.',
  sheetName: 'Transporters',
  nameHint: /transporter|carrier|logistic/i,
  columns: [
    { key: 'name', label: 'Name', required: true, aliases: ['transportername', 'carrier'], sample: '(example) Safe Express', hint: 'Required.', width: 28 },
    { key: 'transporterId', label: 'Transporter ID', required: true, aliases: ['gstin', 'gstno', 'transin', 'id'], sample: '33AAACS1234F1Z5', hint: 'Required. Their 15-character GSTIN or TRANSIN.', width: 22 },
    { key: 'phone', label: 'Phone', aliases: ['mobile', 'contact'], sample: '', hint: 'Optional.' },
  ],
  read(cell, _ctx, problems) {
    const name = cell('name');
    const transporterId = cell('transporterId').replace(/\s/g, '').toUpperCase();
    if (!name) problems.push('No name');
    if (!transporterId) problems.push('No transporter ID. A transporter needs its 15-character GSTIN or TRANSIN');
    else if (!/^[0-9A-Z]{15}$/.test(transporterId)) problems.push(`Transporter ID "${transporterId}" should be 15 letters and digits`);
    const phone = cell('phone');
    return problems.length ? undefined : { name, transporterId, ...(phone && { phone }) };
  },
  key: (r) => r.transporterId,
  existing: { path: '/companies/{companyId}/transporters', keyOf: (x) => text(x.transporterId).toUpperCase() },
  post: { path: '/companies/{companyId}/transporters', body: (r) => ({ name: r.name, transporterId: r.transporterId, ...(r.phone && { phone: r.phone }), status: 'active' }) },
  preview: [{ label: 'Name', value: (r) => r.name }, { label: 'Transporter ID', value: (r) => r.transporterId }],
});

/* ---- Branches ---- */

type Branch = { name: string; code: string; line1: string; line2?: string; city: string; state: string; stateCode?: string; pin?: string; gstin?: string; phone?: string };
export const BRANCHES = master<Branch>({
  id: 'branches',
  group: 'Masters',
  title: 'Branches',
  blurb: 'Your places of business: head office, shops, godowns, each with its address.',
  sheetName: 'Branches',
  nameHint: /branch|location|outlet|godown|warehouse/i,
  module: 'branches',
  columns: [
    { key: 'name', label: 'Name', required: true, aliases: ['branchname', 'location', 'outlet'], sample: '(example) Pune HO', hint: 'Required.', width: 24 },
    { key: 'code', label: 'Code', aliases: ['branchcode', 'shortcode'], sample: 'PUN', hint: 'Up to 6 letters or digits, one for each branch. Left blank, made from the name.' },
    { key: 'line1', label: 'Address', aliases: ['addressline1', 'address1', 'street'], sample: '12 Market Road', hint: 'Street address.', width: 26 },
    { key: 'line2', label: 'Address Line 2', aliases: ['addressline2', 'address2', 'area'], sample: '', hint: 'Area or landmark.' },
    { key: 'city', label: 'City', aliases: ['town'], sample: 'Pune', hint: 'City or town.' },
    { key: 'state', label: 'State', aliases: ['statename'], sample: 'Maharashtra', hint: 'State name or its two-letter code.', width: 18 },
    { key: 'pin', label: 'PIN Code', aliases: ['pincode', 'postalcode', 'zip'], sample: '411001', hint: '6 digits.' },
    { key: 'gstin', label: 'GSTIN', aliases: ['gstno'], sample: '', hint: 'Only when the branch is registered on its own.', width: 20 },
    { key: 'phone', label: 'Phone', aliases: ['mobile', 'contact'], sample: '', hint: 'Optional.' },
  ],
  read(cell, _ctx, problems) {
    const name = cell('name');
    if (!name) return void problems.push('No name');
    const stateRaw = cell('state');
    const stateCode = stateRaw ? stateCodeOf(stateRaw) : undefined;
    if (stateRaw && !stateCode) problems.push(`State "${stateRaw}" isn’t an Indian state. Write its name or its two-letter code`);
    const pin = cell('pin');
    if (pin && !/^[1-9][0-9]{5}$/.test(pin)) problems.push(`PIN code "${pin}" should be 6 digits and not start with 0`);
    const code = (cell('code') || name.replace(/[^A-Za-z0-9]/g, '').slice(0, 6)).toUpperCase().slice(0, 6);
    if (!code) problems.push('Give the branch a code of letters or digits');
    return problems.length ? undefined : { name, code, line1: cell('line1'), ...(cell('line2') && { line2: cell('line2') }), city: cell('city'), state: stateRaw, ...(stateCode && { stateCode }), ...(pin && { pin }), ...(cell('gstin') && { gstin: cell('gstin').toUpperCase() }), ...(cell('phone') && { phone: cell('phone') }) };
  },
  key: (r) => r.code,
  existing: { path: '/companies/{companyId}/branches', keyOf: (x) => text(x.code).toUpperCase() },
  dupWhat: 'A branch with this code is already there, so it is skipped.',
  post: {
    path: '/companies/{companyId}/branches',
    body: (r) => ({ name: r.name, code: r.code, isPrimary: false, address: { line1: r.line1 || r.name, ...(r.line2 && { line2: r.line2 }), city: r.city, state: r.state, ...(r.stateCode && { stateCode: r.stateCode }), postalCode: r.pin ?? '', country: 'IN' }, ...(r.phone && { phone: r.phone }), ...(r.gstin && { gstin: r.gstin }) }),
  },
  preview: [{ label: 'Name', value: (r) => r.name }, { label: 'Code', value: (r) => r.code }, { label: 'City', value: (r) => r.city }],
});

/* ---- Cost centres ---- */

type CostCentre = { name: string; category?: string; parent?: string };
/** Cost centres already saved by this run, by name, so one under another finds the one above it. */
const costCentreIds = new Map<string, string>();

export const COST_CENTRES = master<CostCentre>({
  id: 'costCentres',
  group: 'Masters',
  title: 'Cost centres',
  blurb: 'Projects and departments you want profit worked out for, one under another if you like.',
  sheetName: 'Cost Centres',
  nameHint: /cost ?cent|profit ?cent|department|project/i,
  module: 'books',
  columns: [
    { key: 'name', label: 'Name', required: true, aliases: ['costcentre', 'costcenter', 'costcentrename', 'department', 'project'], sample: '(example) Chennai project', hint: 'Required.', width: 28 },
    { key: 'category', label: 'Category', aliases: ['type', 'group'], sample: 'Project', hint: 'Project, Department and so on.' },
    { key: 'parent', label: 'Under', aliases: ['parentcentre', 'parent', 'parentname', 'underneath'], sample: '', hint: 'The cost centre this one sits under, by name.', width: 24 },
  ],
  read(cell, _ctx, problems) {
    const name = cell('name');
    if (!name) return void problems.push('No name');
    longEnough('Name', name, 200, problems);
    longEnough('Category', cell('category'), 60, problems);
    return problems.length ? undefined : { name, ...(cell('category') && { category: cell('category') }), ...(cell('parent') && { parent: cell('parent') }) };
  },
  key: (r) => norm(r.name),
  existing: { path: '/companies/{companyId}/cost-centres', keyOf: (x) => norm(text(x.name)) },
  order: (records) => {
    const byName = new Map(records.map((r) => [norm(r.name), r]));
    const out: CostCentre[] = [];
    const placed = new Set<CostCentre>();
    const place = (r: CostCentre, depth = 0) => {
      if (placed.has(r) || depth > 20) return;
      const up = r.parent ? byName.get(norm(r.parent)) : undefined;
      if (up) place(up, depth + 1);
      placed.add(r);
      out.push(r);
    };
    records.forEach((r) => place(r));
    return out;
  },
  seed: (existing) => {
    for (const x of existing) if (typeof x.id === 'string') costCentreIds.set(norm(text(x.name)), x.id);
  },
  after: (r, saved) => {
    if (typeof saved?.id === 'string') costCentreIds.set(norm(r.name), saved.id);
  },
  post: { path: '/companies/{companyId}/cost-centres', body: (r) => ({ name: r.name, ...(r.category && { category: r.category }), status: 'active', ...(r.parent && costCentreIds.get(norm(r.parent)) && { parentId: costCentreIds.get(norm(r.parent)) }) }) },
  preview: [{ label: 'Name', value: (r) => r.name }, { label: 'Category', value: (r) => r.category ?? '' }, { label: 'Under', value: (r) => r.parent ?? '' }],
});

/* ---- The chart's own accounts ---- */

const GROUPS: { value: string; label: string; words: RegExp }[] = [
  { value: 'capital', label: 'Capital', words: /^capital|owner|proprietor|partner/ },
  { value: 'reserves', label: 'Reserves', words: /^reserve|surplus|retained/ },
  { value: 'loans', label: 'Loans', words: /^(secured|unsecured)?loan|borrowing|overdraft|termloan/ },
  { value: 'sundryCreditors', label: 'Sundry Creditors', words: /creditor|payable/ },
  { value: 'dutiesTaxes', label: 'Duties & Taxes', words: /dut(y|ies)|tax|gst|tds|tcs/ },
  { value: 'provisions', label: 'Provisions', words: /provision/ },
  { value: 'currentLiabilities', label: 'Current Liabilities', words: /currentliab|liabilit|outstandingexp/ },
  { value: 'fixedAssets', label: 'Fixed Assets', words: /fixedasset|furniture|machinery|building|vehicle|computer|equipment/ },
  { value: 'investments', label: 'Investments', words: /investment/ },
  { value: 'sundryDebtors', label: 'Sundry Debtors', words: /debtor|receivable/ },
  { value: 'cashInHand', label: 'Cash-in-Hand', words: /cash/ },
  { value: 'bankAccounts', label: 'Bank Accounts', words: /bank/ },
  { value: 'stockInHand', label: 'Stock-in-Hand', words: /stock|inventory/ },
  { value: 'loansAdvances', label: 'Loans & Advances (Asset)', words: /advance|deposit/ },
  { value: 'currentAssets', label: 'Current Assets', words: /currentasset|asset|prepaid/ },
  { value: 'salesAccounts', label: 'Sales Accounts', words: /sale/ },
  { value: 'directIncomes', label: 'Direct Incomes', words: /(?<!in)directincome/ },
  { value: 'indirectIncomes', label: 'Indirect Incomes', words: /income|interestreceived|commissionreceived|revenue/ },
  { value: 'purchaseAccounts', label: 'Purchase Accounts', words: /purchase/ },
  { value: 'directExpenses', label: 'Direct Expenses', words: /(?<!in)directexp|freight|carriage|wages/ },
  { value: 'indirectExpenses', label: 'Indirect Expenses', words: /expense|cost/ },
];
const CREDIT_GROUPS = ['capital', 'reserves', 'loans', 'sundryCreditors', 'dutiesTaxes', 'provisions', 'currentLiabilities', 'salesAccounts', 'directIncomes', 'indirectIncomes'];

/** Smart's group for the words a sheet uses ("Indirect Expenses", "Sundry Debtors", "Fixed Asset"). */
export const groupOf = (raw: string): string | undefined => {
  const s = squash(raw);
  return GROUPS.find((g) => squash(g.label) === s || g.value.toLowerCase() === s)?.value ?? GROUPS.find((g) => g.words.test(s))?.value;
};

type Ledger = { name: string; group: string; opening?: Money };
export const LEDGER_ACCOUNTS = master<Ledger>({
  id: 'ledgerAccounts',
  group: 'Opening balances',
  title: 'Chart of accounts',
  blurb: 'The accounts your books keep beyond your customers, suppliers and bank accounts: expenses, incomes, assets, liabilities, with what each held when the books began.',
  sheetName: 'Chart of Accounts',
  nameHint: /chart|ledger ?account|account ?head|ledgers$/i,
  module: 'books',
  columns: [
    { key: 'name', label: 'Account Name', required: true, aliases: ['name', 'account', 'ledger', 'ledgername', 'accounthead'], sample: '(example) Office Rent', hint: 'Required. Up to 200 characters.', width: 28 },
    { key: 'group', label: 'Group', required: true, aliases: ['accountgroup', 'under', 'groupname', 'type'], sample: 'Indirect Expenses', hint: 'Required. Like Indirect Expenses, Sundry Debtors, Fixed Assets, Capital, Sales Accounts.', width: 24, options: GROUPS.map((g) => g.label) },
    { key: 'opening', label: 'Opening Balance', aliases: ['balance', 'openingbal', 'amount'], sample: '0', hint: 'What it held when the books began.' },
    { key: 'side', label: 'Dr/Cr', aliases: ['drcr', 'debitcredit', 'side'], sample: 'Dr', hint: 'Dr or Cr. Left blank, the group’s usual side.', options: ['Dr', 'Cr'] },
  ],
  read(cell, ctx, problems) {
    const name = cell('name');
    if (!name) problems.push('No account name');
    longEnough('Name', name, 200, problems);
    const group = groupOf(cell('group'));
    if (!group) problems.push(`Group "${cell('group')}" isn’t one Smart has. Use one like Indirect Expenses, Sundry Debtors, Fixed Assets, Capital`);
    const opening = amountOf(cell('opening'), 'Opening balance', problems, ctx.currency);
    if (problems.length || !group) return undefined;
    // Smart holds a debit as a positive balance and a credit as a negative one.
    const credit = /^c/i.test(cell('side')) || (!cell('side') && CREDIT_GROUPS.includes(group));
    return { name, group, ...(opening && opening.minor !== 0 && { opening: { ...opening, minor: credit ? -Math.abs(opening.minor) : Math.abs(opening.minor) } }) };
  },
  key: (r) => norm(r.name),
  existing: { path: '/companies/{companyId}/ledger-accounts', keyOf: (x) => norm(text(x.name)) },
  post: { path: '/companies/{companyId}/ledger-accounts', body: (r, env) => ({ name: r.name, group: r.group, openingBalance: r.opening ?? { minor: 0, currency: env.ctx.currency }, status: 'active' }) },
  preview: [{ label: 'Account', value: (r) => r.name }, { label: 'Group', value: (r) => GROUPS.find((g) => g.value === r.group)?.label ?? r.group }],
});

/* ---- Fixed assets ---- */

type Asset = { name: string; category?: string; code?: string; acquiredOn: string; inUseFrom: string; cost: Money; residual?: Money; method: 'slm' | 'wdv'; lifeMonths?: number; rate?: number; openingDepreciation?: Money; disposedOn?: string };
export const FIXED_ASSETS = master<Asset>({
  id: 'fixedAssets',
  group: 'Masters',
  title: 'Fixed assets',
  blurb: 'Machines, vehicles, furniture and the like: what each cost, when it was bought, and how it is written off.',
  sheetName: 'Fixed Assets',
  nameHint: /fixed ?asset|asset ?register|^assets?$/i,
  module: 'books',
  columns: [
    { key: 'name', label: 'Asset Name', required: true, aliases: ['name', 'asset', 'description'], sample: '(example) Delivery van', hint: 'Required.', width: 26 },
    { key: 'category', label: 'Category', aliases: ['type', 'assetcategory', 'group'], sample: 'Vehicles', hint: 'Computers, Vehicles, Furniture…' },
    { key: 'code', label: 'Asset Code', aliases: ['assetcode', 'tag', 'code', 'assetno'], sample: 'VAN-01', hint: 'Your own code for it.' },
    { key: 'acquiredOn', label: 'Bought On', required: true, aliases: ['acquiredon', 'purchasedate', 'dateofpurchase', 'acquisitiondate', 'date'], sample: '15/06/2024', hint: 'Required. Day/month/year.' },
    { key: 'inUseFrom', label: 'In Use From', aliases: ['puttouse', 'startdate', 'inuse', 'depreciationfrom'], sample: '15/06/2024', hint: 'Depreciation runs from this day. Left blank, the day it was bought.' },
    { key: 'cost', label: 'Cost', required: true, aliases: ['amount', 'purchasecost', 'originalcost', 'value'], sample: '600000', hint: 'Required. What it cost.' },
    { key: 'residual', label: 'Residual Value', aliases: ['scrapvalue', 'salvage', 'residual'], sample: '', hint: 'What it is expected to fetch at the end.' },
    { key: 'method', label: 'Method', aliases: ['depreciationmethod', 'depmethod'], sample: 'WDV', hint: 'SLM (straight line) or WDV (written down value). Left blank, WDV when there is a rate, else SLM.', options: ['SLM', 'WDV'] },
    { key: 'life', label: 'Life (Years)', aliases: ['lifeyears', 'usefullife', 'life', 'years'], sample: '', hint: 'For straight line: how many years.' },
    { key: 'rate', label: 'Rate %', aliases: ['depreciationrate', 'rate', 'percent'], sample: '15', hint: 'For written down value: the percent a year.' },
    { key: 'openingDep', label: 'Depreciation Till Now', aliases: ['openingdepreciation', 'accumulateddepreciation', 'depreciationtilldate'], sample: '', hint: 'Written off before the books began here.' },
    { key: 'disposedOn', label: 'Sold On', aliases: ['disposedon', 'saledate', 'disposaldate'], sample: '', hint: 'Only if sold or scrapped. Day/month/year.' },
  ],
  read(cell, ctx, problems) {
    const name = cell('name');
    if (!name) problems.push('No asset name');
    longEnough('Name', name, 200, problems);
    const acquiredOn = toIsoDate(cell('acquiredOn'));
    if (!acquiredOn) problems.push(`Bought on "${cell('acquiredOn')}" is not a date. Write it day/month/year`);
    const inUseFrom = cell('inUseFrom') ? toIsoDate(cell('inUseFrom')) : acquiredOn;
    if (!inUseFrom) problems.push(`In use from "${cell('inUseFrom')}" is not a date`);
    const disposedOn = cell('disposedOn') ? toIsoDate(cell('disposedOn')) : undefined;
    if (cell('disposedOn') && !disposedOn) problems.push(`Sold on "${cell('disposedOn')}" is not a date`);
    const cost = amountOf(cell('cost'), 'Cost', problems, ctx.currency, { required: true });
    if (cost && cost.minor <= 0) problems.push('Cost must be more than zero');
    const residual = amountOf(cell('residual'), 'Residual value', problems, ctx.currency);
    const openingDepreciation = amountOf(cell('openingDep'), 'Depreciation till now', problems, ctx.currency);
    const rateRaw = cell('rate').replace(/%/g, '');
    const rate = rateRaw ? Number(rateRaw) : undefined;
    if (rateRaw && !(rate! > 0 && rate! <= 100)) problems.push(`Rate "${cell('rate')}" should be above 0 and at most 100`);
    const lifeYears = cell('life') ? Number(cell('life')) : undefined;
    if (cell('life') && !(lifeYears! > 0)) problems.push(`Life "${cell('life')}" should be a number of years`);
    const method = /^s/i.test(cell('method')) ? 'slm' : /^w/i.test(cell('method')) ? 'wdv' : rate ? 'wdv' : 'slm';
    if (method === 'slm' && !lifeYears) problems.push('A straight-line asset needs its life in years');
    if (method === 'wdv' && !rate) problems.push('A written-down-value asset needs its rate');
    if (problems.length || !cost || !acquiredOn || !inUseFrom) return undefined;
    return {
      name,
      ...(cell('category') && { category: cell('category').slice(0, 60) }),
      ...(cell('code') && { code: cell('code').slice(0, 60) }),
      acquiredOn,
      inUseFrom,
      cost,
      ...(residual && residual.minor > 0 && { residual }),
      method,
      ...(method === 'slm' && lifeYears && { lifeMonths: Math.round(lifeYears * 12) }),
      ...(method === 'wdv' && rate && { rate }),
      ...(openingDepreciation && openingDepreciation.minor > 0 && { openingDepreciation }),
      ...(disposedOn && { disposedOn }),
    };
  },
  key: (r) => norm(r.code || `${r.name}|${r.acquiredOn}`),
  existing: { path: '/companies/{companyId}/fixed-assets', keyOf: (x) => norm(text(x.assetCode) || `${text(x.name)}|${text(x.acquiredOn)}`) },
  post: {
    path: '/companies/{companyId}/fixed-assets',
    body: (r) => ({
      name: r.name,
      ...(r.category && { category: r.category }),
      account: 'sys:fixedAssets',
      ...(r.code && { assetCode: r.code }),
      acquiredOn: r.acquiredOn,
      inUseFrom: r.inUseFrom,
      cost: r.cost,
      ...(r.residual && { residualValue: r.residual }),
      method: r.method,
      ...(r.lifeMonths && { lifeMonths: r.lifeMonths }),
      ...(r.rate && { rate: r.rate }),
      ...(r.openingDepreciation && { openingDepreciation: r.openingDepreciation, openingAsOf: r.acquiredOn }),
      ...(r.disposedOn && { disposedOn: r.disposedOn }),
    }),
  },
  preview: [{ label: 'Asset', value: (r) => r.name }, { label: 'Bought', value: (r) => r.acquiredOn }, { label: 'Cost', value: (r) => String(r.cost.minor / 100) }, { label: 'Method', value: (r) => r.method.toUpperCase() }],
});

/* ---- Tax rates ---- */

type TaxRate = { rate: number; name: string; effectiveFrom: string };
export const TAX_RATES = master<TaxRate>({
  id: 'taxRates',
  group: 'Masters',
  title: 'Tax rates',
  blurb: 'GST rates your data uses that Smart does not have yet (3%, say). Added first, so the items and documents that use them are not left out.',
  sheetName: 'Tax Rates',
  nameHint: /tax ?rate|gst ?rate|tax ?categor|rate ?master/i,
  columns: [
    { key: 'rate', label: 'Rate %', required: true, aliases: ['gst', 'gstrate', 'taxrate', 'percent', 'rate'], sample: '(example) 3', hint: 'Required. The combined GST percent.' },
    { key: 'name', label: 'Name', aliases: ['taxname', 'description'], sample: 'GST 3%', hint: 'Left blank, “GST 3%”.', width: 22 },
    { key: 'from', label: 'Effective From', aliases: ['effectivefrom', 'startdate', 'from'], sample: '01/07/2017', hint: 'The day it applies from. Left blank, 1 July 2017.' },
  ],
  read(cell, _ctx, problems) {
    const raw = cell('rate').replace(/%/g, '');
    const rate = raw === '' ? NaN : Number(raw);
    if (!(rate >= 0 && rate <= 100)) return void problems.push(`Rate "${cell('rate')}" should be a percent from 0 to 100`);
    const from = cell('from') ? toIsoDate(cell('from')) : '2017-07-01';
    if (!from) problems.push(`Effective from "${cell('from')}" is not a date`);
    return problems.length || !from ? undefined : { rate, name: cell('name') || `GST ${rate}%`, effectiveFrom: from };
  },
  key: (r) => String(r.rate),
  existing: { path: '/companies/{companyId}/tax-categories', keyOf: (x) => String(Number(x.rate)) },
  dupWhat: 'Smart already has this rate, so it is skipped.',
  // The items and documents that follow find the new rates in Smart's own list.
  finished: async ({ companyId, ctx }) => {
    const list = await all<Record<string, unknown>>(async (cursor) => ((await api().GET('/companies/{companyId}/tax-categories' as never, { params: { path: { companyId }, query: { limit: 200, cursor } } } as never)) as { data?: Page }).data);
    if (list.length) ctx.taxCategories = list as unknown as Ctx['taxCategories'];
  },
  post: { path: '/companies/{companyId}/tax-categories', body: (r) => ({ name: r.name, rate: r.rate, type: 'GST', effectiveFrom: r.effectiveFrom, status: 'active' }) },
  preview: [{ label: 'Rate %', value: (r) => String(r.rate) }, { label: 'Name', value: (r) => r.name }],
});

/** A rate the file adds is known by this id until the import has added it. */
export const PENDING_RATE = 'pending:rate:';
const pendingRates = new Set<number>();
export const setPendingRates = (rates: number[]) => {
  pendingRates.clear();
  rates.forEach((r) => pendingRates.add(r));
};
/** Whether a rate is one this same file adds (not in Smart yet, so a check cannot look for it). */
export const isPendingRate = (rate: number | undefined) => rate !== undefined && pendingRates.has(rate);

/** For the journals, which name accounts: Smart's chart as it is now, by name without spaces or case, to the account's key. */
export async function chartNow(companyId: string): Promise<Map<string, string>> {
  const chart = await readChart(companyId);
  return new Map(chart.map((a) => [squash(a.name), a.key]));
}

/* ---- Budgets ---- */

type BudgetRecord = { name: string; yearFrom: string; lines: { account: string; months: number[] }[] };
const MONTHS = Array.from({ length: 12 }, (_, i) => `Month ${i + 1}`);

/** A budget: what each income or expense account is planned to bring or cost in each month of a financial year. One row for each account. */
export const BUDGETS: Entity = {
  id: 'budgets',
  group: 'Masters',
  title: 'Budgets',
  blurb: 'What you plan to earn and spend in a financial year, account by account, month by month.',
  sheetName: 'Budgets',
  nameHint: /budget/i,
  signature: ['name', 'account'],
  fields: [{ key: 'name', label: 'Budget', required: true }, { key: 'yearFrom', label: 'Year From', required: true }, { key: 'account', label: 'Account', required: true }, ...MONTHS.map((label, i) => ({ key: `m${i + 1}`, label }))],
  template: {
    name: 'Budgets',
    columns: [
      col('Budget', '(example) FY 2026-27', 'Required. Rows with the same budget name and year are one budget.', { required: true, width: 24 }),
      col('Year From', '01/04/2026', 'Required. The first day of the financial year it plans.', { required: true }),
      col('Account', 'Rent', 'Required. An income or expense account from your chart of accounts.', { required: true, width: 24 }),
      ...MONTHS.map((label, i) => col(label, i === 0 ? '25000' : '', i === 0 ? 'The amount planned for the first month of the year; the next columns follow.' : 'Planned for this month.')),
    ],
  },
  guess: (header) => {
    const m: Mapping = {};
    const at = (re: RegExp) => header.findIndex((h) => re.test(h.trim()));
    const set = (k: string, i: number) => {
      if (i >= 0) m[k] = i;
    };
    set('name', at(/^(budget|budget ?name|name)$/i));
    set('yearFrom', at(/^(year ?from|financial ?year|year|fy)$/i));
    set('account', at(/^(account|ledger|account ?name|head)$/i));
    MONTHS.forEach((label, i) => set(`m${i + 1}`, at(new RegExp(`^${label}$`, 'i'))));
    // Months named by name (Apr, May…), in the order they come.
    const names = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?$/i;
    const found = header.map((h, i) => (names.test(h.trim()) ? i : -1)).filter((i) => i >= 0);
    if (found.length === 12 && !m.m1) found.forEach((idx, i) => set(`m${i + 1}`, idx));
    return m;
  },
  parse(rows, mapping, ctx): Parsed {
    const { rows: clean, lineOf } = withoutExamples(rows);
    const out: Parsed = { records: [], errors: [] };
    if (!ctx.accounts.length) {
      const lacks = !!ctx.modules && !ctx.modules.includes('books');
      out.errors.push({ line: 2, message: lacks ? `Budgets need the Books feature, which ${ctx.planName ?? 'this plan'} does not include. Upgrade the plan to bring them.` : 'Budgets need the Books feature, which this business does not have yet.', ...(lacks && { kind: 'plan' as const }) });
      if (lacks) out.blocked = { count: rows.length - 1, message: `Budgets can’t be added: ${ctx.planName ?? 'this plan'} does not include books. The rest carries on; upgrade the plan to bring these.` };
      return out;
    }
    const names = new Set(ctx.accounts.map((a) => squash(a.name)));
    const groups = new Map<string, BudgetRecord & { line: number; problems: string[] }>();
    clean.slice(1).forEach((row, i) => {
      const line = lineOf.get(row) ?? i + 2;
      const name = get(row, mapping, 'name');
      const from = toIsoDate(get(row, mapping, 'yearFrom'));
      const account = get(row, mapping, 'account');
      const key = `${norm(name)}|${from ?? get(row, mapping, 'yearFrom')}`;
      const g = groups.get(key) ?? { name, yearFrom: from ?? '', lines: [], line, problems: [] };
      groups.set(key, g);
      if (!name) g.problems.push(`Line ${line}: no budget name`);
      if (!from) g.problems.push(`Line ${line}: year from "${get(row, mapping, 'yearFrom')}" is not a date`);
      if (!account) g.problems.push(`Line ${line}: no account`);
      else if (!names.has(squash(account))) g.problems.push(`Line ${line}: no account called "${account}"`);
      const months = MONTHS.map((_, k) => {
        const raw = get(row, mapping, `m${k + 1}`);
        if (!raw) return 0;
        const v = cleanAmount(raw);
        if (v === null || v === undefined || Number(v) < 0) {
          g.problems.push(`Line ${line}: ${MONTHS[k]} "${raw}" is not an amount`);
          return 0;
        }
        return fromMajor(v, ctx.currency).minor;
      });
      if (account) g.lines.push({ account, months });
    });
    for (const g of groups.values()) {
      if (g.problems.length || !g.lines.length) out.errors.push({ line: g.line, message: `${g.name ? `${g.name}: ` : ''}${g.problems.join(' · ') || 'Nothing to import'}` });
      else out.records.push({ line: g.line, value: { name: g.name, yearFrom: g.yearFrom, lines: g.lines } satisfies BudgetRecord });
    }
    return out;
  },
  async send(values, dryRun, env): Promise<SendResult> {
    const recs = values as BudgetRecord[];
    const there = await all<Record<string, unknown>>(async (cursor) => ((await api().GET('/companies/{companyId}/budgets' as never, { params: { path: { companyId: env.companyId }, query: { limit: 200, cursor } } } as never)) as { data?: Page }).data);
    const existing = new Set(there.map((x) => `${norm(text(x.name))}|${text(x.yearFrom)}`));
    const chart = dryRun ? new Map<string, string>() : await chartNow(env.companyId);
    const results: Outcome[] = [];
    const todo: { index: number; rec: BudgetRecord }[] = [];
    for (const [index, rec] of recs.entries()) {
      if (existing.has(`${norm(rec.name)}|${rec.yearFrom}`)) {
        results[index] = { index, status: 'duplicate', message: 'A budget with this name for this year is already there, so it is skipped.' };
        continue;
      }
      results[index] = { index, status: 'created' };
      todo.push({ index, rec });
    }
    if (!dryRun) {
      await pool(
        todo,
        2,
        async ({ index, rec }) => {
          try {
            const lines = rec.lines.map((l) => ({ account: chart.get(squash(l.account)) ?? l.account, months: l.months }));
            await api().POST('/companies/{companyId}/budgets' as never, { params: { path: { companyId: env.companyId } }, body: { name: rec.name, yearFrom: rec.yearFrom, lines } } as never);
          } catch (err) {
            results[index] = { index, status: 'invalid', message: errorMessage(err) };
          }
          tick(1);
        },
        ({ index }) => void (results[index] = { index, status: 'invalid', message: STOPPED_MESSAGE }),
      );
    }
    return tally(results);
  },
  planBlocks: () => ({ module: 'books', what: 'Budgets' }),
  planNeeds: (records, ctx) => (records.length && ctx.modules && !ctx.modules.includes('books') ? `Budgets need the Books feature, which ${ctx.planName ?? 'this plan'} does not include. Upgrade the plan, or leave them out.` : undefined),
  preview: [
    { label: 'Budget', value: (b: BudgetRecord) => b.name },
    { label: 'Year from', value: (b: BudgetRecord) => b.yearFrom },
    { label: 'Accounts', value: (b: BudgetRecord) => String(b.lines.length) },
  ] as Entity['preview'],
};
