import { ExpenseCategory, Integration, TaxCategory, Unit, UnitQuantityType } from '../types';
import { EWB_OTHER_COUNTRY_CODE, GST_STATE_CODES } from '../domain/stateCodes';

/** Every state and union territory that issues GSTINs, by name, for pickers. */
export const INDIAN_STATES: { code: string; name: string }[] = GST_STATE_CODES.filter((s) => s.code !== '97')
  .map(({ code, name }) => ({ code, name }))
  .sort((a, b) => a.name.localeCompare(b.name));

/** Countries a party can be in: India plus the usual export / import partners. */
export const WORLD_COUNTRIES: { code: string; name: string; currency: string }[] = [
  { code: 'IN', name: 'India', currency: 'INR' },
  { code: 'AE', name: 'United Arab Emirates', currency: 'AED' },
  { code: 'AU', name: 'Australia', currency: 'AUD' },
  { code: 'BD', name: 'Bangladesh', currency: 'BDT' },
  { code: 'CA', name: 'Canada', currency: 'CAD' },
  { code: 'CH', name: 'Switzerland', currency: 'CHF' },
  { code: 'CN', name: 'China', currency: 'CNY' },
  { code: 'DE', name: 'Germany', currency: 'EUR' },
  { code: 'FR', name: 'France', currency: 'EUR' },
  { code: 'GB', name: 'United Kingdom', currency: 'GBP' },
  { code: 'HK', name: 'Hong Kong', currency: 'HKD' },
  { code: 'ID', name: 'Indonesia', currency: 'IDR' },
  { code: 'IT', name: 'Italy', currency: 'EUR' },
  { code: 'JP', name: 'Japan', currency: 'JPY' },
  { code: 'KE', name: 'Kenya', currency: 'KES' },
  { code: 'KR', name: 'South Korea', currency: 'KRW' },
  { code: 'LK', name: 'Sri Lanka', currency: 'LKR' },
  { code: 'MY', name: 'Malaysia', currency: 'MYR' },
  { code: 'NL', name: 'Netherlands', currency: 'EUR' },
  { code: 'NP', name: 'Nepal', currency: 'NPR' },
  { code: 'NZ', name: 'New Zealand', currency: 'NZD' },
  { code: 'OM', name: 'Oman', currency: 'OMR' },
  { code: 'QA', name: 'Qatar', currency: 'QAR' },
  { code: 'SA', name: 'Saudi Arabia', currency: 'SAR' },
  { code: 'SG', name: 'Singapore', currency: 'SGD' },
  { code: 'TH', name: 'Thailand', currency: 'THB' },
  { code: 'US', name: 'United States', currency: 'USD' },
  { code: 'VN', name: 'Vietnam', currency: 'VND' },
  { code: 'ZA', name: 'South Africa', currency: 'ZAR' },
];

export function countryName(code?: string): string {
  return WORLD_COUNTRIES.find((c) => c.code === code)?.name ?? code ?? '';
}

export function stateName(code?: string): string {
  if (code === EWB_OTHER_COUNTRY_CODE) return 'Other';
  return INDIAN_STATES.find((s) => s.code === code)?.name ?? '—';
}

export const COUNTRIES: {
  code: string;
  name: string;
  currency: string;
  regime: 'GST' | 'VAT' | 'NONE';
  taxIdLabel: string;
  fiscalYearStartMonth: number;
}[] = [
  { code: 'IN', name: 'India', currency: 'INR', regime: 'GST', taxIdLabel: 'GSTIN', fiscalYearStartMonth: 4 },
  { code: 'AE', name: 'United Arab Emirates', currency: 'AED', regime: 'VAT', taxIdLabel: 'TRN', fiscalYearStartMonth: 1 },
  { code: 'GB', name: 'United Kingdom', currency: 'GBP', regime: 'VAT', taxIdLabel: 'VAT No.', fiscalYearStartMonth: 4 },
  { code: 'SG', name: 'Singapore', currency: 'SGD', regime: 'GST', taxIdLabel: 'GST Reg. No.', fiscalYearStartMonth: 1 },
  { code: 'US', name: 'United States', currency: 'USD', regime: 'NONE', taxIdLabel: 'EIN', fiscalYearStartMonth: 1 },
  { code: 'SA', name: 'Saudi Arabia', currency: 'SAR', regime: 'VAT', taxIdLabel: 'VAT No.', fiscalYearStartMonth: 1 },
];

/**
 * Business-type slugs. `Company.businessType` stores the slug, not the label,
 * so a company keeps its type when the language changes. The words live in
 * `onboarding:businessType.*`.
 */
export const BUSINESS_TYPES = [
  'retail',
  'wholesale',
  'services',
  'freelancer',
  'distributor',
  'manufacturer',
  'restaurant',
  'other',
] as const;

export type BusinessType = (typeof BUSINESS_TYPES)[number];

/**
 * Before the slugs, the English label was persisted directly. This maps the
 * eight that shipped, so an existing company keeps its selection.
 */
export const LEGACY_BUSINESS_TYPE_LABELS: Record<string, BusinessType> = {
  'Retail shop': 'retail',
  'Wholesale / Trading': 'wholesale',
  Services: 'services',
  'Freelancer / Professional': 'freelancer',
  Distributor: 'distributor',
  Manufacturer: 'manufacturer',
  'Restaurant / Café': 'restaurant',
  Other: 'other',
};

/** What the unit picker's tabs group by, in their order (after All). */
export const UNIT_QUANTITY_TYPES: UnitQuantityType[] = ['measure', 'weight', 'volume', 'length', 'area'];

/**
 * One unit of the GST list: its unit quantity code (UQC), its name, how many decimals it takes and what
 * it measures. A quantity prints with the code in title case ("5 Pcs", "2 Kgs"), as the older units did.
 */
const uqc = (code: string, name: string, decimals: number, quantityType?: UnitQuantityType): Unit => ({
  id: `unit_${code.toLowerCase()}`,
  code,
  name,
  shortName: code.charAt(0) + code.slice(1).toLowerCase(),
  decimals,
  ...(quantityType && { quantityType }),
});

/**
 * The units items and services are measured in: GST's unit quantity codes (UQC), the code being what
 * the e-invoice, e-way bill and GSTR-1 HSN summary carry. Counted units are whole numbers; weights
 * and volumes take three decimals, lengths and areas two. In the order the picker lists them.
 */
export const UNITS: Unit[] = [
  uqc('BAG', 'Bags', 0, 'measure'),
  uqc('BAL', 'Bale', 0, 'measure'),
  uqc('BDL', 'Bundles', 0, 'measure'),
  uqc('BKL', 'Buckles', 0, 'measure'),
  uqc('BOU', 'Billions of Units', 0, 'measure'),
  uqc('BOX', 'Box', 0, 'measure'),
  uqc('BTL', 'Bottles', 0, 'measure'),
  uqc('BUN', 'Bunches', 0, 'measure'),
  uqc('CAN', 'Cans', 0, 'measure'),
  uqc('CBM', 'Cubic Meter', 3, 'volume'),
  uqc('CCM', 'Cubic Centimeter', 3, 'volume'),
  uqc('CMS', 'Centimeter', 2, 'length'),
  uqc('CTN', 'Cartons', 0, 'measure'),
  uqc('DOZ', 'Dozen', 0, 'measure'),
  uqc('DRM', 'Drum', 0, 'measure'),
  uqc('GGR', 'Great Gross', 0, 'measure'),
  uqc('GMS', 'Grams', 3, 'weight'),
  uqc('GRS', 'Gross', 0, 'measure'),
  uqc('GYD', 'Gross Yards', 2, 'length'),
  uqc('KGS', 'Kilograms', 3, 'weight'),
  uqc('KLR', 'Kiloliter', 3, 'volume'),
  uqc('KME', 'Kilometre', 3, 'length'),
  uqc('MLT', 'Millilitre', 3, 'volume'),
  uqc('MTR', 'Meters', 2, 'length'),
  uqc('MTS', 'Metric Tons', 3, 'weight'),
  uqc('NOS', 'Numbers', 0, 'measure'),
  uqc('PAC', 'Packs', 0, 'measure'),
  uqc('PCS', 'Pieces', 0, 'measure'),
  uqc('PRS', 'Pairs', 0, 'measure'),
  uqc('QTL', 'Quintal', 3, 'weight'),
  uqc('ROL', 'Rolls', 0, 'measure'),
  uqc('SET', 'Sets', 0, 'measure'),
  uqc('SQF', 'Square Feet', 2, 'area'),
  uqc('SQM', 'Square Meters', 2, 'area'),
  uqc('SQY', 'Square Yards', 2, 'area'),
  uqc('TBS', 'Tablets', 0, 'measure'),
  uqc('TGM', 'Ten Gross', 0, 'measure'),
  uqc('THD', 'Thousands', 0, 'measure'),
  uqc('TON', 'Tonnes', 3, 'weight'),
  uqc('TUB', 'Tubes', 0, 'measure'),
  uqc('UGS', 'US Gallons', 3, 'volume'),
  uqc('UNT', 'Units', 0, 'measure'),
  uqc('YDS', 'Yards', 2, 'length'),
  uqc('OTH', 'Others', 2),
];

/**
 * Units the app offered before the GST list, still on items and documents saved with them: shown
 * and printed as before and kept in the units table (items reference it), but not offered for new ones.
 */
export const LEGACY_UNITS: Unit[] = [
  { id: 'unit_kg', code: 'KG', name: 'Kilogram', shortName: 'Kg', decimals: 3 },
  { id: 'unit_ltr', code: 'LTR', name: 'Litre', shortName: 'Ltr', decimals: 2 },
  { id: 'unit_hr', code: 'HR', name: 'Hour', shortName: 'Hr', decimals: 2 },
  { id: 'unit_day', code: 'DAY', name: 'Day', shortName: 'Day', decimals: 1 },
];

/** Every unit a saved record may carry: the GST list and the older ones. */
export const ALL_UNITS: Unit[] = [...UNITS, ...LEGACY_UNITS];

const unitOf = (code: string | null | undefined) => (code ? ALL_UNITS.find((x) => x.code === code.toUpperCase()) : undefined);

/** The units offered for an item or a line: the GST list, for goods and services alike. */
export function unitsFor(_type: 'goods' | 'service'): Unit[] {
  return UNITS;
}

/** The short name a quantity is printed with ("5 Nos"); falls back to the code. */
export function unitShortName(code: string | null | undefined): string {
  if (!code) return '';
  return unitOf(code)?.shortName ?? code;
}

/** "Pieces (Pcs)" — a unit as a picker shows it. */
export function unitLabel(code: string): string {
  const u = unitOf(code);
  if (!u) return code;
  return u.shortName && u.shortName !== u.name ? `${u.name} (${u.shortName})` : u.name;
}

/** "5 Nos" — a quantity with its unit's short name. */
export function qtyWithUnit(qty: number | string, code: string | null | undefined): string {
  const short = unitShortName(code);
  return short ? `${qty} ${short}` : String(qty);
}

/** Decimal places a quantity in this unit may carry (NOS/PCS are whole numbers). */
export function unitDecimals(code: string): number {
  return unitOf(code)?.decimals ?? 2;
}

export function gstCategories(companyId: string): TaxCategory[] {
  const base = [
    { id: 'tax_0', name: 'GST 0% (Exempt)', rate: 0 },
    { id: 'tax_5', name: 'GST 5%', rate: 5 },
    { id: 'tax_12', name: 'GST 12%', rate: 12 },
    { id: 'tax_18', name: 'GST 18%', rate: 18 },
    { id: 'tax_28', name: 'GST 28%', rate: 28 },
  ];
  return base.map((b) => ({
    id: b.id,
    companyId,
    name: b.name,
    rate: b.rate,
    type: 'GST' as const,
    effectiveFrom: '2017-07-01',
    description: b.rate === 0 ? 'Exempt / nil-rated supplies' : `Standard ${b.rate}% slab`,
  }));
}

/** The rates a new business starts with, by tax regime; onboarding shows them to keep, drop or add to. */
export function defaultTaxRates(regime: 'GST' | 'VAT' | 'NONE'): number[] {
  return regime === 'GST' ? [0, 5, 12, 18, 28] : regime === 'VAT' ? [0, 5] : [0];
}

/**
 * The tax categories a new business starts with: one per rate (the regime's defaults unless `rates`
 * says otherwise), each named and described as the defaults are. Unregistered, a single "No tax".
 */
export function startingTaxCategories(
  regime: 'GST' | 'VAT' | 'NONE',
  rates?: readonly number[] | null,
): { name: string; rate: number; type: 'GST' | 'VAT' | 'NONE'; effectiveFrom: string; description: string }[] {
  if (regime === 'NONE') return [{ name: 'No tax', rate: 0, type: 'NONE', effectiveFrom: '2000-01-01', description: 'Not registered for tax' }];
  const picked = [...new Set((rates?.length ? rates : defaultTaxRates(regime)).filter((r) => r >= 0 && r <= 100))].sort((a, b) => a - b);
  return picked.map((r) =>
    regime === 'GST'
      ? { name: r === 0 ? 'GST 0% (Exempt)' : `GST ${r}%`, rate: r, type: 'GST' as const, effectiveFrom: '2017-07-01', description: r === 0 ? 'Exempt / nil-rated supplies' : `Standard ${r}% slab` }
      : { name: `VAT ${r}%`, rate: r, type: 'VAT' as const, effectiveFrom: '2018-01-01', description: r === 0 ? 'Zero-rated and exempt supplies' : 'Standard rate' },
  );
}

export function expenseCategories(companyId: string): ExpenseCategory[] {
  return [
    { id: 'exp_rent', companyId, name: 'Rent', icon: 'home-city-outline', color: '#4DA3FF' },
    { id: 'exp_salary', companyId, name: 'Salaries & wages', icon: 'account-group-outline', color: '#34C88A' },
    { id: 'exp_transport', companyId, name: 'Transport & freight', icon: 'truck-outline', color: '#F0B429' },
    { id: 'exp_utilities', companyId, name: 'Utilities', icon: 'flash-outline', color: '#FF6B6B' },
    { id: 'exp_marketing', companyId, name: 'Marketing', icon: 'bullhorn-outline', color: '#C77DFF' },
    { id: 'exp_office', companyId, name: 'Office supplies', icon: 'paperclip', color: '#8E98AC' },
    { id: 'exp_travel', companyId, name: 'Travel', icon: 'airplane', color: '#00C2C7' },
    { id: 'exp_professional', companyId, name: 'Professional fees', icon: 'briefcase-outline', color: '#FF9F45' },
    { id: 'exp_repairs', companyId, name: 'Repairs & maintenance', icon: 'wrench-outline', color: '#7AA2F7' },
    { id: 'exp_bank', companyId, name: 'Bank charges', icon: 'bank-outline', color: '#B5BFD0' },
  ];
}

/** Only the government portals work today; the rest show as coming soon (the server says the same). */
export const INTEGRATIONS: Integration[] = [
  { id: 'int_razorpay', name: 'Razorpay', description: 'Collect invoice payments online.', icon: 'credit-card-outline', category: 'payments', connected: false, available: false },
  { id: 'int_upi', name: 'UPI / QR', description: 'Show a UPI QR code on every invoice.', icon: 'qrcode', category: 'payments', connected: false, available: false },
  { id: 'int_einvoice', name: 'GST e-Invoice (IRP)', description: 'Generate IRN and signed QR for B2B invoices.', icon: 'shield-check-outline', category: 'compliance', connected: true, configRoute: '/(app)/settings/e-invoicing' },
  { id: 'int_eway', name: 'E-way bill', description: 'Generate e-way bills for goods movement.', icon: 'truck-fast-outline', category: 'compliance', connected: true, configRoute: '/(app)/settings/e-invoicing' },
  { id: 'int_whatsapp', name: 'WhatsApp Business', description: 'Send invoices and reminders on WhatsApp.', icon: 'whatsapp', category: 'messaging', connected: false, available: false },
  { id: 'int_sms', name: 'SMS gateway', description: 'Payment reminders over SMS.', icon: 'message-text-outline', category: 'messaging', connected: false, available: false },
  { id: 'int_tally', name: 'Tally export', description: 'Export vouchers into Tally.', icon: 'file-export-outline', category: 'accounting', connected: false, available: false },
  { id: 'int_drive', name: 'Google Drive backup', description: 'Nightly backup of documents.', icon: 'cloud-upload-outline', category: 'storage', connected: false, available: false },
];

/** Payment method codes. The words live in `domain:paymentMethod.*`. */
export const PAYMENT_METHODS = ['cash', 'bank', 'upi', 'card', 'cheque', 'wallet', 'other'] as const;

export const PAYMENT_METHOD_ICONS: Record<string, string> = {
  cash: 'cash',
  bank: 'bank-outline',
  upi: 'cellphone-nfc',
  card: 'credit-card-outline',
  cheque: 'checkbook',
  wallet: 'wallet-outline',
  other: 'dots-horizontal',
};
