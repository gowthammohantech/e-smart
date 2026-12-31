import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, View } from 'react-native';
import { Stack, useFocusEffect, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Icon } from '@esmart/ui/components/Icon';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { FieldGrid, FieldRow, FormContainer, SplitPane } from '@esmart/ui/components/Layout';
import { Text } from '@esmart/ui/components/Text';
import { Button } from '@esmart/ui/components/Button';
import { Card } from '@esmart/ui/components/Card';
import { Badge } from '@esmart/ui/components/Badge';
import { Stepper } from '@esmart/ui/components/Stepper';
import { EmptyState } from '@esmart/ui/components/EmptyState';
import { TotalsPanel } from '@esmart/ui/components/TotalsPanel';
import { ConfirmDialog } from '@esmart/ui/components/ConfirmDialog';
import { Sheet } from '@esmart/ui/components/Sheet';
import { Menu, MenuItem, useMenuAnchor } from '@esmart/ui/components/Menu';
import { useToast, useToastClearance } from '@esmart/ui/components/Toast';
import { AmountField, PickerField, QuantityStepper, Segmented, SwitchField, TextField } from '@esmart/ui/components/Field';
import { InfoTip } from '@esmart/ui/components/InfoTip';
import { useDecimalText } from '../../components/useDecimalText';
import { DateField } from '@esmart/ui/components/pickers/DateField';
import { SelectSheet } from '@esmart/ui/components/pickers/SelectSheet';
import { Avatar } from '@esmart/ui/components/Avatar';

import { CHARGES_KINDS, ChargesKind, ShipTo, DocStatus, DocumentKind, DocumentLine, NoteReason, Party, RETURN_REASONS, ReturnReason, ShippingBill, TaxCategory } from '@esmart/core/types';
import { NOTE_KINDS, PURCHASE_KINDS, SUPPLIER_DATED_KINDS, UNPOSTED_KINDS, isAwaitingApproval, isFinalized } from '@esmart/core/domain/documentStates';
import { TDS_SECTIONS, tdsSection } from '@esmart/core/data/tdsSections';
import { TCS_SECTIONS, partyTcsSection, tcsAskedOn, tcsRateFor, tcsSection } from '@esmart/core/data/tcsSections';
import { documentKindLabel } from '@esmart/core/labels';
import { isBranchNumberingKind } from '@esmart/core/domain/branchNumbering';
import { resolveRate } from '@esmart/core/domain/fx';
import { CREDIT_HOLD_KINDS, onCreditHold } from '@esmart/core/domain/receivables';
import { buildTaxContext, defaultCrossBorderTax, lutActive, taxAvailableOn, taxCategoriesOn, type CrossBorderTax } from '@esmart/core/domain/taxEngine';
import { OTHER_COUNTRY_CODE } from '@esmart/core/domain/stateCodes';
import { CURRENCIES } from '@esmart/core/lib/currencies';
import { formatMoney, formatPercent, formatQty, toAmountInput } from '@esmart/core/lib/format';
import { addDaysISO, daysBetween, financialYearOf, formatDate, parseDate, today } from '@esmart/core/lib/date';
import { GSTR1_KINDS } from '@esmart/core/domain/gstr1';
import { uid } from '@esmart/core/lib/id';
import { factorOf, fromMajor, money, subtract, toMajor, zero, type Money } from '@esmart/core/lib/money';
import { INDIAN_STATES, unitDecimals, unitShortName } from '@esmart/core/data/masters';
import { OUTBOUND_KINDS, isLowStock, shortfallsAgainst } from '@esmart/core/domain/stockLedger';
import { CHARGES_TAXED_FROM, calculateLine } from '@esmart/core/domain/lineCalc';
import { applyHighestRate, followsHighestRate, highestCategoryOf } from '@esmart/core/domain/highestRate';
import { hasErrors, hsnMandatory, validGstin, validHsn, validPostalCode } from '@esmart/core/lib/validators';

import { useAppStore } from '../../store/appStore';
import {
  useActiveCompany,
  useBaseCurrency,
  useBranches,
  useDocuments,
  useExchangeRates,
  useHasModule,
  useItems,
  useParties,
  useDefaultBranchId,
  useDocument,
  useTaxCategories,
  usePlan,
  useVehicles,
  useWarehouses,
} from '../../store/selectors';
import { defaultWarehouse, warehouseRole, warehousesFor } from '@esmart/core/domain/warehouses';
import { hasVehicles, saleTdsOnPlan, tcsOnPlan } from '@esmart/core/domain/plan';
import { PartyPickerBox } from '../contacts/PartyPickerBox';
import { partyLine } from '../contacts/partyLine';
import { useCostCentres } from '../../store/books';
import { addChargeName, useChargeNames } from '../../remote/chargeNames';
import { describeError } from '../../remote/errors';
import { BillAttachmentField } from './BillAttachmentField';
import {
  DraftState,
  atRate,
  blankLine,
  emptyDraft,
  inCurrency,
  inclusiveState,
  lineFromItem,
  newLineInclusive,
  reprice,
  useDocumentDraft,
} from './useDocumentDraft';
import { LineEditorSheet } from './LineEditorSheet';
import { useNumberingOptions } from './useNumberingOptions';
import { LineGrid } from './LineGrid';
import { ReturnLineRow } from './ReturnLineRow';
import { SHOW_SCROLLBAR, useIsDesktop } from '@esmart/ui/theme/breakpoints';
import { NO_OUTLINE, focusForKeyboard, keyboardFocused, type WebPressState } from '@esmart/ui/theme/interaction';
import { useQueryParams } from '../../navigation/queryParams';
import { useCanWrite } from '../../remote/connectivity';
import { useSaveOnline } from '../../remote/save';
import { useDocumentRecord, useItemRecord, useItemSearch, useOpenDocuments, usePartyRecord, usePartySearch, useStockAvailable, useStockMovedBy, useTdsPreview } from '../../remote/queries';
import { LoadingView } from '../../components/LoadingView';
import { useDebounced } from '../../components/useDebounced';
import { useSaveShortcut } from '../../components/useSaveShortcut';
import { useDirty } from '../../components/useDirty';
import { useLeaveGuard } from '../../components/useLeaveGuard';
import { FROM_DOCUMENT, takeHandBack } from '../../navigation/handBack';
import { tdsForDocument } from '../../store/tds';
import { useItcBreakup } from './itcBreakup';
import { lineRateLabel } from './lineRate';
import { useCessRows } from './cessRows';
import { expectedSaleTds } from '@esmart/core/domain/tds';
import { panOfGstin } from '@esmart/core/domain/gstin';
import { CostCentreField } from '../books/CostCentreField';
import { BillableExpenses } from './BillableExpenses';
import { FoldRow } from './FoldRow';
import { CustomFieldsSection, customFieldErrors, useCustomFields } from '../customFields/CustomFieldsSection';
import { VehicleField } from '../vehicles/VehicleField';
import { taxChoice, taxProblem } from '../settings/taxChoice';
import { useAddParty } from '../contacts/AddPartyButton';

/** What finalising moves a draft of this kind to. */

export function finaliseTarget(kind: DocumentKind): DocStatus {
  return kind === 'quote' || kind === 'proforma'
    ? 'sent'
    : kind === 'salesOrder' || kind === 'purchaseOrder'
      ? 'confirmed'
      : kind === 'delivery'
        ? 'delivered'
        : kind === 'goodsReceipt'
          ? 'received'
          : kind === 'salesReturn' || kind === 'purchaseReturn'
            ? 'approved'
            : 'issued';
}

/** The Finalise button, saying what it does for this kind: Issue invoice, Mark as sent, Confirm order… */
export function finaliseActionLabel(tr: (key: never) => unknown, kind: DocumentKind): string {
  return String(tr(`sales:editor.finaliseAction.${kind}` as never));
}

/** Editor step keys, in order. Names live in `common:editorStep.*`. */
const STEPS = ['party', 'items', 'extras', 'review'] as const;

/** The documents GST is charged on, where reverse charge can apply. */
const TAX_KINDS: DocumentKind[] = ['invoice', 'salesReturn', 'purchaseBill', 'purchaseReturn', ...NOTE_KINDS];
/** Sales documents of goods that may go to a consignee other than the buyer. */
const SHIP_TO_KINDS: DocumentKind[] = ['invoice', 'proforma', 'quote', 'salesOrder', 'delivery'];
const NOTE_REASONS: NoteReason[] = ['discount', 'priceChange', 'taxCorrection', 'deficiency', 'other'];
/** The documents goods travel with, where a vehicle is worth recording. */
const VEHICLE_KINDS: DocumentKind[] = ['invoice', 'salesOrder', 'delivery', 'salesReturn', 'purchaseOrder', 'goodsReceipt', 'purchaseBill', 'purchaseReturn'];

type EditorProps = {
  kind: DocumentKind;
  documentId?: string;
  initialDraft?: DraftState;
  /** Party and/or one item line to start from (Siri / Shortcuts, "Sell"/"Buy" on an item). */
  prefill?: {
    partyId?: string;
    itemId?: string;
    quantity?: number;
    /** From a scanned bill: its date, the supplier's number and the lines read off it. */
    date?: string;
    supplierDocNumber?: string;
    /** The date on the supplier's bill (a scan, or a GSTR-2B line). */
    supplierDocDate?: string;
    lines?: { name: string; quantity: number; unitPrice: number; itemId?: string }[];
    /** The scanned image, kept on the bill. */
    attachmentIds?: string[];
    /** Several catalogue items at once, e.g. what Low stock says to reorder. */
    items?: { itemId: string; quantity: number }[];
  };
  onSaved?: (id: string) => void;
};

/**
 * Loads what the editor starts from before it opens: the prefilled party and
 * item, and the document this one is made from. The form reads them from the
 * store, which no longer holds every record.
 */
export function DocumentEditor(props: EditorProps) {
  const party = usePartyRecord(props.prefill?.partyId);
  const item = useItemRecord(props.prefill?.itemId);
  const source = useDocumentRecord(props.initialDraft?.sourceDocumentId);
  // Several items at once (Low stock's reorder, a scanned bill's matched lines): any the store doesn't
  // hold are fetched first, or a reload would open the editor with those lines dropped.
  const companyId = useAppStore((s) => s.activeCompanyId);
  const wanted = useMemo(
    () => [...new Set([...(props.prefill?.items ?? []).map((x) => x.itemId), ...(props.prefill?.lines ?? []).flatMap((l) => (l.itemId ? [l.itemId] : []))])],
    [props.prefill?.items, props.prefill?.lines],
  );
  const held = useAppStore((s) => s.items);
  const [settled, setSettled] = useState<string[]>([]);
  const missing = wanted.filter((id) => !held.some((i) => i.id === id) && !settled.includes(id));
  const markSettled = useCallback((id: string) => setSettled((cur) => (cur.includes(id) ? cur : [...cur, id])), []);
  // Only before the form first opens. Picking a party puts it in the URL (?partyId=), which fetches
  // that party here; swapping the open form for the loader then threw its lines away, and it came
  // back with the party alone. Once open, the form stays, and keeps everything added to it.
  // The business the form has opened for: set during render once nothing is waited on, React's way
  // of keeping something from an earlier render.
  const [opened, setOpened] = useState<string | null>(null);
  const waiting = party.isLoading || item.isLoading || source.isLoading || missing.length > 0;
  if (!waiting && opened !== companyId) setOpened(companyId);
  if (opened !== companyId && waiting) {
    return (
      <>
        {missing.map((id) => (
          <PrefillItemFetch key={id} id={id} onSettled={markSettled} />
        ))}
        <LoadingView variant="items-form" keepTitle />
      </>
    );
  }
  // Keyed by business: on web the page stays open across a switch, and the form seeds its branch,
  // taxes and party from the business it opened in.
  return <DocumentEditorForm key={companyId} {...props} />;
}

/** Fetches one prefilled item into the store; once it's answered (or can't be had) the editor may open. */
function PrefillItemFetch({ id, onSettled }: { id: string; onSettled: (id: string) => void }) {
  const q = useItemRecord(id);
  const done = q.isSuccess || q.isError;
  useEffect(() => {
    if (done) onSettled(id);
  }, [done, id, onSettled]);
  return null;
}

function DocumentEditorForm({ kind, documentId, initialDraft, prefill, onSaved }: EditorProps) {
  const t = useTheme();
  const { t: tr } = useTranslation(['common', 'domain', 'sales', 'purchases', 'contacts']);
  const router = useRouter();
  const toast = useToast();
  // The phone footer (total and buttons) is tall; a toast sits above it.
  const onFooterLayout = useToastClearance();
  const { save: saveOnline, saving, release: releaseSave } = useSaveOnline();
  // View-only (no internet, offline not agreed to): the header's badge says so and offers offline mode.
  const blocked = !useCanWrite();
  // TCS (s.206C) is not on Free: no TCS section on its invoices, and none collected.
  const hasTcs = tcsOnPlan(usePlan());
  const insets = useSafeAreaInsets();
  const desktop = useIsDesktop();
  // Whether these pickers show at all, so a desktop doesn't keep an empty row for them.
  const hasCostCentres = useCostCentres().length > 0;

  const company = useActiveCompany();
  const baseCurrency = useBaseCurrency();
  const hasFx = useHasModule('fx');
  const hasInventory = useHasModule('inventory');
  const hasPos = useHasModule('pos');
  const branches = useBranches();
  const vehicles = useVehicles();
  // Every category with its rates over time; the form charges them as of the draft's date (below).
  const allTaxCategories = useTaxCategories();
  const exchangeRates = useExchangeRates();
  const isPurchase = PURCHASE_KINDS.includes(kind);
  // Place of supply outside India: goods come in on a purchase, go out on a sale.
  const otherCountryLabel = tr(isPurchase ? 'sales:editor.otherCountryImport' : 'sales:editor.otherCountry');
  const parties = useParties(isPurchase ? 'supplier' : 'customer');
  const items = useItems({ activeOnly: true });
  const allItems = useItems();
  // Only the device's TDS fallback reads these; everything else asks the server.
  const documents = useDocuments();
  const hsnRequired = hsnMandatory(company?.taxRegistration);
  const isReturn = kind === 'salesReturn' || kind === 'purchaseReturn';
  // Tax documents carry HSN/SAC per line; quotes and orders do not have to.
  const isNote = NOTE_KINDS.includes(kind);
  // A credit or debit note is for a difference in rate: a line put on it starts at 0, rate and discount.
  const noteStart = (l: DocumentLine): DocumentLine => (isNote ? { ...l, unitPrice: zero(l.unitPrice.currency), discountValue: 0 } : l);
  const needsHsn = hsnRequired && (kind === 'invoice' || kind === 'purchaseBill' || isReturn || isNote);

  // An issued invoice opened here is the latest of its series being edited in full (RULES 6.23): it is
  // saved, never finalised again, and the server says whether it may be.
  const existing = useDocument(documentId);
  const editingIssued = !!existing && isFinalized(existing.status) && existing.status !== 'cancelled';
  const createDocument = useAppStore((s) => s.createDocument);
  const updateDocument = useAppStore((s) => s.updateDocument);
  const setDocumentStatus = useAppStore((s) => s.setDocumentStatus);
  const nextNumberFor = useAppStore((s) => s.nextNumberFor);
  const defaultBranchId = useDefaultBranchId();

  const taxContext = useMemo(
    () => ({
      regime: company?.taxRegistration?.regime ?? ('NONE' as const),
      homeStateCode: company?.taxRegistration?.placeOfSupplyStateCode,
      placeOfSupplyStateCode: company?.taxRegistration?.placeOfSupplyStateCode,
      registered: !!company?.taxRegistration?.registered,
    }),
    [company],
  );

  /**
   * What choosing a party sets on the draft; shared by the picker and
   * `prefill`. The draft takes the party's currency with its prices converted.
   */
  const withParty = (d: DraftState, p: Party): DraftState =>
    inCurrency(
      {
        ...d,
        partyId: p.id,
        // A party synced from an older API can arrive without an address.
        placeOfSupplyStateCode: p.billingAddress?.stateCode,
        // Another party starts from its own SEZ default.
        crossBorderTax: undefined,
        dueDate: kind === 'invoice' || kind === 'purchaseBill' ? addDaysISO(d.date, p.paymentTermsDays) : d.dueDate,
        // A supplier under reverse charge puts their bills under it; the bill can still say otherwise.
        ...(isPurchase && { reverseCharge: !!p.reverseCharge }),
        // A customer with TCS puts their invoices under its section; another party clears one picked before.
        ...(kind === 'invoice' && hasTcs && { tcsSection: partyTcsSection(p) ?? (d.tcsSection ? 'none' : undefined) }),
      },
      p.currency,
      p.currency === baseCurrency ? 1 : resolveRate(exchangeRates, p.currency, baseCurrency, d.date),
    );

  // A prefill seeds the draft and the opening step, as if the person had
  // picked the party and item by hand. Read once, like `initialDraft`.
  const [seed] = useState(() => {
    const empty: DraftState = { ...emptyDraft(baseCurrency, kind, tr('sales:editor.defaultTerms')), branchId: defaultBranchId };
    if (!prefill) return { missingParty: false, draft: empty, step: 0 };
    const base: DraftState = {
      ...empty,
      date: prefill.date ?? empty.date,
      supplierDocNumber: prefill.supplierDocNumber ?? empty.supplierDocNumber,
      supplierDocDate: prefill.supplierDocDate,
      attachmentIds: prefill.attachmentIds ?? empty.attachmentIds,
    };
    const p = prefill.partyId ? parties.find((x) => x.id === prefill.partyId) : undefined;
    const item = prefill.itemId ? items.find((i) => i.id === prefill.itemId) : undefined;
    // A scanned line the server matched to an item starts from that item, so it moves stock.
    // Lines start at the rates in force on the date they are for.
    const taxCategories = taxCategoriesOn(allTaxCategories, base.date);
    const scanned = (prefill.lines ?? []).map((l) => {
      const matched = l.itemId ? items.find((i) => i.id === l.itemId) : undefined;
      return {
        ...(matched ? lineFromItem(matched, isPurchase, taxCategories) : { ...blankLine(p?.currency ?? baseCurrency, taxCategories), name: l.name }),
        quantity: l.quantity,
        unitPrice: fromMajor(String(l.unitPrice), p?.currency ?? baseCurrency),
      };
    });
    const listed = (prefill.items ?? []).flatMap((x) => {
      const it = items.find((i) => i.id === x.itemId);
      return it ? [{ ...lineFromItem(it, isPurchase, taxCategories), quantity: x.quantity }] : [];
    });
    const lines = item
      ? [{ ...lineFromItem(item, isPurchase, taxCategories), quantity: prefill.quantity ?? 1 }]
      : listed.length
        ? listed
        : scanned;
    // Without a party (e.g. "Sell" from an item) the line is ready and the party step stays open.
    if (!p) return { missingParty: !!prefill.partyId, draft: { ...base, lines }, step: 0 };
    return {
      missingParty: false,
      draft: withParty({ ...base, lines }, p),
      step: STEPS.indexOf(item ? 'review' : 'items'),
    };
  });

  // Party and place of supply decide export / SEZ / import treatment (IGST, or none under LUT).
  const draftTaxContext = useCallback(
    (d: DraftState) => {
      const ctx = buildTaxContext(company, {
        placeOfSupply: d.placeOfSupplyStateCode,
        party: parties.find((p) => p.id === d.partyId),
        date: d.date,
        purchase: isPurchase,
        branch: branches.find((b) => b.id === (d.branchId ?? defaultBranchId)),
        reverseCharge: d.reverseCharge,
        crossBorderTax: d.crossBorderTax,
      });
      // A financial note without GST charges none, as the server works it out (RULES 6.24).
      return isNote && !d.sourceDocumentId && d.noteGst === 'noGst' ? { ...ctx, registered: false, reverseCharge: false } : ctx;
    },
    [company, parties, isPurchase, isNote, branches, defaultBranchId],
  );

  // TCS on an invoice (s.206C): the section's rate, higher for a buyer with no PAN, over the 206C(1F) threshold only.
  const tcsRateOfDraft = useCallback(
    (d: { tcsSection?: string; partyId?: string | null; date?: string }, totalBaseMinor: number) => {
      // Not on Free, and not asked from TCS_ENDS_ON: none is collected on an invoice dated then or later.
      if (!hasTcs || !tcsAskedOn(d.date)) return 0;
      const buyer = parties.find((p) => p.id === d.partyId);
      return tcsRateFor(d.tcsSection, !!(buyer?.pan || buyer?.taxId), totalBaseMinor);
    },
    [parties, hasTcs],
  );
  // A credit note or return against an invoice that collected TCS gives it back at that invoice's rate.
  const tcsRateOfNote = useCallback((d: { sourceDocumentId?: string }) => documents.find((x) => x.id === d.sourceDocumentId)?.tcs?.rate ?? 0, [documents]);
  const { draft, setDraft, patch, addLine, updateLine, removeLine, setCurrency, setPricesIncludeTax, totals } = useDocumentDraft({
    kind,
    baseCurrency,
    taxCategories: allTaxCategories,
    taxContext: draftTaxContext,
    initial: initialDraft ?? seed?.draft,
    tcsRate: kind === 'invoice' ? tcsRateOfDraft : kind === 'creditNote' || kind === 'salesReturn' ? tcsRateOfNote : undefined,
  });

  // A saved document is saved again only once something on it has changed (the whole draft is compared, so no field is missed).
  const draftChanged = useDirty([draft]);
  const nothingToSave = !!documentId && !draftChanged;

  // Each category in force on the draft's date, at its rate then: a tax that starts later isn't offered.
  const taxCategories = useMemo(() => taxCategoriesOn(allTaxCategories, draft.date).filter((c) => taxAvailableOn(c, draft.date)), [allTaxCategories, draft.date]);
  // For the line pickers: every rate, the ones that can't be charged on the date greyed with the reason.
  const taxChoices = useMemo(() => taxCategoriesOn(allTaxCategories, draft.date), [allTaxCategories, draft.date]);
  const taxBlock = (c: TaxCategory) => taxChoice(tr, c, draft.date);

  // A service that follows the highest GST rate: its line takes the highest rate among the lines that
  // don't follow, when it is added and again whenever that highest rate moves (a product's rate changed,
  // a line added or removed). Its rate can be changed by hand: that stays until the highest rate moves.
  // What the draft opens with stands as it is, hand-picked rates too.
  const followed = useRef<{ basis: string; following: Set<string>; lineCount: number } | null>(null);
  useEffect(() => {
    const rateOfCategory = (id: string) => taxCategories.find((c) => c.id === id)?.rate ?? allTaxCategories.find((c) => c.id === id)?.rate ?? 0;
    const ownCategoryOf = (l: DocumentLine) => allItems.find((i) => i.id === l.itemId)?.taxCategoryId ?? l.taxCategoryId;
    const basis = highestCategoryOf(draft.lines, rateOfCategory)?.categoryId ?? '';
    const following = new Set(draft.lines.filter(followsHighestRate).map((l) => l.id));
    const before = followed.current;
    followed.current = { basis, following, lineCount: draft.lines.length };
    // The first look, or lines arriving all at once (a saved document loading): nothing moved.
    if (!before || before.lineCount === 0) return;
    const added = new Set([...following].filter((id) => !before.following.has(id)));
    const only = basis !== before.basis ? undefined : added;
    if (only && only.size === 0) return;
    const { changed } = applyHighestRate(draft.lines, ownCategoryOf, rateOfCategory, only);
    if (changed.length) setDraft((d) => ({ ...d, lines: applyHighestRate(d.lines, ownCategoryOf, rateOfCategory, only).lines }));
  }, [draft.lines, taxCategories, allTaxCategories, allItems, setDraft]);

  // A note raised against no one invoice or bill (?direct=1): it chooses its GST treatment.
  const directNote = isNote && !draft.sourceDocumentId;
  // A return or note made from an invoice (or bill) belongs to it: its party, currency and rate, its place of
  // supply and reverse charge, and its branch (a stock-only return may bring goods back to another). The
  // server takes them from the invoice too; here they show locked.
  const fromSource = (isReturn || isNote) && !!draft.sourceDocumentId;
  // A sales return made now records goods only: quantities, the condition they came back in and where.
  // Its money and GST go through the credit note made from it. A stored return says which it is.
  const stockOnly = kind === 'salesReturn' && (documentId ? !!draft.stockOnly : true);
  // A credit note made from a stock-only return credits exactly what came back: its lines can't change.
  const fromReturn = kind === 'creditNote' && !!draft.returnDocumentId;
  // A credit note made from a return credits exactly what came back: nothing is added to it. One made from an
  // invoice can add a line back from that invoice (its picker lists only the invoice's lines).
  const noAddItems = fromReturn;
  const [returnReasonOpen, setReturnReasonOpen] = useState(false);

  // What the person has picked or typed, to tell an untouched form from one with changes to lose.
  const entered = JSON.stringify([
    draft.partyId, draft.date, draft.dueDate, draft.validUntil, draft.notes, draft.terms, draft.reference, draft.supplierDocNumber, draft.supplierDocDate,
    draft.charges, draft.documentDiscountMode, draft.documentDiscountValue, draft.attachmentIds,
    draft.lines.map((l) => [l.itemId, l.name, l.description, l.quantity, l.unit, l.unitPrice.minor, l.discountMode, l.discountValue, l.taxCategoryId]),
  ]);
  const [untouched] = useState(entered);
  const leaveGuard = useLeaveGuard(entered !== untouched);

  // TDS kept back on a supplier's bill or debit note, for a business with a TAN: worked out as the server will.
  // The section shows on every bill: without a TAN it says where to add one, rather than hiding.
  const billTds = kind === 'purchaseBill' || kind === 'supplierDebitNote';
  const takesTds = !!company?.tan && billTds;
  // On an invoice: TDS the customer will deduct (RULES 4.14). Shown, never taken off the GST invoice value.
  // Not on the Free plan, where the invoice neither asks for it nor sends a section.
  const plan = usePlan();
  const saleTds = kind === 'invoice' && saleTdsOnPlan(plan);
  const fx = draft.currency === company?.baseCurrency ? 1 : draft.exchangeRate || 1;
  // The server counts the deductee's year so far; the device's own figure is the fallback while it answers or offline.
  const serverTds = useTdsPreview(
    takesTds && draft.partyId
      ? { partyId: draft.partyId, date: draft.date, taxableMinor: Math.round(totals.taxableAmount.minor * fx), currency: company!.baseCurrency, section: draft.tdsSection, documentId }
      : null,
  ).data;
  const deviceTds = useMemo(
    () =>
      takesTds && draft.partyId
        ? tdsForDocument(
            { id: documentId ?? '', kind, partyId: draft.partyId, date: draft.date, currency: draft.currency, exchangeRate: draft.exchangeRate, totals, tdsSection: draft.tdsSection, sourceDocumentId: draft.sourceDocumentId },
            { company, parties, documents },
          )
        : undefined,
    [takesTds, documentId, kind, draft.partyId, draft.date, draft.currency, draft.exchangeRate, draft.tdsSection, draft.sourceDocumentId, totals, company, parties, documents],
  );
  const draftTds = useMemo<typeof deviceTds>(() => {
    if (!takesTds || !serverTds) return deviceTds;
    if (!serverTds.section || !serverTds.amount.minor) return undefined;
    // The server answers in base currency; the bill shows its own.
    return { section: serverTds.section, rate: serverTds.rate, amount: money(Math.round(serverTds.amount.minor / fx), draft.currency) };
  }, [takesTds, serverTds, deviceTds, fx, draft.currency]);
  const saleSection = saleTds ? (draft.tdsSection ?? parties.find((p) => p.id === draft.partyId)?.tdsSection) : undefined;
  const expectedTds = useMemo(() => {
    if (!saleTds || !saleSection || saleSection === 'none') return undefined;
    const e = expectedSaleTds({ section: saleSection, rate: draft.tdsRate, sellerPan: panOfGstin(company?.taxRegistration?.identifier) || undefined, date: draft.date, baseMinor: totals.taxableAmount.minor });
    return e ? { section: e.section, rate: e.rate, amount: money(e.amountMinor, draft.currency) } : undefined;
  }, [saleTds, saleSection, draft.tdsRate, draft.date, draft.currency, totals.taxableAmount.minor, company]);
  const tdsRow = draftTds
    ? { label: tr('common:totals.tdsLabel', { section: tdsSection(draftTds.section)?.label ?? draftTds.section, rate: formatPercent(draftTds.rate) }), amount: draftTds.amount }
    : expectedTds
      ? { label: tr('sales:tds.expectedLabel', { section: tdsSection(expectedTds.section)?.label ?? expectedTds.section, rate: formatPercent(expectedTds.rate) }), amount: expectedTds.amount, netLabel: tr('sales:tds.netReceivable') }
      : undefined;
  const itcBreakup = useItcBreakup({ kind, lines: draft.lines, totals, currency: draft.currency, exchangeRate: draft.exchangeRate, reverseCharge: draft.reverseCharge }, company?.baseCurrency ?? draft.currency);
  // The cess item by item, under the totals, when anything on it carries cess.
  const cessRows = useCessRows(draft.lines, totals, draft.currency, draft.reverseCharge);
  const tdsSectionLabel = (code: string | undefined) => (!code || code === 'none' ? tr('purchases:tds.none') : `${tdsSection(code)?.label ?? code} · ${tdsSection(code)?.nature ?? ''}`);

  const [step, setStep] = useState(seed?.step ?? 0);
  const [partyOpen, setPartyOpen] = useState(false);
  // The phone card takes the keyboard's focus once, as the form opens (web), so Enter opens the picker.
  const partyFocused = useRef(false);
  const focusPartyOnce = useCallback(
    (node: View | null) => {
      if (!node || partyFocused.current || fromSource || Platform.OS !== 'web') return;
      partyFocused.current = true;
      focusForKeyboard(node);
    },
    [fromSource],
  );
  const [itemOpen, setItemOpen] = useState(false);
  // The line whose item is being swapped: the item picker opens for one item, to put in its place.
  const [swapLineId, setSwapLineId] = useState<string | null>(null);
  // The pickers search the server, so a long customer or item list needn't be on the device.
  const [partyQuery, setPartyQuery] = useState('');
  const [itemQuery, setItemQuery] = useState('');
  // Pickers list active parties only, for a new document or an existing one: an inactive one is never picked again.
  const partySearch = usePartySearch(isPurchase ? 'supplier' : 'customer', useDebounced(partyQuery), partyOpen, 'active');
  // Products and services on tabs of their own in the picker, All showing both. Each tab asks the
  // server for its own type, so it lists all of them, not only those among the first page of items.
  const [itemTab, setItemTab] = useState<'all' | 'goods' | 'service'>('all');
  const itemSearch = useItemSearch(useDebounced(itemQuery), itemOpen && !((isReturn || kind === 'creditNote') && draft.sourceDocumentId), itemTab === 'all' ? undefined : itemTab);
  const partyOptions = partySearch.data ?? [];
  // Looked up in the store, where the search keeps what it found, for stock and opening-date checks.
  // Still filtered by type: a tab just switched to shows the last tab's rows until its own arrive.
  const itemOptions = useMemo(() => {
    const byId = new Map(items.map((i) => [i.id, i]));
    return (itemSearch.data ?? [])
      .flatMap((r) => (r.id && byId.get(r.id) ? [byId.get(r.id)!] : []))
      .filter((i) => itemTab === 'all' || (itemTab === 'service' ? i.type === 'service' : i.type !== 'service'));
  }, [itemSearch.data, items, itemTab]);
  const [currencyOpen, setCurrencyOpen] = useState(false);
  const [posOpen, setPosOpen] = useState(false);
  const [reasonOpen, setReasonOpen] = useState(false);
  const [tdsOpen, setTdsOpen] = useState(false);
  const [tcsOpen, setTcsOpen] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  const [editingLine, setEditingLine] = useState<DocumentLine | null>(null);
  const [confirmFinalize, setConfirmFinalize] = useState(false);
  // "Save & send": finalise as usual, then the detail screen emails it.
  const [sendAfter, setSendAfter] = useState(false);
  const canSend = !isPurchase && kind !== 'delivery' && kind !== 'salesReturn';
  const [creditWarning, setCreditWarning] = useState<string | null>(null);
  // Set once the user accepts the credit-limit warning, so the server lets the invoice through.
  const [creditOverride, setCreditOverride] = useState(false);
  // The warning came from saving an issued invoice's edit (RULES 6.23), not from finalising: accepting it saves again.
  const [creditOnEdit, setCreditOnEdit] = useState(false);
  const [chargesText, setChargesText] = useState(String(toMajor(draft.charges) || ''));
  const [chargesKindOpen, setChargesKindOpen] = useState(false);
  const [shipStateOpen, setShipStateOpen] = useState(false);
  /** The line whose quantity takes the cursor once the grid has it: the first of the items just picked. */
  const [focusLine, setFocusLine] = useState<{ id: string; at: number } | null>(null);
  // Goods that go out: where they go when not to the buyer's own address (the consignee).
  const shipsTo = SHIP_TO_KINDS.includes(kind);
  // The consignee's GSTIN and PIN are checked as typed: red at once if wrong, and saving waits until they are right.
  const shipLive: { gstin?: string; postalCode?: string } =
    shipsTo && draft.shipTo
      ? { gstin: validGstin(draft.shipTo.gstin), postalCode: validPostalCode(draft.shipTo.address.postalCode, 'IN', draft.shipTo.address.stateCode) }
      : {};
  const saveHeld = blocked || hasErrors(shipLive);
  // What the charges are called: the business's own name for them, else the built-in kind's.
  const chargesLabel = draft.chargesLabel || tr(`sales:editor.chargesKind.${draft.chargesKind ?? 'other'}` as 'sales:editor.chargesKind.other');
  // The business's own charge names, fetched once the list is opened; hidden ones aren't offered.
  const chargeNames = useChargeNames(chargesKindOpen || !!draft.chargesLabel).data ?? [];
  // The charges popup edits a copy (the amount in chargesText, the name here): the document and its totals
  // change only on Done, and closing the popup leaves them as they were.
  const [chargeName, setChargeName] = useState<{ kind?: ChargesKind; label?: string | null }>({});
  const pendingChargesLabel = chargeName.label || tr(`sales:editor.chargesKind.${chargeName.kind ?? 'other'}` as 'sales:editor.chargesKind.other');
  const pickChargeName = (name: string) => setChargeName({ kind: 'other', label: name });
  // A name typed into the list: one the business already has (whatever its case) is used, else it is added to its list.
  const addCharge = async (typed: string) => {
    const name = typed.trim().replace(/\s+/g, ' ');
    if (!name) return;
    const known = chargeNames.find((n) => n.name.toLowerCase() === name.toLowerCase());
    if (known) return pickChargeName(known.name);
    try {
      pickChargeName((await addChargeName(name)).name);
    } catch (e) {
      toast.show(describeError(e, tr), 'error');
    }
  };
  const [discountText, setDiscountText] = useState(String(draft.documentDiscountValue || ''));
  // Which of the totals' editors is open: the discount on the total, or the charges.
  const [adjusting, setAdjusting] = useState<'discount' | 'charges' | 'roundOff' | 'rate' | null>(null);
  // The menu beside the finalise button on a desktop: finalise, or finalise and send.
  const { setAnchor: setSaveAnchor, rect: saveRect, open: openSaveMenu, close: closeSaveMenu } = useMenuAnchor();
  const [roundOffText, setRoundOffText] = useState(
    draft.roundOffManual ? String(toMajor(draft.roundOffManual)) : '',
  );
  // A manual round-off is a small correction, not a discount: keep it under one whole unit.
  const roundOffError =
    draft.applyRoundOff && draft.roundOffManual && Math.abs(draft.roundOffManual.minor) >= factorOf(draft.currency)
      ? tr('sales:editor.roundOffTooLarge', { amount: formatMoney(money(factorOf(draft.currency), draft.currency)) })
      : undefined;

  const kindName = documentKindLabel(tr, kind, 1);
  // In a field's label each word starts with a capital: Purchase Bill Date. (A script without capitals is left as it is.)
  const kindTitle = kindName.replace(/(^|\s)(\p{Ll})/gu, (_, gap: string, letter: string) => gap + letter.toUpperCase());
  const party = parties.find((p) => p.id === draft.partyId);
  // An import bill: goods from an overseas supplier, with a bill of entry for the IGST paid at customs.
  const imported = party?.gstRegistrationType === 'overseas' || draft.placeOfSupplyStateCode === '96';
  const boe = draft.billOfEntry ?? { number: '', date: draft.date, portCode: '', assessableValue: zero(baseCurrency), igst: zero(baseCurrency) };
  const patchBoe = (p: Partial<NonNullable<DraftState['billOfEntry']>>) => patch({ billOfEntry: { ...boe, ...p } });
  // An export invoice's shipping bill: the port the goods leave from, for GSTR-1 EXP, and the bill once filed.
  const sb = draft.shippingBill ?? { portCode: '' };
  const patchSb = (p: Partial<ShippingBill>) => patch({ shippingBill: { ...sb, ...p } });
  const portCodeError = sb.portCode && !/^[A-Z0-9]{6}$/.test(sb.portCode) ? tr('sales:shippingBill.portInvalid') : undefined;
  const boeAmount = (m?: Money) => (m && m.minor ? String(toMajor(m)) : '');
  // The party's other open invoices, as the server counts what they still owe.
  // A sale to a customer whose limit blocks reads them too, to know whether they are on hold.
  const holdKind = CREDIT_HOLD_KINDS.includes(kind);
  const openInvoices = useOpenDocuments((kind === 'invoice' || (holdKind && party?.creditLimitBlocks)) && party?.creditLimit?.minor ? draft.partyId : null, ['invoice']).data;
  /** Core's `checkCreditLimit`: what's owed on other invoices plus this one, in the limit's currency. */
  const creditCheck = (limit: Money) => {
    const rateToBase = (c: string) => (c === baseCurrency ? 1 : c === draft.currency ? draft.exchangeRate : resolveRate(exchangeRates, c, baseCurrency, draft.date));
    const limitRate = rateToBase(limit.currency) || 1;
    const inLimit = (m: Money) => (m.currency === limit.currency ? m.minor : Math.round((m.minor * (rateToBase(m.currency) || 1)) / limitRate));
    const owed = (openInvoices ?? []).filter((d) => d.id !== documentId).reduce((acc, d) => acc + inLimit((d.outstanding ?? zero(d.grandTotal.currency)) as Money), 0);
    const exposureMinor = owed + inLimit(totals.grandTotal);
    return { owed: money(owed, limit.currency), exposure: money(exposureMinor, limit.currency), limit, exceeds: limit.minor > 0 && exposureMinor > limit.minor };
  };
  const branchId = draft.branchId ?? defaultBranchId ?? undefined;
  const branch = branches.find((b) => b.id === branchId);
  // Branch-wise numbering (Pro and Business, once turned on): the voucher type the number comes from, filled
  // as NUM-03 says, and the number it gives next. An issued document keeps its own; offline the server fills it.
  const hasBranches = useHasModule('branches');
  const numberingKind = !editingIssued && isBranchNumberingKind(kind) ? kind : null;
  const numbering = useNumberingOptions({ companyId: company?.id ?? '', branchId, kind: numberingKind as never, date: draft.date, enabled: !!company?.branchNumbering && hasBranches && !!numberingKind });
  const numberingOn = !!numbering?.enabled;
  const voucherTypeId = numbering?.enabled ? (numbering.voucherTypes.some((v) => v.voucherTypeId === draft.voucherTypeId) ? draft.voucherTypeId! : (numbering.voucherTypeId ?? null)) : null;
  const voucher = numbering?.voucherTypes.find((v) => v.voucherTypeId === voucherTypeId);
  const [voucherOpen, setVoucherOpen] = useState(false);
  // A return is raised against one invoice/bill: only its lines, up to the quantities it carried.
  // A return, or a credit note against an invoice, is held to the invoice's lines: only its items, and no more
  // of each than it charged (a credit note lowers a quantity or a rate; it never adds goods). A debit note may
  // add an item or more of one, for supply not billed before.
  const sourceDoc = (isReturn || kind === 'creditNote') && draft.sourceDocumentId ? documents.find((d) => d.id === draft.sourceDocumentId) : undefined;
  // What this one was made from (the PO behind a goods receipt, say): it can't be dated before that.
  const madeFrom = draft.sourceDocumentId ? documents.find((d) => d.id === draft.sourceDocumentId) : undefined;
  // Warehouses (with stock, Pro and Business): on a document that moves stock, the branch's warehouses its
  // type allows (WH-01), filled as WH-03 says (the order's, else the branch default, else the only one).
  // Each line takes the document's unless it has its own; picked only when there is more than one.
  const allWarehouses = useWarehouses();
  const warehouseKind = hasInventory && warehouseRole(kind) ? kind : null;
  const warehouseLinks = useMemo(() => allWarehouses.flatMap((w) => w.branches.map((b) => ({ warehouseId: w.id, ...b }))), [allWarehouses]);
  const warehouseChoices = useMemo(
    () =>
      warehouseKind && branchId
        ? warehousesFor({ warehouses: allWarehouses, links: warehouseLinks, branchId, kind: warehouseKind, date: draft.date, imports: isPurchase && imported, exports: !isPurchase && imported })
        : [],
    [warehouseKind, branchId, allWarehouses, warehouseLinks, draft.date, isPurchase, imported],
  );
  const warehouseId = warehouseKind
    ? warehouseChoices.some((w) => w.id === draft.warehouseId)
      ? draft.warehouseId!
      : defaultWarehouse({ allowed: warehouseChoices, links: warehouseLinks, branchId: branchId ?? '', kind: warehouseKind, orderLineWarehouseId: madeFrom?.warehouseId })
    : null;
  const warehouse = allWarehouses.find((w) => w.id === warehouseId);
  const pickWarehouses = warehouseChoices.length > 1 ? warehouseChoices.map((w) => ({ value: w.id, label: w.name, description: w.code })) : undefined;
  const [warehouseOpen, setWarehouseOpen] = useState(false);
  const dateBeforeSource =
    madeFrom && draft.date < madeFrom.date
      ? tr('sales:editor.dateBeforeSource', {
          date: formatDate(madeFrom.date),
          kind: documentKindLabel(tr, madeFrom.kind, 1),
          number: madeFrom.number,
        })
      : undefined;
  // An item has stock from the day its opening stock was counted: nothing with
  // it can be dated before that (the server refuses it too).
  const startsAfter = (item: (typeof allItems)[number] | undefined) =>
    item?.trackInventory && item.openingStockDate && draft.date < item.openingStockDate ? item.openingStockDate : undefined;
  const openingStockBlock = (item: (typeof items)[number]) => {
    const from = startsAfter(item);
    return from ? tr('sales:editor.itemBeforeOpeningStock', { name: item.name, date: formatDate(from) }) : undefined;
  };
  const lateStarter = draft.lines.map((l) => allItems.find((i) => i.id === l.itemId)).find((i) => startsAfter(i));
  const dateBeforeOpeningStock = lateStarter?.openingStockDate
    ? tr('sales:editor.dateBeforeOpeningStock', { date: formatDate(lateStarter.openingStockDate), name: lateStarter.name })
    : undefined;
  // An invoice or bill falls due, and a quote lapses, on or after the day it is dated.
  const beforeDocDate = tr('sales:editor.beforeDocDate', { date: formatDate(draft.date) });
  const dueBeforeDate = (kind === 'invoice' || kind === 'purchaseBill') && draft.dueDate && draft.dueDate < draft.date ? beforeDocDate : undefined;
  const validBeforeDate = (kind === 'quote' || kind === 'proforma') && draft.validUntil && draft.validUntil < draft.date ? beforeDocDate : undefined;
  // A tax that starts later can't be charged on a document dated before it (the server refuses it too).
  const lateTax = draft.lines.map((l) => allTaxCategories.find((c) => c.id === l.taxCategoryId)).find((c) => c && !taxAvailableOn(c, draft.date));
  const taxBeforeStart = taxProblem(tr, lateTax, draft.date);
  // The days it can be dated, so issuing never fails on the date: the calendar greys the rest.
  // After the closed books, and after the latest filed GSTR-1 month for a sale; not after today for
  // a tax document; not before what it was made from, a line's opening stock or tax start, nor after
  // a line's tax ends.
  const noFutureDate = isNote || ['invoice', 'salesReturn', 'purchaseBill', 'purchaseReturn'].includes(kind);
  const booksOpenFrom = company?.lockedThroughDate ? addDaysISO(company.lockedThroughDate, 1) : undefined;
  const gstr1OpenFrom = GSTR1_KINDS.includes(kind as never) && company?.gstr1FiledThrough ? addDaysISO(company.gstr1FiledThrough, 1) : undefined;
  const lineTaxes = draft.lines.map((l) => allTaxCategories.find((c) => c.id === l.taxCategoryId));
  const lineStockFrom = draft.lines.map((l) => allItems.find((i) => i.id === l.itemId)).map((i) => (i?.trackInventory ? i.openingStockDate : undefined));
  const days = (d: (string | null | undefined)[]) => d.filter((x): x is string => !!x).sort();
  // A finalised quote, proforma or order edited again stays in the financial year its number was drawn in.
  const numberYear = editingIssued && existing && UNPOSTED_KINDS.includes(kind) ? financialYearOf(existing.date, company?.fiscalYearStartMonth) : undefined;
  const dateMin = days([booksOpenFrom, gstr1OpenFrom, madeFrom?.date, numberYear?.start, ...lineStockFrom, ...lineTaxes.map((c) => c?.effectiveFrom)]).pop();
  const dateMax = days([noFutureDate ? today() : undefined, numberYear?.end, ...lineTaxes.map((c) => c?.effectiveTo)])[0];
  // A date already outside them (a draft from before the books closed, say): said on the field, and issuing waits.
  const dateClosed =
    booksOpenFrom && draft.date < booksOpenFrom
      ? tr('sales:editor.dateBooksClosed', { date: formatDate(company!.lockedThroughDate!) })
      : gstr1OpenFrom && draft.date < gstr1OpenFrom
        ? tr('sales:editor.dateGstr1Filed', { date: formatDate(company!.gstr1FiledThrough!) })
        : noFutureDate && draft.date > today()
          ? tr('sales:editor.dateInFuture')
          : undefined;
  // What the server refuses on any save, a draft too.
  // A draft can't be dated before what it was made from either; the server refuses it.
  const dateProblem = dateBeforeSource ?? dateBeforeOpeningStock ?? taxBeforeStart ?? dueBeforeDate ?? validBeforeDate;
  const editingIsNew = !!editingLine && !draft.lines.some((l) => l.id === editingLine.id);

  // The item list and the lines show stock at this branch when finalising this document moves
  // stock: not for a quote or an order, nor an invoice whose stock already left
  // with the delivery it came from.
  useDocumentRecord(draft.sourceDocumentId);
  const sourceMoved = useStockMovedBy(draft.sourceDocumentId).data ?? false;
  const movesStock = ['invoice', 'delivery', 'goodsReceipt', 'purchaseBill', 'salesReturn', 'purchaseReturn'].includes(kind) && !sourceMoved;
  // What the branch can give on the document date, not today, as finalising will check it.
  const available = useStockAvailable(branchId, draft.date, hasInventory).data;
  const stockByItem = itemOpen && movesStock ? available : undefined;
  /** Tracked goods going out beyond what the server says is there; it refuses them on finalising too. */
  const shortfalls = () =>
    available && movesStock && !company?.allowNegativeStock && OUTBOUND_KINDS.includes(kind) ? shortfallsAgainst(available, draft.lines, allItems) : [];
  /** What a stock of `qty` reads as: out, low or how many, coloured to match. Tracked goods only. */
  const stockText = (item: (typeof allItems)[number] | undefined, stock: Record<string, number> | undefined) => {
    if (!stock || !item?.trackInventory || item.type !== 'goods') return undefined;
    const qty = stock[item.id] ?? 0;
    if (qty <= 0) return { text: tr('sales:editor.itemOutOfStock'), tone: 'bad' as const };
    const args = { qty: formatQty(qty), unit: item.unit };
    return isLowStock(item, qty)
      ? { text: tr('sales:editor.itemLowStock', args), tone: 'warn' as const }
      : { text: tr('sales:editor.itemInStock', args), tone: 'good' as const };
  };
  const stockNote = (item: (typeof items)[number]) => stockText(item, stockByItem);
  /** Beside a line's HSN: what the branch holds of its item on the document's date, where the document moves stock. */
  const lineStock = (line: DocumentLine) => (line.itemId && movesStock ? stockText(allItems.find((i) => i.id === line.itemId), available) : undefined);
  // Where finalising would refuse it anyway (stock goes out, negative stock
  // not allowed), an item with nothing on hand can't be picked at all.
  const outOfStockBlock = (item: (typeof items)[number]) => {
    if (!stockByItem || company?.allowNegativeStock || !OUTBOUND_KINDS.includes(kind)) return undefined;
    if (!item.trackInventory || item.type !== 'goods' || (stockByItem[item.id] ?? 0) > 0) return undefined;
    return tr('sales:editor.itemOutOfStockBlocked', { name: item.name });
  };
  /**
   * How many more of an item the picker can add, where finalising would refuse going past the stock (as
   * outOfStockBlock): what the branch holds less what the document already carries. Undefined: no limit.
   */
  const stockLeft = (item: (typeof items)[number]) => {
    if (!stockByItem || company?.allowNegativeStock || !OUTBOUND_KINDS.includes(kind)) return undefined;
    if (!item.trackInventory || item.type !== 'goods') return undefined;
    const onDocument = draft.lines.filter((l) => l.itemId === item.id).reduce((a, l) => a + l.quantity, 0);
    return Math.max(0, Math.floor((stockByItem[item.id] ?? 0) - onDocument));
  };
  /**
   * The most of an item a line can hold where finalising would refuse going past the stock (as the
   * picker's stockLeft): what the branch holds less the same item on the other lines. Undefined: no limit,
   * as when negative stock is allowed, the document doesn't send stock out, or the item isn't tracked.
   */
  const stockMaxQty = (line: DocumentLine | null) => {
    if (!line?.itemId || !available || !movesStock || company?.allowNegativeStock || !OUTBOUND_KINDS.includes(kind)) return undefined;
    const item = allItems.find((i) => i.id === line.itemId);
    if (!item?.trackInventory || item.type !== 'goods') return undefined;
    const others = draft.lines.filter((l) => l.id !== line.id && l.itemId === line.itemId).reduce((a, l) => a + l.quantity, 0);
    return Math.max(0, Number(((available[item.id] ?? 0) - others).toFixed(6)));
  };
  /** A line's upper bound: what its source document allows, and the stock, whichever is lower. */
  const maxLineQty = (line: DocumentLine | null) => {
    const bounds = [maxReturnQty(line), stockMaxQty(line)].filter((x): x is number => x !== undefined);
    return bounds.length ? Math.min(...bounds) : undefined;
  };
  /** Whether that bound is the stock (the message says so) rather than the source document. */
  const maxIsStock = (line: DocumentLine | null) => {
    const stock = stockMaxQty(line);
    const source = maxReturnQty(line);
    return stock !== undefined && (source === undefined || stock < source);
  };
  const maxReturnQty = (line: DocumentLine | null) => {
    if (quantityLocked(line)) return line!.quantity;
    if (!sourceDoc || !line) return undefined;
    const same = (l: DocumentLine) => (line.itemId ? l.itemId === line.itemId : l.name === line.name);
    const invoiced = sourceDoc.lines.filter(same).reduce((a, l) => a + l.quantity, 0);
    if (!sourceDoc.lines.some(same)) return undefined;
    // A sales return also takes back what the invoice's debit notes supplied past it, as the server counts it.
    const supplied =
      kind === 'salesReturn'
        ? documents
            .filter((d) => d.kind === 'debitNote' && d.sourceDocumentId === sourceDoc.id && !['draft', 'requested', 'cancelled', 'rejected'].includes(d.status))
            .reduce((a, d) => a + Math.max(0, d.lines.filter(same).reduce((q, l) => q + l.quantity, 0) - invoiced), 0)
        : 0;
    const sold = invoiced + supplied;
    // What is left to return: what was sold, less what earlier returns against it took back (as the server
    // counts them at finalising: not drafts, requests, or cancelled and rejected ones). A credit note is held on
    // its own to what its source carried: an earlier one on the same units (a price corrected twice) takes nothing.
    const returned = kind === 'creditNote' ? 0 : documents
      .filter((d) => d.kind === kind && d.sourceDocumentId === sourceDoc.id && d.id !== documentId && !['draft', 'requested', 'cancelled', 'rejected'].includes(d.status))
      .flatMap((d) => d.lines)
      .filter(same)
      .reduce((a, l) => a + l.quantity, 0);
    // The same item on another line of this one shares what is left, as the server adds them up.
    const here = draft.lines.filter((l) => l.id !== line.id && same(l)).reduce((a, l) => a + l.quantity, 0);
    return Math.max(0, Number((sold - returned - here).toFixed(6)));
  };
  // A note made from an invoice works on the invoice's own quantities and rates, never a lump sum: a credit
  // note goes down from them (no more of an item, nor more per unit, than was charged), a debit note up
  // (an item it carried never below what was billed; items it didn't carry, any quantity).
  const noteInvoice = isNote && draft.sourceDocumentId && !fromReturn ? documents.find((d) => d.id === draft.sourceDocumentId) : undefined;
  const invoiceLineOf = (line: DocumentLine | null) =>
    line && noteInvoice ? noteInvoice.lines.find((l) => (line.itemId ? l.itemId === line.itemId : l.name === line.name)) : undefined;
  // A debit note from an invoice: an item the invoice carried has one row raising the rate on what was billed
  // (its first row, the rate a difference). More of it than was billed is new supply at a full rate, on a row of
  // its own, unless that rate is the raise itself, when the one row carries both. An item the invoice didn't
  // carry is new supply too.
  const debitSplits = kind === 'debitNote' && !!noteInvoice;
  const sameItem = (a: DocumentLine, b: DocumentLine) => (a.itemId ? a.itemId === b.itemId : !b.itemId && a.name === b.name);
  const fullRate = (line: DocumentLine | null) => {
    if (!line || !debitSplits) return false;
    if (!invoiceLineOf(line)) return true;
    const raise = draft.lines.find((l) => sameItem(l, line));
    return !!raise && raise.id !== line.id;
  };
  // Once an item has a new-supply row, its raise row keeps what was billed: more is added on the new row.
  const quantityLocked = (line: DocumentLine | null) =>
    !!line && debitSplits && !!invoiceLineOf(line) && !fullRate(line) && draft.lines.some((l) => l.id !== line.id && sameItem(l, line));
  const minNoteQty = (line: DocumentLine | null) => (kind === 'debitNote' && !fullRate(line) ? invoiceLineOf(line)?.quantity : undefined);
  // A debit note's invoice item is charged tax as the invoice charged it (the server holds it to that); a new item picks its own.
  const taxLocked = (line: DocumentLine | null) => debitSplits && !!invoiceLineOf(line);
  // A credit note gives back no more per unit than its source charged: on a debit note, the item's dearest row
  // (its new supply, say, over its rate difference), as the server holds it.
  const maxNoteRate = (line: DocumentLine | null) => {
    if (kind !== 'creditNote' || !line || !noteInvoice) return undefined;
    const rows = noteInvoice.lines.filter((l) => (line.itemId ? l.itemId === line.itemId : l.name === line.name));
    return rows.length ? Math.max(...rows.map((l) => l.unitPrice.minor)) : undefined;
  };
  /** A credit note against a debit note: its lines reverse what that note added, at its own rates. */
  const reversesDebit = kind === 'creditNote' && noteInvoice?.kind === 'debitNote';
  /**
   * The debit note's rows not yet on a credit note against it. A debit note may carry one item on two rows (its rate
   * difference and its new supply), and a note line doesn't name the row it came from: each line is paired with one
   * row of its item, one at its own rate first, then any left. The rows left unpaired can be picked again.
   */
  const unpairedDebitRows = (rows: DocumentLine[]): DocumentLine[] => {
    const free = [...rows];
    const take = (match: (row: DocumentLine) => boolean) => {
      const i = free.findIndex(match);
      if (i >= 0) free.splice(i, 1);
      return i >= 0;
    };
    const unmatched = draft.lines.filter((d) => !take((row) => sameItem(row, d) && row.unitPrice.minor === d.unitPrice.minor));
    for (const d of unmatched) take((row) => sameItem(row, d));
    return free;
  };
  const sameCharge = (a: DocumentLine, b: DocumentLine) =>
    a.unitPrice.minor === b.unitPrice.minor && a.discountMode === b.discountMode && a.discountValue === b.discountValue && a.taxCategoryId === b.taxCategoryId;
  /** A line changed on a debit note from an invoice, with its item's rows split or joined as above. */
  const settleDebitLines = (lines: DocumentLine[], id: string, p: Partial<DocumentLine>): DocumentLine[] => {
    const before = lines.find((l) => l.id === id);
    let next = lines.map((l) => (l.id === id ? { ...l, ...p } : l));
    const line = next.find((l) => l.id === id);
    const billed = invoiceLineOf(line ?? null);
    if (!before || !line || !billed) return next;
    const raise = next.find((l) => sameItem(l, line))!;
    // More than was billed on the raise row, while it held just what was billed: the raise keeps what was billed,
    // and a new row of one at the invoice's rate takes the new supply, its quantity and rate to be changed there.
    if (raise.id === id && p.quantity !== undefined && line.quantity > billed.quantity && before.quantity <= billed.quantity) {
      next = next.map((l) => (l.id === id ? { ...l, quantity: billed.quantity } : l));
      next.splice(next.findIndex((l) => l.id === id) + 1, 0, { ...billed, id: uid('ln'), quantity: 1 });
      return next;
    }
    // New supply at the raise's own rate is the same charge: one row carries both.
    const twin = next.find((l) => l.id !== raise.id && sameItem(l, raise) && sameCharge(l, raise));
    if (twin) next = next.filter((l) => l.id !== twin.id).map((l) => (l.id === raise.id ? { ...l, quantity: Number((l.quantity + twin.quantity).toFixed(6)) } : l));
    return next;
  };
  const updateDocLine = (id: string, p: Partial<DocumentLine>) => {
    if (!debitSplits) return updateLine(id, p);
    setDraft((d) => ({ ...d, lines: settleDebitLines(d.lines, id, p) }));
  };

  const docTaxContext = draftTaxContext(draft);
  // An export, a document with an SEZ unit or developer, or an import bill charges IGST or goes without,
  // as chosen. A return or a note made from a document reverses it as it was charged, so it follows its
  // source (the server too).
  const crossBorder = docTaxContext.crossBorder;
  const crossBorderLocked = !!crossBorder && !!draft.sourceDocumentId && (kind === 'salesReturn' || kind === 'purchaseReturn' || isNote);
  // An export sale while the business's LUT is in force goes without tax, zero-rated: the With tax choice
  // isn't offered, and the LUT and its date are named instead. Exports only; a document made from another keeps its own.
  const lutExport = crossBorder === 'export' && !isPurchase && !crossBorderLocked && lutActive(company, draft.date);
  const crossBorderTax: CrossBorderTax = lutExport ? 'withoutTax' : (draft.crossBorderTax ?? (crossBorder ? defaultCrossBorderTax(company, draft.date, isPurchase, crossBorder) : 'withTax'));
  // One saved With tax before the LUT (or picked before its date moved inside it) goes without, so its lines and totals do too.
  if (lutExport && draft.crossBorderTax === 'withTax') patch({ crossBorderTax: 'withoutTax' });
  const withTax = crossBorderTax === 'withTax';
  const crossBorderHint = crossBorderLocked
    ? 'sales:editor.crossBorder.fromSource'
    : crossBorder === 'import'
      ? withTax
        ? 'sales:editor.crossBorder.importWithTaxHint'
        : 'sales:editor.crossBorder.importWithoutTaxHint'
      : isPurchase
        ? withTax
          ? 'sales:editor.crossBorder.billWithTaxHint'
          : 'sales:editor.crossBorder.billWithoutTaxHint'
        : withTax
          ? crossBorder === 'export'
            ? 'sales:editor.crossBorder.exportWithTaxHint'
            : 'sales:editor.crossBorder.withTaxHint'
          : !lutActive(company, draft.date)
            ? 'sales:editor.crossBorder.noLutHint'
            : crossBorder === 'export'
              ? 'sales:editor.crossBorder.exportWithoutTaxHint'
              : 'sales:editor.crossBorder.withoutTaxHint';
  // IGST paid at customs goes on the bill of entry: only on an import bill that charges none itself.
  const showBillOfEntry = kind === 'purchaseBill' && imported && !withTax;
  // The shipping bill goes on an invoice to a buyer abroad (an export), with or without tax.
  // Fields marked wrong only once a save is tried (custom fields, the export port code).
  const [showFieldErrors, setShowFieldErrors] = useState(false);
  const showShippingBill = kind === 'invoice' && imported;
  // Goods on an export invoice leave through a port: its code is then required. Services alone need none.
  const exportGoods =
    showShippingBill &&
    draft.lines.some((l) => {
      const item = l.itemId ? items.find((i) => i.id === l.itemId) : undefined;
      return item ? item.type !== 'service' : !(l.hsnCode ?? '').trim().startsWith('99');
    });
  const portMissing = exportGoods && !sb.portCode;
  // Three fields, not one fragment: a desktop row (FieldRow) gives each its own column, side by side.
  const shippingBillFields = [
      <TextField
        key="port"
        label={tr('sales:shippingBill.port')}
        value={sb.portCode}
        onChangeText={(portCode) => patchSb({ portCode: portCode.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) })}
        maxLength={6}
        autoCapitalize="characters"
        placeholder="INMAA1"
        icon="ferry"
        required={exportGoods}
        error={portCodeError ?? (showFieldErrors && portMissing ? tr('sales:shippingBill.portRequired') : undefined)}
      />,
      <TextField key="number" label={tr('sales:shippingBill.number')} value={sb.number ?? ''} onChangeText={(number) => patchSb({ number })} maxLength={20} icon="file-certificate-outline" />,
      <DateField key="date" label={tr('sales:shippingBill.date')} value={sb.date ?? ''} onChange={(date) => patchSb({ date })} minimumDate={parseDate(draft.date)} />,
  ];
  const inclusive = inclusiveState(draft.lines);
  const interState =
    taxContext.regime === 'GST' &&
    (!!docTaxContext.crossBorder ||
      (!!taxContext.homeStateCode &&
        !!draft.placeOfSupplyStateCode &&
        taxContext.homeStateCode !== draft.placeOfSupplyStateCode));
  const taxBadge = docTaxContext.zeroRated
    ? tr('sales:editor.zeroRated')
    : interState
      ? 'IGST'
      : taxContext.regime === 'GST'
        ? 'CGST + SGST'
        : tr('common:totals.noTax');

  // Every line needs a quantity above 0 before going on (a return's lines start empty, for what came back).
  const noQuantity = isReturn ? [] : draft.lines.filter((l) => !(l.quantity > 0));
  // Every line, and the document, must be worth something: rate, gross and net (after discount) above 0.
  // Catches a ₹0 item added straight from the list, and a note's line still at 0 (a debit note's invoice item
  // at no rate diff, a new item at no rate). A stock-only return records goods, not value: its lines carry no price.
  const zeroValue = stockOnly
    ? []
    : draft.lines.filter((l) => {
        const b = calculateLine(l, draft.currency, docTaxContext);
        return l.unitPrice.minor <= 0 || b.gross.minor <= 0 || b.taxable.minor <= 0;
      });
  const missingHsn = needsHsn ? draft.lines.filter((l) => validHsn(l.hsnCode, { required: true })) : [];
  // What the lines still need, as finalising checks it: the phone's Continue from the items waits on the same.
  const linesIssue = draft.lines.some((l) => !l.name.trim())
    ? tr('sales:line.nameRequired')
    : noQuantity.length
      ? tr('sales:editor.quantityRequired', { names: noQuantity.map((l) => l.name).join(', ') })
      : zeroValue.length
        ? tr('sales:editor.zeroValueLines', { names: zeroValue.map((l) => l.name).join(', ') })
        : missingHsn.length
          ? tr('sales:editor.linesMissingHsn', { count: missingHsn.length, names: missingHsn.map((l) => l.name).join(', ') })
          : undefined;
  // A credit or debit note's reason, and a sales return's, are required: on a phone Continue stays off
  // until one is picked (it is on the first step), as it does until the party is; on a desktop's one
  // page Finalise and Save & send do. A draft may still be kept without one.
  const reasonMissing = (isNote && !draft.noteReason) || (stockOnly && !draft.returnReason);
  // A purchase bill is issued with the date on the supplier's own bill: GSTR-2B is matched on it. A draft can wait.
  const supplierDateMissing = kind === 'purchaseBill' && !draft.supplierDocDate;
  const canAdvance = step === 0 ? !!draft.partyId && !reasonMissing : step === 1 ? draft.lines.length > 0 && !linesIssue : true;
  // With the party picked, the reason is what those buttons wait on: its field says so.
  const markReason = showFieldErrors || (!!draft.partyId && (desktop || step === 0));

  // A new exchange rate restates the lines' rates, the charges and fixed discounts at it, each keeping its value
  // in the base currency. A rate is typed digit by digit, so each is worked from where the prices stood before
  // the typing began (not from the last digit's), or they'd be rounded again on every keystroke. Any other
  // change in between starts afresh. A purchase keeps the supplier's prices as billed.
  const rateAnchor = useRef<{ from: DraftState; made: DraftState } | null>(null);
  // An empty box is worked out (and saved) at a rate of 1, and stays empty on screen until a rate is typed.
  const rateText = useDecimalText(
    draft.exchangeRate,
    (exchangeRate) => {
      if (isPurchase) return patch({ exchangeRate });
      const from = rateAnchor.current && rateAnchor.current.made === draft ? rateAnchor.current.from : draft;
      const made = atRate(from, exchangeRate);
      rateAnchor.current = { from, made };
      setDraft(made);
    },
    1,
  );

  const [, setParams] = useQueryParams();
  const takeParty = (p: Party) => {
    setDraft((d) => withParty(d, p));
    // A new document keeps its party in the URL (replaced, not pushed), so a
    // refresh or a shared link reopens it with the same party.
    if (!documentId) setParams({ partyId: p.id });
  };
  const pickParty = (id: string) => {
    const p = parties.find((x) => x.id === id);
    if (p) takeParty(p);
  };

  // Back from New item opened from this document: the item goes on as a line.
  const takeMade = useRef<() => void>(() => {});
  useEffect(() => {
    takeMade.current = () => {
      const made = takeHandBack();
      if (made?.kind !== 'item') return;
      const line = lineFromItem(made.record, isPurchase, taxCategories);
      addLine(noteStart({ ...line, unitPrice: reprice(line.unitPrice, draft.currency, 1, draft.exchangeRate) }));
      // Its quantity takes the cursor, as a picked item's does.
      setFocusLine((prev) => ({ id: line.id, at: (prev?.at ?? 0) + 1 }));
    };
  });
  useFocusEffect(useCallback(() => takeMade.current(), []));

  // "Add customer" from the picker: the party saved there is the one this document is for.
  // Taken as the form hands it over: this screen's list doesn't hold them yet when the form saves.
  const addParty = useAddParty(isPurchase ? 'supplier' : 'customer', takeParty);

  useEffect(() => {
    if (seed?.missingParty) toast.show(tr('common:documentEditor.prefillMissingParty'), 'warning', { icon: 'account-question-outline' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The company's own fields on a document, checked as the server will; shown once a save is tried.
  const documentFields = useCustomFields('document');
  const fieldErrors = customFieldErrors(documentFields, 'document', draft.customFields, tr);
  const fieldProblem = Object.values(fieldErrors)[0];

  /** Lines that cannot go on a finalised tax document yet. */
  const lineProblem = (): string | undefined => {
    if (dateBeforeSource) return dateBeforeSource;
    if (dateProblem) return dateProblem;
    if (dateClosed) return dateClosed;
    if (numbering?.enabled) {
      if (!numbering.voucherTypes.length) return tr('sales:editor.numberingMissing', { branch: branch?.name ?? '' });
      if (!voucher) return tr('sales:editor.pickVoucherType');
      if (voucher.state === 'full') return tr('sales:editor.numberFull');
    }
    if (fieldProblem) {
      setShowFieldErrors(true);
      return fieldProblem;
    }
    if (portMissing) {
      setShowFieldErrors(true);
      return tr('sales:shippingBill.portRequired');
    }
    if (supplierDateMissing) {
      setShowFieldErrors(true);
      return tr('sales:editor.supplierDocDateRequired');
    }
    // The lines' own checks (name, quantity, value, HSN), as the phone's Continue from the items has them.
    if (linesIssue) return linesIssue;
    if (!stockOnly && totals.grandTotal.minor <= 0) return tr('sales:editor.zeroTotal');
    if (stockOnly && !draft.returnReason) return tr('sales:return.reasonRequired');
    if (isNote && !draft.noteReason) {
      setShowFieldErrors(true);
      return tr('sales:editor.noteReasonRequired');
    }
    const short = shortfalls();
    if (short.length) {
      return tr('sales:editor.insufficientStock', {
        date: formatDate(draft.date),
        // A long order would fill the screen; three names and a count are enough.
          names: [
            ...short.slice(0, 3).map((s) => tr('sales:editor.stockShort', { name: s.name, onHand: s.onHand, needed: s.needed, unit: s.unit })),
            ...(short.length > 3 ? [tr('sales:editor.stockMore', { count: short.length - 3 })] : []),
          ].join(', '),
      });
    }
    return undefined;
  };

  const creditLimitWarning = (): string | null => {
    if (kind !== 'invoice' || !party?.creditLimit || party.creditLimit.minor <= 0) return null;
    const check = creditCheck(party.creditLimit);
    return check.exceeds
      ? tr(party.creditLimitBlocks ? 'sales:editor.creditLimitBlocked' : 'sales:editor.creditLimitExceeded', {
          party: party.name,
          limit: formatMoney(check.limit),
          exposure: formatMoney(check.exposure),
        })
      : null;
  };

  // On credit hold (their limit blocks and they already owe more than it): nothing new to them, not even a draft.
  const holdCheck = holdKind && party?.creditLimit && openInvoices ? creditCheck(party.creditLimit) : undefined;
  const creditHold =
    holdCheck && onCreditHold(party, holdCheck.owed.minor)
      ? tr('sales:editor.creditHold', { party: party?.name, owed: formatMoney(holdCheck.owed), limit: formatMoney(holdCheck.limit) })
      : null;
  // This invoice would take them over a limit that blocks: no "continue anyway"; the draft can still be kept.
  const creditNotice = creditHold ?? creditLimitWarning();
  const creditBlocked = !!creditNotice && !!party?.creditLimitBlocks;

  const requestFinalize = () => {
    const problem = lineProblem();
    if (problem) {
      toast.show(problem, 'error');
      return;
    }
    if (creditBlocked) {
      toast.show(creditNotice, 'error', { icon: 'cancel' });
      return;
    }
    const warning = creditLimitWarning();
    if (warning) setCreditWarning(warning);
    else setConfirmFinalize(true);
  };

  const save = async (finalize: boolean, opts?: { overrideCreditLimit?: boolean }) => {
    if (hasErrors(shipLive)) return;
    if (!draft.partyId) return;
    // A new one, or one moved to them: the server would refuse it, so say why here.
    if (creditHold && (!documentId || existing?.partyId !== draft.partyId)) {
      toast.show(creditHold, 'error', { icon: 'cancel' });
      return;
    }
    if (roundOffError) {
      toast.show(roundOffError, 'error');
      return;
    }
    const problem = finalize ? lineProblem() : dateProblem;
    if (problem) {
      toast.show(problem, 'error');
      return;
    }

    const payload = {
      kind,
      partyId: draft.partyId,
      date: draft.date,
      dueDate: draft.dueDate,
      validUntil: draft.validUntil,
      currency: draft.currency,
      exchangeRate: draft.exchangeRate,
      // A line's own warehouse only while it is one this document may use; otherwise it takes the document's.
      lines: warehouseKind ? draft.lines.map((l) => (l.warehouseId && !warehouseChoices.some((w) => w.id === l.warehouseId) ? { ...l, warehouseId: undefined } : l)) : draft.lines,
      documentDiscountMode: draft.documentDiscountMode,
      documentDiscountValue: draft.documentDiscountValue,
      charges: draft.charges,
      // Named only when something is charged.
      chargesKind: draft.charges.minor ? (draft.chargesKind ?? 'other') : undefined,
      // Null clears a consignee named before: the goods go to the buyer again.
      shipTo: shipsTo ? (draft.shipTo ?? null) : undefined,
      // Null clears a name chosen before, when a built-in kind names them again.
      chargesLabel: draft.charges.minor ? (draft.chargesLabel ?? null) : undefined,
      applyRoundOff: draft.applyRoundOff,
      roundOffManual: draft.applyRoundOff ? draft.roundOffManual : undefined,
      notes: draft.notes || undefined,
      terms: draft.terms || undefined,
      reference: draft.reference || undefined,
      supplierDocNumber: draft.supplierDocNumber || undefined,
      supplierDocDate: SUPPLIER_DATED_KINDS.includes(kind) ? draft.supplierDocDate || undefined : undefined,
      // Locked once the document has its number; sent only while it is still to get one.
      voucherTypeId: voucherTypeId ?? undefined,
      warehouseId: warehouseId ?? undefined,
      billOfEntry: showBillOfEntry ? draft.billOfEntry : undefined,
      // Cleared (null) once the port code is taken out; left as it was on anything but an export invoice.
      shippingBill: showShippingBill
        ? sb.portCode
          ? { portCode: sb.portCode, ...(sb.number?.trim() && { number: sb.number.trim() }), ...(sb.date && { date: sb.date }) }
          : null
        : undefined,
      isdInvoice: kind === 'purchaseBill' && !imported ? !!draft.isdInvoice : undefined,
      placeOfSupplyStateCode: draft.placeOfSupplyStateCode,
      // Sent as false too: left out, the server keeps the supplier's (or the stored) reverse charge.
      reverseCharge: TAX_KINDS.includes(kind) ? !!draft.reverseCharge : undefined,
      noteReason: isNote ? draft.noteReason : undefined,
      returnReason: kind === 'salesReturn' ? draft.returnReason : undefined,
      // A direct note says how it stands with GST; with GST it names the supply it adjusts (RULES 6.24).
      noteGst: directNote ? (draft.noteGst ?? 'withGst') : undefined,
      // Sent as chosen (or the default shown), so the server applies what the form showed.
      crossBorderTax: crossBorder ? crossBorderTax : undefined,
      originalNumber: directNote && draft.noteGst !== 'noGst' ? draft.originalNumber?.trim() || undefined : undefined,
      originalDate: directNote && draft.noteGst !== 'noGst' ? draft.originalDate : undefined,
      tdsSection: billTds || saleTds ? draft.tdsSection : undefined,
      tdsRate: saleTds && draft.tdsSection && draft.tdsSection !== 'none' ? draft.tdsRate : undefined,
      // `none` is sent as itself: unset on a new invoice would take the customer's section.
      // From TCS_ENDS_ON it is 'none' outright, so the server doesn't take the customer's section either.
      tcsSection: kind === 'invoice' ? (hasTcs && tcsAskedOn(draft.date) ? draft.tcsSection : 'none') : undefined,
      costCentreId: draft.costCentreId,
      customFields: draft.customFields,
      vehicleId: draft.vehicleId,
      branchId,
      attachmentIds: draft.attachmentIds,
      sourceDocumentId: draft.sourceDocumentId,
    };

    // One save: it waits for the server, which numbers and checks it.
    const res = await saveOnline(
      () => {
        let saved = documentId;
        if (documentId) updateDocument(documentId, payload, opts?.overrideCreditLimit ? { overrideCreditLimit: true } : undefined);
        else saved = createDocument({ ...payload, status: 'draft' });
        if (saved && finalize) finalizeLocal(saved);
        return saved;
      },
      // Busy until it has left for the saved document: a second tap would create it again.
      { hold: true },
    );
    // Another save from this screen is still running.
    if (!res) return;
    if (res.outcome === 'unreachable') {
      toast.show(tr('common:save.unreachable'), 'error');
      return;
    }
    if (!res.result) {
      releaseSave();
      return;
    }
    if (res.outcome === 'refused') {
      // An issued invoice's edit that takes the customer past their limit: the same warning finalising gives,
      // and accepting it saves the edit again with the override.
      if (res.errorCode === 'CREDIT_LIMIT_EXCEEDED' && editingIssued && !opts?.overrideCreditLimit) {
        setCreditOnEdit(true);
        setCreditWarning(creditLimitWarning() ?? res.error ?? '');
        return;
      }
      toast.show(tr('common:save.refused', { reason: res.error }), 'error');
      return;
    }
    const id = res.id ?? res.result;
    // Over an approval rule's amount the server keeps it a draft for an owner or admin: it isn't finalised yet.
    const saved = useAppStore.getState().documents.find((d) => d.id === id);
    const held = finalize && !!saved && isAwaitingApproval(saved);
    const issued = finalize && !held;
    // An issued invoice can still be put right while it is the latest (RULES 6.23), so the toast offers
    // that; an issued bill is usually paid next, so its toast offers that.
    const issuedInvoice = kind === 'invoice' && (issued || editingIssued);
    toast.show(
      editingIssued
        ? tr('common:documentEditor.updatedIssued', { kind: kindName })
        : held
          ? tr('common:documentEditor.sentForApproval', { kind: kindName })
          : finalize
            ? tr('common:documentEditor.finalised', { kind: kindName })
            : tr('common:documentEditor.savedDraft'),
      held ? 'info' : 'success',
      {
        icon: held ? 'clipboard-clock-outline' : finalize || editingIssued ? 'file-check-outline' : 'content-save-outline',
        detail: [party?.name, formatMoney(totals.grandTotal)].filter(Boolean).join(' · '),
        action: issuedInvoice
          ? { label: tr('common:toast.editInvoice'), onPress: () => router.push(`${detailRouteFor(kind, id)}/edit` as never) }
          : issued && kind === 'purchaseBill'
            ? {
                label: tr('common:toast.paySupplier'),
                onPress: () => router.push(`/(app)/payments/new?direction=paid&partyId=${draft.partyId}&documentId=${id}` as never),
              }
            : undefined,
      },
    );
    // Saved: leaving for the saved document isn't leaving changes behind.
    await leaveGuard.release();
    if (onSaved) onSaved(id);
    // Sent from the detail screen, the same way its own Send by email does it.
    // A held draft isn't sent: it goes out once it is approved and issued.
    // A newly issued invoice also asks there what it still needs: its e-invoice and e-way bill.
    else {
      const query = [finalize && issued && sendAfter ? 'send=email' : '', issued && kind === 'invoice' && !editingIssued ? 'next=compliance' : ''].filter(Boolean).join('&');
      router.replace(`${detailRouteFor(kind, id)}${query ? `?${query}` : ''}` as never);
    }
  };

  const finalizeLocal = (id: string) => {
    setDocumentStatus(id, finaliseTarget(kind), creditOverride ? { overrideCreditLimit: true } : undefined);
  };
  const finaliseLabel = finaliseActionLabel(tr, kind);

  // Ctrl+Enter (⌘+Enter on a Mac, shown on the Finalise button) does what the Finalise button does: the same
  // checks, then the same confirmation, so nothing is finalised without it.
  // Only while this editor is the screen in view; a phone has no keyboard for it.
  const finalizeShortcut = useRef(() => {});
  useEffect(() => {
    finalizeShortcut.current = () => {
      if (!draft.partyId || draft.lines.length === 0 || confirmFinalize || creditWarning) return;
      // Not over another sheet (picking an item, editing a line…): finish that first.
      if (editingLine || itemOpen || partyOpen || currencyOpen || posOpen || branchOpen || warehouseOpen) return;
      if (editingIssued) return void (nothingToSave || save(false));
      setSendAfter(false);
      requestFinalize();
    };
  });
  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== 'web' || typeof document === 'undefined') return undefined;
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
        // Held down, the key repeats: one finalise per press.
        if (e.repeat) {
          e.preventDefault();
          return;
        }
        e.preventDefault();
        finalizeShortcut.current();
      };
      // Capturing, so it still works from inside a text field, which keeps Enter to itself.
      document.addEventListener('keydown', onKey, true);
      return () => document.removeEventListener('keydown', onKey, true);
    }, []),
  );

  // Ctrl+S (⌘+S) saves the draft, as "Save draft" does; not over another sheet.
  useSaveShortcut(
    () => void save(false),
    !saving && !nothingToSave && !!draft.partyId && !confirmFinalize && !creditWarning && !editingLine && !itemOpen && !partyOpen && !currencyOpen && !posOpen && !branchOpen && !warehouseOpen,
  );

  /* ---------------------------------------------------------------- */

  // An export's (or SEZ, or import) tax treatment: with or without tax, or the LUT that settles it. Shown
  // above the items, as it decides the tax every line charges.
  const lutText = lutExport
    ? company?.taxRegistration?.lutValidTill
      ? tr('sales:editor.crossBorder.lutUntil', { lut: company.taxRegistration.lutNumber, date: formatDate(company.taxRegistration.lutValidTill) })
      : tr('sales:editor.crossBorder.lutOpen', { lut: company?.taxRegistration?.lutNumber })
    : '';
  const crossBorderBlock = !crossBorder ? null : lutExport ? (
    // Under the LUT there is no choice to make: one line, the LUT and what it means in its (i), to save room.
    // Above the rows under it, so its bubble shows over them.
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, zIndex: 5 }}>
      <Text variant="small" tone="muted" weight="500">
        {tr('sales:editor.crossBorder.labelExport')}
      </Text>
      <Text variant="small" tone="muted">
        ·
      </Text>
      <Text variant="small">{tr('sales:editor.crossBorder.underLut')}</Text>
      <InfoTip text={lutText} />
    </View>
  ) : (
    <View style={{ gap: t.spacing.sm }}>
      <Text variant="small" tone="muted" weight="500">
        {tr(crossBorder === 'export' ? 'sales:editor.crossBorder.labelExport' : crossBorder === 'import' ? 'sales:editor.crossBorder.labelImport' : 'sales:editor.crossBorder.labelSez')}
      </Text>
      <Segmented
        options={[
          { value: 'withTax', label: tr('sales:editor.crossBorder.withTax') },
          { value: 'withoutTax', label: tr('sales:editor.crossBorder.withoutTax') },
        ]}
        value={crossBorderTax}
        onChange={(v) => patch({ crossBorderTax: v as CrossBorderTax })}
        disabled={crossBorderLocked}
      />
      <Text variant="caption" tone="muted">
        {tr(crossBorderHint)}
      </Text>
    </View>
  );
  const renderParty = () => {
    const partyA11y = party
      ? tr(isPurchase ? 'sales:editor.changeSupplier' : 'sales:editor.changeCustomer')
      : tr(isPurchase ? 'sales:editor.selectSupplier' : 'sales:editor.selectCustomer');
    const partyDetails = party ? (
      <>
        <Avatar name={party.name} size={44} />
        <View style={{ flex: 1, gap: 3 }}>
          <Text variant="body" weight="600">
            {party.name}
          </Text>
          <Text variant="caption" tone="muted" numberOfLines={1}>
            {party.taxId ?? party.phone ?? party.email ?? party.code}
          </Text>
          <View style={{ flexDirection: 'row', gap: 5, marginTop: 2 }}>
            <Badge label={tr('sales:editor.termsBadge', { days: party.paymentTermsDays })} tone="neutral" size="sm" />
            {party.currency !== baseCurrency ? <Badge label={party.currency} tone="info" size="sm" /> : null}
          </View>
        </View>
      </>
    ) : null;
    // Each field once; a phone stacks them in this order, a desktop lays them out as an invoice's head,
    // the party across its whole width (PartyPickerBox, shared with the payment form).
    const partyCard = desktop ? (
      <PartyPickerBox
        label={tr(isPurchase ? 'common:table.supplier' : 'common:table.customer')}
        party={party ?? undefined}
        emptyTitle={tr(isPurchase ? 'sales:editor.selectSupplier' : 'sales:editor.selectCustomer')}
        accessibilityLabel={partyA11y}
        onPress={() => setPartyOpen(true)}
        locked={fromSource}
        autoFocus
        badges={
          party ? (
            <>
              <Badge label={tr('sales:editor.termsBadge', { days: party.paymentTermsDays })} tone="neutral" size="sm" />
              {party.currency !== baseCurrency ? <Badge label={party.currency} tone="info" size="sm" /> : null}
            </>
          ) : null
        }
      />
    ) : (
      <Pressable
        ref={focusPartyOnce}
        style={[{ borderRadius: t.radius.lg }, NO_OUTLINE]}
        onPress={() => setPartyOpen(true)}
        disabled={fromSource}
        accessibilityRole="button"
        accessibilityState={{ disabled: fromSource }}
        accessibilityLabel={partyA11y}
      >
        {(state) => (
          <Card
            style={[
              { flexDirection: 'row', alignItems: 'center', gap: t.spacing.md },
              // Keyboard focus looks as hover does, not a thick outline.
              (state as WebPressState).hovered || keyboardFocused((state as WebPressState).focused) ? { borderColor: t.c.primary } : null,
            ]}
          >
            {party ? (
              partyDetails
            ) : (
              <>
                <View
                  style={{
                    width: 44,
                    height: 44,
                    borderRadius: 22,
                    backgroundColor: t.c.chip,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Icon name="account-plus-outline" size={22} color={t.c.primary} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text variant="body" weight="600">
                    {tr(isPurchase ? 'sales:editor.selectSupplier' : 'sales:editor.selectCustomer')}
                  </Text>
                  <Text variant="caption" tone="muted">{tr('sales:editor.partySearch')}</Text>
                </View>
              </>
            )}
            <Icon name="chevron-right" size={20} color={t.c.muted} />
          </Card>
        )}
      </Pressable>
    );
    // An issued invoice keeps its date when edited (the server holds it too): shown, not changed. A quote,
    // proforma or order, which posts nothing, may move within its financial year (the picker's range).
    const dateField = editingIssued && !UNPOSTED_KINDS.includes(kind) ? (
      <TextField
        label={tr('common:documentEditor.dateLabel', { kind: kindTitle })}
        value={formatDate(draft.date)}
        editable={false}
        icon="lock-outline"
        hint={kind === 'invoice' ? tr('sales:editor.dateKept') : tr('sales:editor.dateKeptKind', { kind: kindName })}
      />
    ) : (
      <DateField
        label={tr('common:documentEditor.dateLabel', { kind: kindTitle })}
        value={draft.date}
        // The due date (or validity) keeps its distance from the document date when that moves.
        onChange={(date) =>
          patch({
            date,
            ...(draft.dueDate && (kind === 'invoice' || kind === 'purchaseBill') ? { dueDate: addDaysISO(date, Math.max(0, daysBetween(draft.date, draft.dueDate))) } : {}),
            ...(draft.validUntil && (kind === 'quote' || kind === 'proforma') ? { validUntil: addDaysISO(date, Math.max(0, daysBetween(draft.date, draft.validUntil))) } : {}),
          })
        }
        required
        minimumDate={dateMin ? parseDate(dateMin) : undefined}
        maximumDate={dateMax ? parseDate(dateMax) : undefined}
        error={dateBeforeSource ?? dateBeforeOpeningStock ?? taxBeforeStart ?? dateClosed}
      />
    );
    const dueField =
      kind === 'invoice' || kind === 'purchaseBill' ? (
        <DateField
          label={tr('sales:editor.dueDate')}
          value={draft.dueDate ?? addDaysISO(draft.date, 30)}
          onChange={(dueDate) => patch({ dueDate })}
          minimumDate={parseDate(draft.date)}
          error={dueBeforeDate}
          hint={party ? tr('sales:editor.termsHint', { name: party.name, days: party.paymentTermsDays }) : undefined}
        />
      ) : null;
    const validField =
      kind === 'quote' || kind === 'proforma' ? (
        <DateField
          label={tr('sales:editor.validUntil')}
          value={draft.validUntil ?? addDaysISO(draft.date, 15)}
          onChange={(validUntil) => patch({ validUntil })}
          minimumDate={parseDate(draft.date)}
          error={validBeforeDate}
        />
      ) : null;
    // The date on the supplier's own bill or note, which GSTR-2B shows: the 2B match reads it, so a bill
    // entered days after it was issued still matches. Unset, the document's own date stands in.
    const supplierDateField = SUPPLIER_DATED_KINDS.includes(kind) ? (
      <DateField
        label={tr(kind === 'purchaseBill' ? 'sales:editor.supplierBillDate' : 'sales:editor.supplierDocDate')}
        value={draft.supplierDocDate ?? ''}
        onChange={(supplierDocDate) => patch({ supplierDocDate })}
        maximumDate={parseDate(draft.date)}
        hint={tr('sales:editor.supplierDocDateHint')}
        required={kind === 'purchaseBill'}
        error={
          draft.supplierDocDate && draft.supplierDocDate > draft.date
            ? tr('sales:editor.supplierDocDateAfter', { date: formatDate(draft.date) })
            : showFieldErrors && supplierDateMissing
              ? tr('sales:editor.supplierDocDateRequired')
              : undefined
        }
      />
    ) : null;
    const supplierDocField = isPurchase ? (
      <TextField
        label={tr('sales:editor.supplierDocNumber')}
        value={draft.supplierDocNumber}
        onChangeText={(supplierDocNumber) => patch({ supplierDocNumber })}
        placeholder={tr('sales:editor.supplierDocPlaceholder')}
        icon="pound"
      />
    ) : null;
    // The supplier's own bill, a PDF or photo kept on it: shown on the bill's page, not in the list.
    const billAttachmentField =
      kind === 'purchaseBill' ? <BillAttachmentField ids={draft.attachmentIds} onChange={(attachmentIds) => patch({ attachmentIds })} /> : null;
    const referenceField = (
      <TextField
        label={tr('sales:editor.reference')}
        value={draft.reference}
        onChangeText={(reference) => patch({ reference })}
        placeholder={tr('sales:editor.referencePlaceholder')}
        icon="link-variant"
      />
    );
    // The warehouse the goods go in or out of: offered when the branch has more than one this document may use.
    const warehouseField =
      warehouseKind && pickWarehouses ? (
        <PickerField
          label={isPurchase || kind === 'salesReturn' ? tr('sales:editor.warehouseIn') : tr('sales:editor.warehouseOut')}
          value={warehouse ? `${warehouse.name} (${warehouse.code})` : undefined}
          placeholder={tr('sales:line.pickWarehouse')}
          onPress={() => setWarehouseOpen(true)}
          icon="warehouse"
          hint={tr('sales:editor.warehouseHint')}
        />
      ) : null;
    // A stock-only return's branch is where the goods come back to; any other return or note keeps its invoice's.
    const branchField =
      branches.length > 1 ? (
        <PickerField
          label={stockOnly ? tr('sales:return.returnTo') : tr('sales:editor.branch')}
          value={branch?.name}
          onPress={() => setBranchOpen(true)}
          icon="warehouse"
          disabled={fromSource && !stockOnly}
          hint={stockOnly ? tr('sales:return.returnToHint') : undefined}
        />
      ) : null;
    // A stock-only return has no tax: no place of supply to show.
    const posField =
      taxContext.regime === 'GST' && !stockOnly ? (
        <PickerField
          disabled={fromSource}
          label={tr('sales:editor.placeOfSupply')}
          value={
            draft.placeOfSupplyStateCode === OTHER_COUNTRY_CODE
              ? otherCountryLabel
              : INDIAN_STATES.find((s) => s.code === draft.placeOfSupplyStateCode)?.name
          }
          onPress={() => setPosOpen(true)}
          icon="map-marker-outline"
          hint={
            crossBorder
              ? tr(crossBorder === 'sez' ? 'sales:editor.crossBorder.posHint' : 'sales:editor.crossBorder.abroadPosHint')
              : interState
                ? tr('sales:editor.interStateHint')
                : tr('sales:editor.intraStateHint')
          }
        />
      ) : null;
    const rateLine = `1 ${draft.currency} = ${Number(draft.exchangeRate.toFixed(4))} ${baseCurrency}`;
    // Multi-currency is a full-plan module; a document already in another currency still shows it.
    const currencyField =
      hasFx || draft.currency !== baseCurrency ? (
        <View style={{ gap: t.spacing.xs }}>
          <PickerField label={tr('sales:editor.currency')} value={draft.currency} onPress={() => setCurrencyOpen(true)} icon="cash-multiple" disabled={fromSource} />
          {/* A foreign currency's rate as a line under it, changed in a popup: the row never makes room for a rate field. */}
          {draft.currency !== baseCurrency ? (
            fromSource ? (
              // A return or note keeps its invoice's rate.
              <Text variant="caption" tone="muted">{rateLine}</Text>
            ) : (
              <Pressable onPress={() => setAdjusting('rate')} accessibilityRole="button" hitSlop={6} style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 5, opacity: pressed ? 0.6 : 1 })}>
                <Text variant="caption" tone="primary" weight="600">{`${rateLine} · ${tr('common:action.edit')}`}</Text>
                <Icon name="pencil-outline" size={12} color={t.c.primary} />
              </Pressable>
            )
          ) : null}
        </View>
      ) : null;
    // Why the goods came back: a stock-only return is approved only with one.
    const returnReasonField = stockOnly ? (
      <PickerField
        label={tr('sales:return.reason')}
        value={draft.returnReason ? tr(`sales:return.reasonOption.${draft.returnReason}`) : undefined}
        onPress={() => setReturnReasonOpen(true)}
        icon="text-box-outline"
        required
        error={markReason && !draft.returnReason ? tr('sales:return.reasonRequired') : undefined}
        hint={tr('sales:return.reasonHint')}
      />
    ) : null;
    const noteReasonField = isNote ? (
      <PickerField
        label={tr('sales:editor.noteReason')}
        value={draft.noteReason ? tr(`domain:noteReason.${draft.noteReason}`) : undefined}
        onPress={() => setReasonOpen(true)}
        icon="text-box-outline"
        required
        error={markReason && !draft.noteReason ? tr('sales:editor.noteReasonRequired') : undefined}
        hint={tr('sales:editor.noteReasonHint')}
      />
    ) : null;
    const isdField =
      kind === 'purchaseBill' && !imported && party?.taxId ? (
        <SwitchField label={tr('purchases:isd.label')} description={tr('purchases:isd.hint')} value={!!draft.isdInvoice} onValueChange={(isdInvoice) => patch({ isdInvoice })} />
      ) : null;
    // Ship to: off ships to the buyer (their shipping address, else billing); on names a consignee.
    const shipTo = draft.shipTo;
    const patchShip = (over: Partial<ShipTo['address']> & { name?: string; gstin?: string }) => {
      if (!shipTo) return;
      const { name, gstin, ...address } = over;
      patch({ shipTo: { ...shipTo, ...(name !== undefined && { name }), ...(gstin !== undefined && { gstin }), address: { ...shipTo.address, ...address } } });
    };
    const shipBlock = shipsTo && party ? (
      <View style={{ gap: t.spacing.sm }}>
        <SwitchField
          label={tr('sales:editor.shipTo.label')}
          description={tr(shipTo ? 'sales:editor.shipTo.onHint' : 'sales:editor.shipTo.offHint')}
          value={!!shipTo}
          onValueChange={(on) => {
            const from = party.shippingAddress?.line1 ? party.shippingAddress : party.billingAddress;
            patch({ shipTo: on ? { name: party.name, address: { line1: from?.line1 ?? '', line2: from?.line2, city: from?.city ?? '', state: from?.state ?? '', stateCode: from?.stateCode, postalCode: from?.postalCode ?? '', country: from?.country ?? 'IN' } } : undefined });
          }}
        />
        {shipTo ? (
          // Name and GSTIN, the street, then city, state and PIN: on a desktop and a phone alike.
          <>
            <FieldRow>
              <TextField label={tr('sales:editor.shipTo.name')} value={shipTo.name ?? ''} onChangeText={(name) => patchShip({ name })} icon="account-outline" maxLength={100} />
              <TextField
                label={tr('sales:editor.shipTo.gstin')}
                value={shipTo.gstin ?? ''}
                onChangeText={(gstin) => patchShip({ gstin: gstin.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 15) })}
                autoCapitalize="characters"
                maxLength={15}
                icon="card-account-details-outline"
                error={shipLive.gstin}
              />
            </FieldRow>
            <TextField label={tr('sales:editor.shipTo.address')} value={shipTo.address.line1} onChangeText={(line1) => patchShip({ line1 })} icon="map-marker-outline" required />
            <FieldRow>
              <TextField label={tr('sales:editor.shipTo.city')} value={shipTo.address.city} onChangeText={(city) => patchShip({ city })} required />
              <PickerField label={tr('sales:editor.shipTo.state')} value={shipTo.address.state} onPress={() => setShipStateOpen(true)} required />
              <TextField label={tr('sales:editor.shipTo.pin')} value={shipTo.address.postalCode} onChangeText={(postalCode) => patchShip({ postalCode: postalCode.replace(/\D/g, '').slice(0, 6) })} keyboardType="number-pad" error={shipLive.postalCode} required />
            </FieldRow>
          </>
        ) : null}
      </View>
    ) : null;
    const directNoteBlock = directNote ? (
      <View style={{ gap: t.spacing.sm }}>
        <Text variant="small" tone="muted" weight="500">
          {tr('sales:editor.noteGst.label')}
        </Text>
        <Segmented
          options={[
            { value: 'withGst', label: tr('sales:editor.noteGst.withGst') },
            { value: 'noGst', label: tr('sales:editor.noteGst.noGst') },
          ]}
          value={draft.noteGst ?? 'withGst'}
          onChange={(v) => patch({ noteGst: v as 'withGst' | 'noGst' })}
        />
        <Text variant="caption" tone="muted">
          {tr(draft.noteGst === 'noGst' ? 'sales:editor.noteGst.noGstHint' : 'sales:editor.noteGst.withGstHint')}
        </Text>
        {draft.noteGst !== 'noGst' ? (
          <FieldRow>
            <TextField
              label={tr(isPurchase ? 'sales:editor.noteGst.originalBill' : 'sales:editor.noteGst.originalInvoice')}
              value={draft.originalNumber ?? ''}
              onChangeText={(originalNumber) => patch({ originalNumber })}
              icon="file-document-outline"
              maxLength={40}
            />
            <DateField
              label={tr('sales:editor.noteGst.originalDate')}
              value={draft.originalDate ?? ''}
              onChange={(originalDate) => patch({ originalDate })}
              maximumDate={new Date()}
            />
          </FieldRow>
        ) : null}
      </View>
    ) : null;

    // Rows of equal columns on a desktop: three to a row, or four when that leaves no row short.
    const gridRows = (cells: React.ReactNode[]) => {
      const list = cells.filter(Boolean);
      const perRow = list.length % 3 === 0 || list.length % 4 !== 0 ? 3 : 4;
      const rows: React.ReactNode[][] = [];
      for (let i = 0; i < list.length; i += perRow) rows.push(list.slice(i, i + perRow));
      return rows.map((row, r) => (
        <View key={r} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: t.spacing.lg }}>
          {Array.from({ length: perRow }, (_, i) => (
            <View key={i} style={{ flex: 1, minWidth: 0 }}>
              {row[i] ?? null}
            </View>
          ))}
        </View>
      ));
    };
    const boeFields = [
      <TextField key="number" label={tr('purchases:boe.number')} value={boe.number} onChangeText={(number) => patchBoe({ number })} icon="file-certificate-outline" />,
      <DateField key="date" label={tr('purchases:boe.date')} value={boe.date} onChange={(date) => patchBoe({ date })} maximumDate={new Date()} />,
      <TextField key="port" label={tr('purchases:boe.port')} value={boe.portCode} onChangeText={(portCode) => patchBoe({ portCode: portCode.toUpperCase() })} maxLength={6} autoCapitalize="characters" icon="ferry" />,
      <AmountField key="assessable" label={tr('purchases:boe.assessable')} value={boeAmount(boe.assessableValue)} onChangeValue={(v) => patchBoe({ assessableValue: fromMajor(v || '0', baseCurrency) })} currency={baseCurrency} />,
      <AmountField key="igst" label={tr('purchases:boe.igst')} value={boeAmount(boe.igst)} onChangeValue={(v) => patchBoe({ igst: fromMajor(v || '0', baseCurrency) })} currency={baseCurrency} />,
      <AmountField key="cess" label={tr('purchases:boe.cess')} value={boeAmount(boe.cess)} onChangeValue={(v) => patchBoe({ cess: fromMajor(v || '0', baseCurrency) })} currency={baseCurrency} />,
    ];
    const boeBlock = showBillOfEntry ? (
      <View style={{ gap: t.spacing.sm }}>
        <Text variant="caption" tone="muted">{tr('purchases:boe.hint')}</Text>
        {desktop ? (
          <>
            <FieldRow>{boeFields.slice(0, 3)}</FieldRow>
            <FieldRow>{boeFields.slice(3)}</FieldRow>
          </>
        ) : (
          boeFields
        )}
      </View>
    ) : null;
    // An export invoice's shipping bill goes with where the goods are supplied.
    const shippingBillBlock = showShippingBill ? (
      <View style={{ gap: t.spacing.sm }}>
        <Text variant="caption" tone="muted">{tr('sales:shippingBill.hint')}</Text>
        {desktop ? <FieldRow>{shippingBillFields}</FieldRow> : shippingBillFields}
      </View>
    ) : null;

    // Where it is supplied, in what currency, from which branch and to which address: closed to one line,
    // open by itself when it holds what needs a look (a consignee, a bill of entry, a shipping bill, a field to fix).
    const supplyCells = [branchField, warehouseField, posField, currencyField];
    const posState = INDIAN_STATES.find((s) => s.code === draft.placeOfSupplyStateCode);
    const posName = posField
      ? draft.placeOfSupplyStateCode === OTHER_COUNTRY_CODE
        ? otherCountryLabel
        : posState
          ? `${posState.name} (${posState.code})`
          : undefined
      : undefined;
    const supplySummary = [
      posName,
      draft.currency,
      branchField ? branch?.name : undefined,
      warehouseField ? warehouse?.code : undefined,
      shipsTo && party ? (shipTo ? tr('sales:editor.fold.shipsTo', { name: shipTo.name || party.name }) : tr('sales:editor.fold.shipsToBilling')) : undefined,
    ]
      .filter(Boolean)
      .join(' · ');
    const supplyToFix = Object.values(shipLive).filter(Boolean).length + (portCodeError || (showFieldErrors && portMissing) ? 1 : 0);
    const supplyFold =
      supplyCells.some(Boolean) || crossBorderBlock || shipBlock || boeBlock || isdField || shippingBillBlock ? (
        <FoldRow
          title={tr(isPurchase ? 'sales:editor.fold.purchaseSupply' : 'sales:editor.fold.supply')}
          summary={supplySummary}
          open={!!shipTo || !!crossBorder || showBillOfEntry || showShippingBill || !!draft.isdInvoice || supplyToFix > 0}
          badge={supplyToFix ? { label: tr('sales:editor.fold.toFix', { count: supplyToFix }), tone: 'danger' } : undefined}
        >
          {desktop ? gridRows(supplyCells) : supplyCells}
          {/* An export's (or SEZ, or import) tax treatment, with where the goods go. */}
          {crossBorderBlock}
          {shipBlock}
          {boeBlock}
          {shippingBillBlock}
          {isdField}
        </FoldRow>
      ) : null;

    if (!desktop) {
      return (
        <View style={{ gap: t.spacing.lg }}>
          {partyCard}
          {dateField}
          {supplierDateField}
          {dueField}
          {validField}
          {supplierDocField}
          {referenceField}
          {billAttachmentField}
          {noteReasonField}
          {returnReasonField}
          {directNoteBlock}
          {supplyFold}
        </View>
      );
    }

    // A desktop: who across the top, then the document's dates and numbers, then where it is supplied.
    return (
      <View style={{ gap: t.spacing.lg }}>
        {partyCard}
        {gridRows([dateField, supplierDateField, dueField ?? validField ?? noteReasonField ?? returnReasonField, supplierDocField, referenceField, billAttachmentField])}
        {directNoteBlock}
        {supplyFold}
      </View>
    );
  };

  // Whether rates are typed with tax in them, for the whole document; a line can still differ.
  // A stock-only return has no rates, and a credit note from a return takes the invoice's.
  // On a desktop it sits in the items' heading; a phone keeps it above the lines.
  const showRates = draft.lines.length > 0 && taxContext.regime !== 'NONE' && !stockOnly && !fromReturn;
  const renderRatesSwitch = () => (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.md, flexWrap: 'wrap' }}>
      <Text variant="small" tone="muted" weight="500">
        {tr('sales:editor.amountsAre')}
      </Text>
      <View style={{ minWidth: 240 }}>
        <Segmented
          options={[
            { value: 'exclusive', label: tr('sales:editor.taxExclusive') },
            { value: 'inclusive', label: tr('sales:editor.taxInclusive') },
          ]}
          // Neither is picked while the lines disagree.
          value={inclusive === 'mixed' ? '' : inclusive}
          onChange={(v) => setPricesIncludeTax(v === 'inclusive')}
        />
      </View>
    </View>
  );
  const ratesMixed =
    inclusive === 'mixed' ? (
      <Text variant="caption" tone="warn">
        {tr('sales:editor.taxMixed')}
      </Text>
    ) : null;
  /* Select items (and a one-off line) are always here on the grid, lines or none: at the right of the What
     heading on a desktop. Elsewhere, with no lines yet, the empty state's own button is the one way to add;
     two would repeat. A credit note made from an invoice or a return credits what it carried: nothing is added to it. */
  const renderAddButtons = () =>
    (catalogueGrid || draft.lines.length > 0) && !noAddItems ? (
      catalogueGrid ? (
        // Select items opens the picker, where each tap on an item adds one more of it.
        <View style={{ flexDirection: 'row', gap: t.spacing.md }}>
          <Button title={tr('sales:editor.selectItems')} icon="format-list-checks" variant="secondary" size="sm" onPress={() => setItemOpen(true)} />
          {/* A line with no catalogue item, typed in the line editor; added only when saved there. */}
          <Button title={tr('sales:editor.oneOffLine')} icon="pencil-plus-outline" variant="secondary" size="sm" onPress={() => setEditingLine(newLineInclusive(blankLine(draft.currency, taxCategories), draft))} />
        </View>
      ) : (
        <Button title={tr('sales:editor.selectItems')} icon="format-list-checks" variant="secondary" onPress={() => setItemOpen(true)} fullWidth={!desktop} />
      )
    ) : null;

  const renderItems = () => (
    <View style={{ gap: t.spacing.md }}>
      {desktop ? null : renderAddButtons()}
      {fromReturn ? (
        <Text variant="caption" tone="muted">
          {tr('sales:return.linesFromReturn')}
        </Text>
      ) : null}

      {kind === 'invoice' ? <BillableExpenses partyId={draft.partyId ?? undefined} currency={draft.currency} documentId={documentId} lines={draft.lines} onAdd={addLine} /> : null}

      {showRates ? (
        desktop ? (
          ratesMixed
        ) : (
          <View style={{ gap: 4 }}>
            {renderRatesSwitch()}
            {ratesMixed}
          </View>
        )
      ) : null}

      {draft.lines.length === 0 ? (
        <Card padded={false}>
          <EmptyState
            icon="tag-outline"
            title={tr('sales:editor.noLines')}
            message={tr('sales:editor.noLinesBody')}
            actionLabel={noAddItems || catalogueGrid ? undefined : tr('sales:editor.selectItems')}
            onAction={noAddItems || catalogueGrid ? undefined : () => setItemOpen(true)}
            compact
          />
        </Card>
      ) : desktop ? (
        <LineGrid
          lines={draft.lines}
          currency={draft.currency}
          taxContext={docTaxContext}
          taxCategories={taxChoices}
          taxBlock={taxBlock}
          onUpdate={updateDocLine}
          onRemove={removeLine}
          onEdit={setEditingLine}
          // A line's item can be swapped from the catalogue; not on a return, a note made from its
          // invoice or a debit note's invoice items, whose lines answer to the document they came from.
          onChangeItem={
            sourceDoc || debitSplits || fromReturn || stockOnly
              ? undefined
              : (line) => {
                  setSwapLineId(line.id);
                  setItemOpen(true);
                }
          }
          maxQuantity={(line) => maxLineQty(line)}
          minQuantity={(line) => minNoteQty(line)}
          maxRateMinor={(line) => maxNoteRate(line)}
          purchase={isPurchase}
          note={isNote}
          focusLine={focusLine}
          stockOnly={stockOnly}
          readOnly={fromReturn}
          fullRate={fullRate}
          billedRate={debitSplits ? (line) => invoiceLineOf(line)?.unitPrice : undefined}
          quantityLocked={quantityLocked}
          taxLocked={taxLocked}
          stockOf={lineStock}
          warehouses={pickWarehouses}
          headerWarehouseId={warehouseId}
        />
      ) : stockOnly || fromReturn ? (
        <Card padded={false}>
          {draft.lines.map((line, i) => (
            <ReturnLineRow
              key={line.id}
              line={line}
              last={i === draft.lines.length - 1}
              stockOnly={stockOnly}
              currency={draft.currency}
              taxContext={docTaxContext}
              maxQuantity={maxLineQty(line)}
              onUpdate={fromReturn ? undefined : (p) => updateLine(line.id, p)}
              onRemove={fromReturn ? undefined : () => removeLine(line.id)}
            />
          ))}
        </Card>
      ) : (
        <Card padded={false}>
          {draft.lines.map((line, i) => {
            // After the line's discount, % or amount, as the totals work it out.
            const calc = calculateLine(line, draft.currency, docTaxContext);
            const lineTotal = subtract(calc.gross, calc.discount);
            const maxQty = maxLineQty(line);
            const minQty = minNoteQty(line);
            const stock = lineStock(line);
            return (
              <View key={line.id} style={{ borderBottomWidth: i < draft.lines.length - 1 ? 0.5 : 0, borderBottomColor: t.c.line }}>
                <Pressable
                  onPress={() => setEditingLine(line)}
                  accessibilityRole="button"
                  accessibilityLabel={tr('sales:editor.editLineNamed', { name: line.name })}
                  style={({ pressed }) => ({
                    flexDirection: 'row',
                    gap: t.spacing.md,
                    paddingHorizontal: t.spacing.lg,
                    paddingTop: t.spacing.lg,
                    paddingBottom: t.spacing.sm,
                    backgroundColor: pressed ? t.c.card2 : 'transparent',
                  })}
                >
                  <View style={{ flex: 1, gap: 5 }}>
                    <Text variant="body" weight="600" numberOfLines={1}>
                      {line.name || tr('sales:editor.untitledLine')}
                    </Text>
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 5 }}>
                      {/* An export without tax charges none on any line, whatever its item's rate. */}
                      <Badge label={docTaxContext.zeroRated ? formatPercent(0) : lineRateLabel(line)} tone="neutral" size="sm" />
                      {line.taxInclusive ? <Badge label={tr('sales:editor.inclusive')} tone="info" size="sm" /> : null}
                      {line.hsnCode ? <Badge label={`HSN ${line.hsnCode}`} tone="neutral" size="sm" /> : null}
                      {fullRate(line) ? <Badge label={tr('sales:line.fullRate')} tone="info" size="sm" /> : null}
                    </View>
                  </View>
                  <View style={{ alignItems: 'flex-end', gap: 4 }}>
                    <Text variant="body" weight="700" style={{ fontVariant: ['tabular-nums'] }}>
                      {formatMoney(lineTotal)}
                    </Text>
                    <Icon name="pencil-outline" size={15} color={t.c.muted} />
                  </View>
                </Pressable>
                {/* The quantity changes right here, outside the tap that opens the full editor. */}
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: t.spacing.sm,
                    paddingHorizontal: t.spacing.lg,
                    paddingBottom: t.spacing.lg,
                  }}
                >
                  {quantityLocked(line) ? (
                    // What the invoice billed, fixed: more of it is added on its new-supply row.
                    <Text variant="small" weight="600" style={{ fontVariant: ['tabular-nums'] }}>
                      {line.quantity}
                    </Text>
                  ) : (
                    <QuantityStepper
                      compact
                      // A debit note's new-supply row of an invoice item goes at 0; a new item stops at 1 (its menu removes it).
                      positive={!(debitSplits && fullRate(line) && !!invoiceLineOf(line))}
                      // A line just added takes the cursor on its quantity, with the keyboard open.
                      focusKey={focusLine?.id === line.id ? focusLine.at : undefined}
                      value={line.quantity}
                      onChange={(q) =>
                        q <= 0 && debitSplits && fullRate(line) && !!invoiceLineOf(line)
                          ? removeLine(line.id)
                          : updateDocLine(line.id, { quantity: Math.max(minQty ?? 0, maxQty !== undefined ? Math.min(q, maxQty) : q) })
                      }
                      min={minQty ?? 0}
                      max={maxQty}
                      decimals={unitDecimals(line.unit)}
                    />
                  )}
                  <Text variant="caption" tone="muted">
                    {unitShortName(line.unit)} × {formatMoney(line.unitPrice)}
                    {/* On a note the rate is a difference in rate, but for new supply on a debit note. */}
                    {isNote && !fullRate(line) ? ` ${tr('sales:line.rateDiff').toLowerCase()}` : ''}
                    {/* A debit note from an invoice: the invoice's rate beside the difference, as the grid shows it. */}
                    {debitSplits && !fullRate(line) && invoiceLineOf(line) ? ` · ${tr('sales:line.rate')} ${toAmountInput(invoiceLineOf(line)!.unitPrice)}` : ''}
                    {/* A fixed discount is in major units, whatever the currency's decimals. */}
                    {line.discountValue > 0
                      ? ` · −${line.discountMode === 'percent' ? formatPercent(line.discountValue) : formatMoney(fromMajor(String(line.discountValue), draft.currency))}`
                      : ''}
                  </Text>
                  {/* What the branch holds of the item, on a line of its own under the quantity. */}
                  {stock ? (
                    <Text variant="caption" tone={stock.tone} style={{ width: '100%' }}>
                      {stock.text}
                    </Text>
                  ) : null}
                </View>
              </View>
            );
          })}
        </Card>
      )}
      {/* Said under the lines, so it's clear why Continue (or finalising) waits. */}
      {linesIssue && draft.lines.length > 0 ? (
        <Text variant="caption" tone="bad">
          {linesIssue}
        </Text>
      ) : null}


      {/* A desktop has the full totals beside the lines, kept in view; a phone shows them here.
          A stock-only return has no money to total: its credit note carries it. */}
      {draft.lines.length > 0 && !desktop && !stockOnly ? (
        <Card>
          <TotalsPanel
            totals={totals}
            chargesLabel={chargesLabel}
            currency={draft.currency}
            baseCurrency={baseCurrency}
            exchangeRate={draft.exchangeRate}
            compact
            tds={tdsRow}
            itc={itcBreakup}
            cess={cessRows}
          />
        </Card>
      ) : null}
    </View>
  );

  // What changes the total: a discount on the total, the charges and the round off. Each is edited in a small
  // popup, opened from its link or from its own row in the totals (a pencil beside it); the totals show only
  // what it comes to, so the summary keeps its height.
  const hasDiscount = draft.documentDiscountValue > 0;
  const hasCharges = draft.charges.minor !== 0;
  const discountLabel =
    draft.documentDiscountMode === 'percent' ? `${tr('sales:editor.panel.addDiscount')} ${formatPercent(draft.documentDiscountValue)}` : tr('sales:editor.panel.addDiscount');
  const closeAdjust = () => setAdjusting(null);
  const openCharges = () => {
    setChargesText(String(toMajor(draft.charges) || ''));
    setChargeName({ kind: draft.chargesKind, label: draft.chargesLabel });
    setAdjusting('charges');
  };
  const applyCharges = () => {
    patch({ charges: fromMajor(chargesText || '0', draft.currency), chargesKind: chargeName.kind, chargesLabel: chargeName.label ?? null });
    closeAdjust();
  };
  // The popups' body: the sheet adds no side padding of its own.
  const adjustBody = { paddingHorizontal: t.spacing.lg, paddingTop: t.spacing.sm, paddingBottom: t.spacing.sm };
  const adjustFooter = (onRemove?: () => void, onDone: () => void = closeAdjust) => (
    <View style={{ width: '100%', flexDirection: 'row', alignItems: 'center', justifyContent: onRemove ? 'space-between' : 'flex-end', gap: t.spacing.md }}>
      {onRemove ? <Button title={tr('sales:editor.panel.remove')} variant="ghost" onPress={onRemove} /> : null}
      <Button title={tr('sales:editor.panel.done')} onPress={onDone} />
    </View>
  );
  // The links for what isn't set yet, above the total.
  const renderAdjust = () =>
    !hasDiscount || !hasCharges ? (
      <View style={{ flexDirection: 'row', gap: t.spacing.md, flexWrap: 'wrap', marginTop: 2 }}>
        {!hasDiscount ? (
          <Pressable onPress={() => setAdjusting('discount')} accessibilityRole="button" hitSlop={6}>
            <Text variant="small" tone="primary" weight="600">{`+ ${tr('sales:editor.panel.addDiscount')}`}</Text>
          </Pressable>
        ) : null}
        {!hasCharges ? (
          <Pressable onPress={openCharges} accessibilityRole="button" hitSlop={6}>
            <Text variant="small" tone="primary" weight="600">{`+ ${tr('sales:editor.panel.addCharges')}`}</Text>
          </Pressable>
        ) : null}
      </View>
    ) : null;
  // The round off as a row of the totals: on or off, automatic or typed, and what it comes to.
  const roundOffRow = (
    <Pressable
      onPress={() => setAdjusting('roundOff')}
      accessibilityRole="button"
      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, opacity: pressed ? 0.6 : 1 })}
    >
      {/* Blue, as the Discount and Charges links are: it opens its popup. */}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, flexShrink: 1 }}>
        <Text variant="small" tone="primary" weight="600">
          {draft.applyRoundOff
            ? `${tr('common:totals.roundOff')} · ${tr(draft.roundOffManual ? 'sales:editor.roundOffManual' : 'sales:editor.roundOffAuto')}`
            : tr('common:totals.roundOff')}
        </Text>
        <Icon name="pencil-outline" size={13} color={t.c.primary} />
      </View>
      <Text variant="small" weight="500" tone={draft.applyRoundOff ? 'default' : 'muted'} style={{ fontVariant: ['tabular-nums'] }}>
        {draft.applyRoundOff ? formatMoney(totals.roundOff, { signed: true }) : tr('sales:editor.panel.off')}
      </Text>
    </Pressable>
  );
  const renderAdjustPopups = () => (
    <>
      <Sheet
        visible={adjusting === 'rate'}
        onClose={closeAdjust}
        title={tr('common:totals.exchangeRate')}
        desktopWidth={420}
        contentStyle={adjustBody}
        footer={adjustFooter()}
      >
        <TextField
          label={`1 ${draft.currency} → ${baseCurrency}`}
          {...rateText}
          keyboardType="decimal-pad"
          icon="swap-horizontal"
          autoFocus
          hint={tr('sales:editor.rateStored')}
        />
      </Sheet>

      <Sheet
        visible={adjusting === 'discount'}
        onClose={closeAdjust}
        title={tr('sales:editor.discountOnTotal')}
        desktopWidth={420}
        contentStyle={adjustBody}
        footer={adjustFooter(
          hasDiscount
            ? () => {
                setDiscountText('');
                patch({ documentDiscountValue: 0 });
                closeAdjust();
              }
            : undefined,
        )}
      >
        <View style={{ gap: t.spacing.sm }}>
          <View style={{ flexDirection: 'row', gap: t.spacing.md, alignItems: 'stretch' }}>
            <Segmented
              options={[
                { value: 'percent', label: '%' },
                { value: 'amount', label: draft.currency },
              ]}
              value={draft.documentDiscountMode}
              onChange={(v) => patch({ documentDiscountMode: v as 'percent' | 'amount' })}
              style={{ width: 130, justifyContent: 'center' }}
            />
            <TextField
              value={discountText}
              onChangeText={(v) => {
                const clean = v.replace(/[^0-9.]/g, '');
                setDiscountText(clean);
                patch({ documentDiscountValue: Number(clean) || 0 });
              }}
              keyboardType="decimal-pad"
              placeholder="0"
              autoFocus
              accessibilityLabel={`${tr('sales:editor.discountOnTotal')} (${draft.documentDiscountMode === 'percent' ? '%' : draft.currency})`}
              containerStyle={{ flex: 1 }}
            />
          </View>
          {hasDiscount ? (
            <Text variant="caption" tone="muted">
              {`− ${formatMoney(totals.documentDiscount)}`}
            </Text>
          ) : null}
        </View>
      </Sheet>

      <Sheet
        visible={adjusting === 'charges'}
        onClose={closeAdjust}
        title={tr('sales:editor.chargesFor')}
        desktopWidth={420}
        contentStyle={adjustBody}
        footer={adjustFooter(
          hasCharges
            ? () => {
                setChargesText('');
                patch({ charges: zero(draft.currency) });
                closeAdjust();
              }
            : undefined,
          applyCharges,
        )}
      >
        <View style={{ gap: t.spacing.md }}>
          {/* What the charges are for, printed as their name. */}
          <PickerField label={tr('sales:editor.chargesFor')} value={pendingChargesLabel} onPress={() => setChargesKindOpen(true)} icon="truck-delivery-outline" />
          <AmountField
            label={pendingChargesLabel}
            value={chargesText}
            onChangeValue={setChargesText}
            currency={draft.currency}
            // From CHARGES_TAXED_FROM the charges are part of the taxable value (RULES 1.10).
            hint={tr(draft.date >= CHARGES_TAXED_FROM ? 'sales:editor.otherChargesTaxedHint' : 'sales:editor.otherChargesHint')}
            allowNegative
          />
        </View>
      </Sheet>

      <Sheet visible={adjusting === 'roundOff'} onClose={closeAdjust} title={tr('common:totals.roundOff')} desktopWidth={420} contentStyle={adjustBody} footer={adjustFooter()}>
        <View style={{ gap: t.spacing.md }}>
          <SwitchField label={tr('sales:editor.roundOff')} description={tr('sales:editor.roundOffHint')} value={draft.applyRoundOff} onValueChange={(applyRoundOff) => patch({ applyRoundOff })} />
          {draft.applyRoundOff ? (
            <Segmented
              options={[
                { value: 'auto', label: tr('sales:editor.roundOffAuto') },
                { value: 'manual', label: tr('sales:editor.roundOffManual') },
              ]}
              value={draft.roundOffManual ? 'manual' : 'auto'}
              onChange={(v) => {
                if (v === 'auto') {
                  setRoundOffText('');
                  patch({ roundOffManual: undefined });
                } else {
                  // Start from the automatic adjustment so switching changes nothing until edited.
                  const start = money(totals.roundOff.minor, draft.currency);
                  setRoundOffText(String(toMajor(start)));
                  patch({ roundOffManual: start });
                }
              }}
            />
          ) : null}
          {draft.applyRoundOff && draft.roundOffManual ? (
            <AmountField
              label={tr('sales:editor.roundOffAmount')}
              value={roundOffText}
              onChangeValue={(v) => {
                setRoundOffText(v);
                patch({ roundOffManual: fromMajor(v || '0', draft.currency) });
              }}
              currency={draft.currency}
              hint={tr('sales:editor.roundOffAmountHint')}
              error={roundOffError}
              allowNegative
            />
          ) : null}
          {draft.applyRoundOff ? (
            <Text variant="small" tone="muted">
              {`${tr('common:totals.roundOff')}: ${formatMoney(totals.roundOff, { signed: true })}`}
            </Text>
          ) : null}
        </View>
      </Sheet>
    </>
  );
  // The totals with all of the above: the same on the desktop's summary and a phone's.
  const editableTotals = (compact?: boolean) => (
    <TotalsPanel
      totals={totals}
      chargesLabel={chargesLabel}
      currency={draft.currency}
      baseCurrency={baseCurrency}
      exchangeRate={draft.exchangeRate}
      compact={compact}
      tds={tdsRow}
      itc={itcBreakup}
      cess={cessRows}
      adjust={renderAdjust()}
      onEditDiscount={() => setAdjusting('discount')}
      discountLabel={discountLabel}
      onEditCharges={openCharges}
      roundOff={roundOffRow}
    />
  );
  // Where the customer pays: the company's account, as the PDF prints it, in one line under the totals.
  // Set in settings, not per document.
  const bankLine =
    kind === 'invoice' || kind === 'quote' || kind === 'proforma' || kind === 'salesOrder' ? (
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm, borderTopWidth: 1, borderTopColor: t.c.line, paddingTop: t.spacing.sm, marginTop: t.spacing.md }}>
        <Icon name="bank-outline" size={16} color={company?.bankDetails ? t.c.muted : t.c.warn} />
        <Text variant="caption" tone={company?.bankDetails ? 'muted' : 'warn'} numberOfLines={2} style={{ flex: 1 }}>
          {company?.bankDetails
            ? [
                `${tr('sales:editor.bankCard')} ${[company.bankDetails.bankName, company.bankDetails.accountNumber ? `•••• ${company.bankDetails.accountNumber.slice(-4)}` : undefined].filter(Boolean).join(' ')}`,
                company.bankDetails.upiId && draft.currency === 'INR' && kind === 'invoice' ? tr('sales:editor.panel.upiQr') : undefined,
              ]
                .filter(Boolean)
                .join(' · ')
            : tr('sales:editor.bankNone')}
        </Text>
        <Button
          title={company?.bankDetails ? tr('sales:editor.panel.bankChange') : tr('sales:editor.bankAdd')}
          variant="ghost"
          size="sm"
          onPress={() => router.push('/(app)/settings/company')}
        />
      </View>
    ) : null;

  // A vehicle goes with goods on the move; Free keeps no vehicles.
  // Only when there is a vehicle to pick (or one is already set): the field shows nothing otherwise,
  // and More Details opened onto an empty panel for it.
  const transportField = VEHICLE_KINDS.includes(kind) && hasVehicles(plan) && (vehicles.length > 0 || !!draft.vehicleId) ? <VehicleField value={draft.vehicleId} onChange={(vehicleId) => patch({ vehicleId })} /> : null;

  const renderExtras = () => {
    // Tax: reverse charge, TDS and TCS, closed to one line; open by itself when any of them is on,
    // the party's own TDS section included.
    const rcApplies = taxContext.regime === 'GST' && TAX_KINDS.includes(kind) && !stockOnly;
    const tdsCode = billTds ? (draft.tdsSection ?? party?.tdsSection) : saleSection;
    const tdsOn = (billTds || saleTds) && !!tdsCode && tdsCode !== 'none';
    const tcsApplies = kind === 'invoice' && hasTcs && tcsAskedOn(draft.date);
    const tcsOn = tcsApplies && !!draft.tcsSection && draft.tcsSection !== 'none';
    // The rate as the totals use it: the bill's from what it keeps back, the invoice's as typed or expected.
    const tdsRate = billTds ? draftTds?.rate : (expectedTds?.rate ?? draft.tdsRate);
    const tdsName = tdsOn ? (tdsSection(tdsCode!)?.label ?? tdsCode) : undefined;
    const taxSummary = [
      rcApplies ? tr(draft.reverseCharge ? 'sales:editor.fold.reverseCharge' : 'sales:editor.fold.noReverseCharge') : undefined,
      billTds || saleTds
        ? tdsOn
          ? tdsRate !== undefined
            ? tr('sales:editor.fold.tdsRate', { section: tdsName, rate: formatPercent(tdsRate) })
            : tr('sales:editor.fold.tds', { section: tdsName })
          : tr('sales:editor.fold.noTds')
        : undefined,
      tcsApplies ? (tcsOn ? tr('sales:editor.fold.tcs', { section: tcsSection(draft.tcsSection!)?.label ?? draft.tcsSection }) : tr('sales:editor.fold.noTcs')) : undefined,
    ]
      .filter(Boolean)
      .join(' · ');
    const tdsFromParty = tdsOn && draft.tdsSection === undefined;

    // Notes and terms: open by itself once either holds more than the business's default terms.
    const defaultTerms = tr('sales:editor.defaultTerms');
    const ownTerms = !!draft.terms.trim() && draft.terms !== defaultTerms;
    const notesSummary = [
      tr(draft.notes.trim() ? 'sales:editor.fold.notesAdded' : 'sales:editor.fold.noNotes'),
      tr(!draft.terms.trim() ? 'sales:editor.fold.noTerms' : ownTerms ? 'sales:editor.fold.ownTerms' : 'sales:editor.fold.defaultTerms'),
    ].join(' · ');

    // Cost centre, vehicle and the business's own fields: open by itself when one is filled in, or one needs fixing.
    const showCentre = hasCostCentres || !!draft.costCentreId;
    const filled = (v: unknown) => v !== undefined && v !== null && v !== '' && v !== false;
    const filledCount = (draft.costCentreId ? 1 : 0) + (transportField && draft.vehicleId ? 1 : 0) + documentFields.filter((f) => filled(draft.customFields?.[f.id])).length;
    const moreToFix = showFieldErrors ? Object.keys(fieldErrors).length : 0;
    // The vehicle picked, by its number, so the closed line says which.
    const vehicleNumber = transportField && draft.vehicleId ? vehicles.find((v) => v.id === draft.vehicleId)?.registration : undefined;
    const moreSummary = [
      [
        showCentre ? tr('sales:editor.fold.costCentre') : undefined,
        transportField ? (vehicleNumber ? tr('sales:editor.fold.vehicleNumber', { number: vehicleNumber }) : tr('sales:editor.fold.vehicle')) : undefined,
        documentFields.length ? tr('sales:editor.fold.customFields') : undefined,
      ]
        .filter(Boolean)
        .join(', '),
      filledCount ? tr('sales:editor.fold.filled', { count: filledCount }) : tr('sales:editor.fold.nothingFilled'),
    ].join(' · ');
    const moreFold =
      showCentre || transportField || documentFields.length ? (
        <FoldRow
          title={tr('sales:editor.fold.more')}
          summary={moreSummary}
          open={filledCount > 0 || moreToFix > 0}
          badge={moreToFix ? { label: tr('sales:editor.fold.toFix', { count: moreToFix }), tone: 'danger' } : undefined}
        >
          {desktop ? (
            <FieldGrid items={[showCentre ? <CostCentreField value={draft.costCentreId} onChange={(costCentreId) => patch({ costCentreId })} /> : null, transportField]} />
          ) : (
            <>
              {showCentre ? <CostCentreField value={draft.costCentreId} onChange={(costCentreId) => patch({ costCentreId })} /> : null}
              {transportField}
            </>
          )}
          <CustomFieldsSection entity="document" values={draft.customFields ?? {}} onChange={(customFields) => patch({ customFields })} errors={showFieldErrors ? fieldErrors : undefined} />
        </FoldRow>
      ) : null;

    return (
    <View style={{ gap: t.spacing.lg }}>
      {rcApplies || billTds || saleTds || tcsApplies ? (
      <FoldRow
        title={tr('sales:editor.fold.tax')}
        summary={taxSummary}
        open={!!draft.reverseCharge || tdsOn || tcsOn}
        badge={tdsFromParty ? { label: tr('sales:editor.fold.partyDefault'), tone: 'info' } : undefined}
      >
      {/* Reverse charge, TDS kept on a bill, TDS a customer deducts and its rate, TCS on an invoice: fields across the row on a desktop. */}
      <FieldGrid
        items={[
          rcApplies ? (
            <SwitchField
              boxed={{ on: tr('sales:editor.fold.reverseCharge'), off: tr('sales:editor.fold.noReverseCharge') }}
              label={tr('sales:editor.reverseCharge')}
              description={tr(isPurchase ? 'sales:editor.reverseChargeBillHint' : 'sales:editor.reverseChargeSaleHint')}
              value={!!draft.reverseCharge}
              onValueChange={(reverseCharge) => patch({ reverseCharge })}
              // A return or note is under reverse charge exactly when its invoice was.
              disabled={fromSource}
            />
          ) : null,
          billTds ? (
            <View style={{ gap: t.spacing.xs }}>
              <PickerField
                label={tr('purchases:tds.section')}
                value={tdsSectionLabel(draft.tdsSection ?? parties.find((p) => p.id === draft.partyId)?.tdsSection)}
                onPress={() => setTdsOpen(true)}
                icon="bank-minus"
                hint={draftTds ? tr('purchases:tds.willKeep', { amount: formatMoney(draftTds.amount), rate: formatPercent(draftTds.rate) }) : tr('purchases:tds.hint')}
              />
              {/* Without a TAN nothing is kept back: say so where the section is chosen, with the way to add one. */}
              {!company?.tan && (draft.tdsSection ?? parties.find((p) => p.id === draft.partyId)?.tdsSection ?? 'none') !== 'none' ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm, flexWrap: 'wrap' }}>
                  <Text variant="caption" tone="warn" style={{ flex: 1, minWidth: 180 }}>
                    {tr('purchases:tds.needsTan')}
                  </Text>
                  <Button title={tr('purchases:tds.addTan')} variant="ghost" size="sm" icon="office-building-cog-outline" onPress={() => router.push('/(app)/settings/company')} />
                </View>
              ) : null}
            </View>
          ) : null,
          saleTds ? (
            <PickerField
              label={tr('sales:tds.section')}
              value={tdsSectionLabel(saleSection)}
              onPress={() => setTdsOpen(true)}
              icon="bank-plus"
              hint={expectedTds ? tr('sales:tds.willDeduct', { amount: formatMoney(expectedTds.amount), net: formatMoney(subtract(totals.grandTotal, expectedTds.amount)) }) : tr('sales:tds.hint')}
            />
          ) : null,
          saleTds && saleSection && saleSection !== 'none' ? (
            <TextField
              label={tr('sales:tds.rate')}
              value={draft.tdsRate !== undefined ? String(draft.tdsRate) : ''}
              onChangeText={(v) => {
                const clean = v.replace(/[^0-9.]/g, '');
                patch({ tdsRate: clean === '' ? undefined : Math.min(Number(clean) || 0, 100) });
              }}
              placeholder={expectedTds ? String(expectedTds.rate) : '0'}
              keyboardType="decimal-pad"
              icon="percent-outline"
              hint={tr('sales:tds.rateHint')}
            />
          ) : null,
          kind === 'invoice' && hasTcs && tcsAskedOn(draft.date) ? (
            <PickerField
              label={tr('sales:tcs.section')}
              value={draft.tcsSection && draft.tcsSection !== 'none' ? `${tcsSection(draft.tcsSection)?.label ?? draft.tcsSection} · ${tcsSection(draft.tcsSection)?.nature ?? ''}` : tr('sales:tcs.none')}
              onPress={() => setTcsOpen(true)}
              icon="cash-plus"
              hint={totals.tcs ? tr('sales:tcs.willCollect', { amount: formatMoney(totals.tcs) }) : tr('sales:tcs.hint')}
            />
          ) : null,
        ]}
      />
      </FoldRow>
      ) : null}
      <FoldRow title={tr('sales:editor.fold.notesTerms')} summary={notesSummary} open={!!draft.notes.trim() || ownTerms}>
        <FieldRow>
          <TextField
            label={tr('sales:editor.notes')}
            value={draft.notes}
            onChangeText={(notes) => patch({ notes })}
            hint={tr('sales:editor.notesHint')}
            multiline
          />

          <TextField
            label={tr('sales:editor.terms')}
            value={draft.terms}
            onChangeText={(terms) => patch({ terms })}
            placeholder={tr('sales:editor.termsPlaceholder')}
            multiline
          />
        </FieldRow>
      </FoldRow>

      {moreFold}

      {/* A desktop keeps the totals in the summary beside the form; shown here too, they'd be there twice. */}
      {desktop || stockOnly ? null : (
        <Card>
          {editableTotals(true)}
          {bankLine}
        </Card>
      )}
    </View>
    );
  };

  const renderReview = () => (
    <View style={{ gap: t.spacing.lg }}>
      <Card style={{ gap: t.spacing.md }}>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <View style={{ gap: 3 }}>
            <Text variant="caption" tone="muted">
              {tr('common:documentEditor.numberLabel', { kind: kindTitle })}
            </Text>
            <Text variant="title" weight="700">
              {/* An issued document keeps its number; a draft gets one when it is finalised. */}
              {existing && isFinalized(existing.status) ? existing.number : numberingOn ? (voucher?.next ?? '—') : documentId ? tr('common:documentList.draftNumber') : nextNumberFor(kind as never)}
            </Text>
          </View>
          <Badge label={taxBadge} tone="info" />
        </View>

        {numbering?.enabled ? (
          <View style={{ gap: t.spacing.xs }}>
            {numbering.voucherTypes.length ? (
              <PickerField
                label={tr('sales:editor.voucherType')}
                value={voucher?.name}
                placeholder={tr('sales:editor.pickVoucherType')}
                onPress={() => setVoucherOpen(true)}
                disabled={numbering.mode === 'only'}
                required
                icon="format-list-numbered"
                hint={voucher?.sharedFrom ? tr('sales:editor.sharedFrom', { branch: voucher.sharedFrom }) : undefined}
              />
            ) : (
              <Text variant="caption" tone="bad">{tr('sales:editor.numberingMissing', { branch: branch?.name ?? '' })}</Text>
            )}
            {voucher?.state === 'last' ? <Text variant="caption" tone="warn">{tr('sales:editor.numberLast')}</Text> : null}
            {voucher?.state === 'full' ? <Text variant="caption" tone="bad">{tr('sales:editor.numberFull')}</Text> : null}
            {voucher?.lastDate && draft.date < voucher.lastDate ? (
              <Text variant="caption" tone="warn">{tr('sales:editor.dateBeforeLastNumber', { date: formatDate(voucher.lastDate) })}</Text>
            ) : null}
            <SelectSheet
              visible={voucherOpen}
              onClose={() => setVoucherOpen(false)}
              title={tr('sales:editor.voucherType')}
              options={numbering.voucherTypes.map((v) => ({ value: v.voucherTypeId, label: v.name, trailing: v.next }))}
              value={voucherTypeId ?? ''}
              onSelect={(id) => patch({ voucherTypeId: id })}
              searchable={false}
            />
          </View>
        ) : null}

        <View style={{ height: 1, backgroundColor: t.c.line }} />

        {[
          { label: tr(isPurchase ? 'common:table.supplier' : 'common:table.customer'), value: party?.name ?? '—' },
          { label: tr('common:table.date'), value: formatDate(draft.date) },
          ...(draft.dueDate ? [{ label: tr('common:table.due'), value: formatDate(draft.dueDate) }] : []),
          ...(draft.validUntil ? [{ label: tr('sales:editor.validUntil'), value: formatDate(draft.validUntil) }] : []),
          { label: stockOnly ? tr('sales:return.returnTo') : tr('sales:editor.branch'), value: branch?.name ?? '—' },
          { label: tr('sales:editor.lines'), value: String(draft.lines.length) },
          ...(shipsTo && draft.shipTo ? [{ label: tr('sales:editor.panel.shipsTo'), value: draft.shipTo.address.city || draft.shipTo.name || '—' }] : []),
          ...(stockOnly ? [{ label: tr('sales:return.reason'), value: draft.returnReason ? tr(`sales:return.reasonOption.${draft.returnReason}`) : '—' }] : []),
        ].map((r) => (
          <View key={r.label} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
            <Text variant="small" tone="muted">
              {r.label}
            </Text>
            <Text variant="small" weight="600">
              {r.value}
            </Text>
          </View>
        ))}
      </Card>

      {stockOnly ? null : (
      <Card>
        {editableTotals()}
        {bankLine}
      </Card>
      )}

      {/* Shown on the draft too, not only when finalising; a desktop shows it above the form. */}
      {creditNotice && !desktop ? (
        <Card variant="flat" style={{ flexDirection: 'row', gap: t.spacing.md }}>
          <Icon name={creditBlocked ? 'cancel' : 'alert-outline'} size={19} color={creditBlocked ? t.c.bad : t.c.warn} />
          <Text variant="caption" tone={creditBlocked ? 'bad' : 'warn'} style={{ flex: 1, lineHeight: 18 }}>
            {creditNotice}
          </Text>
        </Card>
      ) : null}

      {/* A desktop says this in the finalise button's menu and keeps the summary short. */}
      {desktop ? null : (
      <Card variant="flat" style={{ flexDirection: 'row', gap: t.spacing.md }}>
        <Icon name="information-outline" size={19} color={t.c.muted} />
        <Text variant="caption" tone="muted" style={{ flex: 1, lineHeight: 18 }}>
          {/* Every kind that moves stock: returns and receipts as well as invoices and deliveries. */}
          {tr(movesStock && hasInventory ? 'sales:editor.finaliseNoteStock' : 'sales:editor.finaliseNote')}
        </Text>
      </Card>
      )}
    </View>
  );

  const swapLine = swapLineId ? draft.lines.find((l) => l.id === swapLineId) : undefined;
  /**
   * A line's item swapped for another from the catalogue: the new item's name, HSN, unit, rate and tax,
   * priced in the document's currency as an added line is; the quantity typed stays. An item already on
   * another line isn't put on twice: that line takes the cursor instead.
   */
  const swapItem = (lineId: string, itemId: string) => {
    const old = draft.lines.find((l) => l.id === lineId);
    const item = items.find((i) => i.id === itemId);
    if (!old || !item || old.itemId === itemId) return;
    const other = draft.lines.find((l) => l.itemId === itemId);
    if (other) {
      toast.show(tr('sales:editor.itemAlreadyOn', { name: item.name, n: draft.lines.indexOf(other) + 1 }));
      setFocusLine((prev) => ({ id: other.id, at: (prev?.at ?? 0) + 1 }));
      return;
    }
    const made = lineFromItem(item, isPurchase, taxCategories);
    const priced = { ...made, unitPrice: reprice(made.unitPrice, draft.currency, 1, draft.exchangeRate) };
    const next = { ...newLineInclusive(noteStart(priced), draft), id: old.id, quantity: old.quantity || made.quantity };
    setDraft((d) => ({ ...d, lines: d.lines.map((l) => (l.id === old.id ? next : l)) }));
    setFocusLine((prev) => ({ id: old.id, at: (prev?.at ?? 0) + 1 }));
  };

  // Finalising waits on the party, a line and a note's reason; Save & send sits in the finalise button's menu.
  const finaliseOff = saveHeld || !draft.partyId || draft.lines.length === 0 || reasonMissing;
  const sendInMenu = !editingIssued && canSend && !onSaved;
  /**
   * On the desktop grid, Select items and One-off line sit beside the What heading. Only where items come
   * from the catalogue: a return, a note against its invoice or a stock-only return picks from what it answers to.
   */
  const catalogueGrid = desktop && !noAddItems && !(sourceDoc || debitSplits || fromReturn || stockOnly);
  return (
    <KeyboardAvoidingView
      style={{ flex: 1 }}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      {/* The whole page column, so the page header's buttons line up with the summary beside the form. */}
      <FormContainer wide style={desktop ? { maxWidth: '100%' } : undefined}>
        {desktop ? (
          <>
            <Stack.Screen
              options={{
                headerRight: () => (
                  editingIssued ? (
                    <Button shortcut="S" title={tr('sales:editor.saveChanges')} icon="content-save-outline" onPress={() => void save(false)} loading={saving} disabled={saveHeld || nothingToSave || !draft.partyId || draft.lines.length === 0} />
                  ) : (
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm }}>
                    <Button shortcut="S" title={tr('sales:editor.saveDraft')} variant="ghost" onPress={() => void save(false)} loading={saving} disabled={saveHeld || nothingToSave || !draft.partyId} />
                    {/* Finalise, with Save & send in the menu beside it. */}
                    <View style={{ flexDirection: 'row', alignItems: 'stretch' }}>
                      <Button
                        shortcut="Enter"
                        title={finaliseLabel}
                        icon="check-decagram-outline"
                        onPress={() => {
                          setSendAfter(false);
                          requestFinalize();
                        }}
                        loading={saving}
                        disabled={finaliseOff}
                        style={sendInMenu ? { borderTopRightRadius: 0, borderBottomRightRadius: 0 } : undefined}
                      />
                      {sendInMenu ? (
                        <View ref={setSaveAnchor} collapsable={false} style={{ marginLeft: 1 }}>
                          <Pressable
                            onPress={openSaveMenu}
                            disabled={finaliseOff}
                            accessibilityRole="button"
                            accessibilityLabel={tr('sales:editor.saveOptions')}
                            accessibilityState={{ disabled: finaliseOff, expanded: !!saveRect }}
                            style={({ pressed }) => ({
                              flex: 1,
                              paddingHorizontal: 10,
                              alignItems: 'center',
                              justifyContent: 'center',
                              borderTopRightRadius: t.radius.md,
                              borderBottomRightRadius: t.radius.md,
                              backgroundColor: pressed ? t.c.primaryPressed : t.c.primary,
                              opacity: finaliseOff ? 0.5 : 1,
                            })}
                          >
                            <Icon name="chevron-down" size={18} color={t.c.onPrimary} />
                          </Pressable>
                        </View>
                      ) : null}
                    </View>
                  </View>
                  )
                ),
              }}
            />
            <ScrollView
              // Room at the end so the last of the summary can scroll clear of Save & send.
              contentContainerStyle={{ paddingHorizontal: t.spacing.lg, paddingBottom: t.spacing.xxxl * 2 }}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={SHOW_SCROLLBAR}
            >
              <SplitPane
                sideWidth={360}
                // The totals and what's left to fill in stay beside a long list of lines.
                stickySide
                main={
                  <View style={{ gap: t.spacing.xl }}>
                    {/* Above the form, not in the summary, so the summary keeps its height. */}
                    {creditNotice ? (
                      <Card variant="flat" style={{ flexDirection: 'row', gap: t.spacing.md, borderWidth: 1, borderColor: creditBlocked ? t.c.bad : t.c.warn }}>
                        <Icon name={creditBlocked ? 'cancel' : 'alert-outline'} size={19} color={creditBlocked ? t.c.bad : t.c.warn} />
                        <Text variant="small" tone={creditBlocked ? 'bad' : 'warn'} style={{ flex: 1 }}>
                          {creditNotice}
                        </Text>
                      </Card>
                    ) : null}
                    {(
                      [
                        ['who', renderParty()],
                        ['what', renderItems()],
                        ['taxTerms', renderExtras()],
                      ] as const
                    ).map(([key, body]) => (
                      <View key={key} style={{ gap: t.spacing.sm }}>
                        {/* What's heading carries the rates switch, saving it a row of its own. */}
                        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: t.spacing.md, flexWrap: 'wrap', minHeight: 36 }}>
                          <Text variant="caption" tone="muted" weight="700" style={{ textTransform: 'uppercase', letterSpacing: 0.8 }}>
                            {tr(`sales:editor.section.${key}`)}
                          </Text>
                          {/* The rates switch and the buttons that add lines, at the right of the What heading. */}
                          {key === 'what' ? (
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.lg, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                              {showRates ? renderRatesSwitch() : null}
                              {renderAddButtons()}
                            </View>
                          ) : null}
                        </View>
                        <Card>{body}</Card>
                      </View>
                    ))}
                  </View>
                }
                side={renderReview()}
              />
            </ScrollView>
            <Menu anchor={saveRect} onClose={closeSaveMenu} align="right" width={300}>
              <MenuItem
                icon="check-decagram-outline"
                label={finaliseLabel}
                description={tr('sales:editor.finaliseHint')}
                onPress={() => {
                  closeSaveMenu();
                  setSendAfter(false);
                  requestFinalize();
                }}
              />
              <MenuItem
                icon="email-fast-outline"
                label={tr('sales:editor.saveAndSend')}
                description={tr('sales:editor.saveAndSendHint')}
                onPress={() => {
                  closeSaveMenu();
                  setSendAfter(true);
                  requestFinalize();
                }}
              />
            </Menu>
          </>
        ) : (
          <>
          {/* A draft can be kept from any step, not only the last; the last has it in the footer. */}
          <Stack.Screen
            options={{
              headerRight:
                step < STEPS.length - 1 && !editingIssued
                  ? () => <Button title={tr('sales:editor.saveDraft')} variant="ghost" size="sm" onPress={() => void save(false)} loading={saving} disabled={saveHeld || nothingToSave || !draft.partyId} />
                  : undefined,
            }}
          />
          <View style={{ paddingHorizontal: t.spacing.lg, paddingTop: t.spacing.md, paddingBottom: t.spacing.sm }}>
            <Stepper steps={STEPS.map((k) => tr(`common:editorStep.${k}` as 'common:editorStep.party'))} current={step} />
          </View>

          <ScrollView
            contentContainerStyle={{ padding: t.spacing.lg, paddingBottom: t.spacing.xxxl }}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={SHOW_SCROLLBAR}
          >
            {step === 0 ? renderParty() : step === 1 ? renderItems() : step === 2 ? renderExtras() : renderReview()}
          </ScrollView>

          <View
            onLayout={onFooterLayout}
            style={{
              paddingHorizontal: t.spacing.lg,
              paddingTop: t.spacing.md,
              paddingBottom: insets.bottom + t.spacing.md,
              borderTopWidth: 1,
              borderTopColor: t.c.line,
              backgroundColor: t.c.paper,
              gap: t.spacing.sm,
            }}
          >
            {draft.lines.length > 0 && !stockOnly ? (
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginBottom: 2 }}>
                <Text variant="caption" tone="muted">{tr('sales:editor.total')}</Text>
                <Text variant="title" weight="700">
                  {formatMoney(totals.grandTotal)}
                </Text>
              </View>
            ) : null}

            {/* Save & send, as on a desktop: finalised, then emailed from the document. */}
            {step === STEPS.length - 1 && !editingIssued && canSend && !onSaved ? (
              <Button
                title={tr('sales:editor.saveAndSend')}
                icon="email-fast-outline"
                variant="secondary"
                onPress={() => {
                  setSendAfter(true);
                  requestFinalize();
                }}
                loading={saving}
                disabled={saveHeld || !draft.partyId || draft.lines.length === 0}
                fullWidth
              />
            ) : null}
            <View style={{ flexDirection: 'row', gap: t.spacing.md }}>
              {step > 0 ? (
                <Button title={tr('sales:editor.back')} variant="ghost" onPress={() => setStep((s) => s - 1)} style={{ flex: 1 }} />
              ) : null}
              {step < STEPS.length - 1 ? (
                <Button
                  title={tr('sales:editor.continue')}
                  onPress={() => setStep((s) => s + 1)}
                  disabled={!canAdvance}
                  style={{ flex: 2 }}
                />
              ) : (
                editingIssued ? (
                  <Button shortcut="S" title={tr('sales:editor.saveChanges')} onPress={() => void save(false)} loading={saving} disabled={saveHeld || nothingToSave} style={{ flex: 1 }} />
                ) : (
                <>
                  <Button shortcut="S" title={tr('sales:editor.saveDraft')} variant="ghost" onPress={() => void save(false)} loading={saving} disabled={saveHeld || nothingToSave} style={{ flex: 1 }} />
                  <Button
                    title={finaliseLabel}
                    onPress={() => {
                      setSendAfter(false);
                      requestFinalize();
                    }}
                    loading={saving}
                    disabled={saveHeld}
                    style={{ flex: 1 }}
                  />
                </>
                )
              )}
            </View>
          </View>
          </>
        )}

        {/* ---------------- sheets ---------------- */}

        <SelectSheet
          visible={tdsOpen}
          onClose={() => setTdsOpen(false)}
          title={saleTds ? tr('sales:tds.section') : tr('purchases:tds.section')}
          options={[{ value: 'none', label: tr('purchases:tds.none') }, ...TDS_SECTIONS.map((x) => ({ value: x.code, label: x.label, description: x.nature, trailing: formatPercent(x.rateOther) }))]}
          value={draft.tdsSection ?? parties.find((p) => p.id === draft.partyId)?.tdsSection ?? 'none'}
          // A new section takes its own rate, unless the person types another.
          onSelect={(v) => patch(saleTds ? { tdsSection: v, tdsRate: undefined } : { tdsSection: v })}
          searchable={false}
        />
        <SelectSheet
          visible={tcsOpen}
          onClose={() => setTcsOpen(false)}
          title={tr('sales:tcs.section')}
          options={[{ value: 'none', label: tr('sales:tcs.none') }, ...TCS_SECTIONS.map((x) => ({ value: x.code, label: x.label, description: x.nature, trailing: formatPercent(x.rate) }))]}
          value={draft.tcsSection ?? 'none'}
          onSelect={(v) => patch({ tcsSection: v })}
          searchable={false}
        />
        <SelectSheet
          visible={reasonOpen}
          onClose={() => setReasonOpen(false)}
          title={tr('sales:editor.noteReason')}
          options={NOTE_REASONS.map((r) => ({ value: r, label: tr(`domain:noteReason.${r}`) }))}
          value={draft.noteReason}
          onSelect={(r) => patch({ noteReason: r as NoteReason })}
          searchable={false}
        />
        <SelectSheet
          visible={returnReasonOpen}
          onClose={() => setReturnReasonOpen(false)}
          title={tr('sales:return.reason')}
          options={RETURN_REASONS.map((r) => ({ value: r, label: tr(`sales:return.reasonOption.${r}`) }))}
          value={draft.returnReason}
          onSelect={(r) => {
            patch({ returnReason: r as ReturnReason });
            setReturnReasonOpen(false);
          }}
          searchable={false}
        />
        <SelectSheet
          visible={partyOpen}
          onClose={() => setPartyOpen(false)}
          title={tr(isPurchase ? 'sales:editor.selectSupplier' : 'sales:editor.selectCustomer')}
          options={partyOptions.map((p) => ({
            value: p.id!,
            label: p.name ?? '',
            description: partyLine(p),
            trailing: p.currency && p.currency !== baseCurrency ? p.currency : undefined,
            // On credit hold: shown dimmed, and picking says why.
            ...(holdKind && !isPurchase && onCreditHold(p, p.outstanding?.minor ?? 0)
              ? {
                  note: { text: tr('sales:editor.creditHoldShort'), tone: 'bad' as const },
                  blocked: tr('sales:editor.creditHold', { party: p.name, owed: formatMoney(p.outstanding!), limit: formatMoney(p.creditLimit!) }),
                }
              : {}),
          }))}
          onQueryChange={setPartyQuery}
          loading={partySearch.isFetching && !partySearch.isFetchingNextPage}
          onMore={partySearch.more}
          loadingMore={partySearch.isFetchingNextPage}
          value={draft.partyId}
          onSelect={pickParty}
          searchPlaceholder={tr(isPurchase ? 'sales:editor.searchSuppliers' : 'sales:editor.searchCustomers')}
          footer={
            <Button
              title={tr(isPurchase ? 'sales:editor.addSupplier' : 'sales:editor.addCustomer')}
              variant="secondary"
              icon="plus"
              fullWidth={!desktop}
              onPress={() => addParty(() => setPartyOpen(false))}
            />
          }
        />

        <SelectSheet
          visible={itemOpen}
          onClose={() => {
            setItemOpen(false);
            setSwapLineId(null);
          }}
          title={swapLine ? tr('sales:editor.changeItem') : tr('sales:editor.selectItems')}
          subtitle={sourceDoc ? tr('sales:editor.returnFrom', { number: sourceDoc.number }) : undefined}
          options={
            sourceDoc
              ? sourceDoc.lines
                  // A credit note offers only the invoice's lines it doesn't carry yet: one already on it isn't picked again.
                  // Against a debit note, by row: an item's other row (its rate difference, or its new supply) stays.
                  .filter((l) =>
                    kind !== 'creditNote'
                      ? true
                      : reversesDebit
                        ? unpairedDebitRows(sourceDoc.lines).some((r) => r.id === l.id)
                        : !draft.lines.some((d) => (l.itemId ? d.itemId === l.itemId : d.name === l.name)),
                  )
                  .map((l) => ({
                  value: l.id,
                  label: l.name,
                  description: `${formatQty(l.quantity)} ${unitShortName(l.unit)} × ${formatMoney(l.unitPrice)}`,
                  trailing: lineRateLabel(l),
                }))
              : itemOptions.map((i) => ({
                  value: i.id,
                  label: i.name,
                  description: `${hasPos ? `${i.sku} · ` : ''}${formatMoney(isPurchase ? i.purchasePrice : i.salePrice)} / ${unitShortName(i.unit)}`,
                  trailing: formatPercent(taxCategories.find((c) => c.id === i.taxCategoryId)?.rate ?? 0),
                  note: stockNote(i),
                  blocked: openingStockBlock(i) ?? outOfStockBlock(i),
                  max: stockLeft(i),
                  maxMessage: tr('sales:editor.itemStockLimit', { qty: formatQty(stockByItem?.[i.id] ?? 0), unit: unitShortName(i.unit), name: i.name }),
                }))
          }
          onQueryChange={sourceDoc ? undefined : setItemQuery}
          loading={!sourceDoc && itemSearch.isFetching && !itemSearch.isFetchingNextPage}
          onMore={sourceDoc ? undefined : itemSearch.more}
          loadingMore={!sourceDoc && itemSearch.isFetchingNextPage}
          // Lines picked from a source document have no tabs; the catalogue does.
          tabs={
            sourceDoc
              ? undefined
              : [
                  { key: 'all', label: tr('sales:editor.itemTab.all') },
                  { key: 'goods', label: tr('sales:editor.itemTab.products') },
                  { key: 'service', label: tr('sales:editor.itemTab.services') },
                ]
          }
          tab={itemTab}
          onTabChange={(key) => setItemTab(key as 'all' | 'goods' | 'service')}
          // Swapping a line's item picks one. Adding from the catalogue counts: each tap on an item is one more
          // of it, up to its stock. A source document's lines are ticked, each coming with its own quantity.
          multiple={!swapLine}
          counted={!sourceDoc && !swapLine}
          value={swapLine?.itemId}
          onSelect={swapLine ? (id) => swapItem(swapLine.id, id) : undefined}
          confirmLabel={(count) => tr('sales:editor.addItems', { count })}
          onConfirm={(ids, counts) => {
            // The first of what was picked takes the cursor, in its quantity: 1, 2, 3 picked puts it on 1;
            // 4, 5, 6 picked after puts it on 4. An item already on the document is that line.
            let first: string | undefined;
            ids.forEach((id) => {
              if (sourceDoc) {
                const src = sourceDoc.lines.find((l) => l.id === id);
                // Against a debit note a row picked is always a line of its own: the item's other row may be on it already.
                const already = src && !reversesDebit && draft.lines.find((l) => (src.itemId ? l.itemId === src.itemId : l.name === src.name));
                if (already) {
                  first = first ?? already.id;
                  return;
                }
                if (!src) return;
                // From the source too, a return's quantity starts at 0 for the person to type; a credit note's at
                // the invoice's, to be lowered (as when it was made from the invoice).
                const copy = { ...src, id: uid('ln'), quantity: kind === 'creditNote' ? src.quantity : 0 };
                // Against a debit note it keeps that note's rate (its difference, or its new supply's), to reverse it.
                const added = reversesDebit ? copy : noteStart(copy);
                addLine(added);
                first = first ?? added.id;
                return;
              }
              // How many times it was tapped in the picker: the quantity it comes with.
              const n = counts[id] ?? 1;
              const item = items.find((i) => i.id === id);
              const already = item && draft.lines.find((l) => l.itemId === item.id);
              // A debit note's invoice item picked again is more of it: new supply, on its own row at the
              // invoice's rate (that many more on that row if it has one already).
              const billed = already && debitSplits ? invoiceLineOf(already) : undefined;
              if (already && billed) {
                const supply = draft.lines.find((l) => l.id !== already.id && sameItem(l, already));
                const added = supply ?? { ...billed, id: uid('ln'), quantity: n };
                setDraft((d) =>
                  supply
                    ? { ...d, lines: d.lines.map((l) => (l.id === supply.id ? { ...l, quantity: Number((l.quantity + n).toFixed(6)) } : l)) }
                    : { ...d, lines: d.lines.flatMap((l) => (l.id === already.id ? [l, added] : [l])) },
                );
                first = first ?? added.id;
                return;
              }
              // An item already on the document is that line, with as many more as were picked.
              if (already) {
                setDraft((d) => ({ ...d, lines: d.lines.map((l) => (l.id === already.id ? { ...l, quantity: Number((l.quantity + n).toFixed(6)) } : l)) }));
                first = first ?? already.id;
                return;
              }
              // An item is priced in base; the line takes the document's currency.
              const made = item && lineFromItem(item, isPurchase, taxCategories);
              if (!made) return;
              // A debit note's item that the invoice carried starts at what was billed, and only goes up.
              const line = { ...made, quantity: Math.max(n, minNoteQty(made) ?? 0) };
              const priced = { ...line, unitPrice: reprice(line.unitPrice, draft.currency, 1, draft.exchangeRate) };
              // A debit note's item the invoice didn't carry is new supply at a full rate: its price, converted
              // to the note's currency as on an invoice. Any other note line starts at 0, a difference to type.
              const added = newLineInclusive(debitSplits && !invoiceLineOf(made) ? priced : noteStart(priced), draft);
              addLine(added);
              first = first ?? added.id;
            });
            // A count, not the time, so each pick is a new focus.
            const target = first;
            if (target) setFocusLine((prev) => ({ id: target, at: (prev?.at ?? 0) + 1 }));
          }}
          searchPlaceholder={tr('sales:editor.searchItems')}
          footer={
            sourceDoc || swapLine ? undefined : (
              <View style={{ flexDirection: 'row', gap: t.spacing.md }}>
                <Button
                  title={tr('sales:editor.oneOffLine')}
                  variant="ghost"
                  icon="pencil-plus-outline"
                  style={desktop ? undefined : { flex: 1 }}
                  onPress={() => {
                    // Added to the draft only when saved, so closing the sheet leaves no blank line behind.
                    setItemOpen(false);
                    setEditingLine(newLineInclusive(blankLine(draft.currency, taxCategories), draft));
                  }}
                />
                <Button
                  title={tr('sales:editor.newItem')}
                  variant="secondary"
                  icon="plus"
                  style={desktop ? undefined : { flex: 1 }}
                  onPress={() => {
                    setItemOpen(false);
                    router.push(`/(app)/catalog/items/new?from=${FROM_DOCUMENT}` as never);
                  }}
                />
              </View>
            )
          }
        />

        <SelectSheet
          visible={currencyOpen}
          onClose={() => setCurrencyOpen(false)}
          title={tr('sales:editor.documentCurrency')}
          options={CURRENCIES.map((c) => ({ value: c.code, label: `${c.name} (${c.code})`, trailing: c.symbol }))}
          value={draft.currency}
          onSelect={(code) =>
            setCurrency(code, code === baseCurrency ? 1 : resolveRate(exchangeRates, code, baseCurrency, draft.date))
          }
        />

        <SelectSheet
          visible={posOpen}
          onClose={() => setPosOpen(false)}
          title={tr('sales:editor.placeOfSupply')}
          subtitle={tr('sales:editor.posHint')}
          options={[
            ...INDIAN_STATES.map((s) => ({ value: s.code, label: s.name, trailing: s.code })),
            { value: OTHER_COUNTRY_CODE, label: otherCountryLabel, trailing: OTHER_COUNTRY_CODE },
          ]}
          value={draft.placeOfSupplyStateCode}
          onSelect={(placeOfSupplyStateCode) => patch({ placeOfSupplyStateCode })}
        />

        <SelectSheet
          visible={branchOpen}
          onClose={() => setBranchOpen(false)}
          title={tr('sales:editor.branch')}
          options={branches.map((b) => ({ value: b.id, label: b.name, description: b.code }))}
          value={branchId}
          // Another branch has other warehouses: the document's and each line's are filled again (WH-03).
          onSelect={(id) => patch(id === branchId ? { branchId: id } : { branchId: id, warehouseId: undefined, lines: draft.lines.map((l) => (l.warehouseId ? { ...l, warehouseId: undefined } : l)) })}
          searchable={false}
        />

        {pickWarehouses ? (
          <SelectSheet
            visible={warehouseOpen}
            onClose={() => setWarehouseOpen(false)}
            title={isPurchase || kind === 'salesReturn' ? tr('sales:editor.warehouseIn') : tr('sales:editor.warehouseOut')}
            options={pickWarehouses}
            value={warehouseId ?? ''}
            onSelect={(id) => patch({ warehouseId: id })}
            searchable={pickWarehouses.length > 8}
          />
        ) : null}

        <SelectSheet
          visible={shipStateOpen}
          onClose={() => setShipStateOpen(false)}
          title={tr('sales:editor.shipTo.state')}
          options={INDIAN_STATES.map((st) => ({ value: st.code, label: st.name }))}
          value={draft.shipTo?.address.stateCode ?? null}
          onSelect={(code) => {
            const st = INDIAN_STATES.find((x) => x.code === code);
            if (draft.shipTo && st) patch({ shipTo: { ...draft.shipTo, address: { ...draft.shipTo.address, state: st.name, stateCode: st.code } } });
          }}
        />

        {renderAdjustPopups()}

        <SelectSheet
          visible={chargesKindOpen}
          onClose={() => setChargesKindOpen(false)}
          title={tr('sales:editor.chargesFor')}
          // The built-in kinds, the same for every business, then this business's own names.
          options={[
            ...CHARGES_KINDS.map((k) => ({ value: `kind:${k}`, label: tr(`sales:editor.chargesKind.${k}` as 'sales:editor.chargesKind.other') })),
            ...chargeNames.filter((n) => n.status !== 'inactive' || n.name === chargeName.label).map((n) => ({ value: `name:${n.name}`, label: n.name, icon: 'tag-outline' as const })),
            // A name the document carries that the list no longer has (renamed since): kept as it is.
            ...(chargeName.label && !chargeNames.some((n) => n.name === chargeName.label) ? [{ value: `name:${chargeName.label}`, label: chargeName.label, icon: 'tag-outline' as const }] : []),
          ]}
          // Picked into the charges popup's copy: applied with its Done.
          value={chargeName.label ? `name:${chargeName.label}` : `kind:${chargeName.kind ?? 'other'}`}
          onSelect={(v) => (v.startsWith('name:') ? pickChargeName(v.slice(5)) : setChargeName({ kind: v.slice(5) as ChargesKind, label: null }))}
          searchPlaceholder={tr('sales:editor.chargesSearch')}
          onCreate={(typed) => void addCharge(typed)}
          createLabel={(typed) => tr('sales:editor.chargesAdd', { name: typed.trim() })}
          createPrompt={tr('sales:editor.chargesAddPrompt')}
        />

        <LineEditorSheet
          visible={!!editingLine}
          line={editingLine}
          currency={draft.currency}
          taxCategories={taxChoices}
          taxBlock={taxBlock}
          taxContext={docTaxContext}
          onClose={() => setEditingLine(null)}
          onSave={(p) => {
            if (!editingLine) return;
            if (editingIsNew) addLine({ ...editingLine, ...p });
            else updateDocLine(editingLine.id, p);
          }}
          onRemove={editingIsNew ? undefined : () => editingLine && removeLine(editingLine.id)}
          hsnRequired={needsHsn}
          maxQuantity={maxLineQty(editingLine)}
          maxIsStock={maxIsStock(editingLine)}
          minQuantity={minNoteQty(editingLine)}
          maxRateMinor={maxNoteRate(editingLine)}
          purchase={isPurchase}
          note={isNote && !fullRate(editingLine)}
          rates={debitSplits && editingLine ? { billed: invoiceLineOf(editingLine)?.unitPrice, full: fullRate(editingLine) } : undefined}
          taxLocked={taxLocked(editingLine)}
          warehouses={pickWarehouses}
          headerWarehouseId={warehouseId}
        />

        <ConfirmDialog
          visible={!!creditWarning}
          title={tr('sales:editor.creditLimitTitle')}
          message={creditWarning ?? ''}
          confirmLabel={tr('sales:editor.creditLimitProceed')}
          icon="alert-outline"
          onCancel={() => {
            setCreditWarning(null);
            setCreditOnEdit(false);
            setSendAfter(false);
          }}
          onConfirm={() => {
            setCreditWarning(null);
            if (creditOnEdit) {
              setCreditOnEdit(false);
              void save(false, { overrideCreditLimit: true });
              return;
            }
            setCreditOverride(true);
            setConfirmFinalize(true);
          }}
        />

        <ConfirmDialog
          visible={confirmFinalize}
          title={tr(sendAfter ? 'common:documentEditor.sendTitle' : 'common:documentEditor.finaliseTitle', { kind: kindName })}
          // With stock: says the tracked items move, as the phone's finalise note does.
          message={tr(`common:documentEditor.${sendAfter ? 'sendMessage' : 'finaliseMessage'}${movesStock && hasInventory ? 'Stock' : ''}`, { kind: kindName })}
          confirmLabel={sendAfter ? tr('sales:editor.saveAndSend') : finaliseLabel}
          icon={sendAfter ? 'email-fast-outline' : 'check-decagram-outline'}
          // Left as it was: cleared now, the closing popup would change its words to Finalise's as it fades.
          // Each way in sets it afresh, and only a finalise sends.
          onCancel={() => setConfirmFinalize(false)}
          onConfirm={() => {
            setConfirmFinalize(false);
            void save(true);
          }}
        />
        {leaveGuard.dialog}
      </FormContainer>
    </KeyboardAvoidingView>
  );
}

export function detailRouteFor(kind: DocumentKind, id: string): string {
  const map: Record<DocumentKind, string> = {
    invoice: '/(app)/sales/invoices',
    quote: '/(app)/sales/quotes',
    proforma: '/(app)/sales/proformas',
    salesOrder: '/(app)/sales/orders',
    delivery: '/(app)/sales/deliveries',
    salesReturn: '/(app)/sales/returns',
    purchaseOrder: '/(app)/purchases/orders',
    goodsReceipt: '/(app)/purchases/receipts',
    purchaseBill: '/(app)/purchases/bills',
    purchaseReturn: '/(app)/purchases/returns',
    creditNote: '/(app)/sales/credit-notes',
    debitNote: '/(app)/sales/debit-notes',
    supplierCreditNote: '/(app)/purchases/credit-notes',
    supplierDebitNote: '/(app)/purchases/debit-notes',
    // No editor of their own: an opening invoice or bill opens as the document itself.
    openingInvoice: '/(app)/documents',
    openingBill: '/(app)/documents',
  };
  return `${map[kind]}/${id}`;
}

export function listRouteFor(kind: DocumentKind): string {
  return detailRouteFor(kind, '').replace(/\/$/, '');
}

export { emptyDraft };
