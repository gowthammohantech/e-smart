import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { keyLabel } from '@esmart/core/labels';
import { Pressable, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Icon } from '@esmart/ui/components/Icon';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Text } from '@esmart/ui/components/Text';
import { Card } from '@esmart/ui/components/Card';
import { Badge } from '@esmart/ui/components/Badge';
import { Button } from '@esmart/ui/components/Button';
import { QrCode } from '@esmart/ui/components/QrCode';
import { MIN_READABLE_QR_SIZE } from '@esmart/core/lib/qr';
import { BusinessDocument } from '@esmart/core/types';
import { useAppStore } from '../../store/appStore';
import { useEwayBillRecord } from '../../remote/queries';
import { Skeleton, SkeletonGroup } from '@esmart/ui/components/Skeleton';
import {
  useActiveCompany,
  useActiveEwayBill,
  useEwayBillsForDocument,
  useComplianceSettings,
} from '../../store/selectors';
import { canCancelEInvoice, isEInvoiceApplicable } from '@esmart/core/domain/eInvoice';
import { ewayBillStatusAt, ewayCover, hoursUntilExpiry, isEwayBillRequired } from '@esmart/core/domain/ewayBill';
import { formatDate, nowISO } from '@esmart/core/lib/date';
import { EInvoiceSheet } from './EInvoiceSheet';
import { usePrintEwayBill } from './EwayBillDetail';
import { useEwayLoginGate } from './useEwayLoginGate';
import { DOCUMENT_EWAY_STATUS_META, EWAY_STATUS_META, E_INVOICE_STATUS_META, expiryPhrase } from './complianceMeta';
import { detailRouteFor } from '../documents/DocumentEditor';

/**
 * The compliance block on a document (FRD 16).
 *
 * It shows even when nothing applies, because "not applicable, and here is
 * why" is information; a section that silently disappears is not.
 */
export function ComplianceCard({
  document: doc,
  onPrintEInvoice,
  printing,
}: {
  document: BusinessDocument;
  /** Prints the invoice as an e-invoice once it has an IRN; the screen showing the card has what the page needs. */
  onPrintEInvoice?: () => void;
  printing?: boolean;
}) {
  const t = useTheme();
  const { t: tr } = useTranslation(['compliance', 'lixi']);
  const router = useRouter();
  const company = useActiveCompany();
  const settings = useComplianceSettings();
  const ewayGate = useEwayLoginGate();
  const parties = useAppStore((s) => s.parties);
  const items = useAppStore((s) => s.items);
  // Its own bill. A document that has one shows it once it's here, never "Pending" and a button to raise another meanwhile.
  const bill = useActiveEwayBill(doc.id);
  const billQuery = useEwayBillRecord(doc.compliance?.ewayBillId);
  // The linked documents' bills: an invoice lists every challan it was made from, with its bill or none;
  // a challan, the invoices made from it that raised one. Either covers it (core's `ewayCover`).
  const links = doc.compliance?.ewayLinks ?? [];
  const challanLinks = doc.kind === 'invoice' ? links.filter((l) => l.relation === 'challan') : [];
  const invoiceLinks = doc.kind === 'delivery' ? links.filter((l) => l.relation === 'invoice') : [];
  const cover = ewayCover(doc);
  const challansWithout = challanLinks.filter((l) => !l.ewayBillNumber || l.ewayBillStatus === 'cancelled').length;
  // A goods-only return is e-invoiced on its credit notes.
  const goodsOnlyReturn = doc.kind === 'salesReturn' && !!doc.stockOnly;
  const via = doc.compliance?.eInvoiceVia ?? [];
  // With no live bill, whether the last one was cancelled: it says Cancelled, not Not raised.
  const lastBill = useEwayBillsForDocument(doc.id)[0];
  const cancelledBill = !bill && lastBill?.status === 'cancelled' ? lastBill : undefined;
  const billLoading = !bill && !!doc.compliance?.ewayBillId && billQuery.isLoading;

  const [sheet, setSheet] = useState<'generate' | 'cancel' | null>(null);
  const printBill = usePrintEwayBill(bill);

  const now = nowISO();
  const applicability = useMemo(
    () =>
      isEInvoiceApplicable({
        document: doc,
        company,
        buyer: parties.find((p) => p.id === doc.partyId),
        settings,
        items,
        now,
      }),
    [doc, company, parties, settings, items, now],
  );

  const requirement = useMemo(
    () => isEwayBillRequired({ document: doc, items, settings }),
    [doc, items, settings],
  );

  const eInvoiceStatus =
    doc.compliance?.eInvoiceStatus ?? (applicability.applicable ? 'pending' : 'notApplicable');
  const eInvoiceMeta = E_INVOICE_STATUS_META[eInvoiceStatus];
  const cancellation = canCancelEInvoice(doc.compliance, now);

  const billStatus = bill ? ewayBillStatusAt(bill, now) : null;
  const billMeta = billStatus ? EWAY_STATUS_META[billStatus] : null;
  const hours = bill ? hoursUntilExpiry(bill, now) : 0;
  const expiringSoon = billStatus === 'active' && hours <= 24;

  // Nothing to say at all on a quotation to a consumer.
  if (!applicability.applicable && !requirement.required && !doc.compliance && !bill) return null;

  /** A linked document's row: its number and badge, then its bill or what it lacks. Opens the bill, or the document to raise one. */
  const linkRow = (key: string, opts: { title: string; badge: React.ReactNode; line: string; lineTone: 'muted' | 'warn'; mono?: boolean; onPress: () => void; a11y: string }) => (
    <Pressable
      key={key}
      onPress={opts.onPress}
      accessibilityRole="button"
      accessibilityLabel={opts.a11y}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: t.spacing.md,
        paddingVertical: t.spacing.sm,
        paddingHorizontal: t.spacing.md,
        borderRadius: t.radius.md,
        backgroundColor: t.c.card2,
        opacity: pressed ? 0.6 : 1,
      })}
    >
      <View style={{ flex: 1, gap: 2, minWidth: 0 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm, justifyContent: 'space-between' }}>
          <Text variant="small" weight="600" numberOfLines={1} style={{ flexShrink: 1 }}>
            {opts.title}
          </Text>
          {opts.badge}
        </View>
        <Text variant={opts.mono ? 'mono' : 'caption'} tone={opts.lineTone} numberOfLines={2} style={opts.mono ? { fontSize: 12 } : undefined}>
          {opts.line}
        </Text>
      </View>
      <Icon name="chevron-right" size={18} color={t.c.muted} />
    </Pressable>
  );
  const linkBadge = (status: 'generated' | 'expired' | 'cancelled' | undefined) => {
    const meta = DOCUMENT_EWAY_STATUS_META[status ?? 'pending'];
    return <Badge label={keyLabel(tr, meta.labelKey)} tone={meta.tone} icon={meta.icon} size="sm" />;
  };
  const viaMeta = via.some((v) => v.eInvoiceStatus === 'generated') ? E_INVOICE_STATUS_META.generated : undefined;

  return (
    <>
      <Text
        variant="caption"
        tone="muted"
        weight="600"
        style={{
          marginTop: t.spacing.xl,
          marginBottom: t.spacing.sm,
          textTransform: 'uppercase',
          letterSpacing: 0.8,
        }}
      >{tr('compliance:einv.compliance')}</Text>

      <Card style={{ gap: t.spacing.lg }}>
        {/* ---------------- e-invoice ---------------- */}
        <View style={{ gap: t.spacing.md }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: t.spacing.md }}>
            <Text variant="small" weight="600" style={{ flex: 1 }}>{tr('compliance:einv.eInvoice')}</Text>
            {goodsOnlyReturn && via.length ? (
              <Badge label={tr('compliance:einv.onCreditNote')} tone={viaMeta ? 'success' : 'info'} icon={viaMeta?.icon ?? 'file-document-outline'} />
            ) : (
              <Badge label={keyLabel(tr, eInvoiceMeta.labelKey)} tone={eInvoiceMeta.tone} icon={eInvoiceMeta.icon} />
            )}
          </View>

          {goodsOnlyReturn ? (
            <View style={{ gap: t.spacing.sm }}>
              <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
                {via.length ? tr('compliance:einv.viaCreditNote') : tr('compliance:einv.viaNoNoteYet')}
              </Text>
              {via.map((v) => {
                const meta = E_INVOICE_STATUS_META[v.eInvoiceStatus ?? 'pending'];
                return linkRow(v.documentId, {
                  title: v.documentNumber,
                  badge: <Badge label={keyLabel(tr, meta.labelKey)} tone={meta.tone} icon={meta.icon} size="sm" />,
                  line: v.irn ? `IRN ${v.irn}` : keyLabel(tr, meta.labelKey),
                  lineTone: 'muted',
                  mono: !!v.irn,
                  onPress: () => router.push(detailRouteFor(v.documentKind, v.documentId) as never),
                  a11y: v.documentNumber,
                });
              })}
            </View>
          ) : eInvoiceStatus === 'notApplicable' ? (
            <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
              {applicability.reason}.
            </Text>
          ) : null}

          {doc.compliance?.irn ? (
            <View style={{ gap: t.spacing.md }}>
              {doc.compliance.signedQrPayload && eInvoiceStatus === 'generated' ? (
                /* Stacked rather than set beside the text, because the symbol
                   cannot be shrunk to make room — see MIN_READABLE_QR_SIZE. */
                <View style={{ alignItems: 'center' }}>
                  <QrCode value={doc.compliance.signedQrPayload} size={MIN_READABLE_QR_SIZE} />
                </View>
              ) : null}
              <View style={{ gap: t.spacing.sm }}>
                <View style={{ gap: 2 }}>
                  <Text variant="caption" tone="muted">
                    IRN
                  </Text>
                  <Text variant="mono" style={{ fontSize: 11, lineHeight: 15 }}>
                    {doc.compliance.irn}
                  </Text>
                </View>
                <View style={{ flexDirection: 'row', gap: t.spacing.lg }}>
                  <View style={{ gap: 2 }}>
                    <Text variant="caption" tone="muted">{tr('compliance:einv.ackNo')}</Text>
                    <Text variant="micro">{doc.compliance.ackNo ?? '—'}</Text>
                  </View>
                  <View style={{ gap: 2 }}>
                    <Text variant="caption" tone="muted">{tr('compliance:einv.ackDate')}</Text>
                    <Text variant="micro">{doc.compliance.ackDate?.slice(0, 10) ?? '—'}</Text>
                  </View>
                </View>
              </View>
            </View>
          ) : null}

          {eInvoiceStatus === 'cancelled' ? (
            <Text variant="caption" tone="bad" style={{ lineHeight: 18 }}>
              {doc.compliance?.lastMessage ?? tr('compliance:einv.cancelledOnPortal')}
              {doc.compliance?.irnCancelledAt
                ? ` ${tr('compliance:einv.onDate', { date: formatDate(doc.compliance.irnCancelledAt.slice(0, 10)) })}`
                : ''}
            </Text>
          ) : null}

          {eInvoiceStatus === 'failed' && doc.compliance?.eInvoiceIssues?.length ? (
            <View style={{ gap: 4 }}>
              {doc.compliance.eInvoiceIssues
                .filter((i) => i.severity === 'blocking')
                .slice(0, 3)
                .map((issue, i) => (
                  <View key={i} style={{ flexDirection: 'row', gap: t.spacing.sm, alignItems: 'flex-start' }}>
                    <Icon
                      name="alert-circle-outline"
                      size={14}
                      color={t.c.bad}
                      style={{ marginTop: 2 }}
                    />
                    <Text variant="caption" tone="bad" style={{ flex: 1, lineHeight: 18 }}>
                      {issue.message}
                    </Text>
                  </View>
                ))}
            </View>
          ) : null}

          {applicability.applicable && eInvoiceStatus !== 'generated' && eInvoiceStatus !== 'cancelled' ? (
            <Button
              title={eInvoiceStatus === 'failed' ? tr('lixi:ui.tryAgain') : tr('compliance:einv.generateIrn')}
              icon="shield-check-outline"
              size="sm"
              variant="secondary"
              onPress={() => setSheet('generate')}
              fullWidth
            />
          ) : null}

          {eInvoiceStatus === 'generated' ? (
            <View style={{ flexDirection: 'row', gap: t.spacing.sm }}>
              <Button
                title={tr('compliance:einv.view')}
                icon="qrcode"
                size="sm"
                variant="ghost"
                onPress={() => setSheet('generate')}
                style={{ flex: 1 }}
              />
              {cancellation.allowed ? (
                <Button
                  title={tr('compliance:einv.cancelIrnShort')}
                  icon="shield-off-outline"
                  size="sm"
                  variant="ghost"
                  onPress={() => setSheet('cancel')}
                  style={{ flex: 1 }}
                />
              ) : null}
            </View>
          ) : null}

          {onPrintEInvoice && doc.compliance?.irn && (eInvoiceStatus === 'generated' || eInvoiceStatus === 'cancelled') ? (
            <Button
              title={tr('compliance:einv.print')}
              icon="printer-outline"
              size="sm"
              variant="secondary"
              loading={printing}
              onPress={onPrintEInvoice}
              fullWidth
            />
          ) : null}

          {eInvoiceStatus === 'generated' && cancellation.allowed && cancellation.deadline ? (
            <Text variant="micro" tone="muted">
              {tr('compliance:einv.cancellableUntil', {
                date: formatDate(cancellation.deadline.slice(0, 10)),
                time: cancellation.deadline.slice(11, 16),
              })}
            </Text>
          ) : null}
        </View>

        <View style={{ height: 1, backgroundColor: t.c.line }} />

        {/* ---------------- e-way bill ---------------- */}
        <View style={{ gap: t.spacing.md }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: t.spacing.md }}>
            <Text variant="small" weight="600" style={{ flex: 1 }}>{tr('compliance:einv.ewayBill')}</Text>
            {billLoading ? (
              <Skeleton height={22} width={80} radius={11} />
            ) : billMeta ? (
              <Badge label={keyLabel(tr, billMeta.labelKey)} tone={expiringSoon ? 'warning' : billMeta.tone} icon={billMeta.icon} />
            ) : cover ? (
              <Badge label={tr('compliance:status.docEway.covered')} tone="success" icon="truck-check-outline" />
            ) : cancelledBill ? (
              <Badge label={tr('compliance:status.docEway.cancelled')} tone="neutral" icon="close-octagon-outline" />
            ) : (
              <Badge
                label={requirement.required ? tr('compliance:status.docEway.pending') : tr('compliance:status.docEway.notRequired')}
                tone={requirement.required ? 'warning' : 'neutral'}
              />
            )}
          </View>

          {billLoading ? (
            <SkeletonGroup>
              <Skeleton height={44} radius={8} />
            </SkeletonGroup>
          ) : null}

          {!requirement.required && !bill && !billLoading && !cover ? (
            <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
              {requirement.reason}.
            </Text>
          ) : null}

          {/* An invoice from challans: every challan, with the bill its goods moved under, or plainly none. */}
          {challanLinks.length ? (
            <View style={{ gap: t.spacing.sm }}>
              <Text variant="caption" tone="muted" weight="600">
                {tr('compliance:ewb.challansTitle')}
              </Text>
              {challanLinks.map((l) => {
                const has = !!l.ewayBillNumber && l.ewayBillStatus !== 'cancelled';
                // No live bill of its own: covered by the invoice's own bill, or plainly none (a cancelled one named).
                const missing = bill
                  ? tr('compliance:ewb.coveredByThisInvoice')
                  : l.ewayBillStatus === 'cancelled'
                    ? tr('compliance:ewb.challanBillCancelled', { number: l.ewayBillNumber })
                    : tr('compliance:ewb.challanNoBill');
                return linkRow(l.documentId, {
                  title: l.documentNumber,
                  badge: !has && bill ? <Badge label={tr('compliance:status.docEway.covered')} tone="success" icon="truck-check-outline" size="sm" /> : linkBadge(l.ewayBillNumber ? l.ewayBillStatus : undefined),
                  line: has ? `${l.ewayBillNumber} · ${tr('compliance:ewb.validUntilDate', { date: formatDate(l.ewayBillValidUpto!.slice(0, 10)) })}` : missing,
                  lineTone: has || bill ? 'muted' : 'warn',
                  onPress: () => router.push((has ? `/(app)/compliance/eway/${l.ewayBillId}` : detailRouteFor(l.documentKind, l.documentId)) as never),
                  a11y: has ? tr('compliance:ewb.a11yBill', { number: l.ewayBillNumber }) : `${l.documentNumber}: ${missing}`,
                });
              })}
              {cover && challansWithout ? (
                <Text variant="caption" tone="warn" style={{ lineHeight: 18 }}>
                  {tr('compliance:ewb.raiseOnChallans')}
                </Text>
              ) : !cover && !bill && requirement.required ? (
                <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
                  {tr('compliance:ewb.raiseCoversAll', { count: challanLinks.length })}
                </Text>
              ) : null}
            </View>
          ) : null}

          {/* A challan: the bill raised on an invoice made from it, which its goods moved under. */}
          {!bill
            ? invoiceLinks.map((l) =>
                linkRow(l.documentId, {
                  title: tr('compliance:ewb.raisedOnInvoice', { number: l.documentNumber }),
                  badge: linkBadge(l.ewayBillStatus),
                  line: `${l.ewayBillNumber} · ${tr('compliance:ewb.validUntilDate', { date: formatDate(l.ewayBillValidUpto!.slice(0, 10)) })}`,
                  lineTone: 'muted',
                  onPress: () => router.push(`/(app)/compliance/eway/${l.ewayBillId}` as never),
                  a11y: tr('compliance:ewb.a11yBill', { number: l.ewayBillNumber }),
                }),
              )
            : null}

          {bill ? (
            <Pressable
              onPress={() => router.push(`/(app)/compliance/eway/${bill.id}`)}
              accessibilityRole="button"
              accessibilityLabel={tr('compliance:ewb.a11yBill', { number: bill.ewayBillNumber })}
              style={({ pressed }) => ({
                flexDirection: 'row',
                alignItems: 'center',
                gap: t.spacing.md,
                paddingVertical: t.spacing.sm,
                opacity: pressed ? 0.6 : 1,
              })}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <Text variant="mono">{bill.ewayBillNumber}</Text>
                <Text variant="caption" tone={expiringSoon ? 'warn' : 'muted'}>
                  {billStatus === 'cancelled'
                    ? bill.cancelledAt
                      ? tr('compliance:ewb.cancelledOn', { date: formatDate(bill.cancelledAt.slice(0, 10)) })
                      : tr('compliance:status.eway.cancelled')
                    : `${tr('compliance:ewb.validUntilDate', { date: formatDate(bill.validUpto.slice(0, 10)) })} · ${expiryPhrase(tr, hours)}`}
                </Text>
              </View>
              <Icon name="chevron-right" size={20} color={t.c.muted} />
            </Pressable>
          ) : null}

          {bill ? (
            <Button title={tr('compliance:ewb.print')} icon="printer-outline" size="sm" variant="secondary" loading={printBill.busy} onPress={printBill.run} fullWidth />
          ) : null}

          {requirement.required && !billLoading && (!bill || billStatus !== 'active') ? (
            <Button
              title={bill ? tr('compliance:ewb.raiseNew') : tr('compliance:ewb.generate')}
              icon="truck-fast-outline"
              size="sm"
              variant="secondary"
              onPress={() => ewayGate.open(doc.id)}
              fullWidth
            />
          ) : null}
        </View>
      </Card>

      {sheet ? (
        <EInvoiceSheet visible onClose={() => setSheet(null)} document={doc} mode={sheet} onPrint={onPrintEInvoice} />
      ) : null}
      {ewayGate.dialog}
    </>
  );
}
