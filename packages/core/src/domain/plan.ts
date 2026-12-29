import type { PlanTier } from '../types';

/**
 * What a plan unlocks. Every tier sells and is GST-compliant; the two
 * higher tiers add the buying side of the business and everything that
 * hangs off it. Gating is a question the UI asks — the data model is the
 * same on every tier, so moving between plans never loses a record.
 */
export type ModuleSet = 'sales' | 'full';

export type Module =
  | 'purchases'
  | 'inventory'
  | 'expenses'
  | 'ocr'
  | 'fx'
  | 'branches'
  | 'payables'
  /** The general ledger: chart of accounts, vouchers, trial balance, P&L, balance sheet. */
  | 'books'
  /** Retail item fields — SKU, barcode, category and brand — on every plan. Fields only: no routes. */
  | 'pos';

export type PlanInfo = {
  key: PlanTier;
  /** Product name. A brand, so it is never translated. */
  name: string;
  monthly: number;
  yearly: number;
  /**
   * Stable feature slugs. The sentences live in `plan:tier.<key>.feature.<slug>`
   * so this module stays free of copy, and a slug reused across tiers still
   * reads differently per tier where the numbers differ.
   */
  features: string[];
  popular?: boolean;
};

export const PLANS: PlanInfo[] = [
  {
    key: 'free',
    name: 'Free',
    monthly: 0,
    yearly: 0,
    features: ['businesses', 'invoiceCap', 'eInvoiceEwb', 'users'],
  },
  {
    key: 'basic',
    name: 'Smart Basic',
    monthly: 399,
    yearly: 3990,
    features: ['businesses', 'invoices', 'eInvoiceEwbGstr1', 'receivables'],
  },
  {
    key: 'pro',
    name: 'Smart Pro',
    monthly: 899,
    yearly: 8990,
    features: ['businesses', 'everythingInBasic', 'purchases', 'stock', 'expenses', 'allReports'],
    popular: true,
  },
  {
    key: 'business',
    name: 'Smart Business',
    monthly: 1799,
    yearly: 17990,
    features: ['businesses', 'everythingInPro', 'roles', 'support', 'backup'],
  },
];

/**
 * How many people can use one business at once, owner included; null is
 * unlimited. Matches the `users` / `businesses` copy in `plan:tier.*`.
 */
export const USER_LIMITS: Record<PlanTier, number | null> = {
  free: 1,
  basic: 2,
  pro: 6,
  business: null,
};

/** Invoices one business can issue in a calendar month; null is unlimited. Matches `invoiceCap` in `plan:tier.*`. */
export const INVOICE_LIMITS: Record<PlanTier, number | null> = { free: 20, basic: null, pro: null, business: null };

/**
 * AI actions one business can use in a calendar month (India time): Lixi messages plus bill scans
 * read by a network OCR provider. Text the phone reads itself costs nothing and isn't counted. An
 * owner can set a lower monthly budget (companies.ai_monthly_limit), never a higher one.
 */
export const AI_LIMITS: Record<PlanTier, number> = { free: 30, basic: 300, pro: 1500, business: 5000 };

/** This month's AI allowance: the plan's, or the owner's lower budget. */
export function aiLimit(tier: PlanTier, budget?: number | null): number {
  return budget === null || budget === undefined ? AI_LIMITS[tier] : Math.min(budget, AI_LIMITS[tier]);
}

/** The next tier up with no invoice limit. */
export function nextInvoicePlan(tier: PlanTier): PlanTier | null {
  const at = PLANS.findIndex((p) => p.key === tier);
  return PLANS.slice(at + 1).find((p) => INVOICE_LIMITS[p.key] === null)?.key ?? null;
}

/**
 * Whether an invoice notes the TDS its customer will deduct (RULES 4.14). Not on Free: the field and
 * the expected figure are for the paid plans, which also follow the TDS through to receipts.
 */
export function saleTdsOnPlan(tier: PlanTier): boolean {
  return tier !== 'free';
}

/**
 * Whether TCS (s.206C) is on the plan: a customer's TCS section, TCS on an invoice and the TCS
 * register. Not on Free, which collects none, the 1 April 2025 cut-over included.
 */
export function tcsOnPlan(tier: PlanTier): boolean {
  return tier !== 'free';
}

export function userLimit(tier: PlanTier): number | null {
  return USER_LIMITS[tier];
}

/** The next tier up that allows more people, or null when `tier` is already unlimited. */
export function nextUserPlan(tier: PlanTier): PlanTier | null {
  const at = PLANS.findIndex((p) => p.key === tier);
  return PLANS.slice(at + 1).find((p) => (USER_LIMITS[p.key] ?? Infinity) > (USER_LIMITS[tier] ?? Infinity))?.key ?? null;
}

/** The cheapest tier that includes the full module set — the upsell target. */
export const FULL_PLAN: PlanTier = 'pro';

export function planInfo(tier: PlanTier): PlanInfo {
  return PLANS.find((p) => p.key === tier) ?? PLANS[0];
}

export function moduleSetFor(tier: PlanTier): ModuleSet {
  return tier === 'pro' || tier === 'business' ? 'full' : 'sales';
}

/** Modules every plan has: they only show or hide fields, so there is nothing to sell. */
const EVERY_PLAN: readonly Module[] = ['pos'];
/** Of those, the ones the Free plan leaves out: retail item fields (category, brand) are for the Smart plans. */
const NOT_ON_FREE: readonly Module[] = ['pos'];

export function hasModule(tier: PlanTier, module: Module): boolean {
  if (tier === 'free' && NOT_ON_FREE.includes(module)) return false;
  return EVERY_PLAN.includes(module) || moduleSetFor(tier) === 'full';
}

/** Vehicles (picked on an invoice, kept in settings) come with the Smart plans, not Free. */
export function hasVehicles(tier: PlanTier): boolean {
  return tier !== 'free';
}

/**
 * Pages Free leaves out that aren't a module's: approvals need a second user to ask (Free has one),
 * there are no modules on Free to switch on or off, and custom fields are for the paid plans.
 */
// TCS (s.206C) is not on Free either: its register (and what is owed, which reads the books) does not open.
// Nor GST returns: Free has e-invoices and e-way bills; the returns come with the paid plans. So no GST
// portal connection either: only the returns use it (e-invoices and e-way bills have their own login).
const NOT_ON_FREE_PATHS = ['/sales/approvals', '/settings/approvals', '/settings/modules', '/settings/custom-fields', '/reports/tcs-register', '/reports/tcs-payable', '/gst/returns', '/settings/gst-portal'];

/** Pages a plan can't open that aren't a module's: vehicles, approvals, modules and custom fields on Free. */
function planOpensPath(tier: PlanTier, pathname: string): boolean {
  const under = (prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`);
  if (under('/settings/vehicles')) return hasVehicles(tier);
  if (tier === 'free' && NOT_ON_FREE_PATHS.some(under)) return false;
  return true;
}

/** What a module can't work without: payables are the buying side's bills, scanning fills in expenses. */
export const MODULE_DEPENDS: Partial<Record<Module, Module[]>> = { payables: ['purchases'], ocr: ['expenses'] };

/**
 * Whether a module is on for a company: in its plan, not switched off by the owner, and with what it
 * depends on on too. Switching a module off hides it; its records stay, and come back when it is on.
 */
export function moduleEnabled(tier: PlanTier, disabled: readonly Module[] | null | undefined, module: Module): boolean {
  if (!hasModule(tier, module) || disabled?.includes(module)) return false;
  return (MODULE_DEPENDS[module] ?? []).every((d) => moduleEnabled(tier, disabled, d));
}

/** The modules that need this one, which go off with it. */
export function dependentsOf(module: Module): Module[] {
  return (Object.keys(MODULE_DEPENDS) as Module[]).filter((m) => MODULE_DEPENDS[m]!.includes(module));
}

/** Every gateable module, for iterating. Names live in `domain:module.*`. */
export const MODULES: Module[] = [
  'purchases',
  'inventory',
  'expenses',
  'ocr',
  'fx',
  'branches',
  'payables',
  'books',
  'pos',
];

/** The modules a plan sells (stored in plan_modules), leaving out the field toggles every plan has. */
export const GATED_MODULES = MODULES.filter((m): m is Exclude<Module, 'pos'> => !EVERY_PLAN.includes(m));

/** Reports that read the buying side of the books, and the module each needs. */
const FULL_PLAN_REPORTS: Record<string, Module> = {
  'purchase-summary': 'purchases',
  'expense-summary': 'expenses',
  payables: 'payables',
  stock: 'inventory',
  profit: 'expenses',
  'tds-register': 'payables',
  'tds-payable': 'payables',
  'tds-26q': 'payables',
  'tds-challans': 'payables',
  // The TCS register is the sales side's own (every plan); what is owed and deposited reads the books.
  'tcs-payable': 'books',
  'trial-balance': 'books',
  'msme-payables': 'payables',
};

export function moduleForReport(key: string): Module | null {
  return FULL_PLAN_REPORTS[key] ?? null;
}

/**
 * Route prefixes (as `usePathname` reports them, groups stripped) that
 * belong to a module outside the Sales plan. Order matters only in that the
 * first match wins: a null module opens a path inside a gated prefix.
 */
const GATED_PATHS: [prefix: string, module: Module | null][] = [
  ['/purchases', 'purchases'],
  ['/parties/suppliers', 'purchases'],
  ['/payables', 'payables'],
  ['/payments/made', 'payables'],
  ['/inventory', 'inventory'],
  // Warehouses hold stock: they come with it.
  ['/settings/warehouses', 'inventory'],
  ['/expenses', 'expenses'],
  ['/settings/expense-categories', 'expenses'],
  // Retail item fields: none on Free, and switched off by the owner on the others.
  ['/settings/item-categories', 'pos'],
  ['/settings/brands', 'pos'],
  ['/ocr', 'ocr'],
  // Currencies & rates is open on every plan: a customer on any plan can be billed in their currency.
  // Branches opens on every plan: Free has its one branch to name, and adding more is what is locked.
  ['/books', 'books'],
  // Accounts & P&L reads the books.
  ['/accounts', 'books'],
  // Adjusting advances and credit notes against invoices is a payments screen, open like payments
  // (it only sits under /receipts); the supplier side's own screens are gated by payables.
  ['/receipts/adjust', null],
  // And the list of adjustments made, which Adjust advance is the + of.
  ['/receipts/adjustments', null],
  // A new receipt is a customer's payment on every plan (an account's receipt voucher only with the books).
  ['/receipts/new', null],
  // A saved receipt voucher, its page and its edit, are the books'. The list itself is open (OPEN_PATHS).
  ['/receipts', 'books'],
  // Matching 2B needs the purchase register.
  ['/gst/gstr2b', 'purchases'],
  ['/gst/gstr2b-reconciliation', 'purchases'],
  // The set-off, GST challans and GST journals post to the books.
  ['/gst/utilization', 'books'],
  ['/gst/challan', 'books'],
  ['/gst/journal', 'books'],
];

/**
 * Settings pages that only serve one module's fields: every plan opens them, and they go when the
 * owner switches that module off. Currencies and their rates are multi-currency's (still open on a
 * plan without it, which bills in a customer's currency all the same); branches are the branches
 * module's (open on a plan without it to name its one branch). Item categories and brands follow
 * the plan too (GATED_PATHS): Free has no retail item fields.
 */
const SWITCHED_PATHS: [prefix: string, module: Module][] = [
  ['/settings/currencies', 'fx'],
  ['/settings/branches', 'branches'],
];

/** The module whose switch hides a route even where the plan opens it, or null. */
export function switchedModuleForPath(pathname: string): Module | null {
  return SWITCHED_PATHS.find(([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`))?.[1] ?? null;
}

/**
 * Pages every plan opens though they head a gated prefix: Receipts lists customers' payments on
 * every plan, and receipt vouchers beside them only with the books.
 */
const OPEN_PATHS = new Set(['/receipts']);

/** The module a route belongs to, or null when every plan can open it. */
export function moduleForPath(pathname: string): Module | null {
  if (OPEN_PATHS.has(pathname)) return null;
  for (const [prefix, module] of GATED_PATHS) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return module;
  }
  const report = /^\/reports\/([^/]+)$/.exec(pathname)?.[1];
  return report ? moduleForReport(report) : null;
}

/**
 * Whether a plan can open an app route. Takes either form the app uses —
 * `/(app)/purchases/bills` or `/purchases/bills` — and ignores any query.
 */
export function canOpen(tier: PlanTier, route: string, disabled?: readonly Module[] | null): boolean {
  const pathname = route.split('?')[0].replace(/\/\([^/)]+\)/g, '') || '/';
  const switched = switchedModuleForPath(pathname);
  if (switched && disabled?.includes(switched)) return false;
  if (!planOpensPath(tier, pathname)) return false;
  const module = moduleForPath(pathname);
  return !module || moduleEnabled(tier, disabled, module);
}

/** Approval-rule kinds of the buying side, and the module each needs: purchase documents, and payments made. */
const APPROVAL_KIND_MODULES: Record<string, Module> = {
  purchaseOrder: 'purchases',
  purchaseBill: 'purchases',
  supplierDebitNote: 'purchases',
  // The payment rule holds money paid out only (received never waits), which is the payables side.
  payment: 'payables',
};

/** The module an approval rule's kind belongs to, or null when every plan has it. */
export function moduleForApprovalKind(kind: string): Module | null {
  return APPROVAL_KIND_MODULES[kind] ?? null;
}

/** Whether a company can hold this kind for approval: its module is in the plan and switched on. */
export function approvalKindAvailable(tier: PlanTier, disabled: readonly Module[] | null | undefined, kind: string): boolean {
  const module = moduleForApprovalKind(kind);
  return !module || moduleEnabled(tier, disabled, module);
}
