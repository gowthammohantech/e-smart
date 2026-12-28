import type { Schema } from '@esmart/api-contract';
import { schema } from '@esmart/db';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Deps } from '../../context';
import { addressTo, compact, requiredAddressFrom, versioned } from '../../lib/wire';

type CompanyRow = typeof schema.companies.$inferSelect;
type BranchRow = typeof schema.branches.$inferSelect;
type AccountRow = typeof schema.paymentAccounts.$inferSelect;

/**
 * The company's bank columns as the bank account its invoices are linked to has them: a copy, so every
 * renderer keeps reading `bankDetails`.
 */
export function invoiceBankColumns(account: AccountRow) {
  const text = (v?: string | null) => v?.trim() || null;
  return {
    bankName: text(account?.bankName),
    bankAccountName: text(account?.accountHolderName),
    bankAccountNumber: text(account?.accountNumber)?.replace(/\s+/g, '').toUpperCase().slice(0, 34) ?? null,
    bankIfsc: text(account?.ifsc)?.toUpperCase() ?? null,
    bankBranch: text(account?.branchName),
    upiId: text(account?.upiId)?.toLowerCase() ?? null,
  };
}

/** The bank account on a company row, or undefined when none of it is filled in. */
export function bankDetailsOf(row: CompanyRow): Schema<'BankDetails'> | undefined {
  const b = compact({
    bankName: row.bankName,
    accountName: row.bankAccountName,
    accountNumber: row.bankAccountNumber,
    ifsc: row.bankIfsc,
    branch: row.bankBranch,
    upiId: row.upiId,
    paymentAccountId: row.bankPaymentAccountId,
  });
  return Object.keys(b).length ? b : undefined;
}

/** The last day of the latest month whose GSTR-1 is submitted or filed (periods are MMYYYY), or undefined. */
async function gstr1FiledThrough(deps: Deps, companyId: string): Promise<string | undefined> {
  const R = schema.gstReturns;
  const [r] = await deps.db
    .select({ period: R.period })
    .from(R)
    .where(and(eq(R.companyId, companyId), eq(R.returnType, 'gstr1'), inArray(R.status, ['submitted', 'filed'])))
    .orderBy(desc(sql`substring(${R.period}, 3, 4) || substring(${R.period}, 1, 2)`))
    .limit(1);
  if (!r) return undefined;
  const year = Number(r.period.slice(2, 6));
  const month = Number(r.period.slice(0, 2));
  // Day 0 of the next month is the last day of this one.
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

export async function companyToWire(deps: Deps, row: CompanyRow, logoKey?: string | null, signatureKey?: string | null): Promise<Schema<'Company'>> {
  const link = async (key?: string | null) => (key ? (await deps.providers.storage.downloadUrl(key, { ttlSeconds: 3600 })).url : undefined);
  return compact({
    id: row.id,
    accountId: row.accountId,
    name: row.name,
    legalName: row.legalName,
    logoUri: await link(logoKey),
    signatureUri: await link(signatureKey),
    bankDetails: bankDetailsOf(row),
    invoiceTemplate: (row.invoiceTemplate as Schema<'Company'>['invoiceTemplate']) ?? undefined,
    aiMonthlyLimit: row.aiMonthlyLimit,
    businessType: row.businessType,
    country: row.country.trim(),
    baseCurrency: row.baseCurrency.trim(),
    address: requiredAddressFrom(row, 'address'),
    email: row.email,
    phone: row.phone,
    website: row.website,
    taxRegistration: {
      regime: row.taxRegime,
      identifier: row.taxIdentifier,
      identifierLabel: row.taxIdentifierLabel,
      registered: row.taxRegistered,
      compositionScheme: row.compositionScheme,
      placeOfSupplyStateCode: row.placeOfSupplyStateCode,
      lutNumber: row.lutNumber,
      lutValidTill: row.lutValidTill,
      returnFrequency: row.returnFrequency,
    },
    fiscalYearStartMonth: row.fiscalYearStartMonth,
    lockedThroughDate: row.lockedThroughDate,
    gstr1FiledThrough: await gstr1FiledThrough(deps, row.id),
    disabledModules: (row.disabledModules as Schema<'Company'>['disabledModules']) ?? [],
    approvalRules: (row.approvalRules as Schema<'Company'>['approvalRules']) ?? [],
    perpetualStockFrom: row.perpetualStockFrom,
    stockCosting: row.stockCosting as 'average' | 'fifo',
    allowNegativeStock: row.allowNegativeStock,
    branchNumbering: row.branchNumbering,
    msmeBankRate: Number(row.msmeBankRate),
    gstr2bDateToleranceDays: row.gstr2bDateToleranceDays,
    tan: row.tan,
    plan: row.plan,
    archivedAt: row.archivedAt?.toISOString(),
    purgeAfter: row.purgeAfter?.toISOString(),
    ...versioned(row),
  });
}

/** Columns for a Company body. Server-owned fields (plan, ids) are not touched. */
export function companyColumns(body: Schema<'Company'>) {
  const tax = body.taxRegistration;
  return {
    name: body.name.trim(),
    legalName: body.legalName ?? null,
    businessType: body.businessType,
    country: body.country,
    baseCurrency: body.baseCurrency,
    ...addressTo('address', body.address),
    email: body.email?.trim().toLowerCase() || null,
    phone: body.phone ?? null,
    website: body.website ?? null,
    taxRegime: tax?.regime ?? 'NONE',
    taxIdentifier: tax?.identifier?.trim().toUpperCase() || null,
    taxIdentifierLabel: tax?.identifierLabel ?? 'GSTIN',
    taxRegistered: tax?.registered ?? false,
    compositionScheme: tax?.compositionScheme ?? false,
    placeOfSupplyStateCode: tax?.placeOfSupplyStateCode ?? body.address.stateCode ?? null,
    lutNumber: tax?.lutNumber?.trim().toUpperCase() || null,
    lutValidTill: tax?.lutNumber?.trim() ? (tax.lutValidTill ?? null) : null,
    // Left alone when a client that predates the setting saves the company.
    ...(tax?.returnFrequency && { returnFrequency: tax.returnFrequency }),
    fiscalYearStartMonth: body.fiscalYearStartMonth,
    // Left alone when a client that predates the setting saves the company.
    ...(body.allowNegativeStock !== undefined && { allowNegativeStock: body.allowNegativeStock }),
    ...(body.msmeBankRate !== undefined && { msmeBankRate: String(body.msmeBankRate) }),
    ...(body.gstr2bDateToleranceDays !== undefined && { gstr2bDateToleranceDays: body.gstr2bDateToleranceDays }),
    ...(body.tan !== undefined && { tan: body.tan.trim().toUpperCase() || null }),
    // Sent whole: an empty field clears it; left out, the account stays as it is (an older client).
    ...(body.bankDetails !== undefined && bankColumns(body.bankDetails)),
    ...(body.invoiceTemplate !== undefined && { invoiceTemplate: body.invoiceTemplate }),
    ...(body.aiMonthlyLimit !== undefined && { aiMonthlyLimit: body.aiMonthlyLimit }),
  };
}

function bankColumns(b: Schema<'BankDetails'>) {
  const text = (v?: string) => v?.trim() || null;
  return {
    bankName: text(b.bankName),
    bankAccountName: text(b.accountName),
    bankAccountNumber: text(b.accountNumber)?.replace(/\s+/g, '').toUpperCase() ?? null,
    bankIfsc: text(b.ifsc)?.toUpperCase() ?? null,
    bankBranch: text(b.branch),
    upiId: text(b.upiId)?.toLowerCase() ?? null,
    // Left alone by a client that predates the link; an empty string unlinks it.
    ...(b.paymentAccountId !== undefined && { bankPaymentAccountId: text(b.paymentAccountId) }),
  };
}

export function branchToWire(row: BranchRow): Schema<'Branch'> {
  return compact({
    id: row.id,
    companyId: row.companyId,
    name: row.name,
    code: row.code,
    address: requiredAddressFrom(row, 'address'),
    isPrimary: row.isPrimary,
    phone: row.phone,
    gstin: row.gstin,
    ...versioned(row),
  });
}
