import {
  BusinessDocument,
  CancelReasonCode,
  Company,
  ComplianceInfo,
  ComplianceIssue,
  ComplianceSettings,
  DocumentKind,
  DocumentLine,
  EInvoiceDocType,
  EInvoiceSupplyType,
  Item,
  GstRegistrationType,
  Party,
  TaxComponent,
  TaxLine,
} from '../types';
import { toMajor } from '../lib/money';
import { linesWithCharges } from './lineCalc';
import { isValidGstin } from './gstin';
import { financialYearOf, parseDate } from '../lib/date';
import { base64UrlDecode, base64UrlEncode, sha256Hex } from '../lib/hash';
import { isValidStateCode, stateNameOf } from './stateCodes';
import { UNITS, WORLD_COUNTRIES } from '../data/masters';

/**
 * GST e-invoicing (FRD 16).
 *
 * Reporting an invoice to the Invoice Registration Portal is not a status flag:
 * the portal decides whether a document is reportable at all, rejects it against
 * a published list of validations, and returns an Invoice Reference Number that
 * is the SHA-256 digest of four fields of the document itself. Everything here
 * is the rule, not a stand-in for it — the only simulated part of the journey is
 * the transport, which lives in `irpAdapter.ts`.
 */

/** The four reason codes the portal accepts on cancellation. */
export const E_INVOICE_CANCEL_REASONS: Record<CancelReasonCode, string> = {
  '1': 'Duplicate',
  '2': 'Data entry mistake',
  '3': 'Order cancelled',
  '4': 'Other',
};

export const E_INVOICE_DOC_TYPES: Record<EInvoiceDocType, string> = {
  INV: 'Tax invoice',
  CRN: 'Credit note',
  DBN: 'Debit note',
};

export const E_INVOICE_SUPPLY_TYPES: Record<EInvoiceSupplyType, string> = {
  B2B: 'Business to business',
  SEZWP: 'SEZ with payment of tax',
  SEZWOP: 'SEZ without payment of tax',
  EXPWP: 'Export with payment of tax',
  EXPWOP: 'Export without payment of tax',
  DEXP: 'Deemed export',
};

/** Cancellation must reach the portal within 24 hours of the IRN being issued. */
export const E_INVOICE_CANCEL_WINDOW_HOURS = 24;

/** Turnover from which the portal requires 6-digit HSN codes: 5 crore, in paise. */
const HSN_SIX_DIGIT_TURNOVER_MINOR = 5_00_00_000 * 100;

/** Document kinds this app can report: invoices, credit notes (returns or value-only) and debit notes. */
export const E_INVOICE_KINDS: DocumentKind[] = ['invoice', 'salesReturn', 'creditNote', 'debitNote'];

/** The portal reconciles totals to the nearest rupee, so ±1 is tolerated. */
export const TOTAL_TOLERANCE_MINOR = 100;

/**
 * Document number: at most 16 characters, alphanumeric plus slash and hyphen,
 * and it may not begin with a zero, a slash or a hyphen.
 */
export const E_INVOICE_DOC_NUMBER_RE = /^[A-Za-z1-9][A-Za-z0-9/-]{0,15}$/;

/** Place-of-supply code used for exports, where no Indian state applies. */
export const EXPORT_STATE_CODE = '96';
/** The PIN an export's buyer goes under on an e-invoice (NIC): a foreign postal code isn't a six-digit PIN. */
export const EXPORT_BUYER_PIN = 999999;

/**
 * App unit codes mapped to NIC unit quantity codes. The units offered are GST's own codes, so each is
 * itself; the older ones on items saved before keep the code they had. Anything else is OTH.
 */
export const UQC_MAP: Record<string, string> = {
  ...Object.fromEntries(UNITS.map((u) => [u.code, u.code])),
  KG: 'KGS',
  LTR: 'LTR',
  HR: 'HRS',
};

export function uqcFor(unit: string): string {
  return UQC_MAP[unit?.toUpperCase()] ?? 'OTH';
}

export type EInvoiceContext = {
  document: BusinessDocument;
  company: Company;
  buyer: Party | undefined;
  settings: ComplianceSettings;
  /** Needed to mark each line as goods or a service. */
  items: Pick<Item, 'id' | 'type'>[];
  branchName?: string;
  /** IRNs already issued in this company, for the duplicate check. */
  existingIrns?: string[];
  /** Evaluated against this instant rather than the wall clock. */
  now: string;
};

export type EInvoiceApplicability = {
  applicable: boolean;
  /** A sentence the compliance card can show verbatim. */
  reason: string;
  docType: EInvoiceDocType | null;
  supplyType: EInvoiceSupplyType | null;
};

/* ------------------------------------------------------------------ */
/* Applicability                                                       */
/* ------------------------------------------------------------------ */

export function eInvoiceDocTypeFor(kind: DocumentKind): EInvoiceDocType | null {
  if (kind === 'invoice') return 'INV';
  if (kind === 'salesReturn' || kind === 'creditNote') return 'CRN';
  if (kind === 'debitNote') return 'DBN';
  return null;
}

/**
 * An export's ExpDtls, to NIC's schema: the buyer's country always (the portal refuses an export without
 * it); the shipping bill's number, date and port, and the foreign currency, when there are; a refund claimed
 * on the IGST paid when the export pays it (EXPWP). Fields with nothing to say are left out, not sent null.
 */
function exportDetails(doc: BusinessDocument, buyer: Party | undefined, supplyType: EInvoiceSupplyType): NonNullable<IrpInvoicePayload['ExpDtls']> {
  const bill = doc.shippingBill;
  const number = bill?.number?.replace(/["\\]/g, '').trim().slice(0, 20);
  const port = bill?.portCode?.trim().toUpperCase();
  const currency = doc.currency?.trim().toUpperCase();
  return {
    ...(number ? { ShipBNo: number } : {}),
    ...(bill?.date ? { ShipBDt: portalDate(bill.date) } : {}),
    ...(port && /^[0-9A-Z]{2,10}$/.test(port) ? { Port: port } : {}),
    RefClm: supplyType === 'EXPWP' ? 'Y' : 'N',
    ...(currency && currency !== 'INR' && /^[A-Z]{3,16}$/.test(currency) ? { ForCur: currency } : {}),
    ...(exportCountryCode(buyer) ? { CntCode: exportCountryCode(buyer) } : {}),
  };
}

/** The buyer's country as the portal's two-letter code (ISO), from a code or a country's name; undefined when unknown. */
export function exportCountryCode(buyer: Party | undefined): string | undefined {
  const raw = (buyer?.billingAddress?.country ?? '').trim();
  if (!raw) return undefined;
  if (/^[A-Za-z]{2}$/.test(raw)) return raw.toUpperCase();
  return WORLD_COUNTRIES.find((c) => c.name.toLowerCase() === raw.toLowerCase())?.code;
}

function isExport(doc: BusinessDocument, buyer: Party | undefined): boolean {
  if (doc.placeOfSupplyStateCode === EXPORT_STATE_CODE) return true;
  if (buyer?.gstRegistrationType === 'overseas') return true;
  const country = buyer?.billingAddress?.country;
  return !!country && country !== 'India' && country !== 'IN';
}

/** Whether any tax was actually charged, which separates "with" from "without payment". */
function chargesTax(doc: BusinessDocument): boolean {
  return doc.totals.totalTax.minor > 0;
}

export const GST_REGISTRATION_LABELS: Record<GstRegistrationType, string> = {
  regular: 'Regular',
  composition: 'Composition scheme',
  unregistered: 'Unregistered',
  sez: 'SEZ unit or developer',
  overseas: 'Overseas',
};

export function eInvoiceSupplyTypeFor(
  doc: BusinessDocument,
  buyer: Party | undefined,
): EInvoiceSupplyType | null {
  if (isExport(doc, buyer)) return chargesTax(doc) ? 'EXPWP' : 'EXPWOP';
  // An SEZ supply is zero-rated: without tax it went under LUT or bond.
  if (buyer?.gstRegistrationType === 'sez') return chargesTax(doc) ? 'SEZWP' : 'SEZWOP';
  if (buyer?.gstRegistrationType === 'unregistered') return null;
  if (buyer?.taxId) return 'B2B';
  return null; // a sale to a consumer is outside e-invoicing
}

/**
 * Whether this document must be reported at all. Returns the first failing
 * condition so the interface can explain itself rather than just going quiet.
 */
export function isEInvoiceApplicable(ctx: EInvoiceContext): EInvoiceApplicability {
  const { document: doc, company, buyer, settings } = ctx;
  const no = (reason: string): EInvoiceApplicability => ({
    applicable: false,
    reason,
    docType: null,
    supplyType: null,
  });

  if (!settings.eInvoiceEnabled) return no('E-invoicing is switched off in settings');

  const reg = company.taxRegistration;
  if (!reg || reg.regime !== 'GST') return no('E-invoicing applies to GST registrations only');
  if (!reg.registered) return no('The business is not registered for GST');
  if (reg.compositionScheme) return no('Composition dealers are outside e-invoicing');

  if (settings.annualTurnover.minor < settings.eInvoiceTurnoverThreshold.minor) {
    return no('Turnover is below the e-invoicing threshold');
  }

  const docType = eInvoiceDocTypeFor(doc.kind);
  if (!docType) return no('Only invoices and credit notes are reported');
  // A financial or commercial note without GST (RULES 6.24) is not a supply: it stays out of GSTR-1, so out of the IRP too.
  if (doc.noteGst === 'noGst') return no('A note without GST is not reported');
  // A stock-only return moves goods, not value: the credit note made from it is what is reported.
  if (doc.stockOnly) return no('A sales return records goods only; its credit note is e-invoiced');

  if (doc.status === 'draft' || doc.status === 'requested') {
    return no('The document has not been finalised yet');
  }
  // A cancelled document is no supply: the IRP must not be told of it.
  if (doc.status === 'cancelled' || doc.status === 'rejected') return no('The document is cancelled');

  const supplyType = eInvoiceSupplyTypeFor(doc, buyer);
  if (!supplyType) return no('A sale to an unregistered buyer is outside e-invoicing');

  return {
    applicable: true,
    reason: E_INVOICE_SUPPLY_TYPES[supplyType],
    docType,
    supplyType,
  };
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

function issue(
  code: string,
  field: string,
  message: string,
  severity: ComplianceIssue['severity'] = 'blocking',
): ComplianceIssue {
  return { code, field, message, severity };
}

function componentsOf(taxLines: TaxLine[]): TaxComponent[] {
  return taxLines.flatMap((l) => l.components);
}

function daysBetweenDates(fromIso: string, toIso: string): number {
  const from = parseDate(fromIso).getTime();
  const to = parseDate(toIso).getTime();
  return Math.floor((to - from) / 86400000);
}

/**
 * Every blocking and advisory finding, in document order. Never stops at the
 * first problem: a user fixing one field at a time against a real portal is the
 * slowest possible way to get an invoice reported.
 */
/**
 * An invoice issued before the business registered for GST: its lines carry a rate, but it charged no tax. Not an
 * export or SEZ supply without tax, nor reverse charge, nor a composition dealer's bill of supply, which charge none
 * on purpose. It isn't a GST invoice: it prints no GSTIN, can't be e-invoiced, and is only cancelled (a new invoice
 * then charges GST).
 */
export function issuedBeforeGst(
  doc: Pick<BusinessDocument, 'kind' | 'lines' | 'totals' | 'crossBorderTax' | 'reverseCharge'>,
  company?: { taxRegistration?: { compositionScheme?: boolean } } | null,
): boolean {
  if (doc.kind !== 'invoice' || company?.taxRegistration?.compositionScheme) return false;
  const rated = doc.lines.some((l) => !l.gst?.reimbursement && (l.gst?.supplyType ?? 'taxable') === 'taxable' && l.taxRate > 0);
  return rated && doc.totals.totalTax.minor === 0 && doc.crossBorderTax !== 'withoutTax' && !doc.reverseCharge;
}

export function validateEInvoice(ctx: EInvoiceContext): ComplianceIssue[] {
  const { document: doc, company, buyer, settings, items, now } = ctx;
  const out: ComplianceIssue[] = [];

  const supplyType = eInvoiceSupplyTypeFor(doc, buyer);
  const needsBuyerGstin = supplyType === 'B2B' || supplyType === 'SEZWP' || supplyType === 'SEZWOP';

  /* --- parties --- */
  const sellerGstin = company.taxRegistration?.identifier?.trim().toUpperCase();
  if (!sellerGstin || !isValidGstin(sellerGstin)) {
    out.push(issue('3028', 'company.taxRegistration.identifier', "Add a valid 15-character GSTIN for your business in Settings. It's missing or isn't valid."));
  }

  const buyerGstin = buyer?.taxId?.trim().toUpperCase();
  if (needsBuyerGstin && (!buyerGstin || !isValidGstin(buyerGstin))) {
    out.push(issue('3029', 'party.taxId', "Add a valid 15-character GSTIN for the customer. It's missing or isn't valid."));
  } else if (needsBuyerGstin && buyerGstin) {
    // The portal checks the GSTIN's state against the buyer's own state, not
    // the place of supply: goods billed to Mumbai and shipped to Pune are fine.
    const buyerState = buyer?.billingAddress?.stateCode;
    if (buyerState && buyerGstin.slice(0, 2) !== buyerState) {
      out.push(
        issue('2265', 'party.billingAddress.stateCode', `The customer's GSTIN is registered in ${stateNameOf(buyerGstin.slice(0, 2))}, but their address is in ${stateNameOf(buyerState)}. Correct the address state or the GSTIN.`),
      );
    }
  }

  /* --- addresses: the portal refuses a blank line 1, a blank location or a PIN that is not six digits --- */
  const checkAddress = (who: string, field: string, a?: { line1?: string; city?: string; postalCode?: string }) => {
    if (!a?.line1?.trim()) out.push(issue('5002', `${field}.line1`, `Add the ${who}'s street address`));
    if (!a?.city?.trim()) out.push(issue('5002', `${field}.city`, `Add the ${who}'s city`));
    if (!/^[1-9]\d{5}$/.test(a?.postalCode?.trim() ?? '')) {
      out.push(issue('5002', `${field}.postalCode`, `Enter a six-digit PIN code for the ${who}'s address`));
    }
  };
  checkAddress('seller', 'company.address', company.address);
  if (needsBuyerGstin) checkAddress('buyer', 'party.billingAddress', buyer?.billingAddress);
  // An export goes with the buyer's country (ExpDtls.CntCode): the portal refuses one without it.
  if ((supplyType === 'EXPWP' || supplyType === 'EXPWOP') && !exportCountryCode(buyer)) {
    out.push(issue('EXPORT_COUNTRY', 'party.billingAddress.country', "Add the customer's country: an export e-invoice needs it"));
  }

  /* --- place of supply --- */
  const pos = doc.placeOfSupplyStateCode;
  if (!pos) {
    out.push(issue('2227', 'placeOfSupplyStateCode', 'Choose the place of supply (the state the goods or services go to)'));
  } else if (!isValidStateCode(pos)) {
    out.push(issue('2228', 'placeOfSupplyStateCode', 'Choose the place of supply from the list of states'));
  }

  /* --- lines --- */
  if (doc.lines.length === 0) {
    out.push(issue('2236', 'lines', 'Add at least one item to this document'));
  }

  // Issued before the business registered for GST: its lines carry a rate, but it charged no tax. The portal
  // would refuse every line (tax not matching rate × value), and it isn't a GST invoice to report: a new one is.
  // Not an export or SEZ supply without tax, nor reverse charge, which charge none on purpose.
  if (issuedBeforeGst({ ...doc, kind: 'invoice' })) {
    out.push(
      issue(
        'GST_NOT_CHARGED',
        'totals.totalTax',
        'This invoice was issued before the business registered for GST, so it charged no GST and can\'t be e-invoiced. Cancel it and raise a new invoice: it charges GST and can be e-invoiced.',
      ),
    );
  }

  doc.lines.forEach((line, i) => {
    // A pure-agent reimbursement is not sent as an item (see buildIrpPayload), so it needs no HSN or unit.
    if (line.gst?.reimbursement) return;
    if (!line.hsnCode) {
      out.push(issue('2176', `lines[${i}].hsnCode`, `Add an HSN (goods) or SAC (services) code for "${line.name}"`));
    } else if (!/^\d{4}(\d{2})?(\d{2})?$/.test(line.hsnCode)) {
      out.push(
        issue('2176', `lines[${i}].hsnCode`, `The HSN/SAC code for "${line.name}" must be 4, 6 or 8 digits`),
      );
    } else if (line.hsnCode.length < 6 && settings.annualTurnover.minor >= HSN_SIX_DIGIT_TURNOVER_MINOR) {
      out.push(
        issue('2311', `lines[${i}].hsnCode`, `"${line.name}" needs a 6-digit HSN code. It is required for businesses with a yearly turnover of 5 crore or more.`),
      );
    }
    if (!(line.quantity > 0)) {
      out.push(issue('2237', `lines[${i}].quantity`, `Enter a quantity for "${line.name}"`));
    }
    if (line.unitPrice.minor < 0) {
      out.push(issue('2237', `lines[${i}].unitPrice`, `The price of "${line.name}" can't be negative`));
    }
    if (!UQC_MAP[line.unit?.toUpperCase()]) {
      out.push(
        issue(
          'W001',
          `lines[${i}].unit`,
          `The GST portal doesn't recognise the unit "${line.unit}", so it will be sent as "Others"`,
          'warning',
        ),
      );
    }
  });

  /* --- tax consistency --- */
  const homeState = company.taxRegistration?.placeOfSupplyStateCode;
  if (homeState && pos && pos !== EXPORT_STATE_CODE) {
    const components = componentsOf(doc.totals.taxLines);
    const hasIgst = components.some((c) => c.type === 'IGST' && c.amount.minor > 0);
    const hasIntra = components.some(
      (c) => (c.type === 'CGST' || c.type === 'SGST') && c.amount.minor > 0,
    );
    if (homeState === pos && hasIgst) {
      out.push(issue('2172', 'totals.taxLines', 'This sale is within your state, so charge CGST and SGST instead of IGST'));
    }
    if (homeState !== pos && hasIntra) {
      out.push(issue('2173', 'totals.taxLines', 'This sale is to another state, so charge IGST instead of CGST and SGST'));
    }
  }

  /* --- totals --- */
  const recomputed = recomputeTotal(doc);
  if (Math.abs(recomputed - doc.totals.grandTotal.minor) > TOTAL_TOLERANCE_MINOR) {
    out.push(
      issue('2182', 'totals.grandTotal', "The total doesn't match the sum of the lines. Save the document again, then retry."),
    );
  }

  /* --- document identity and dates --- */
  const number = doc.number ?? '';
  if (number.length > 16 || !E_INVOICE_DOC_NUMBER_RE.test(number)) {
    out.push(
      issue(
        '2233',
        'number',
        "The invoice number can have at most 16 characters (letters, digits, / and -) and can't start with 0, / or -",
      ),
    );
  }

  const nowDate = now.slice(0, 10);
  if (doc.date > nowDate) {
    out.push(issue('2234', 'date', "The invoice date can't be in the future"));
  } else if (daysBetweenDates(doc.date, nowDate) > settings.reportingWindowDays) {
    out.push(
      issue(
        '2235',
        'date',
        `This invoice is too old to register: the GST portal accepts only invoices from the last ${settings.reportingWindowDays} days`,
      ),
    );
  }

  /* --- duplicates --- */
  if (sellerGstin && isValidGstin(sellerGstin)) {
    const docType = eInvoiceDocTypeFor(doc.kind);
    if (docType) {
      const candidate = computeIrn(sellerGstin, docType, number, fiscalYearCode(doc.date));
      if ((ctx.existingIrns ?? []).includes(candidate)) {
        out.push(
          issue('2150', 'number', 'This invoice number was already registered on the GST e-invoice portal this financial year. Use a new number.'),
        );
      }
    }
  }

  /* --- advisory --- */
  if (buyer && !buyer.email && !buyer.phone) {
    out.push(
      issue('W002', 'party.email', "The customer has no email or phone, so the portal can't notify them", 'warning'),
    );
  }

  void items;
  return out;
}

/** Recompute the grand total straight from the stored totals, in minor units. */
function recomputeTotal(doc: BusinessDocument): number {
  const t = doc.totals;
  return (
    t.taxableAmount.minor +
    t.totalTax.minor -
    t.documentDiscount.minor +
    t.charges.minor +
    (t.reimbursements?.minor ?? 0) +
    (t.tcs?.minor ?? 0) +
    t.roundOff.minor
  );
}

export function blockingIssues(issues: ComplianceIssue[]): ComplianceIssue[] {
  return issues.filter((i) => i.severity === 'blocking');
}

/* ------------------------------------------------------------------ */
/* IRN                                                                 */
/* ------------------------------------------------------------------ */

/** The financial year an IRN is scoped to, as the portal spells it: `2026-27`. */
export function fiscalYearCode(iso: string, startMonth = 4): string {
  const fy = financialYearOf(iso, startMonth);
  const startYear = Number(fy.start.slice(0, 4));
  return `${startYear}-${String(startYear + 1).slice(2)}`;
}

/**
 * The Invoice Reference Number.
 *
 * Defined by the portal as the SHA-256 digest of the supplier GSTIN, the
 * document type, the document number and the financial year, concatenated. Any
 * party holding those four public fields can recompute it and check it against
 * the number printed on the invoice, which is the whole point of the scheme.
 */
export function computeIrn(
  supplierGstin: string,
  docType: EInvoiceDocType,
  docNumber: string,
  fiscalYear: string,
): string {
  return sha256Hex(`${supplierGstin}${docType}${docNumber}${fiscalYear}`);
}

export function irnForDocument(ctx: EInvoiceContext): string | null {
  const gstin = ctx.company.taxRegistration?.identifier?.trim().toUpperCase();
  const docType = eInvoiceDocTypeFor(ctx.document.kind);
  if (!gstin || !docType) return null;
  return computeIrn(gstin, docType, ctx.document.number, fiscalYearCode(ctx.document.date));
}

/** How many items the IRP payload lists: the supplies, and an item for each line's taxed charges (RULES 1.10). */
export function irpItemCount(doc: BusinessDocument): number {
  return linesWithCharges(doc).filter((l) => !l.gst?.reimbursement).reduce((n, l) => n + (l.chargeShare?.minor ? 2 : 1), 0);
}

/** HSN of the highest-value line, which is what the portal asks for. */
export function mainHsnCodeOf(doc: BusinessDocument): string | undefined {
  let best: { hsn?: string; value: number } = { value: -1 };
  doc.lines.forEach((line) => {
    if (line.gst?.reimbursement) return;
    const value = Math.round(line.quantity * line.unitPrice.minor);
    if (value > best.value) best = { hsn: line.hsnCode, value };
  });
  return best.hsn;
}

/* ------------------------------------------------------------------ */
/* NIC schema 1.1 payload                                              */
/* ------------------------------------------------------------------ */

export type IrpItem = {
  SlNo: string;
  PrdDesc: string;
  IsServc: 'Y' | 'N';
  HsnCd: string;
  Qty: number;
  Unit: string;
  UnitPrice: number;
  TotAmt: number;
  Discount: number;
  AssAmt: number;
  GstRt: number;
  IgstAmt: number;
  CgstAmt: number;
  SgstAmt: number;
  CesRt: number;
  CesAmt: number;
  TotItemVal: number;
};

export type IrpInvoicePayload = {
  Version: '1.1';
  TranDtls: { TaxSch: 'GST'; SupTyp: EInvoiceSupplyType; RegRev: 'Y' | 'N'; IgstOnIntra: 'Y' | 'N' };
  DocDtls: { Typ: EInvoiceDocType; No: string; Dt: string };
  SellerDtls: {
    Gstin: string;
    LglNm: string;
    Addr1: string;
    Addr2?: string;
    Loc: string;
    Pin: number;
    Stcd: string;
    Ph?: string;
    Em?: string;
  };
  BuyerDtls: {
    Gstin: string;
    LglNm: string;
    Pos: string;
    Addr1: string;
    Addr2?: string;
    Loc: string;
    Pin: number;
    Stcd: string;
    Ph?: string;
    Em?: string;
  };
  ItemList: IrpItem[];
  /**
   * An export's details (NIC schema 1.1). The portal wants the buyer's country on every export; the rest is
   * sent when known and left out otherwise (a null fails the field's type). ShipBNo 1-20 characters without
   * `"` or `\`, ShipBDt dd/mm/yyyy, Port 2-10 letters or digits, RefClm Y/N, ForCur 3-16 letters, CntCode
   * two capital letters (ISO), ExpDuty 0 or more.
   */
  ExpDtls?: { ShipBNo?: string; ShipBDt?: string; Port?: string; RefClm?: 'Y' | 'N'; ForCur?: string; CntCode?: string; ExpDuty?: number };
  ValDtls: {
    AssVal: number;
    CgstVal: number;
    SgstVal: number;
    IgstVal: number;
    CesVal: number;
    Discount: number;
    OthChrg: number;
    RndOffAmt: number;
    TotInvVal: number;
    /** The total in the invoice's own currency, when it isn't rupees. */
    TotInvValFc?: number;
  };
};

/** Portal dates are `dd/MM/yyyy`, unlike the ISO dates used everywhere else. */
export function portalDate(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}

/** Portal timestamps are `yyyy-MM-dd HH:mm:ss`. */
export function portalDateTime(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
}

function componentTotal(doc: BusinessDocument, type: TaxComponent['type']): number {
  return componentsOf(doc.totals.taxLines)
    .filter((c) => c.type === type)
    .reduce((acc, c) => acc + c.amount.minor, 0);
}

/**
 * The document as the portal expects it (schema 1.1).
 *
 * Money crosses this boundary in major units rounded to two decimals, which is
 * the one place in the codebase where that is correct — the portal's schema is
 * defined in rupees, not paise.
 */
export function buildIrpPayload(ctx: EInvoiceContext): IrpInvoicePayload {
  const { document: doc, company, buyer, items } = ctx;
  const supplyType = eInvoiceSupplyTypeFor(doc, buyer) ?? 'B2B';
  const docType = eInvoiceDocTypeFor(doc.kind) ?? 'INV';
  const currency = doc.totals.grandTotal.currency;
  const itemType = new Map(items.map((i) => [i.id, i.type]));
  const reverseCharge = !!doc.reverseCharge || doc.lines.some((l) => l.gst?.reverseCharge);

  // Pure-agent reimbursements are not a supply (Rule 33): they stay out of the item list and
  // travel in OthChrg, so AssVal + tax + OthChrg still adds up to TotInvVal.
  const reimbursements = toMajor(doc.totals.reimbursements ?? { minor: 0, currency });
  // Charges taxed with the lines (RULES 1.10) travel as an item of their own after the line they ride
  // on, at its HSN and rate: the portal checks AssAmt = TotAmt - Discount on each item, so they can't be
  // folded into the line's own amounts.
  const rows: { line: DocumentLine; charge: boolean }[] = linesWithCharges(doc)
    .filter((l) => !l.gst?.reimbursement)
    .flatMap((line) => [{ line, charge: false }, ...(line.chargeShare?.minor ? [{ line, charge: true }] : [])]);
  const itemList: IrpItem[] = rows.map(({ line, charge }, i) => {
    const gross = charge ? toMajor(line.chargeShare!) : line.quantity * toMajor(line.unitPrice);
    const discount = charge
      ? 0
      : line.discountMode === 'percent'
        ? (gross * Math.min(line.discountValue, 100)) / 100
        : line.discountValue;
    const assessable = charge ? gross : Math.max(0, gross - discount);
    // Tax is computed per rate, not per line, so split each rate's tax across
    // the lines charged at it in proportion to their assessable value.
    const cessRate = line.gst?.cessRate ?? 0;
    const reverse = !!doc.reverseCharge || !!line.gst?.reverseCharge;
    const taxLine = doc.totals.taxLines.find(
      (t) =>
        t.categoryId === line.taxCategoryId &&
        t.rate === line.taxRate &&
        !!t.reverseCharge === reverse &&
        (t.components.find((c) => c.type === 'CESS')?.rate ?? 0) === cessRate,
    );
    const share =
      taxLine && taxLine.taxableAmount.minor > 0 ? assessable / toMajor(taxLine.taxableAmount) : 0;

    const amountOf = (type: TaxComponent['type']) => {
      if (!taxLine) return 0;
      const minor = taxLine.components
        .filter((c) => c.type === type)
        .reduce((acc, c) => acc + c.amount.minor, 0);
      return round2(toMajor({ minor, currency }) * share);
    };

    const igst = amountOf('IGST');
    const cgst = amountOf('CGST');
    const sgst = amountOf('SGST');
    const cess = amountOf('CESS');

    return {
      SlNo: String(i + 1),
      PrdDesc: charge ? `Freight and other charges on ${line.name}`.slice(0, 300) : line.name,
      // A SAC code (chapter 99) is a service whether or not the line came from an item.
      IsServc: itemType.get(line.itemId ?? '') === 'service' || !!line.hsnCode?.startsWith('99') ? 'Y' : 'N',
      HsnCd: line.hsnCode ?? '',
      Qty: charge ? 1 : line.quantity,
      Unit: charge ? 'OTH' : uqcFor(line.unit),
      UnitPrice: round2(charge ? gross : toMajor(line.unitPrice)),
      TotAmt: round2(gross),
      Discount: round2(discount),
      AssAmt: round2(assessable),
      GstRt: line.taxRate,
      IgstAmt: igst,
      CgstAmt: cgst,
      SgstAmt: sgst,
      CesRt: cessRate,
      CesAmt: cess,
      TotItemVal: round2(assessable + igst + cgst + sgst + cess),
    };
  });

  const sellerAddr = company.address;
  const buyerAddr = buyer?.shippingAddress ?? buyer?.billingAddress;
  // The portal's PIN is a six-digit number: a foreign postal code (00000, SW1A 1AA) can't go as one. An export's
  // buyer goes as NIC asks, PIN 999999 in state 96; the customer's own postal code stays on their record as typed.
  const exportBuyer = isExport(doc, buyer);

  const payload: IrpInvoicePayload = {
    Version: '1.1',
    TranDtls: { TaxSch: 'GST', SupTyp: supplyType, RegRev: reverseCharge ? 'Y' : 'N', IgstOnIntra: 'N' },
    DocDtls: { Typ: docType, No: doc.number, Dt: portalDate(doc.date) },
    SellerDtls: {
      Gstin: company.taxRegistration?.identifier ?? '',
      LglNm: company.legalName ?? company.name,
      Addr1: sellerAddr.line1,
      Addr2: sellerAddr.line2,
      Loc: sellerAddr.city,
      Pin: Number(sellerAddr.postalCode) || 0,
      Stcd: sellerAddr.stateCode ?? '',
      Ph: portalPhone(company.phone),
      Em: company.email,
    },
    BuyerDtls: {
      // An export's buyer goes as URP (NIC); so does one with no GSTIN, an empty one included.
      Gstin: exportBuyer ? 'URP' : buyer?.taxId?.trim() || 'URP',
      LglNm: buyer?.name ?? 'Unregistered person',
      // An export's place of supply is "other country", 96 (NIC).
      Pos: exportBuyer ? EXPORT_STATE_CODE : (doc.placeOfSupplyStateCode ?? ''),
      Addr1: buyerAddr?.line1 ?? '',
      Addr2: buyerAddr?.line2,
      Loc: buyerAddr?.city ?? '',
      Pin: exportBuyer ? EXPORT_BUYER_PIN : Number(buyerAddr?.postalCode) || 0,
      Stcd: exportBuyer ? EXPORT_STATE_CODE : (buyerAddr?.stateCode ?? ''),
      Ph: portalPhone(buyer?.phone),
      Em: buyer?.email,
    },
    ItemList: itemList,
    ...(exportBuyer ? { ExpDtls: exportDetails(doc, buyer, supplyType) } : {}),
    ValDtls: {
      AssVal: round2(toMajor(doc.totals.taxableAmount)),
      CgstVal: round2(toMajor({ minor: componentTotal(doc, 'CGST'), currency })),
      SgstVal: round2(toMajor({ minor: componentTotal(doc, 'SGST'), currency })),
      IgstVal: round2(toMajor({ minor: componentTotal(doc, 'IGST'), currency })),
      CesVal: round2(toMajor({ minor: componentTotal(doc, 'CESS'), currency })),
      // The portal only accepts OthChrg >= 0, so a negative charge travels as discount.
      Discount: round2(
        toMajor(doc.totals.documentDiscount) + Math.max(0, -toMajor(doc.totals.charges)),
      ),
      // TCS collected (s.206C) is in the invoice value but neither assessable nor GST: it travels as another charge.
      OthChrg: round2(Math.max(0, toMajor(doc.totals.charges)) + reimbursements + (doc.totals.tcs ? toMajor(doc.totals.tcs) : 0)),
      RndOffAmt: round2(toMajor(doc.totals.roundOff)),
      // The portal checks the total against the item values, which carry reverse-charge tax too
      // (unconfirmed in the sandbox; see providers/gsp/README.md).
      TotInvVal: round2(toMajor(doc.totals.grandTotal) + (reverseCharge ? toMajor(doc.totals.reverseChargeTax ?? { minor: 0, currency }) : 0)),
    },
  };
  // The portal takes every amount in rupees; an invoice in another currency goes at its own exchange rate,
  // with its total in that currency as TotInvValFc.
  const fx = currency === 'INR' || !(doc.exchangeRate > 0) ? 1 : doc.exchangeRate;
  return fx === 1 ? payload : inRupees(payload, fx);
}

/**
 * A payload worked in another currency, restated in rupees at `fx` (rupees for one unit of it). Each item is
 * worked again from its rupee rate, so it adds up as the portal checks it (TotAmt = UnitPrice × Qty,
 * AssAmt = TotAmt − Discount, TotItemVal = AssAmt + tax); the invoice's values are its items' sums, and the
 * rupee total is the invoice's total at the rate, what rounding leaves over going to the round-off.
 */
function inRupees(p: IrpInvoicePayload, fx: number): IrpInvoicePayload {
  const r = (n: number) => round2(n * fx);
  const ItemList = p.ItemList.map((it) => {
    const UnitPrice = r(it.UnitPrice);
    const TotAmt = round2(UnitPrice * it.Qty);
    const Discount = r(it.Discount);
    const AssAmt = round2(TotAmt - Discount);
    const IgstAmt = r(it.IgstAmt);
    const CgstAmt = r(it.CgstAmt);
    const SgstAmt = r(it.SgstAmt);
    const CesAmt = r(it.CesAmt);
    return { ...it, UnitPrice, TotAmt, Discount, AssAmt, IgstAmt, CgstAmt, SgstAmt, CesAmt, TotItemVal: round2(AssAmt + IgstAmt + CgstAmt + SgstAmt + CesAmt) };
  });
  const sum = (of: (it: IrpItem) => number) => round2(ItemList.reduce((a, it) => a + of(it), 0));
  const AssVal = sum((it) => it.AssAmt);
  const IgstVal = sum((it) => it.IgstAmt);
  const CgstVal = sum((it) => it.CgstAmt);
  const SgstVal = sum((it) => it.SgstAmt);
  const CesVal = sum((it) => it.CesAmt);
  const Discount = r(p.ValDtls.Discount);
  const OthChrg = r(p.ValDtls.OthChrg);
  const TotInvVal = r(p.ValDtls.TotInvVal);
  // TotInvVal = AssVal + tax + OthChrg − Discount + RndOffAmt, as the portal adds it up.
  const RndOffAmt = round2(TotInvVal - (AssVal + IgstVal + CgstVal + SgstVal + CesVal + OthChrg - Discount));
  return {
    ...p,
    ItemList,
    ValDtls: { ...p.ValDtls, AssVal, IgstVal, CgstVal, SgstVal, CesVal, Discount, OthChrg, RndOffAmt, TotInvVal, TotInvValFc: p.ValDtls.TotInvVal },
  };
}

/**
 * A phone as the IRP takes it: 6 to 12 digits, nothing else (`^([0-9]{6,12})$`, error 5002 otherwise).
 * `+91 98765 43210` goes as 9876543210; one that still doesn't fit is left out, as the field is optional.
 */
export function portalPhone(phone: string | null | undefined): string | undefined {
  let digits = (phone ?? '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  return digits.length >= 6 && digits.length <= 12 ? digits : undefined;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/* ------------------------------------------------------------------ */
/* Signed QR                                                           */
/* ------------------------------------------------------------------ */

/** The ten claims the portal puts inside the signed QR. */
export type SignedQrClaims = {
  SellerGstin: string;
  BuyerGstin?: string;
  DocNo: string;
  DocTyp: EInvoiceDocType;
  DocDt: string;
  TotInvVal: number;
  ItemCnt: number;
  MainHsnCode?: string;
  Irn: string;
  IrnDt: string;
};

/**
 * Stands in for the portal's RSA-2048 signature.
 *
 * A real signature is produced with the portal's private key, which by
 * definition cannot exist here. Deriving it from the signing input keeps the
 * payload deterministic and the right shape, and keeps the QR to a size that
 * still prints legibly.
 */
const SIMULATED_IRP_KEY_ID = 'NIC-IRP-SIM-01';

export function buildSignedQrPayload(claims: SignedQrClaims): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const issuedAt = Math.floor(parseDate(claims.IrnDt.slice(0, 10)).getTime() / 1000);
  const body = base64UrlEncode(
    JSON.stringify({
      data: JSON.stringify(claims),
      iss: 'NIC',
      sub: claims.SellerGstin,
      aud: 'NIC-IRP',
      iat: issuedAt,
      exp: issuedAt + 365 * 24 * 3600,
    }),
  );
  const signature = base64UrlEncode(sha256Hex(`${header}.${body}.${SIMULATED_IRP_KEY_ID}`));
  return `${header}.${body}.${signature}`;
}

/** Read the claims back out of a signed QR payload. */
export function parseSignedQrPayload(jws: string): SignedQrClaims | null {
  try {
    const parts = jws.split('.');
    if (parts.length !== 3) return null;
    const body = JSON.parse(base64UrlDecode(parts[1]));
    return JSON.parse(body.data) as SignedQrClaims;
  } catch {
    return null;
  }
}

export function claimsFor(
  ctx: EInvoiceContext,
  irn: string,
  irnDate: string,
): SignedQrClaims {
  const { document: doc, company, buyer } = ctx;
  const claims: SignedQrClaims = {
    SellerGstin: company.taxRegistration?.identifier ?? '',
    DocNo: doc.number,
    DocTyp: eInvoiceDocTypeFor(doc.kind) ?? 'INV',
    DocDt: portalDate(doc.date),
    // In rupees, as the e-invoice itself (an invoice in another currency at its exchange rate).
    TotInvVal: round2(toMajor(doc.totals.grandTotal) * (doc.totals.grandTotal.currency === 'INR' || !(doc.exchangeRate > 0) ? 1 : doc.exchangeRate)),
    ItemCnt: irpItemCount(doc),
    MainHsnCode: mainHsnCodeOf(doc),
    Irn: irn,
    IrnDt: portalDateTime(irnDate),
  };
  if (buyer?.taxId) claims.BuyerGstin = buyer.taxId;
  return claims;
}

/* ------------------------------------------------------------------ */
/* Cancellation                                                        */
/* ------------------------------------------------------------------ */

/** When the 24-hour cancellation window closes. */
export function cancelDeadline(irnGeneratedAt: string): string {
  return new Date(
    new Date(irnGeneratedAt).getTime() + E_INVOICE_CANCEL_WINDOW_HOURS * 3600 * 1000,
  ).toISOString();
}

export function canCancelEInvoice(
  compliance: ComplianceInfo | undefined,
  now: string,
): { allowed: boolean; reason?: string; deadline?: string } {
  if (!compliance?.irn) return { allowed: false, reason: 'No IRN has been generated' };
  if (compliance.eInvoiceStatus === 'cancelled') {
    return { allowed: false, reason: 'This IRN has already been cancelled' };
  }
  if (compliance.eInvoiceStatus !== 'generated') {
    return { allowed: false, reason: 'There is no live IRN to cancel' };
  }

  const from = compliance.irnGeneratedAt;
  if (!from) return { allowed: false, reason: 'The generation time is unknown' };

  const deadline = cancelDeadline(from);
  if (new Date(now).getTime() >= new Date(deadline).getTime()) {
    return {
      allowed: false,
      reason: 'The 24-hour cancellation window has closed; issue a credit note instead',
      deadline,
    };
  }
  return { allowed: true, deadline };
}

/** The IRP refuses a cancellation without a remark (CnlRem), whatever the reason, so it is always asked for. */
export function requiresCancelRemark(_code: CancelReasonCode): boolean {
  return true;
}
