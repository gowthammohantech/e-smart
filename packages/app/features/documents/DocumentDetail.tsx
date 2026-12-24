import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useRefreshOnFocus } from '../../remote/useRefreshOnFocus';
import { useResolvedLanguage } from '../../i18n/I18nProvider';
import { Linking, Platform, Pressable, ScrollView, Share, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { Icon, type IconName } from '@esmart/ui/components/Icon';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Text } from '@esmart/ui/components/Text';
import { Card } from '@esmart/ui/components/Card';
import { Badge, StatusBadge } from '@esmart/ui/components/Badge';
import { knownToServer } from '../../remote/meta';
import { Button } from '@esmart/ui/components/Button';
import { Avatar } from '@esmart/ui/components/Avatar';
import { Skeleton } from '@esmart/ui/components/Skeleton';
import { TotalsPanel } from '@esmart/ui/components/TotalsPanel';
import { Sheet } from '@esmart/ui/components/Sheet';
import { DateField } from '@esmart/ui/components/pickers/DateField';
import { ConfirmDialog } from '@esmart/ui/components/ConfirmDialog';
import { EmptyState } from '@esmart/ui/components/EmptyState';
import { useToast, type ToastIcon } from '@esmart/ui/components/Toast';
import { useServerSave } from '../../components/useServerSave';
import { useSaveOnline } from '../../remote/save';
import { useSingleFlight } from '../../components/useSingleFlight';
import { useLogoSrc } from '../../remote/logoSrc';
import { useCessRows } from './cessRows';

import { BusinessDocument, DocStatus, DocumentKind, DocumentLine, EInvoiceStatus } from '@esmart/core/types';
import { tdsSection } from '@esmart/core/data/tdsSections';
import { CREDIT_KINDS, NOTE_SOURCE, RECEIVABLE_KINDS, STATUS_TONE, SUPPLIER_DATED_KINDS, canCancelDocument, canMerge, conversionBlock, isAwaitingApproval, isFinalized, isPayableDocument, nextStatuses } from '@esmart/core/domain/documentStates';
import { documentKindLabel, paymentMethodLabel, statusLabel } from '@esmart/core/labels';
import { outstandingOf } from '@esmart/core/domain/receivables';
import { OUTBOUND_KINDS, shortfallsAgainst } from '@esmart/core/domain/stockLedger';
import { formatMoney, formatPercent, formatQty } from '@esmart/core/lib/format';
import { creditNoteDeadline, daysBetween, formatDate, newestFirst, parseDate, today } from '@esmart/core/lib/date';
import { fromMajor, inclusiveTax, money, subtract, type Money } from '@esmart/core/lib/money';
import { INDIAN_STATES, unitShortName } from '@esmart/core/data/masters';
import { buildDocumentHtml, buildEInvoiceHtml } from '@esmart/core/render/documentHtml';

import { useAppStore } from '../../store/appStore';
import { useCostCentres } from '../../store/books';
import {
  useActiveCompany,
  useActiveEwayBill,
  useBaseCurrency,
  useBranches,
  useComplianceSettings,
  useDocument,
  useHasModule,
  useParty,
  usePayments,
} from '../../store/selectors';
import { fetchDocumentRecord, queryClient, useAdjustable, useDocumentRecord, useEwayBillRecord, usePartyRecord, useStockAvailable, useStockMovedBy } from '../../remote/queries';
import { detailRouteFor, finaliseActionLabel, listRouteFor } from './DocumentEditor';
import { useCustomFields } from '../customFields/CustomFieldsSection';
import { ComplianceCard } from '../compliance/ComplianceCard';
import { E_INVOICE_STATUS_META } from '../compliance/complianceMeta';
import { keyLabel } from '@esmart/core/labels';
import { RefundNoteSheet } from '../payments/RefundNoteSheet';
import { usePrintEwayBill } from '../compliance/EwayBillDetail';
import { useEwayLoginGate } from '../compliance/useEwayLoginGate';
import { hasIrn } from '@esmart/core/render/docView';
import { ApprovalBanner } from '../approvals/ApprovalBanner';
import { EInvoiceSheet } from '../compliance/EInvoiceSheet';
import { ComplianceNextSteps } from '../compliance/ComplianceNextSteps';
import { canCancelEInvoice, isEInvoiceApplicable, issuedBeforeGst } from '@esmart/core/domain/eInvoice';
import { ewayBillStatusAt, isEwayBillRequired } from '@esmart/core/domain/ewayBill';
import { DIALOG_WIDTH, SHOW_SCROLLBAR, useIsDesktop } from '@esmart/ui/theme/breakpoints';
import { Cell, DataTable, TABLE_PAGE_SIZE, TABLE_PAGE_SIZES, type Column } from '@esmart/ui/components/DataTable';
import { SplitPane } from '@esmart/ui/components/Layout';
import { Menu, MenuDivider, MenuItem, MenuSection, useMenuAnchor } from '@esmart/ui/components/Menu';
import { Segmented } from '@esmart/ui/components/Field';
import { StatusBar } from '@esmart/ui/components/charts/StatusBar';
import { seriesColor } from '@esmart/ui/theme/chartColors';
import { HtmlPreview } from './HtmlPreview';
import { deliverFile, deliverPdf, isUserCancel } from '../reports/exportFiles';
import { documentPdf, paymentLink, pdfFileName, pdfLink, removeCreditApplication, sendDocument, setSupplierDocDate, shareLink, shareLinks, type SendChannel } from '../../remote/documents';
import { applyEntity } from '../../remote/apply';
import { describeError } from '../../remote/errors';
import { RecurrenceSheet } from './RecurrenceSheet';
import { MergeSourcesSheet, type MergeSource } from './MergeSourcesSheet';
import { ensurePushRegistered } from '../../remote/push';
import { useGoBack } from '../../navigation/useGoBack';
import { useItcBreakup } from './itcBreakup';
import { lineRateLabel } from './lineRate';
import { useFixedAssets } from '../../remote/fixedAssets';
import { calculateLine } from '@esmart/core/domain/lineCalc';

/** Sales documents of goods on their way to the customer: they show where those go. */
const SHIPS_GOODS: DocumentKind[] = ['invoice', 'proforma', 'quote', 'salesOrder', 'delivery'];

export function DocumentDetail({ document: doc }: { document: BusinessDocument }) {
  useRefreshOnFocus();
  const t = useTheme();
  const costCentre = useCostCentres(true).find((c) => c.id === doc.costCentreId);
  const insets = useSafeAreaInsets();
  const { t: tr } = useTranslation(['common', 'domain', 'sales', 'compliance', 'purchases']);
  const language = useResolvedLanguage();
  const router = useRouter();
  const ewayGate = useEwayLoginGate();
  const goBack = useGoBack();
  const toast = useToast();
  const { run: serverSave } = useServerSave();
  // Finalising goes through this one: a credit-limit refusal is offered as a warning to accept, as the editor does.
  const { save: saveOnline } = useSaveOnline();

  const company = useActiveCompany();
  const baseCurrency = useBaseCurrency();
  const branches = useBranches();
  const party = useParty(doc.partyId);
  // The order, receipt or invoice this one was made from, e.g. the PO behind a goods receipt.
  useDocumentRecord(doc.sourceDocumentId);
  const sourceDoc = useDocument(doc.sourceDocumentId);
  // The server's own view of this one: what it still owes (credit notes and returns off) and what was made from it.
  const recordQuery = useDocumentRecord(doc.id);
  const record = recordQuery.data;
  // The server's copy is read again whenever it may have moved on: this document changed here (a
  // status, a finalise, an edit), or the page is back in front (a delivery note made from it, a
  // payment recorded against it). A read that finds the same version changes nothing, so it can't loop.
  // The version the device holds, as the server last sent it (the type leaves it out).
  const docVersion = (doc as { version?: number }).version;
  const refetchRecord = recordQuery.refetch;
  useEffect(() => {
    if (record && (record.status !== doc.status || (docVersion !== undefined && record.version !== docVersion))) void refetchRecord();
    // Only when the device's copy moves, not each time the server's lands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.status, docVersion]);
  const focusedOnce = useRef(false);
  useFocusEffect(
    useCallback(() => {
      // The first focus is the page opening, which reads it already.
      if (focusedOnce.current) void refetchRecord();
      focusedOnce.current = true;
    }, [refetchRecord]),
  );
  // Each document it was made from: the source, then any merged in with it (several orders into one challan).
  const sourceLinks = [
    ...(sourceDoc ? [{ id: sourceDoc.id, kind: sourceDoc.kind, number: sourceDoc.number, date: sourceDoc.date }] : []),
    ...(doc.mergedSourceIds ?? []).flatMap((id) => {
      const d = record?.linkedDocuments?.find((x) => x.id === id);
      return d?.kind && d.number && d.date ? [{ id, kind: d.kind, number: d.number, date: d.date }] : [];
    }),
  ];
  // A credit note made from a stock-only return names it; the return names its live credit note.
  const returnLinks = (record?.linkedDocuments ?? [])
    .filter((d) =>
      doc.kind === 'creditNote' && doc.returnDocumentId
        ? d.id === doc.returnDocumentId
        : doc.kind === 'salesReturn' && doc.stockOnly && d.kind === 'creditNote' && d.status !== 'cancelled' && d.status !== 'rejected',
    )
    .flatMap((d) => (d.id && d.kind && d.number ? [{ id: d.id, kind: d.kind as DocumentKind, number: d.number }] : []));
  // Until the server's copy lands, what it owes and what was made from it would be worked out from
  // whatever the device happens to hold, which can be wrong: those wait for it.
  const recordPending = !record && recordQuery.isFetching;
  const allPayments = usePayments();
  // Its current e-way bill, fetched into the store: the device keeps only the bills it has seen.
  useEwayBillRecord(doc.compliance?.ewayBillId);
  const ewayBill = useActiveEwayBill(doc.id);
  const complianceSettings = useComplianceSettings();
  const hasInventory = useHasModule('inventory');
  const storeItems = useAppStore((s) => s.items);
  // Finalising from here checks stock as the editor does: what the server says is there on the date.
  const sourceMoved = useStockMovedBy(doc.sourceDocumentId).data ?? false;
  const available = useStockAvailable(doc.branchId, doc.date, !isFinalized(doc.status) && OUTBOUND_KINDS.includes(doc.kind) && !sourceMoved && hasInventory).data;

  const setDocumentStatus = useAppStore((s) => s.setDocumentStatus);
  const removeDocument = useAppStore((s) => s.removeDocument);
  const duplicateDocument = useAppStore((s) => s.duplicateDocument);
  const convertDocument = useAppStore((s) => s.convertDocument);
  const allDocuments = useAppStore((s) => s.documents);

  // Input tax credit by bucket on a purchase; and the capital goods on a finalised bill, for the asset register.
  const itcBreakup = useItcBreakup(doc, baseCurrency);
  const capitalCost = useMemo(() => {
    if (doc.kind !== 'purchaseBill' || !isFinalized(doc.status) || doc.status === 'cancelled') return 0;
    const rate = doc.currency === baseCurrency ? 1 : doc.exchangeRate || 1;
    // As the bill posted it to Plant and machinery (ledger/postings.ts): the lines' taxable value, in base currency.
    return Math.round(doc.lines.filter((l) => l.gst?.capitalGoods && !l.gst?.reimbursement).reduce((a, l) => a + calculateLine(l, doc.currency, { regime: 'GST', registered: false }).taxable.minor, 0) * rate);
  }, [doc, baseCurrency]);
  const assets = useFixedAssets(undefined, capitalCost > 0).data;
  const registered = !assets || assets.some((a) => a.sourceDocumentId === doc.id);

  const [actionsOpen, setActionsOpen] = useState(false);
  const [recurrenceOpen, setRecurrenceOpen] = useState(false);
  const [noteRefundOpen, setNoteRefundOpen] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  // The supplier's date on an issued bill or note, set without opening the editor; the day being picked.
  const [supplierDateOpen, setSupplierDateOpen] = useState(false);
  const [supplierDate, setSupplierDate] = useState('');
  const [confirmFinalize, setConfirmFinalize] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [complianceSheet, setComplianceSheet] = useState<'generate' | 'cancel' | null>(null);
  // One server round trip at a time: a second tap on Send can land before `busy` re-renders.
  const { run: oneAtATime, busy } = useSingleFlight();
  const desktop = useIsDesktop();
  const [desktopTab, setDesktopTab] = useState<'details' | 'preview'>('details');
  // On a desktop invoice or bill: its lines, or what stands against it (notes, payments).
  const [relatedTab, setRelatedTab] = useState<'items' | 'returns' | 'credit' | 'debit' | 'payments' | 'used'>('items');
  // A desktop drops the actions, and then the statuses, down from the header's Actions button.
  const { setAnchor: setActionsAnchor, rect: actionsRect, open: openActionsMenu, close: closeActionsMenu } = useMenuAnchor();
  const [menuKind, setMenuKind] = useState<'actions' | 'status'>('actions');

  const eInvoiceApplicable = useMemo(
    () =>
      isEInvoiceApplicable({
        document: doc,
        company,
        buyer: party,
        settings: complianceSettings,
        items: storeItems,
        now: new Date().toISOString(),
      }).applicable,
    [doc, company, party, complianceSettings, storeItems],
  );
  const ewayRequired = useMemo(
    () => isEwayBillRequired({ document: doc, items: storeItems, settings: complianceSettings }).required,
    [doc, storeItems, complianceSettings],
  );
  const canCancelIrn = canCancelEInvoice(doc.compliance, new Date().toISOString()).allowed;

  // Where a sale's goods go, shown under the customer: as printed and as the e-way bill takes it.
  const shipping = (() => {
    if (!SHIPS_GOODS.includes(doc.kind)) return null;
    const address = doc.shipTo?.address ?? (party?.shippingAddress?.line1 ? party.shippingAddress : party?.billingAddress);
    if (!address?.line1) return null;
    const from: 'consignee' | 'shipping' | 'billing' = doc.shipTo ? 'consignee' : party?.shippingAddress?.line1 ? 'shipping' : 'billing';
    const lines = [address.line1, address.line2, address.city, [address.state, address.postalCode].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    return { name: doc.shipTo ? doc.shipTo.name : party?.name, gstin: doc.shipTo?.gstin, lines, from };
  })();

  const kindName = documentKindLabel(tr, doc.kind, 1);
  const branch = branches.find((b) => b.id === doc.branchId);
  // What money settles: invoices and debit notes (received), bills and supplier debit notes (paid).
  const isPayable = isPayableDocument(doc.kind);
  const receivable = RECEIVABLE_KINDS.includes(doc.kind);
  // A sales return records goods only (its money goes through its credit note): no prices or amounts shown on it.
  const goodsOnly = !!doc.stockOnly || doc.kind === 'salesReturn';
  // Money received is recorded on Receipts, money paid as a payment made.
  const paymentRoute = receivable ? `/(app)/receipts/new?partyId=${doc.partyId}&documentId=${doc.id}` : `/(app)/payments/new?direction=paid&partyId=${doc.partyId}&documentId=${doc.id}`;
  // A draft's placeholder number (INVOICE-DRAFT) reads as "Draft".
  const shownNumber = doc.status === 'draft' && doc.number.endsWith('-DRAFT') ? tr('common:documentList.draftNumber') : doc.number;
  /** A line before tax: quantity × rate less its discount, as the editor and its grid show it. */
  const lineAmount = (line: BusinessDocument['lines'][number]) => {
    const calc = calculateLine(line, doc.currency, { regime: 'NONE', registered: false });
    return subtract(calc.gross, calc.discount);
  };
  /** A fixed discount is kept in major units: in the document's currency, whatever its decimals. */
  const discountText = (line: BusinessDocument['lines'][number]) =>
    line.discountMode === 'percent' ? formatPercent(line.discountValue) : formatMoney(fromMajor(String(line.discountValue), doc.currency));

  const relatedPayments = useMemo(
    // Newest first, as every list beside it: the device's store holds them in no particular order.
    () => allPayments.filter((p) => p.allocations.some((a) => a.documentId === doc.id)).sort(newestFirst),
    [allPayments, doc.id],
  );

  const outstanding = useMemo(
    () => (record?.outstanding as Money | undefined) ?? outstandingOf(doc, allPayments, allDocuments),
    [record?.outstanding, doc, allPayments, allDocuments],
  );
  const paid = money(doc.totals.grandTotal.minor - outstanding.minor, doc.currency);
  // What settled it, part by part, for the bar: the notes raised against it (live ones), direct notes
  // applied to it, and payments as the rest of what is no longer owed. A debit note is owed on its own, so
  // it has no part here.
  // On an invoice the account it heads counts: the invoice and its debit notes, what settled either of them
  // (credit notes against the invoice or against its debit notes) and what they still owe together.
  const liveLinked = (record?.linkedDocuments ?? []).filter((d) => !!d.status && !['draft', 'requested', 'cancelled', 'rejected'].includes(d.status));
  const debitBilled = doc.kind === 'invoice' ? liveLinked.filter((d) => d.kind === 'debitNote').reduce((a, d) => a + ((d.grandTotal as Money | undefined)?.minor ?? 0), 0) : 0;
  const debitOwed = doc.kind === 'invoice' ? liveLinked.filter((d) => d.kind === 'debitNote').reduce((a, d) => a + Math.max(0, (d.outstanding as Money | undefined)?.minor ?? 0), 0) : 0;
  const settlement = useMemo(() => {
    const live = (status?: string) => !!status && !['draft', 'requested', 'cancelled', 'rejected'].includes(status);
    const madeFrom = record?.linkedDocuments ?? allDocuments.filter((d) => d.sourceDocumentId === doc.id).map((d) => ({ kind: d.kind, status: d.status, grandTotal: d.totals.grandTotal }));
    // A stock-only sales return carries no money (its credit note does): not counted among what settled it.
    const notes = madeFrom.filter((d) => live(d.status) && ((d.grandTotal as Money | undefined)?.minor ?? 0) > 0);
    const credits = notes.filter((d) => d.kind && CREDIT_KINDS.includes(d.kind));
    // A customer's credit note used on this invoice from the receipt entry is one of its receipts; a supplier's on a bill stays a credit.
    const allApplied = record?.creditApplications ?? [];
    const applied = receivable ? [] : allApplied;
    const noteReceipts = receivable ? allApplied.filter((a) => a.documentId === doc.id) : [];
    const settled = Math.max(0, doc.totals.grandTotal.minor + debitBilled - outstanding.minor - debitOwed);
    // Payments count first, at what they settle here: a note raised after the invoice was paid in full
    // settled none of it (it is held for the customer, shown on the note), so it takes only what is left.
    const heads = new Set([doc.id, ...(record?.linkedDocuments ?? []).filter((d) => d.kind === 'debitNote' && live(d.status) && d.id).map((d) => d.id!)]);
    const allocated =
      (record?.payments ?? relatedPayments)
        .flatMap((p) => p.allocations ?? [])
        .filter((a) => heads.has(a.documentId))
        .reduce((s, a) => s + (a.amount as Money).minor + ((a.tdsDeducted as Money | undefined)?.minor ?? 0) + ((a.discount as Money | undefined)?.minor ?? 0) + ((a.writeOff as Money | undefined)?.minor ?? 0), 0) +
      noteReceipts.reduce((s, a) => s + (a.amount as Money).minor, 0);
    const paidPart = Math.min(settled, allocated);
    const credited = Math.min(settled - paidPart, credits.reduce((a, d) => a + (d.grandTotal as Money).minor, 0) + applied.reduce((a, c) => a + (c.amount as Money).minor, 0));
    return {
      payments: money(settled - credited, doc.currency),
      // A receipt entry by credit notes counts once, however many notes it drew on.
      paymentCount: (record?.payments ?? relatedPayments).length + new Set(noteReceipts.map((a) => a.receiptId ?? a.id)).size,
      credited: money(credited, doc.currency),
      creditCount: credits.length + applied.length,
    };
  }, [record, allDocuments, doc.id, doc.totals.grandTotal.minor, doc.currency, outstanding.minor, relatedPayments, debitBilled, debitOwed, receivable]);
  // Debit notes raised on this invoice: what they still owe adds to the outstanding shown here, a part
  // of its own in the bar, and Record payment takes them along, ticked in full beside the invoice.
  const debitDue = (record?.linkedDocuments ?? [])
    .filter((d) => doc.kind === 'invoice' && d.kind === 'debitNote' && !!d.id && !!d.number && !!d.status && !['draft', 'requested', 'cancelled', 'rejected'].includes(d.status) && ((d.outstanding as Money | undefined)?.minor ?? 0) > 0)
    .map((d) => ({ id: d.id!, number: d.number!, outstanding: d.outstanding as Money }));
  const debitDueTotal = money(debitDue.reduce((a, d) => a + d.outstanding.minor, 0), doc.currency);
  const totalDue = money(outstanding.minor + debitDueTotal.minor, doc.currency);
  const payRoute = debitDue.length ? `${paymentRoute}&with=${debitDue.map((d) => d.id).join(',')}` : paymentRoute;
  // Late only while something is still owed: a paid invoice past its date isn't overdue.
  const owing = isPayable && isFinalized(doc.status) && doc.status !== 'cancelled' && doc.status !== 'paid' && outstanding.minor > 0;
  const overdueDays = doc.dueDate && owing ? daysBetween(doc.dueDate, today()) : 0;
  // Advances and direct notes the party holds, which the adjustment entry can apply to this document.
  const partyQuery = usePartyRecord(doc.partyId);
  const partyAdvance = (partyQuery.data as { advance?: Money } | undefined)?.advance;
  // The contact may still be on its way: a bar, not "Unknown".
  const partyPending = !!doc.partyId && !party && partyQuery.isLoading;
  // On an invoice or debit note, Adjust advance only where Receipt adjustment could do it: this one is still
  // owed, and the customer holds an advance that may go on it (a plain advance on any invoice, a service advance
  // only on one that is all services, GST included). Read from the same list that screen uses; a credit note is
  // adjusted from the note. A bill offers it for any supplier advance.
  const customerSide = doc.kind === 'invoice' || doc.kind === 'debitNote';
  const owedHere = outstanding.minor > 0 && isFinalized(doc.status);
  const adjustable = useAdjustable(customerSide && owedHere && (partyAdvance?.minor ?? 0) > 0 ? doc.partyId : undefined, 'customer');
  const openHere = adjustable.data?.open?.find((o) => o.documentId === doc.id);
  const customerCredit = (adjustable.data?.credits ?? [])
    .filter((c) => c.sourceType === 'payment' && (openHere?.servicesOnly || !c.advanceTax))
    .reduce((a, c) => a + (c.left as Money).minor, 0);
  const canAdjust = customerSide
    ? owedHere && !!openHere && customerCredit > 0
    : owedHere && (partyAdvance?.minor ?? 0) > 0 && ['purchaseBill', 'supplierDebitNote'].includes(doc.kind);
  const adjustAmount = customerSide ? money(customerCredit, doc.currency) : partyAdvance;
  const adjustRoute = `/(app)/receipts/adjust?partyId=${doc.partyId}&documentId=${doc.id}${['purchaseBill', 'supplierDebitNote'].includes(doc.kind) ? '&side=supplier' : ''}`;

  const customFields = useAppStore((s) => s.customFields);
  const logoSrc = useLogoSrc(company);
  // The cess item by item, under the totals, when anything on it carries cess.
  const cessRows = useCessRows(doc.lines, doc.totals, doc.currency, doc.reverseCharge);
  const htmlInput = () => ({
    t: tr,
    language,
    document: doc,
    company,
    logoSrc,
    party,
    branch,
    ewayBill,
    // Returns and notes name the invoice or bill they're against; an invoice the order or challan it came from.
    source: NOTE_SOURCE[doc.kind] ? sourceDoc : undefined,
    // Made from several, the header names them all, dated from the first, as the server's PDF does.
    origin: !NOTE_SOURCE[doc.kind] && sourceDoc ? { number: sourceLinks.map((s) => s.number).join(', '), date: sourceDoc.date, kind: sourceDoc.kind } : undefined,
    customFields,
  });
  const documentHtml = () => buildDocumentHtml(htmlInput());
  const printBill = usePrintEwayBill(ewayBill);
  /** The invoice as an e-invoice, the IRN and its QR at the head: the print dialog in a browser, the share sheet on a phone. */
  const printEInvoice = () =>
    oneAtATime(() =>
      deliverPdf(`${pdfFileName(doc.kind, doc.number).replace(/\.pdf$/, '')}-e-invoice.pdf`, buildEInvoiceHtml(htmlInput())).catch((err) => {
        if (!isUserCancel(err)) toast.show(tr('sales:print.printUnavailable'), 'warning', { icon: 'printer-off-outline' });
      }),
    );

  /** The server's PDF: downloaded in a browser, handed to the share sheet on a phone. */
  const shareDocument = () =>
    oneAtATime(async () => {
      try {
        await toast.promise(
          (async () => {
            const bytes = await documentPdf(doc.companyId, doc.id, language === 'ta' ? 'ta' : 'en');
            await deliverFile(pdfFileName(doc.kind, doc.number), bytes, 'application/pdf');
          })(),
          {
            loading: tr('sales:detail.pdfPreparing'),
            success: { text: tr(Platform.OS === 'web' ? 'sales:detail.pdfDownloaded' : 'sales:detail.pdfReady'), detail: pdfFileName(doc.kind, doc.number) },
            error: (err) => `${tr('sales:detail.pdfFailed')} ${describeError(err, tr)}`,
            icon: 'file-pdf-box',
          },
        );
      } catch {
        // The toast has said what went wrong.
      } finally {
        setActionsOpen(false);
      }
    });

  /** A link copied in a browser, or offered to the share sheet on a phone. */
  const handOverLink = async (url: string) => {
    if (Platform.OS === 'web') {
      await Clipboard.setStringAsync(url);
      return;
    }
    await Share.share({
      message: tr('common:documentDetail.shareMessage', { kind: kindName, number: doc.number, amount: formatMoney(doc.totals.grandTotal) }) + `\n${url}`,
    });
  };

  // What a toast is about: the document and who it went to.
  const about = [doc.number, party?.name].filter(Boolean).join(' · ');

  /** A server round trip under a promise toast: working while it is out, then done or why not. */
  /** One at a time: a send, a link or a payment link already on its way isn't started again. */
  const runRemote = (job: () => Promise<void>, messages: { loading: string; success: string; icon: ToastIcon }) => {
    void oneAtATime(() =>
      toast.promise(job(), { ...messages, success: { text: messages.success, detail: about }, error: (err) => describeError(err, tr) }).catch(() => {}),
    );
  };

  const send = (channel: SendChannel) =>
    runRemote(
      async () => {
        await sendDocument(doc.companyId, doc.id, channel, { includePaymentLink: isPayable && doc.kind === 'invoice' && outstanding.minor > 0 });
        // The first invoice out is when "tell me when it's paid" makes sense: ask for notifications now.
        if (doc.kind === 'invoice') void ensurePushRegistered({ ask: true });
      },
      { loading: tr('sales:detail.sending'), success: tr('common:documentDetail.sent'), icon: channel === 'whatsapp' ? 'whatsapp' : 'email-fast-outline' },
    );

  /**
   * The email a mail app opens with. A mailto link carries plain text only, so
   * it is laid out as a letter: greeting, the document's dates and amount, its
   * links (view, PDF, pay), and the business signing off.
   */
  const mailtoLink = async () => {
    const owing = isPayable && doc.kind === 'invoice' && outstanding.minor > 0;
    const [links, pay] = await Promise.all([
      shareLinks(doc.companyId, doc.id),
      // No page to pay on (no gateway on this server): the server refuses, and the email goes without a pay link.
      owing ? paymentLink(doc.companyId, doc.id).catch(() => undefined) : undefined,
    ]);
    const business = company?.name ?? '';
    const partPaid = owing && outstanding.minor < doc.totals.grandTotal.minor;
    type Line = 'subject' | 'greeting' | 'intro' | 'date' | 'dueDate' | 'validUntil' | 'total' | 'amountDue' | 'view' | 'pdf' | 'pay' | 'thanks' | 'regards';
    const e = (key: Line, values: Record<string, unknown> = {}) => tr(`common:documentEmail.${key}`, { kind: kindName, number: doc.number, business, ...values });
    const body = [
      e('greeting', { name: party?.name ?? '' }),
      '',
      e('intro'),
      '',
      e('date', { date: formatDate(doc.date) }),
      doc.dueDate ? e('dueDate', { date: formatDate(doc.dueDate) }) : null,
      doc.validUntil ? e('validUntil', { date: formatDate(doc.validUntil) }) : null,
      e('total', { amount: formatMoney(doc.totals.grandTotal) }),
      partPaid ? e('amountDue', { amount: formatMoney(outstanding) }) : null,
      '',
      e('view', { url: links.url }),
      links.pdfUrl ? e('pdf', { url: links.pdfUrl }) : null,
      pay ? e('pay', { url: pay.url }) : null,
      '',
      e('thanks'),
      '',
      e('regards'),
      business,
      [company?.phone, company?.email].filter(Boolean).join(' · ') || null,
    ]
      .filter((l) => l !== null)
      .join('\n');
    return `mailto:${party?.email ?? ''}?subject=${encodeURIComponent(e('subject'))}&body=${encodeURIComponent(body)}`;
  };

  /**
   * Email / WhatsApp for a party with no address on file (and WhatsApp in a
   * browser): the person's own mail app or WhatsApp opens with the document's
   * details and link filled in.
   */
  const compose = (channel: 'email' | 'whatsapp') =>
    runRemote(async () => {
      if (channel === 'email') {
        const url = await mailtoLink();
        // In a browser the mail app opens from this tab. Linking opens a new one, which the browser
        // blocks as a pop-up once the links have been fetched, or leaves blank: nothing seemed to happen.
        if (Platform.OS === 'web' && typeof window !== 'undefined') window.location.href = url;
        else await Linking.openURL(url);
        return;
      }
      const url = await shareLink(doc.companyId, doc.id);
      const text = `${tr('common:documentDetail.shareMessage', { kind: kindName, number: doc.number, amount: formatMoney(doc.totals.grandTotal) })}
${url}`;
      await Linking.openURL(`https://wa.me/${(party?.phone ?? '').replace(/[^0-9]/g, '')}?text=${encodeURIComponent(text)}`);
    }, {
      loading: tr('sales:detail.preparingMessage'),
      success: tr(channel === 'whatsapp' ? 'sales:detail.openedWhatsapp' : 'sales:detail.openedEmail'),
      icon: channel === 'whatsapp' ? 'whatsapp' : 'email-edit-outline',
    });

  const sendVia = (channel: 'email' | 'whatsapp') => {
    const hasContact = channel === 'email' ? !!party?.email : !!party?.phone;
    // Email goes from the server wherever it is sent from, so the customer gets the designed
    // email with the PDF and payment links; a browser opening a mail app could only send text.
    // WhatsApp opens the person's own WhatsApp with the link filled in: WhatsApp Business isn't connected yet.
    if (!hasContact || channel === 'whatsapp') compose(channel);
    else send(channel);
  };

  // The editor's "Save & send" lands here with ?send=email: send it once, as soon as the
  // document reads as finalised, and drop the flag so a reload or Back doesn't send again.
  const { send: sendParam, next: nextParam } = useLocalSearchParams<{ send?: string; next?: string }>();
  // Just issued from the editor (?next=compliance): offer what it still needs, the e-invoice and the
  // e-way bill, once. Worked out as it renders, so an IRN the company raises on its own takes its step away.
  const [nextDone, setNextDone] = useState(false);
  const needsEInvoice = eInvoiceApplicable && !['generated', 'cancelled'].includes(doc.compliance?.eInvoiceStatus ?? '');
  const needsEwayBill = ewayRequired && !ewayBill;
  const showNextSteps = nextParam === 'compliance' && !nextDone && doc.kind === 'invoice' && isFinalized(doc.status) && doc.status !== 'cancelled' && (needsEInvoice || needsEwayBill);
  const closeNextSteps = () => {
    setNextDone(true);
    // A reload or Back doesn't ask again.
    router.setParams({ next: undefined });
  };
  const sentFromEditor = useRef(false);
  const sendNow = useRef<typeof sendVia | null>(null);
  // Kept current after each render, as the editor does for its finalise shortcut.
  useEffect(() => {
    sendNow.current = sendVia;
  });
  useEffect(() => {
    if (sendParam !== 'email' || sentFromEditor.current || !isFinalized(doc.status)) return;
    sentFromEditor.current = true;
    router.setParams({ send: undefined });
    sendNow.current?.('email');
  }, [sendParam, doc.status, router]);

  // The party's others that can go into the same challan, invoice, receipt or bill, as the server says.
  const mergeable = record?.mergeableWith ?? [];
  const [mergeTarget, setMergeTarget] = useState<DocumentKind | null>(null);
  const merging = useSingleFlight();

  const convert = async (target: DocumentKind, alsoFrom: string[] = [], picked = false) => {
    setActionsOpen(false);
    // A return or note against several lines picks which, as from the Returns or Notes list: one way to make them.
    // A credit note from a return takes all of it: nothing to pick.
    if (NOTE_SOURCE[target] && doc.lines.length > 1 && doc.kind !== 'salesReturn') {
      router.push(`${listRouteFor(target)}/new?partyId=${doc.partyId}&sourceId=${doc.id}` as never);
      return;
    }
    // Others of the party's could go in too: choose them first.
    if (!picked && canMerge(doc.kind, target) && mergeable.length) {
      setMergeTarget(target);
      return;
    }
    const numbers = [doc.number, ...mergeable.filter((d) => alsoFrom.includes(d.id!)).map((d) => d.number)].join(', ');
    const res = await serverSave(() => convertDocument(doc.id, target, undefined, alsoFrom), tr('common:documentDetail.createdDraft', { kind: documentKindLabel(tr, target, 1) }), {
      icon: 'file-replace-outline',
      detail: tr('sales:detail.fromDocument', { number: numbers }),
    });
    if (res?.result) {
      setMergeTarget(null);
      // A return or note made from it opens ready to fill in (quantities, rates, reason), as from the line picker.
      const made = detailRouteFor(target, res.id ?? res.result);
      router.push((NOTE_SOURCE[target] ? `${made}/edit` : made) as never);
    }
  };

  /** The device copies their lines, so the others come in whole before the draft is made from them all. */
  const convertMerged = (target: DocumentKind, alsoFrom: string[]) =>
    merging.run(
      async () => {
        try {
          await Promise.all(alsoFrom.map((id) => fetchDocumentRecord(doc.companyId, id)));
        } catch (err) {
          toast.show(describeError(err, tr), 'error');
          return;
        }
        await convert(target, alsoFrom, true);
      },
      { hold: true },
    );

  const offered: { target: DocumentKind; label: string; icon: IconName }[] =
    doc.kind === 'quote' || doc.kind === 'proforma'
      ? [
          // A quote can become a proforma for the customer to pay an advance against.
          ...(doc.kind === 'quote' ? [{ target: 'proforma' as DocumentKind, label: tr('sales:detail.convertToProforma'), icon: 'file-document-outline' as IconName }] : []),
          { target: 'salesOrder', label: tr('sales:detail.convertToSalesOrder'), icon: 'clipboard-list-outline' },
          { target: 'invoice', label: tr('sales:detail.convertToInvoice'), icon: 'file-document-outline' },
        ]
      : doc.kind === 'salesOrder'
        ? [
            { target: 'delivery', label: tr('sales:detail.createDelivery'), icon: 'truck-outline' },
            { target: 'invoice', label: tr('sales:detail.convertToInvoice'), icon: 'file-document-outline' },
          ]
        : doc.kind === 'delivery'
          ? [{ target: 'invoice', label: tr('sales:detail.convertToInvoice'), icon: 'file-document-outline' }]
          : doc.kind === 'invoice'
            ? [
                { target: 'salesReturn', label: tr('sales:detail.createReturn'), icon: 'keyboard-return' },
                { target: 'creditNote', label: tr('sales:detail.createCreditNote'), icon: 'file-document-minus-outline' },
                { target: 'debitNote', label: tr('sales:detail.createDebitNote'), icon: 'file-document-plus-outline' },
              ]
            : doc.kind === 'purchaseOrder'
              ? [
                  { target: 'goodsReceipt', label: tr('sales:detail.createGoodsReceipt'), icon: 'package-down' },
                  { target: 'purchaseBill', label: tr('sales:detail.convertToBill'), icon: 'file-document-outline' },
                ]
              : doc.kind === 'goodsReceipt'
                ? [{ target: 'purchaseBill', label: tr('sales:detail.convertToBill'), icon: 'file-document-outline' }]
                : doc.kind === 'purchaseBill'
                  ? [
                      { target: 'purchaseReturn', label: tr('sales:detail.createReturn'), icon: 'package-up' },
                      { target: 'supplierCreditNote', label: tr('sales:detail.recordSupplierCreditNote'), icon: 'file-document-minus-outline' },
                      { target: 'supplierDebitNote', label: tr('sales:detail.recordSupplierDebitNote'), icon: 'file-document-plus-outline' },
                    ]
                  : // A stock-only return's money and GST go through one credit note made from it.
                    doc.kind === 'salesReturn' && doc.stockOnly && !returnLinks.length
                    ? [{ target: 'creditNote', label: tr('sales:return.createCreditNote'), icon: 'file-document-minus-outline' }]
                    : // A debit note's rate difference or new supply is reversed by a credit note against it.
                      doc.kind === 'debitNote'
                      ? [{ target: 'creditNote', label: tr('sales:detail.createCreditNote'), icon: 'file-document-minus-outline' }]
                      : [];
  // Only what can be made now: nothing from a draft or a cancelled document,
  // and an order or quote carried forward once (conversionBlock).
  // The server says what it allows (it reads which linked documents were made from this one, and
  // which this one was made from, such as the order behind a challan); the store's copy also rules out
  // one just made here before the server's copy refreshes. That list holds for the version it was read
  // at: once this one moves on here (a draft finalised), the store's copy decides until it is read again.
  const recordCurrent = !!record && record.status === doc.status && (docVersion === undefined || record.version === docVersion);
  const allowed = recordCurrent ? record.allowedConversions : undefined;
  const conversions = recordPending
    ? []
    : offered.filter((c) => (!allowed || allowed.includes(c.target)) && !conversionBlock(doc, c.target, allDocuments));

  const transitions = nextStatuses(doc.kind, doc.status).filter((s) => s !== 'cancelled');
  // An issued purchase bill or supplier note: its supplier's date (what GSTR-2B matches on) can still be set. A draft sets it in the editor.
  const supplierDated = SUPPLIER_DATED_KINDS.includes(doc.kind) && isFinalized(doc.status) && doc.status !== 'cancelled';
  // What Finalise moves a draft to (issued, received, sent…), as the editor's Finalise does.
  const finaliseTo = isFinalized(doc.status) ? undefined : transitions.find(isFinalized);

  const markAs = (s: DocStatus, message = tr('common:documentDetail.marked', { status: statusLabel(tr, s) })) => {
    // Finalising from here must pass the same stock check as the editor.
    const short = !isFinalized(doc.status) && isFinalized(s)
      && available && !company?.allowNegativeStock
      ? shortfallsAgainst(available, doc.lines, storeItems)
      : [];
    if (short.length) {
      toast.show(
        tr('sales:editor.insufficientStock', {
          date: formatDate(doc.date),
          // A long order would fill the screen; three names and a count are enough.
          names: [
            ...short.slice(0, 3).map((x) => tr('sales:editor.stockShort', { name: x.name, onHand: x.onHand, needed: x.needed, unit: x.unit })),
            ...(short.length > 3 ? [tr('sales:editor.stockMore', { count: short.length - 3 })] : []),
          ].join(', '),
        }),
        'warning',
        { icon: 'package-variant-closed-remove' },
      );
      return;
    }
    setStatusOpen(false);
    void applyStatus(s, message);
  };

  // Over the customer's credit limit the server refuses an invoice; the person may accept that and issue it anyway.
  const [creditRefusal, setCreditRefusal] = useState<{ status: DocStatus; message: string; reason: string } | null>(null);
  // Over an approval rule's amount the server keeps a finalised draft for an owner or admin: say that, not "finalised".
  const doneToast = (message: string, detail?: string) => {
    const now = useAppStore.getState().documents.find((d) => d.id === doc.id);
    if (now && isAwaitingApproval(now)) toast.show(tr('common:documentEditor.sentForApproval', { kind: kindName }), 'info', { icon: 'clipboard-clock-outline', detail });
    else toast.show(message, 'success', { icon: 'flag-checkered', detail, varies: true });
  };

  const applyStatus = async (s: DocStatus, message: string, overrideCreditLimit = false) => {
    if (!overrideCreditLimit && doc.kind !== 'invoice') {
      void serverSave(() => setDocumentStatus(doc.id, s)).then((res) => {
        if (res) doneToast(message, shownNumber);
      });
      return;
    }
    const res = await saveOnline(() => setDocumentStatus(doc.id, s, overrideCreditLimit ? { overrideCreditLimit: true } : undefined));
    if (!res) return;
    if (res.outcome === 'refused' && res.errorCode === 'CREDIT_LIMIT_EXCEEDED' && !overrideCreditLimit) {
      setCreditRefusal({ status: s, message, reason: res.error ?? '' });
      return;
    }
    if (res.outcome === 'refused' && res.errorCode === 'PAYMENT_HELD') {
      toast.show(tr('common:save.paymentHeld'), 'info', { icon: 'clipboard-clock-outline' });
      return;
    }
    if (res.outcome === 'refused') {
      toast.show(tr('common:save.refused', { reason: res.error }), 'error');
      return;
    }
    if (res.outcome === 'unreachable') {
      toast.show(tr('common:save.unreachable'), 'error');
      return;
    }
    doneToast(message, doc.number);
    // A draft invoice issued here: what it still needs, as when it is issued from the editor.
    if (doc.kind === 'invoice' && !isFinalized(doc.status) && isFinalized(s) && s !== 'cancelled') {
      setNextDone(false);
      router.setParams({ next: 'compliance' });
    }
  };

  // Finalise asks once, then finalises; the status list is for anything else.
  const finalise = () => (finaliseTo ? setConfirmFinalize(true) : setStatusOpen(true));
  // From the Actions menu a desktop lists the statuses in the same spot, as a menu; a phone opens the sheet.
  const openStatus = () => {
    setActionsOpen(false);
    if (desktop) {
      setMenuKind('status');
      openActionsMenu();
    } else setStatusOpen(true);
  };

  const headerCard = (
    <>
      {/* Header */}
      <Card style={{ gap: t.spacing.lg }}>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <View style={{ gap: 4, flex: 1 }}>
            <Text variant="caption" tone="muted">
              {kindName}
            </Text>
            <Text variant="h3" weight="700">
              {shownNumber}
            </Text>
            <Text variant="caption" tone="muted">
              {formatDate(doc.date)}
              {branch ? ` · ${branch.name}` : ''}
            </Text>
            {sourceLinks.map((s) => (
              <Pressable
                key={s.id}
                onPress={() => router.push(detailRouteFor(s.kind, s.id) as never)}
                accessibilityRole="link"
                style={{ flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start', marginTop: 2 }}
              >
                <Icon name="link-variant" size={14} color={t.c.primary} />
                <Text variant="caption" tone="primary" weight="600">
                  {tr('sales:detail.against', { kind: documentKindLabel(tr, s.kind, 1), number: s.number })}
                </Text>
              </Pressable>
            ))}
            {/* A credit note made from a return, and a return's credit note: each links to the other. */}
            {returnLinks.map((s) => (
              <Pressable
                key={s.id}
                onPress={() => router.push(detailRouteFor(s.kind, s.id) as never)}
                accessibilityRole="link"
                style={{ flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start', marginTop: 2 }}
              >
                <Icon name="link-variant" size={14} color={t.c.primary} />
                <Text variant="caption" tone="primary" weight="600">
                  {s.kind === 'salesReturn' ? tr('sales:return.fromReturn', { number: s.number }) : tr('sales:return.creditedBy', { number: s.number })}
                </Text>
              </Pressable>
            ))}
            {doc.stockOnly ? (
              <Text variant="caption" tone="muted">
                {[
                  doc.returnReason ? tr('sales:return.reasonLine', { reason: tr(`sales:return.reasonOption.${doc.returnReason}`) }) : null,
                  isFinalized(doc.status) && doc.status !== 'cancelled' && !returnLinks.length ? tr('sales:return.notCredited') : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </Text>
            ) : null}
          </View>
          <View style={{ alignItems: 'flex-end', gap: 6 }}>
            <StatusBadge status={doc.status} />
            {doc.kind === 'salesReturn' && !doc.stockOnly && sourceDoc && doc.date > creditNoteDeadline(sourceDoc.date) ? <Badge label={tr('common:component.pastCreditNoteDeadline')} tone="warning" size="sm" /> : null}
            {doc.status !== 'draft' && !knownToServer(doc.id) ? <Badge label={tr('common:component.provisional')} tone="warning" size="sm" /> : null}
            {doc.status === 'overdue' && overdueDays > 0 ? (
              <Text variant="micro" tone="bad" weight="600">
                {tr('sales:detail.daysLate', { count: overdueDays })}
              </Text>
            ) : null}
          </View>
        </View>

        <View style={{ height: 1, backgroundColor: t.c.line }} />

        <Pressable
          onPress={() =>
            party &&
            router.push(
              party.kind !== 'supplier'
                ? `/(app)/parties/customers/${party.id}`
                : `/(app)/parties/suppliers/${party.id}`,
            )
          }
          accessibilityRole="button"
          accessibilityLabel={party ? tr('sales:detail.openParty', { name: party.name }) : tr('sales:detail.openContact')}
          style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.md }}
        >
          {partyPending ? (
            <>
              <Skeleton height={42} width={42} radius={21} />
              <View style={{ flex: 1, gap: 6 }}>
                <Skeleton height={14} width={140} radius={4} />
                <Skeleton height={10} width={100} radius={4} />
              </View>
            </>
          ) : (
            <>
              <Avatar name={party?.name ?? '?'} size={42} />
              <View style={{ flex: 1, gap: 2 }}>
                <Text variant="body" weight="600">
                  {party?.name ?? tr('common:placeholder.unknown')}
                </Text>
                <Text variant="caption" tone="muted" numberOfLines={1}>
                  {party?.taxId ?? party?.phone ?? party?.email ?? '—'}
                </Text>
              </View>
            </>
          )}
          <Icon name="chevron-right" size={18} color={t.c.muted} />
        </Pressable>

        {/* Where the goods go: the consignee an older document named, else the customer's shipping address, else their billing. */}
        {shipping ? (
          <View style={{ flexDirection: 'row', gap: t.spacing.md }}>
            <View style={{ width: 42, alignItems: 'center', paddingTop: 2 }}>
              <Icon name="truck-delivery-outline" size={20} color={t.c.muted} />
            </View>
            <View style={{ flex: 1, gap: 2 }}>
              <Text variant="caption" tone="muted" weight="600" style={{ textTransform: 'uppercase', letterSpacing: 0.6 }}>
                {tr('sales:detail.shipTo')}
              </Text>
              {shipping.name ? (
                <Text variant="small" weight="600">
                  {shipping.name}
                </Text>
              ) : null}
              <Text variant="small">{shipping.lines}</Text>
              {shipping.gstin ? (
                <Text variant="caption" tone="muted">
                  {tr('sales:detail.shipToGstin', { gstin: shipping.gstin })}
                </Text>
              ) : null}
              <Text variant="caption" tone="muted">
                {tr(`sales:detail.shipToFrom.${shipping.from}` as 'sales:detail.shipToFrom.shipping')}
              </Text>
            </View>
          </View>
        ) : null}

        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: t.spacing.sm }}>
          {doc.dueDate ? <Badge label={tr('sales:detail.dueOn', { date: formatDate(doc.dueDate, 'dd MMM yyyy') })} tone={overdueDays > 0 ? 'danger' : 'neutral'} /> : null}
          {doc.validUntil ? <Badge label={tr('sales:detail.validTo', { date: formatDate(doc.validUntil, 'dd MMM') })} tone="neutral" /> : null}
          {doc.currency !== baseCurrency ? <Badge label={`${doc.currency} @ ${doc.exchangeRate.toFixed(2)}`} tone="info" /> : null}
          {doc.placeOfSupplyStateCode ? (
            <Badge label={tr('sales:detail.placeOfSupplyBadge', { state: INDIAN_STATES.find((s) => s.code === doc.placeOfSupplyStateCode)?.name ?? doc.placeOfSupplyStateCode })} tone="neutral" />
          ) : null}
          {doc.crossBorderTax ? <Badge label={tr(doc.crossBorderTax === 'withTax' ? 'sales:detail.crossBorderWithTax' : 'sales:detail.crossBorderWithoutTax')} tone="info" /> : null}
          {doc.reference ? <Badge label={tr('sales:detail.referenceBadge', { reference: doc.reference })} tone="neutral" /> : null}
          {doc.supplierDocNumber ? <Badge label={`${tr('sales:detail.theirNumber', { number: doc.supplierDocNumber })}${doc.supplierDocDate ? ` · ${formatDate(doc.supplierDocDate)}` : ''}`} tone="neutral" /> : null}
          {costCentre ? <Badge label={costCentre.name} tone="neutral" icon="sitemap-outline" /> : null}
        </View>
      </Card>
    </>
  );
  // The invoice's own part of the outstanding, red once overdue.
  const outstandingColor = overdueDays > 0 ? t.c.bad : t.c.warn;
  // An issued invoice from before the business registered for GST is only cancelled (and previewed): no edit,
  // payment, note, e-invoice, e-way bill or copy. A new invoice then charges GST. A business still unregistered
  // charges none on any invoice: those are ordinary, with every action.
  const preGst = isFinalized(doc.status) && doc.status !== 'cancelled' && !!company?.taxRegistration?.registered && issuedBeforeGst(doc, company);
  const payButtons = preGst
    ? null
    : (!recordPending && totalDue.minor > 0) || (canAdjust && !recordPending) ? (
      <>
        {!recordPending && totalDue.minor > 0 ? (
          <Button
            title={receivable ? tr('common:action.recordPayment') : tr('sales:detail.paySupplier')}
            icon={receivable ? 'cash-plus' : 'cash-minus'}
            onPress={() => router.push(payRoute as never)}
            fullWidth
          />
        ) : null}
        {canAdjust && !recordPending ? (
          <Button
            title={tr('sales:detail.adjustAdvance', { amount: formatMoney(adjustAmount!) })}
            icon="swap-horizontal"
            variant="secondary"
            onPress={() => router.push(adjustRoute as never)}
            fullWidth
          />
        ) : null}
      </>
    ) : null;
  const paymentCard = (
    <>
      {/* Payment status */}
      {isPayable && isFinalized(doc.status) && doc.status !== 'cancelled' ? (
        // On a desktop it heads the side column, level with the header card beside it.
        <Card style={{ marginTop: desktop ? 0 : t.spacing.md, gap: t.spacing.md }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
            <View style={{ gap: 3 }}>
              <Text variant="caption" tone="muted">{tr('sales:detail.outstanding')}</Text>
              {recordPending ? (
                <Skeleton height={22} width={110} radius={4} />
              ) : (
                <Text variant="h3" weight="700" tone={totalDue.minor > 0 ? (overdueDays > 0 ? 'bad' : 'warn') : 'good'}>
                  {formatMoney(totalDue)}
                </Text>
              )}
            </View>
            <View style={{ alignItems: 'flex-end', gap: 3 }}>
              <Text variant="caption" tone="muted">
                {tr('sales:detail.paid')}
              </Text>
              {recordPending ? (
                <Skeleton height={18} width={90} radius={4} />
              ) : (
                <Text variant="title" weight="600" tone="good">
                  {/* All that settled the invoice and its debit notes: payments and credit notes against either. */}
                  {formatMoney(money(settlement.payments.minor + settlement.credited.minor, doc.currency))}
                </Text>
              )}
            </View>
          </View>

          {recordPending ? (
            <Skeleton height={8} radius={4} />
          ) : (
            // As Home's invoice status: one bar in parts, each named with its amount under it. Outstanding
            // leads, on the left as it is in the heading above, then what settled it.
            <StatusBar
              emptyLabel={tr('sales:detail.nothingLeft')}
              segments={[
                // "Invoice due", not Outstanding: the heading's Outstanding has the debit notes in it too.
                { key: 'outstanding', label: tr('sales:detail.related.kindDue', { kind: kindName }), total: outstanding, color: outstandingColor },
                // What its debit notes still owe, part of the outstanding in the heading.
                { key: 'debit', label: tr('sales:detail.related.debitNotes'), count: debitDue.length, total: debitDueTotal, color: seriesColor(t.scheme, 4) },
                { key: 'payments', label: tr(receivable ? 'sales:detail.settlement.customerPayments' : 'sales:detail.settlement.supplierPayments'), count: settlement.paymentCount, total: settlement.payments, color: t.c.good },
                { key: 'credit', label: tr('sales:detail.settlement.creditNotes'), count: settlement.creditCount, total: settlement.credited, color: seriesColor(t.scheme, 0) },
              ].filter((s) => s.total.minor > 0)}
            />
          )}

          {/* Full width in the narrow side column, one above the other, as on a phone. */}
          {payButtons}
        </Card>
      ) : null}
    </>
  );
  // A customer's credit note: what it was for, what was adjusted or refunded, and what is left, with the
  // two ways to use what is left. On a note whose invoice was already paid, all of it is held for the customer.
  const noteCredit = doc.kind === 'creditNote' ? record?.credit : undefined;
  const noteBalance = noteCredit?.balance as Money | undefined;
  const noteRefunds = record?.refunds ?? [];
  const noteOpen = !!noteBalance && noteBalance.minor > 0 && isFinalized(doc.status) && doc.status !== 'cancelled';
  const creditRow = (label: string, value: Money | undefined, strong?: boolean) => (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: t.spacing.md }}>
      <Text variant={strong ? 'body' : 'small'} tone={strong ? 'default' : 'muted'} weight={strong ? '600' : '400'}>
        {label}
      </Text>
      <Text variant={strong ? 'body' : 'small'} weight={strong ? '700' : '500'} style={{ fontVariant: ['tabular-nums'] }}>
        {value ? formatMoney(value) : '—'}
      </Text>
    </View>
  );
  const noteCreditCard = noteCredit ? (
    <Card style={{ marginTop: desktop ? 0 : t.spacing.md, gap: t.spacing.md }}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: t.spacing.md }}>
        <Text variant="caption" tone="muted" weight="600" style={{ textTransform: 'uppercase', letterSpacing: 0.8 }}>
          {tr('sales:noteCredit.title')}
        </Text>
        <Badge label={tr(`sales:noteCredit.state.${noteCredit.state}`)} tone={noteCredit.state === 'closed' ? 'neutral' : noteCredit.state === 'open' ? 'info' : 'warning'} size="sm" />
      </View>
      <View style={{ gap: t.spacing.sm }}>
        {creditRow(tr('sales:noteCredit.total'), noteCredit.total as Money)}
        {creditRow(tr('sales:noteCredit.adjusted'), noteCredit.adjusted as Money)}
        {creditRow(tr('sales:noteCredit.refunded'), noteCredit.refunded as Money)}
        <View style={{ height: 1, backgroundColor: t.c.line }} />
        {creditRow(tr('sales:noteCredit.balance'), noteBalance, true)}
      </View>
      {noteOpen ? (
        <>
          <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
            {tr('sales:noteCredit.held')}
          </Text>
          {/* Full width in the narrow side column, one above the other, as on a phone. */}
          <Button
            title={tr('sales:noteCredit.adjust')}
            icon="swap-horizontal"
            variant="secondary"
            onPress={() => router.push(`/(app)/receipts/new?partyId=${doc.partyId}&noteId=${doc.id}` as never)}
            fullWidth
          />
          <Button title={tr('sales:noteCredit.refund')} icon="cash-refund" variant="secondary" onPress={() => setNoteRefundOpen(true)} fullWidth />
        </>
      ) : null}
      {noteRefunds.length ? (
        <View style={{ gap: t.spacing.xs }}>
          <Text variant="caption" tone="muted" weight="600">
            {tr('sales:noteCredit.refundsTitle')}
          </Text>
          {noteRefunds.map((p) => (
            <Pressable
              key={p.paymentId}
              onPress={() => router.push(`/(app)/payments/${p.paymentId}` as never)}
              accessibilityRole="link"
              style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm, paddingVertical: 6, opacity: pressed ? 0.6 : 1 })}
            >
              <Icon name="cash-refund" size={16} color={t.c.primary} />
              <Text variant="small" tone="primary" weight="600" style={{ flex: 1 }}>
                {[p.number, formatDate(p.date)].filter(Boolean).join(' · ')}
              </Text>
              <Text variant="small" weight="600" style={{ fontVariant: ['tabular-nums'] }}>
                {formatMoney(p.amount as Money)}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </Card>
  ) : null;
  const linesSection = (
    <>
      {/* Lines */}
      <Text variant="caption" tone="muted" weight="600" style={{ marginTop: t.spacing.xl, marginBottom: t.spacing.sm, textTransform: 'uppercase', letterSpacing: 0.8 }}>{tr('sales:detail.items')}</Text>
      <Card padded={false}>
        {doc.lines.map((line, i) => (
          <View
            key={line.id}
            style={{
              flexDirection: 'row',
              gap: t.spacing.md,
              padding: t.spacing.lg,
              borderBottomWidth: i < doc.lines.length - 1 ? 0.5 : 0,
              borderBottomColor: t.c.line,
            }}
          >
            <View style={{ flex: 1, gap: 3 }}>
              <Text variant="body" weight="600">
                {line.name}
              </Text>
              {/* A stock-only return: how many came back and in what condition; its credit note has the value. */}
              <Text variant="caption" tone="muted">
                {goodsOnly ? `${formatQty(line.quantity)} ${unitShortName(line.unit)}` : `${formatQty(line.quantity)} ${unitShortName(line.unit)} × ${formatMoney(line.unitPrice)}`}
                {!goodsOnly && line.discountValue > 0 ? ` · −${discountText(line)}` : ''}
              </Text>
              <View style={{ flexDirection: 'row', gap: 5, marginTop: 2 }}>
                {goodsOnly ? (
                  <Badge label={tr(`sales:return.conditionOption.${line.stockCondition ?? 'good'}`)} tone={(line.stockCondition ?? 'good') === 'good' ? 'neutral' : 'warning'} size="sm" />
                ) : (
                  <Badge label={lineRateLabel(line)} tone="neutral" size="sm" />
                )}
                {line.hsnCode ? <Badge label={`HSN ${line.hsnCode}`} tone="neutral" size="sm" /> : null}
              </View>
            </View>
            {goodsOnly ? null : (
              <Text variant="body" weight="700" style={{ fontVariant: ['tabular-nums'] }}>
                {formatMoney(lineAmount(line))}
              </Text>
            )}
          </View>
        ))}
      </Card>
    </>
  );
  const totalsCard = (
    <>
      <Card style={{ marginTop: desktop ? 0 : t.spacing.md }}>
        <TotalsPanel
          totals={doc.totals}
          chargesLabel={doc.chargesLabel || (doc.chargesKind ? tr(`sales:editor.chargesKind.${doc.chargesKind}` as 'sales:editor.chargesKind.other') : undefined)}
          currency={doc.currency}
          baseCurrency={baseCurrency}
          exchangeRate={doc.exchangeRate}
          tds={
            doc.tds
              ? { label: tr('common:totals.tdsLabel', { section: tdsSection(doc.tds.section)?.label ?? doc.tds.section, rate: formatPercent(doc.tds.rate) }), amount: doc.tds.amount }
              : doc.tdsExpected
                ? { label: tr('sales:tds.expectedLabel', { section: tdsSection(doc.tdsExpected.section)?.label ?? doc.tdsExpected.section, rate: formatPercent(doc.tdsExpected.rate) }), amount: doc.tdsExpected.amount, netLabel: tr('sales:tds.netReceivable') }
                : undefined
          }
          itc={itcBreakup}
          cess={cessRows}
        />
        {/* Capital goods bought on this bill: their cost is in Plant and machinery; the register adds depreciation. */}
        {capitalCost > 0 && !registered ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm, marginTop: t.spacing.sm, flexWrap: 'wrap' }}>
            <Text variant="caption" tone="muted" style={{ flex: 1, minWidth: 180 }}>
              {tr('purchases:asset.prompt', { amount: formatMoney(money(capitalCost, baseCurrency)) })}
            </Text>
            <Button
              title={tr('purchases:asset.add')}
              variant="secondary"
              size="sm"
              icon="office-building-plus-outline"
              onPress={() =>
                router.push({
                  pathname: '/(app)/books/fixed-assets/new',
                  params: {
                    sourceDocumentId: doc.id,
                    name: doc.lines.filter((l) => l.gst?.capitalGoods && !l.gst?.reimbursement).map((l) => l.name).join(', ').slice(0, 200),
                    cost: String(capitalCost),
                    acquiredOn: doc.date,
                    branchId: doc.branchId,
                    notes: tr('purchases:asset.fromBill', { number: doc.supplierDocNumber ? `${doc.number} (${doc.supplierDocNumber})` : doc.number }),
                  },
                } as never)
              }
            />
          </View>
        ) : null}
        {doc.selfInvoiceNumber ? (
          <Text variant="caption" tone="muted" style={{ marginTop: t.spacing.sm }}>
            {tr('purchases:tds.selfInvoice', { number: doc.selfInvoiceNumber })}
          </Text>
        ) : null}
        {doc.itcReversedOn && !doc.itcReclaimedOn ? (
          <Text variant="caption" tone="warn" style={{ marginTop: t.spacing.sm }}>
            {tr('purchases:tds.itcReversed', { date: formatDate(doc.itcReversedOn) })}
          </Text>
        ) : null}
      </Card>
    </>
  );
  // An issued invoice may be edited in full, its date kept, while nothing stands on it (RULES 6.23):
  // the server says so. When it can't, the reason is the hint.
  const editable = !preGst && (!isFinalized(doc.status) || (record?.editable ?? doc.editable) === true);
  type HintedBlock = 'periodLocked' | 'hasPayments' | 'hasCredit' | 'hasNotes' | 'eInvoiced' | 'ewayBill' | 'returnFiled' | 'laterStock';
  const editBlock = (record?.editBlock ?? doc.editBlock) as string | undefined;
  const hinted = (b: string | undefined): b is HintedBlock => !!b && !['notFinal', 'notInvoice'].includes(b);
  const editHint: string | undefined = preGst
    ? tr('sales:detail.editBlock.issuedBeforeGst')
    : editable || doc.status === 'cancelled'
      ? undefined
      : doc.kind === 'invoice'
        ? hinted(editBlock)
          ? tr(`sales:detail.editBlock.${editBlock}`)
          : undefined
        : // Only an invoice is edited once issued (RULES 6.23): say so rather than hide Edit.
          tr('sales:detail.editIssuedKind', { kind: kindName });
  const openEditor = () => router.push(`${detailRouteFor(doc.kind, doc.id)}/edit` as never);

  // Direct credit notes applied to it (or, on a note, where it was applied), each of which can be undone.
  // Newest first, as the payments under them (the server sends them oldest first).
  const applications = [...(record?.creditApplications ?? [])].sort(newestFirst);
  // On a customer's invoice, a credit note used on it from the receipt entry is one of its receipts, listed
  // with them; a supplier's note applied to a bill stays among its credit notes.
  const noteReceipts = receivable ? applications.filter((a) => a.documentId === doc.id) : [];
  const appliedNotes = receivable ? [] : applications;
  const onNote = doc.kind === 'creditNote';
  // A credit note's page, a customer's or a supplier's: where it was used is a tab beside its lines on a desktop.
  const noteTabs = doc.kind === 'creditNote' || doc.kind === 'supplierCreditNote';
  const usedOn = noteTabs ? appliedNotes.filter((a) => a.noteId === doc.id) : [];
  // What it went on may be an invoice, a debit note or a bill: its own detail page, whatever it is.
  const openUsedOn = (a: (typeof applications)[number]) => router.push(detailRouteFor((a.documentKind ?? (onNote ? 'invoice' : 'purchaseBill')) as DocumentKind, a.documentId) as never);
  // On an invoice, one receipt entry (PAY/…) is one receipt, whatever notes it drew on: their credit on this
  // invoice together. A note applied outside a receipt entry is one of its own, under the note's number.
  type NoteReceiptGroup = { key: string; receiptId?: string; number: string; notes: string[]; noteId: string; date: string; amount: Money; applicationIds: string[] };
  const noteReceiptGroups: NoteReceiptGroup[] = [];
  for (const a of noteReceipts) {
    const key = a.receiptId ?? a.id;
    const group = noteReceiptGroups.find((g) => g.key === key);
    if (group) {
      group.amount = money(group.amount.minor + (a.amount as Money).minor, group.amount.currency);
      group.applicationIds.push(a.id);
      if (!group.notes.includes(a.noteNumber)) group.notes.push(a.noteNumber);
    } else {
      noteReceiptGroups.push({ key, receiptId: a.receiptId, number: a.receiptNumber ?? a.noteNumber, notes: [a.noteNumber], noteId: a.noteId, date: a.date, amount: a.amount as Money, applicationIds: [a.id] });
    }
  }
  /** A receipt entry opens as a receipt; a note applied on its own opens the note. */
  const openNoteReceipt = (g: Pick<NoteReceiptGroup, 'receiptId' | 'noteId'>) => router.push((g.receiptId ? `/(app)/payments/${g.receiptId}` : detailRouteFor('creditNote', g.noteId)) as never);
  const undoApplication = (applicationId: string | string[], label: string) =>
    runRemote(
      async () => {
        for (const id of Array.isArray(applicationId) ? applicationId : [applicationId]) await removeCreditApplication(doc.companyId, id);
        await recordQuery.refetch();
        void queryClient.invalidateQueries({ queryKey: ['document'] });
        // A receipt entry by credit notes is smaller, or gone, in the receipts and on its own page.
        for (const key of [['moneyIn', doc.companyId], ['creditReceipt', doc.companyId]]) void queryClient.invalidateQueries({ queryKey: key });
      },
      { loading: tr('sales:detail.creditApplications.undoing'), success: tr('sales:detail.creditApplications.undone', { label }), icon: 'undo-variant' },
    );

  const paymentsSection = (
    <>
      {/* On a desktop a note's uses are the "Used on" tab beside its lines instead. */}
      {appliedNotes.length > 0 && !(desktop && noteTabs) ? (
        <>
          {/* On a credit note: each invoice it was used on as a receipt, which opens from here. */}
          <Text variant="caption" tone="muted" weight="600" style={{ marginTop: t.spacing.xl, marginBottom: t.spacing.sm, textTransform: 'uppercase', letterSpacing: 0.8 }}>
            {tr(onNote ? 'sales:detail.creditApplications.usedTitle' : 'sales:detail.creditApplications.title')}
          </Text>
          <Card padded={false}>
            {appliedNotes.map((a, i) => {
              const fromNote = a.noteId === doc.id;
              const other = fromNote ? a.documentNumber : a.noteNumber;
              return (
                <View
                  key={a.id}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: t.spacing.md,
                    padding: t.spacing.lg,
                    borderBottomWidth: i < appliedNotes.length - 1 ? 0.5 : 0,
                    borderBottomColor: t.c.line,
                  }}
                >
                  <Pressable
                    onPress={() => (fromNote ? openUsedOn(a) : router.push(detailRouteFor('supplierCreditNote', a.noteId) as never))}
                    accessibilityRole="button"
                    accessibilityLabel={other}
                    style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: t.spacing.md }}
                  >
                    <Icon name={onNote ? 'cash-check' : 'file-document-minus-outline'} size={20} color={onNote ? t.c.good : t.c.primary} />
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text variant="body" weight="600">
                        {other}
                      </Text>
                      <Text variant="caption" tone="muted">
                        {onNote
                          ? [a.receiptNumber, tr('sales:detail.creditApplications.receiptOn', { date: formatDate(a.date), amount: formatMoney(a.amount as Money) })].filter(Boolean).join(' · ')
                          : `${formatDate(a.date)} · ${formatMoney(a.amount as Money)}`}
                      </Text>
                    </View>
                  </Pressable>
                  <Button
                    title={tr('sales:detail.creditApplications.undo')}
                    variant="ghost"
                    size="sm"
                    icon="undo-variant"
                    onPress={() => undoApplication(a.id, other)}
                    disabled={busy}
                  />
                </View>
              );
            })}
          </Card>
        </>
      ) : null}
      {/* Payments, and on an invoice the credit notes used on it as receipts */}
      {relatedPayments.length + noteReceipts.length > 0 ? (
        <>
          <Text variant="caption" tone="muted" weight="600" style={{ marginTop: t.spacing.xl, marginBottom: t.spacing.sm, textTransform: 'uppercase', letterSpacing: 0.8 }}>{tr(receivable ? 'sales:detail.receipts' : 'sales:detail.payments')}</Text>
          <Card padded={false}>
            {noteReceiptGroups.map((g, i) => (
              <View
                key={g.key}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: t.spacing.md,
                  padding: t.spacing.lg,
                  borderBottomWidth: i < noteReceiptGroups.length + relatedPayments.length - 1 ? 0.5 : 0,
                  borderBottomColor: t.c.line,
                }}
              >
                <Pressable
                  onPress={() => openNoteReceipt(g)}
                  accessibilityRole="button"
                  accessibilityLabel={g.number}
                  style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: t.spacing.md }}
                >
                  <Icon name="cash-check" size={20} color={t.c.good} />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text variant="body" weight="600">
                      {g.number}
                    </Text>
                    <Text variant="caption" tone="muted">
                      {[formatDate(g.date), tr('sales:detail.creditApplications.method'), g.receiptId ? g.notes.join(', ') : undefined].filter(Boolean).join(' · ')}
                    </Text>
                  </View>
                  <Text variant="body" weight="700" tone="good">
                    {formatMoney(g.amount)}
                  </Text>
                </Pressable>
                <Button title={tr('sales:detail.creditApplications.undo')} variant="ghost" size="sm" icon="undo-variant" onPress={() => undoApplication(g.applicationIds, g.number)} disabled={busy} />
              </View>
            ))}
            {relatedPayments.map((p, i) => {
              const alloc = p.allocations.find((a) => a.documentId === doc.id);
              return (
                <Pressable
                  key={p.id}
                  onPress={() => router.push(`/(app)/payments/${p.id}`)}
                  accessibilityRole="button"
                  accessibilityLabel={tr('sales:detail.paymentNumber', { number: p.number })}
                  style={({ pressed }) => ({
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: t.spacing.md,
                    padding: t.spacing.lg,
                    borderBottomWidth: i < relatedPayments.length - 1 ? 0.5 : 0,
                    borderBottomColor: t.c.line,
                    backgroundColor: pressed ? t.c.card2 : 'transparent',
                  })}
                >
                  <Icon name="cash-check" size={20} color={t.c.good} />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text variant="body" weight="600">
                      {p.number}
                    </Text>
                    <Text variant="caption" tone="muted">
                      {formatDate(p.date)} · {paymentMethodLabel(tr, p.method)}
                      {p.reference ? ` · ${p.reference}` : ''}
                    </Text>
                    {/* A with-tax advance applied here: the GST it carries. */}
                    {p.advanceTax && !p.advanceTax.reverseCharge && p.advanceTax.rate > 0 ? (
                      <Text variant="caption" tone="muted">
                        {tr('sales:payment.includesGst', { amount: formatMoney(inclusiveTax(alloc?.amount ?? p.amount, p.advanceTax.rate + (p.advanceTax.cessRate ?? 0))) })}
                      </Text>
                    ) : null}
                  </View>
                  <Text variant="body" weight="700" tone="good">
                    {formatMoney(alloc?.amount ?? p.amount)}
                  </Text>
                </Pressable>
              );
            })}
          </Card>
        </>
      ) : null}
    </>
  );
  const complianceSection = (
    <>
      {/* Compliance */}
      <ApprovalBanner doc={doc} />
      <ComplianceCard document={doc} onPrintEInvoice={printEInvoice} printing={busy} />
    </>
  );
  // The company's own fields, as the document holds them.
  const fieldDefs = useCustomFields('document', true);
  const filledFields = fieldDefs.filter((f) => {
    const v = doc.customFields?.[f.id];
    return v !== undefined && v !== null && v !== '' && !(f.kind === 'checkbox' && v === false);
  });
  const customFieldsCard = filledFields.length ? (
    <Card style={{ marginTop: t.spacing.md, gap: t.spacing.sm }}>
      {filledFields.map((f) => {
        const v = doc.customFields![f.id];
        const shown = f.kind === 'checkbox' ? tr('common:component.yes') : f.kind === 'date' && typeof v === 'string' ? formatDate(v) : String(v);
        return (
          <View key={f.id} style={{ flexDirection: 'row', justifyContent: 'space-between', gap: t.spacing.md }}>
            <Text variant="small" tone="muted">
              {f.label}
            </Text>
            <Text variant="small" weight="600" style={{ flexShrink: 1, textAlign: 'right' }}>
              {shown}
            </Text>
          </View>
        );
      })}
    </Card>
  ) : null;

  const notesCard = (
    <>
      {customFieldsCard}
      {/* Notes */}
      {doc.notes || doc.terms ? (
        <Card style={{ marginTop: t.spacing.md, gap: t.spacing.md }}>
          {doc.notes ? (
            <View style={{ gap: 4 }}>
              <Text variant="caption" tone="muted" weight="600">{tr('sales:detail.notes')}</Text>
              <Text variant="small" style={{ lineHeight: 20 }}>
                {doc.notes}
              </Text>
            </View>
          ) : null}
          {doc.terms ? (
            <View style={{ gap: 4 }}>
              <Text variant="caption" tone="muted" weight="600">{tr('sales:detail.terms')}</Text>
              <Text variant="small" tone="muted" style={{ lineHeight: 20 }}>
                {doc.terms}
              </Text>
            </View>
          ) : null}
        </Card>
      ) : null}
    </>
  );

  // A line's price, discount, tax and amount: every document but a stock-only return, which has none.
  const itemMoneyColumns: Column<DocumentLine>[] = [
    { key: 'rate', header: tr('sales:detail.rate'), width: 130, align: 'right', render: (line) => <Cell mono>{formatMoney(line.unitPrice)}</Cell> },
    {
      key: 'discount',
      header: tr('sales:detail.discount'),
      width: 110,
      align: 'right',
      render: (line) => (
        <Cell tone="muted" mono>
          {line.discountValue > 0 ? discountText(line) : '—'}
        </Cell>
      ),
    },
    { key: 'tax', header: tr('sales:detail.taxRate'), width: 80, align: 'right', render: (line) => <Cell tone="muted">{lineRateLabel(line)}</Cell> },
    {
      key: 'amount',
      header: tr('sales:detail.lineAmount'),
      width: 140,
      align: 'right',
      render: (line) => (
        <Cell weight="700" mono>
          {formatMoney(lineAmount(line))}
        </Cell>
      ),
    },
  ];

  // A desktop lays the lines out as a table, with the actions in the page
  // header instead of a sticky footer.
  const itemsTable = (
    <DataTable
      pageSize={TABLE_PAGE_SIZE}
      pageSizeOptions={TABLE_PAGE_SIZES}
      tableKey="document-items"
      scroll={false}
      columns={[
        {
          key: 'item',
          header: tr('sales:detail.lineItem'),
          flex: 3,
          render: (line) => (
            <View style={{ gap: 2, maxWidth: '100%' }}>
              <Cell weight="600">{line.name}</Cell>
              {line.hsnCode ? <Cell tone="muted">{`HSN ${line.hsnCode}`}</Cell> : null}
            </View>
          ),
        },
        { key: 'qty', header: tr('sales:detail.qty'), width: 100, align: 'right', render: (line) => <Cell mono>{`${formatQty(line.quantity)} ${unitShortName(line.unit)}`}</Cell> },
        // A stock-only return: what came back and in what condition; no price (its credit note has the value).
        ...(goodsOnly
          ? [
              {
                key: 'condition',
                header: tr('sales:return.condition'),
                width: 160,
                render: (line: DocumentLine) => <Cell tone={(line.stockCondition ?? 'good') === 'good' ? undefined : 'warn'}>{tr(`sales:return.conditionOption.${line.stockCondition ?? 'good'}`)}</Cell>,
              },
            ]
          : itemMoneyColumns),
      ]}
      rows={doc.lines}
      rowKey={(line) => line.id}
    />
  );
  // What stands against an invoice or bill, a table each beside its lines: the returns and credit notes
  // made from it and the direct notes applied to it, the debit notes made from it, and the payments on it.
  type RelatedRow = { id: string; kind?: DocumentKind; number: string; date?: string; status?: DocStatus; total?: Money; outstanding?: Money; applicationId?: string; eInvoiceStatus?: EInvoiceStatus };
  const madeFromThis: RelatedRow[] = (record?.linkedDocuments ?? allDocuments.filter((d) => d.sourceDocumentId === doc.id).map((d) => ({ id: d.id, kind: d.kind, number: d.number, date: d.date, status: d.status, grandTotal: d.totals.grandTotal })))
    .filter((d) => d.id && d.number)
    .map((d) => ({ id: d.id!, kind: d.kind as DocumentKind | undefined, number: d.number!, date: d.date, status: d.status as DocStatus | undefined, total: d.grandTotal as Money | undefined, outstanding: (d as { outstanding?: Money }).outstanding, eInvoiceStatus: (d as { eInvoiceStatus?: EInvoiceStatus }).eInvoiceStatus }))
    .sort(newestFirst);
  // Returns are goods back, apart from the credit notes that carry the money (an older return carried its own).
  const returnRows = madeFromThis.filter((d) => d.kind === 'salesReturn' || d.kind === 'purchaseReturn');
  // Two sources, the notes made from it and the notes applied to it: put in one order, newest first. A customer's
  // note used on an invoice is one of its receipts instead (the receipts tab).
  const creditRows: RelatedRow[] = [
    ...madeFromThis.filter((d) => d.kind && CREDIT_KINDS.includes(d.kind) && d.kind !== 'salesReturn' && d.kind !== 'purchaseReturn'),
    ...appliedNotes
      .filter((a) => a.documentId === doc.id)
      .map((a) => ({ id: a.noteId, kind: (receivable ? 'creditNote' : 'supplierCreditNote') as DocumentKind, number: a.noteNumber, date: a.date, total: a.amount as Money, applicationId: a.id })),
  ].sort(newestFirst);
  const debitRows = madeFromThis.filter((d) => d.kind === 'debitNote' || d.kind === 'supplierDebitNote');
  const anyAdvanceGst = relatedPayments.some((p) => p.advanceTax && !p.advanceTax.reverseCharge && p.advanceTax.rate > 0);
  const counted = (label: string, n: number) => (n > 0 ? `${label} (${n})` : label);
  const emptyText = (text: string) => (
    <Text variant="small" tone="muted" style={{ padding: t.spacing.lg }}>
      {text}
    </Text>
  );
  const noteColumns = (withOutstanding: boolean) => [
    { key: 'number', header: tr('common:table.number'), flex: 2, render: (r: RelatedRow) => <Cell weight="600">{r.number}</Cell> },
    { key: 'type', header: tr('common:table.type'), flex: 2, render: (r: RelatedRow) => <Cell tone="muted">{r.kind ? documentKindLabel(tr, r.kind, 1) : ''}</Cell> },
    { key: 'date', header: tr('common:table.date'), width: 130, render: (r: RelatedRow) => <Cell tone="muted">{r.date ? formatDate(r.date) : ''}</Cell> },
    {
      key: 'status',
      header: tr('common:table.status'),
      width: 140,
      // A direct note applied here has no status of its own on this invoice: it was applied.
      render: (r: RelatedRow) => (r.applicationId ? <Badge label={tr('sales:detail.related.applied')} tone="neutral" size="sm" /> : r.status ? <StatusBadge status={r.status} /> : null),
    },
    // Each note's own e-invoice: reported or not, without opening it.
    {
      key: 'eInvoice',
      header: tr('compliance:einv.eInvoice'),
      width: 150,
      secondary: true,
      render: (r: RelatedRow) => {
        const meta = r.eInvoiceStatus ? E_INVOICE_STATUS_META[r.eInvoiceStatus] : undefined;
        return meta ? <Badge label={keyLabel(tr, meta.labelKey)} tone={meta.tone} icon={meta.icon} size="sm" /> : <Cell tone="muted">—</Cell>;
      },
    },
    ...(withOutstanding ? [{ key: 'outstanding', header: tr('common:table.outstanding'), width: 140, align: 'right' as const, render: (r: RelatedRow) => <Cell mono tone="muted">{r.outstanding ? formatMoney(r.outstanding) : '—'}</Cell> }] : []),
    { key: 'amount', header: tr('common:table.amount'), width: 150, align: 'right' as const, render: (r: RelatedRow) => <Cell weight="700" mono>{r.total ? formatMoney(r.total) : ''}</Cell> },
  ];
  const creditTable = (
    <DataTable
      pageSize={TABLE_PAGE_SIZE}
      pageSizeOptions={TABLE_PAGE_SIZES}
      tableKey="document-credit-notes"
      scroll={false}
      columns={noteColumns(false)}
      rows={creditRows}
      rowKey={(r) => r.applicationId ?? r.id}
      onRowPress={(r) => router.push(detailRouteFor(r.kind ?? 'creditNote', r.id) as never)}
      // A direct note applied here can be taken off again.
      rowActions={(r) => (r.applicationId ? [{ key: 'undo', label: tr('sales:detail.creditApplications.undo'), icon: 'undo-variant', onPress: () => undoApplication(r.applicationId!, r.number) }] : [])}
      empty={emptyText(tr('sales:detail.related.noCreditNotes'))}
    />
  );
  const returnsTable = (
    <DataTable
      pageSize={TABLE_PAGE_SIZE}
      pageSizeOptions={TABLE_PAGE_SIZES}
      tableKey="document-returns"
      scroll={false}
      // A sales return records goods only, with no amount of its own: its credit note, in the next tab, has it.
      // A bill's purchase returns keep theirs.
      columns={receivable ? noteColumns(false).filter((c) => c.key !== 'amount') : noteColumns(false)}
      rows={returnRows}
      rowKey={(r) => r.id}
      onRowPress={(r) => router.push(detailRouteFor(r.kind ?? 'salesReturn', r.id) as never)}
      empty={emptyText(tr('sales:return.noReturns'))}
    />
  );
  const debitTable = (
    <DataTable
      pageSize={TABLE_PAGE_SIZE}
      pageSizeOptions={TABLE_PAGE_SIZES}
      tableKey="document-debit-notes"
      scroll={false}
      columns={noteColumns(true)}
      rows={debitRows}
      rowKey={(r) => r.id}
      onRowPress={(r) => router.push(detailRouteFor(r.kind ?? 'debitNote', r.id) as never)}
      empty={emptyText(tr('sales:detail.related.noDebitNotes'))}
    />
  );
  // The receipts tab: the payments on it and, on a customer's invoice, the credit notes used on it as receipts.
  type ReceiptRow = {
    key: string;
    number: string;
    date: string;
    method: string;
    reference?: string;
    amount: Money;
    payment?: (typeof relatedPayments)[number];
    noteId?: string;
    receiptId?: string;
    applicationIds?: string[];
  };
  const receiptRows: ReceiptRow[] = [
    ...relatedPayments.map((p) => ({
      key: p.id,
      number: p.number,
      date: p.date,
      method: paymentMethodLabel(tr, p.method),
      reference: p.reference,
      amount: p.allocations.find((a) => a.documentId === doc.id)?.amount ?? p.amount,
      payment: p,
    })),
    // A receipt entry by credit notes: its PAY number, the notes in the reference.
    ...noteReceiptGroups.map((g) => ({
      key: `cap:${g.key}`,
      number: g.number,
      date: g.date,
      method: tr('sales:detail.creditApplications.method'),
      reference: g.receiptId ? g.notes.join(', ') : undefined,
      amount: g.amount,
      noteId: g.noteId,
      receiptId: g.receiptId,
      applicationIds: g.applicationIds,
    })),
  ].sort(newestFirst);
  const paymentsTable = (
    <DataTable
      pageSize={TABLE_PAGE_SIZE}
      pageSizeOptions={TABLE_PAGE_SIZES}
      tableKey="document-payments"
      scroll={false}
      columns={[
        { key: 'number', header: tr('common:table.number'), flex: 2, render: (r) => <Cell weight="600">{r.number}</Cell> },
        { key: 'date', header: tr('common:table.date'), width: 130, render: (r) => <Cell tone="muted">{formatDate(r.date)}</Cell> },
        { key: 'method', header: tr('common:table.method'), width: 130, render: (r) => <Cell tone="muted">{r.method}</Cell> },
        { key: 'reference', header: tr('common:table.reference'), flex: 2, render: (r) => <Cell tone="muted">{r.reference || '—'}</Cell> },
        // A with-tax advance applied here: the GST it carries.
        ...(anyAdvanceGst
          ? [
              {
                key: 'gst',
                header: tr('sales:payment.gstIncluded'),
                width: 140,
                align: 'right' as const,
                render: (r: ReceiptRow) => {
                  const p = r.payment;
                  return (
                    <Cell mono tone="muted">
                      {p?.advanceTax && !p.advanceTax.reverseCharge && p.advanceTax.rate > 0 ? formatMoney(inclusiveTax(r.amount, p.advanceTax.rate + (p.advanceTax.cessRate ?? 0))) : '—'}
                    </Cell>
                  );
                },
              },
            ]
          : []),
        {
          key: 'amount',
          header: tr('common:table.amount'),
          width: 150,
          align: 'right',
          render: (r) => (
            <Cell weight="700" mono tone="good">
              {formatMoney(r.amount)}
            </Cell>
          ),
        },
      ]}
      rows={receiptRows}
      rowKey={(r) => r.key}
      // A receipt by credit notes opens as a receipt (a note applied on its own, the note).
      onRowPress={(r) => (r.noteId ? openNoteReceipt({ receiptId: r.receiptId, noteId: r.noteId }) : router.push(`/(app)/payments/${r.key}` as never))}
      rowActions={(r) => (r.applicationIds ? [{ key: 'undo', label: tr('sales:detail.creditApplications.undo'), icon: 'undo-variant', onPress: () => undoApplication(r.applicationIds!, r.number) }] : [])}
      empty={emptyText(tr(receivable ? 'sales:detail.related.noReceipts' : 'sales:detail.related.noPayments'))}
    />
  );
  // A credit note's "Used on" tab: each invoice (or debit note, or bill) it went on, which opens on its own
  // page and can be undone. On a customer's note each is a receipt on that invoice.
  const usedTable = (
    <DataTable
      pageSize={TABLE_PAGE_SIZE}
      pageSizeOptions={TABLE_PAGE_SIZES}
      tableKey="document-note-used-on"
      scroll={false}
      columns={[
        { key: 'number', header: tr('common:table.number'), flex: 2, render: (a) => <Cell weight="600">{a.documentNumber}</Cell> },
        { key: 'type', header: tr('common:table.type'), flex: 2, render: (a) => <Cell tone="muted">{a.documentKind ? documentKindLabel(tr, a.documentKind as DocumentKind, 1) : ''}</Cell> },
        { key: 'date', header: tr('common:table.date'), width: 130, render: (a) => <Cell tone="muted">{formatDate(a.date)}</Cell> },
        {
          key: 'as',
          header: tr('sales:detail.creditApplications.recordedAs'),
          width: 160,
          // The receipt entry it was made in (PAY/…); otherwise what it was.
          render: (a) =>
            a.receiptNumber ? (
              <Cell weight="600">{a.receiptNumber}</Cell>
            ) : (
              <Badge label={tr(onNote ? 'sales:detail.creditApplications.asReceipt' : 'sales:detail.related.applied')} tone={onNote ? 'success' : 'neutral'} size="sm" />
            ),
        },
        {
          key: 'amount',
          header: tr('common:table.amount'),
          width: 150,
          align: 'right',
          render: (a) => (
            <Cell weight="700" mono>
              {formatMoney(a.amount as Money)}
            </Cell>
          ),
        },
      ]}
      rows={usedOn}
      rowKey={(a) => a.id}
      onRowPress={openUsedOn}
      rowActions={(a) => [{ key: 'undo', label: tr('sales:detail.creditApplications.undo'), icon: 'undo-variant', onPress: () => undoApplication(a.id, a.documentNumber) }]}
      empty={emptyText(tr('sales:detail.creditApplications.notUsed'))}
    />
  );
  const desktopLines = (
    <View style={{ gap: t.spacing.sm, marginTop: t.spacing.md }}>
      {noteTabs ? (
        <View style={{ alignSelf: 'flex-start', maxWidth: '100%' }}>
          <Segmented
            size="sm"
            options={[
              { value: 'items', label: counted(tr('sales:detail.items'), doc.lines.length) },
              { value: 'used', label: counted(tr('sales:detail.creditApplications.usedTab'), usedOn.length) },
            ]}
            value={relatedTab === 'used' ? 'used' : 'items'}
            onChange={(v) => setRelatedTab(v as typeof relatedTab)}
          />
        </View>
      ) : isPayable ? (
        <View style={{ alignSelf: 'flex-start', maxWidth: '100%' }}>
          <Segmented
            size="sm"
            options={[
              { value: 'items', label: counted(tr('sales:detail.items'), doc.lines.length) },
              { value: 'returns', label: counted(tr('sales:return.returnsTab'), returnRows.length) },
              { value: 'credit', label: counted(tr('sales:detail.settlement.creditNotes'), creditRows.length) },
              { value: 'debit', label: counted(tr('sales:detail.related.debitNotes'), debitRows.length) },
              { value: 'payments', label: counted(tr(receivable ? 'sales:detail.receipts' : 'sales:detail.payments'), receiptRows.length) },
            ]}
            value={relatedTab}
            onChange={(v) => setRelatedTab(v as typeof relatedTab)}
          />
        </View>
      ) : (
        <Text variant="caption" tone="muted" weight="600" style={{ textTransform: 'uppercase', letterSpacing: 0.8 }}>
          {tr('sales:detail.items')}
        </Text>
      )}
      {noteTabs ? (relatedTab === 'used' ? usedTable : itemsTable) : !isPayable || relatedTab === 'items' ? itemsTable : relatedTab === 'returns' ? returnsTable : relatedTab === 'credit' ? creditTable : relatedTab === 'debit' ? debitTable : paymentsTable}
    </View>
  );

  // One label for the PDF everywhere: saved in a browser, shared from a phone.
  const pdfLabel = tr(Platform.OS === 'web' ? 'sales:print.savePdf' : 'sales:print.sharePdf');
  const pdfIcon = Platform.OS === 'web' ? 'file-download-outline' : 'share-variant';
  // A quote, order, delivery or receipt is there to be carried forward: that is its main action once it's out.
  const primaryConversion =
    isFinalized(doc.status) && doc.status !== 'cancelled' && ['quote', 'proforma', 'salesOrder', 'delivery', 'purchaseOrder', 'goodsReceipt'].includes(doc.kind)
      ? (conversions.find((c) => c.target === 'invoice' || c.target === 'purchaseBill') ?? conversions[0])
      : undefined;
  const finaliseLabel = finaliseActionLabel(tr, doc.kind);
  // The main action, always last (rightmost): finalise a draft, carry forward, or the PDF.
  const primaryAction = !isFinalized(doc.status)
    ? { title: finaliseLabel, icon: 'check-decagram-outline' as IconName, onPress: finalise, loading: false }
    : primaryConversion
      ? { title: primaryConversion.label, icon: primaryConversion.icon, onPress: () => void convert(primaryConversion.target), loading: false }
      : { title: pdfLabel, icon: pdfIcon as IconName, onPress: shareDocument, loading: busy };

  // What the Actions button offers: a sheet on a phone, a menu from the button on a desktop.
  const allActionItems: { label: string; icon: IconName; onPress: () => void; danger?: boolean; keep?: boolean }[] = [
    // What it can become comes first: the reason most people open this sheet.
    ...conversions.filter((c) => c !== primaryConversion).map((c) => ({ label: c.label, icon: c.icon, onPress: () => void convert(c.target) })),
    ...(isFinalized(doc.status)
      ? [
          // The PDF is the footer's own button, unless carrying it forward took that place.
          ...(primaryConversion ? [{ label: pdfLabel, icon: 'file-pdf-box' as const, onPress: shareDocument }] : []),
          // Reported to the IRP, or moving under an e-way bill: those print as the portal prints them.
          ...(hasIrn(doc) ? [{ label: tr('compliance:einv.print'), icon: 'qrcode' as const, onPress: () => void printEInvoice() }] : []),
          ...(ewayBill ? [{ label: tr('compliance:ewb.print'), icon: 'truck-outline' as const, onPress: printBill.run }] : []),
          { label: tr('sales:detail.sendEmail'), icon: 'email-outline' as const, onPress: () => sendVia('email') },
          { label: tr('sales:detail.sendWhatsapp'), icon: 'whatsapp' as const, onPress: () => sendVia('whatsapp') },
          // An issued invoice, not itself a copy, can repeat; the server says if it can't.
          ...(doc.kind === 'invoice' && !doc.recurringParentId && doc.status !== 'cancelled'
            ? [{ label: doc.recurrence && doc.recurrence !== 'none' ? `${tr('sales:recurring.action')} · ${tr(`sales:recurring.frequency.${doc.recurrence}`)}` : tr('sales:recurring.action'), icon: 'repeat' as const, onPress: () => setRecurrenceOpen(true) }]
            : []),
          { label: Platform.OS === 'web' ? tr('sales:detail.copyLink') : tr('sales:detail.shareLink'), icon: 'link-variant' as const, onPress: () =>
              runRemote(async () => handOverLink(await pdfLink(doc.companyId, doc.id)), {
                loading: tr('sales:detail.creatingLink'),
                success: tr(Platform.OS === 'web' ? 'common:documentDetail.linkCopied' : 'sales:detail.linkReady'),
                icon: 'link-variant',
              }) },
          // No "Payment link" here: online payments (Razorpay) are coming soon, and the server mints no link
          // until there is a page to pay on. A mail draft still carries one where the server makes it (mailtoLink).
          ...(editable
            ? [{ label: tr('sales:detail.edit'), icon: 'pencil-outline' as const, onPress: openEditor }]
            : editHint
              ? [{ label: tr('sales:detail.edit'), icon: 'pencil-off-outline' as const, onPress: () => toast.show(editHint, 'info') }]
              : []),
        ]
      : [{ label: tr('sales:detail.edit'), icon: 'pencil-outline' as const, onPress: openEditor }]),
    // Only on what money settles; a quote or an order has nothing to pay.
    ...(isPayable && doc.status !== 'cancelled'
      ? [
          {
            label: receivable ? tr('common:action.recordPayment') : tr('sales:detail.paySupplier'),
            icon: (receivable ? 'cash-plus' : 'cash-minus') as IconName,
            onPress: () => {
              if (!isFinalized(doc.status)) return toast.show(tr('common:documentDetail.issueFirst'), 'warning');
              if (totalDue.minor <= 0) return toast.show(tr('common:documentDetail.nothingDue'), 'info', { icon: 'check-decagram-outline', detail: doc.number });
              router.push(payRoute as never);
            },
          },
        ]
      : []),
    { label: tr('sales:detail.previewDocument'), icon: 'eye-outline' as const, keep: true, onPress: () => router.push(`/(app)/documents/${doc.id}`) },
    ...(eInvoiceApplicable && doc.compliance?.eInvoiceStatus !== 'generated' && doc.compliance?.eInvoiceStatus !== 'cancelled'
      ? [{ label: tr('sales:detail.generateEInvoice'), icon: 'shield-check-outline' as const, onPress: () => { setActionsOpen(false); setComplianceSheet('generate'); } }]
      : []),
    ...(canCancelIrn
      ? [{ label: tr('compliance:einv.cancelIrnShort'), icon: 'shield-off-outline' as const, onPress: () => { setActionsOpen(false); setComplianceSheet('cancel'); } }]
      : []),
    ...(ewayBill
      ? [{ label: tr('sales:detail.viewEwayBill'), icon: 'truck-fast-outline' as const, onPress: () => { setActionsOpen(false); router.push(`/(app)/compliance/eway/${ewayBill.id}`); } }]
      : ewayRequired
        ? [{ label: tr('compliance:ewb.generate'), icon: 'truck-fast-outline' as const, onPress: () => { setActionsOpen(false); ewayGate.open(doc.id); } }]
        : []),
    { label: tr('sales:detail.duplicate'), icon: 'content-duplicate' as const, onPress: () => {
      setActionsOpen(false);
      void serverSave(() => duplicateDocument(doc.id)).then((res) => {
        if (res?.result) router.push(detailRouteFor(doc.kind, res.id ?? res.result) as never);
      });
    } },
    ...(transitions.length ? [{ label: tr('common:documentDetail.changeStatus'), icon: 'swap-vertical' as const, onPress: openStatus }] : []),
    // An issued bill or note isn't edited, but the date on the supplier's own copy (what GSTR-2B matches on) moves nothing: it is set here.
    ...(supplierDated
      ? [{ label: tr('sales:detail.supplierDate'), icon: 'calendar-edit' as const, onPress: () => {
          setActionsOpen(false);
          setSupplierDate(doc.supplierDocDate ?? doc.date);
          setSupplierDateOpen(true);
        } }]
      : []),
    // Only where the server would allow it: not a sent quote, a delivered note, a fulfilled order, a
    // processed return, or anything money has been paid against.
    ...(canCancelDocument(doc, { paidMinor: isPayable ? paid.minor : 0, ownTdsMinor: doc.tds?.amount.minor }, today())
      ? [{ label: tr('common:documentDetail.cancelKind', { kind: kindName }), icon: 'close-octagon-outline' as const, danger: true, keep: true, onPress: () => {
          setActionsOpen(false);
          // The server refuses while the e-way bill or the IRN is live (in that
          // order), so say so before the user confirms.
          if (ewayBill && ewayBillStatusAt(ewayBill, new Date().toISOString()) === 'active') {
            toast.show(tr('sales:detail.cancelEwayFirst', { number: ewayBill.ewayBillNumber }), 'warning', { icon: 'truck-alert-outline' });
            return;
          }
          if (doc.compliance?.eInvoiceStatus === 'generated') {
            toast.show(tr('sales:detail.cancelIrnFirst'), 'warning', { icon: 'file-alert-outline' });
            return;
          }
          setConfirmCancel(true);
        } }]
      : []),
    ...(!isFinalized(doc.status)
      ? [{ label: tr('sales:detail.deleteDraft'), icon: 'trash-can-outline' as const, danger: true, onPress: () => { setActionsOpen(false); setConfirmDelete(true); } }]
      : []),
  ];

  // Issued before GST registration: only Preview and Cancel.
  const actionItems = preGst ? allActionItems.filter((a) => a.keep) : allActionItems;
  const cancelAction = actionItems.find((a) => a.danger && a.keep);
  const mainAction = preGst
    ? cancelAction
      ? { title: cancelAction.label, icon: cancelAction.icon, onPress: cancelAction.onPress, loading: false }
      : { title: tr('sales:detail.previewDocument'), icon: 'eye-outline' as IconName, onPress: () => router.push(`/(app)/documents/${doc.id}`), loading: false }
    : primaryAction;

  const desktopActions = (
    <View style={{ flexDirection: 'row', gap: t.spacing.sm }}>
      {editable ? (
        <Button title={tr('sales:detail.edit')} variant="ghost" icon="pencil-outline" onPress={openEditor} />
      ) : editHint ? (
        <Button title={tr('sales:detail.edit')} variant="ghost" icon="pencil-off-outline" tooltip={editHint} onPress={() => toast.show(editHint, 'info')} />
      ) : null}
      <View ref={setActionsAnchor} collapsable={false}>
        <Button
          title={tr('sales:detail.actions')}
          variant="ghost"
          icon="dots-horizontal"
          onPress={() => {
            setMenuKind('actions');
            openActionsMenu();
          }}
        />
      </View>
      {primaryConversion ? <Button title={pdfLabel} variant="secondary" icon={pdfIcon} onPress={shareDocument} loading={busy} /> : null}
      <Button title={mainAction.title} icon={mainAction.icon} onPress={mainAction.onPress} loading={mainAction.loading} />
    </View>
  );

  return (
    <View style={{ flex: 1 }}>
      {desktop ? (
        <>
          <Stack.Screen options={{ headerRight: () => desktopActions }} />
          <View style={{ paddingHorizontal: t.spacing.lg, paddingBottom: t.spacing.md, flexDirection: 'row' }}>
            <View style={{ width: 240 }}>
              <Segmented
                size="sm"
                options={[
                  { value: 'details', label: tr('sales:detail.tabDetails') },
                  { value: 'preview', label: tr('sales:detail.tabPreview') },
                ]}
                value={desktopTab}
                onChange={(v) => setDesktopTab(v as 'details' | 'preview')}
              />
            </View>
          </View>
          {desktopTab === 'preview' ? (
            <View style={{ flex: 1, backgroundColor: t.c.canvas, borderRadius: t.radius.lg, marginHorizontal: t.spacing.lg, marginBottom: t.spacing.lg, padding: t.spacing.xl, alignItems: 'center' }}>
              <View style={[{ flex: 1, width: '100%', maxWidth: 860, borderRadius: t.radius.sm, overflow: 'hidden' }, t.shadow.card]}>
                <HtmlPreview html={documentHtml()} />
              </View>
            </View>
          ) : (
            <ScrollView
              contentContainerStyle={{ paddingHorizontal: t.spacing.lg, paddingBottom: t.spacing.xxxl }}
              showsVerticalScrollIndicator={SHOW_SCROLLBAR}
            >
              <SplitPane
                main={
                  <View style={{ gap: t.spacing.md }}>
                    {headerCard}
                    {desktopLines}
                    {notesCard}
                  </View>
                }
                side={
                  <>
                    {paymentCard}
                    {noteCreditCard}
                    {/* The totals beside the lines, as the editor shows them, rather than a wide card half empty. */}
                    {goodsOnly ? null : totalsCard}
                    {/* An invoice's or bill's payments and notes are tabs beside its lines; a note keeps where it was applied here. */}
                    {isPayable ? null : paymentsSection}
                    {complianceSection}
                  </>
                }
              />
            </ScrollView>
          )}
        </>
      ) : (
        <>
        <ScrollView
          contentContainerStyle={{ padding: t.spacing.lg, paddingBottom: 140 + insets.bottom }}
          showsVerticalScrollIndicator={SHOW_SCROLLBAR}
        >
          {headerCard}
          {paymentCard}
          {noteCreditCard}
          {linesSection}
          {goodsOnly ? null : totalsCard}
          {paymentsSection}
          {complianceSection}
          {notesCard}
        </ScrollView>

        {/* Sticky actions */}
        <View
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            padding: t.spacing.lg,
            paddingBottom: insets.bottom + t.spacing.md,
            borderTopWidth: 1,
            borderTopColor: t.c.line,
            backgroundColor: t.c.paper,
            flexDirection: 'row',
            gap: t.spacing.md,
          }}
        >
          {/* As on a desktop: the main action on the right. */}
          <Button title={tr('sales:detail.actions')} variant="ghost" icon="dots-horizontal" onPress={() => setActionsOpen(true)} style={{ flex: 1 }} />
          <Button title={mainAction.title} icon={mainAction.icon} onPress={mainAction.onPress} loading={mainAction.loading} style={{ flex: 1 }} />
        </View>
        </>
      )}

      <RecurrenceSheet doc={doc} visible={recurrenceOpen} onClose={() => setRecurrenceOpen(false)} />
      {/* Mounted while open, so each time it offers what the note has left then. */}
      {noteRefundOpen && noteBalance ? (
        <RefundNoteSheet
          note={doc}
          balance={noteBalance}
          visible
          onClose={() => setNoteRefundOpen(false)}
          onSaved={() => {
            void recordQuery.refetch();
            void queryClient.invalidateQueries({ queryKey: ['document'] });
          }}
        />
      ) : null}
      {/* Mounted while open, so each time starts with only this one ticked. */}
      {mergeTarget ? (
        <MergeSourcesSheet
          visible
          onClose={() => setMergeTarget(null)}
          kind={doc.kind as MergeSource}
          partyName={party?.name ?? ''}
          current={{ id: doc.id, number: doc.number, date: doc.date, total: doc.totals.grandTotal }}
          candidates={mergeable.map((d) => ({ id: d.id!, number: d.number ?? '', date: d.date!, total: d.grandTotal as Money | undefined }))}
          createLabel={offered.find((o) => o.target === mergeTarget)?.label ?? documentKindLabel(tr, mergeTarget, 1)}
          busy={merging.busy}
          onCreate={(alsoFrom) => void convertMerged(mergeTarget, alsoFrom)}
        />
      ) : null}

      {desktop ? (
        // Tall enough for the whole list on most screens; past that the menu shows there is more below.
        <Menu anchor={actionsRect} onClose={closeActionsMenu} align="right" width={menuKind === 'status' ? 240 : 280} maxHeight={640}>
          {menuKind === 'status' ? (
            <>
              <MenuSection title={tr('common:documentDetail.changeStatus')} />
              {transitions.map((s: DocStatus) => (
                <MenuItem
                  key={s}
                  label={statusLabel(tr, s)}
                  onPress={() => {
                    closeActionsMenu();
                    markAs(s);
                  }}
                />
              ))}
            </>
          ) : (
            actionItems.map((a, i, all) => (
              <React.Fragment key={a.label}>
                {/* Cancel and delete sit apart, below a rule, as on the phone's sheet. */}
                {a.danger && !all[i - 1]?.danger ? <MenuDivider /> : null}
                <MenuItem
                  icon={a.icon}
                  label={a.label}
                  destructive={a.danger}
                  onPress={() => {
                    // Closed first: the status menu opens in its place, and other actions navigate away.
                    closeActionsMenu();
                    a.onPress();
                  }}
                />
              </React.Fragment>
            ))
          )}
        </Menu>
      ) : null}

      {/* Action sheet */}
      <Sheet visible={actionsOpen} onClose={() => setActionsOpen(false)} title={shownNumber} scrollCue>
        {actionItems.map((a, i, all) => (
          <Pressable
            key={a.label}
            // Every action closes the sheet first; it is a modal, so one left open
            // would sit over the screen the action navigates to.
            onPress={() => {
              setActionsOpen(false);
              a.onPress();
            }}
            accessibilityRole="button"
            accessibilityLabel={a.label}
            style={({ pressed }) => ({
              flexDirection: 'row',
              alignItems: 'center',
              gap: t.spacing.md,
              paddingVertical: t.spacing.md,
              paddingHorizontal: t.spacing.lg,
              backgroundColor: pressed ? t.c.card2 : 'transparent',
              // Cancel and delete sit apart, below a rule, in the danger colour.
              ...(a.danger && !all[i - 1]?.danger ? { borderTopWidth: 1, borderTopColor: t.c.line, marginTop: t.spacing.sm } : null),
            })}
          >
            <Icon name={a.icon} size={20} color={a.danger ? t.c.bad : t.c.text} />
            <Text variant="body" tone={a.danger ? 'bad' : 'default'} style={{ flex: 1 }}>
              {a.label}
            </Text>
          </Pressable>
        ))}
      </Sheet>

      {/* The supplier's date on an issued bill or note: a small dialog, nothing else on it changes. */}
      <Sheet
        visible={supplierDateOpen}
        onClose={() => setSupplierDateOpen(false)}
        title={tr(doc.kind === 'purchaseBill' ? 'sales:editor.supplierBillDate' : 'sales:editor.supplierDocDate')}
        subtitle={doc.supplierDocNumber ? tr('sales:detail.theirNumber', { number: doc.supplierDocNumber }) : doc.number}
        desktopWidth={DIALOG_WIDTH.sm}
        footer={
          <Button
            title={tr('common:action.save')}
            icon="check"
            fullWidth
            disabled={!supplierDate || supplierDate > doc.date}
            onPress={() => {
              setSupplierDateOpen(false);
              runRemote(
                async () => {
                  applyEntity('document', await setSupplierDocDate(doc.companyId, doc.id, supplierDate));
                },
                { loading: tr('common:action.save'), success: tr('sales:detail.supplierDateSaved'), icon: 'calendar-check' },
              );
            }}
          />
        }
      >
        {/* Inset as the sheet's title and footer are. */}
        <View style={{ gap: t.spacing.md, paddingHorizontal: t.spacing.lg, paddingTop: t.spacing.sm, paddingBottom: t.spacing.md }}>
          <DateField
            label={tr(doc.kind === 'purchaseBill' ? 'sales:editor.supplierBillDate' : 'sales:editor.supplierDocDate')}
            value={supplierDate}
            onChange={setSupplierDate}
            maximumDate={parseDate(doc.date)}
            hint={tr('sales:editor.supplierDocDateHint')}
            error={supplierDate > doc.date ? tr('sales:editor.supplierDocDateAfter', { date: formatDate(doc.date) }) : undefined}
          />
        </View>
      </Sheet>

      {/* Status sheet */}
      <Sheet
        visible={statusOpen}
        onClose={() => setStatusOpen(false)}
        title={tr('common:documentDetail.changeStatus')}
        subtitle={tr('common:documentDetail.currently', { status: statusLabel(tr, doc.status) })}
        // A short list: a small dialog on a desktop.
        desktopWidth={DIALOG_WIDTH.sm}
      >
        {transitions.length === 0 ? (
          <EmptyState icon="check-all" title={tr('sales:detail.nothingLeft')} message={tr('sales:detail.nothingLeftBody')} compact />
        ) : (
          transitions.map((s: DocStatus) => (
            <Pressable
              key={s}
              onPress={() => markAs(s)}
              accessibilityRole="button"
              accessibilityLabel={tr('common:documentDetail.markAs', { status: statusLabel(tr, s) })}
              style={({ pressed }) => ({
                flexDirection: 'row',
                alignItems: 'center',
                gap: t.spacing.md,
                paddingVertical: t.spacing.md,
                paddingHorizontal: t.spacing.lg,
                backgroundColor: pressed ? t.c.card2 : 'transparent',
              })}
            >
              <Badge label={statusLabel(tr, s)} tone={STATUS_TONE[s]} />
              <View style={{ flex: 1 }} />
              <Icon name="chevron-right" size={18} color={t.c.muted} />
            </Pressable>
          ))
        )}
      </Sheet>

      {ewayGate.dialog}
      <ConfirmDialog
        visible={confirmFinalize}
        title={tr('common:documentEditor.finaliseTitle', { kind: kindName })}
        // With stock, as the editor says it: the kinds that move it, on a plan that tracks it, unless its source already did.
        message={tr(
          ['invoice', 'delivery', 'goodsReceipt', 'purchaseBill', 'salesReturn', 'purchaseReturn'].includes(doc.kind) && hasInventory && !sourceMoved
            ? 'common:documentEditor.finaliseMessageStock'
            : 'common:documentEditor.finaliseMessage',
          { kind: kindName },
        )}
        confirmLabel={finaliseLabel}
        icon="check-decagram-outline"
        onCancel={() => setConfirmFinalize(false)}
        onConfirm={() => {
          setConfirmFinalize(false);
          if (finaliseTo) markAs(finaliseTo, tr('common:documentEditor.finalised', { kind: kindName }));
        }}
      />

      <ConfirmDialog
        visible={!!creditRefusal}
        title={tr('sales:editor.creditLimitTitle')}
        // The server's own words: what the customer owes and their limit.
        message={creditRefusal?.reason ?? ''}
        confirmLabel={tr('sales:editor.creditLimitProceed')}
        icon="alert-outline"
        onCancel={() => setCreditRefusal(null)}
        onConfirm={() => {
          const r = creditRefusal;
          setCreditRefusal(null);
          if (r) void applyStatus(r.status, r.message, true);
        }}
      />

      <ConfirmDialog
        visible={confirmDelete}
        title={tr('sales:detail.deleteDraftTitle')}
        message={tr('sales:detail.deleteDraftMessage')}
        confirmLabel={tr('sales:detail.delete')}
        destructive
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => {
          setConfirmDelete(false);
          void serverSave(() => removeDocument(doc.id), tr('sales:detail.draftDeleted'), { icon: 'delete-outline', detail: doc.number }).then((res) => {
            if (res) goBack(listRouteFor(doc.kind));
          });
        }}
      />

      <ConfirmDialog
        visible={confirmCancel}
        title={tr('sales:detail.cancelTitle', { number: doc.number })}
        message={tr('sales:detail.cancelMessage')}
        confirmLabel={tr('sales:detail.cancelDocument')}
        destructive
        onCancel={() => setConfirmCancel(false)}
        onConfirm={() => {
          setConfirmCancel(false);
          void serverSave(() => setDocumentStatus(doc.id, 'cancelled'), tr('sales:detail.documentCancelled'), { icon: 'close-octagon-outline', detail: doc.number });
        }}
      />

      <ComplianceNextSteps
        visible={showNextSteps}
        number={doc.number}
        eInvoice={needsEInvoice}
        ewayBill={needsEwayBill}
        onEInvoice={() => {
          closeNextSteps();
          setComplianceSheet('generate');
        }}
        onEwayBill={() => {
          closeNextSteps();
          ewayGate.open(doc.id);
        }}
        onLater={closeNextSteps}
      />

      {complianceSheet ? (
        <EInvoiceSheet
          visible
          onClose={() => setComplianceSheet(null)}
          document={doc}
          mode={complianceSheet}
          onPrint={() => void printEInvoice()}
        />
      ) : null}
    </View>
  );
}
