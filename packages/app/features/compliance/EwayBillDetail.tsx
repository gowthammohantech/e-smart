import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { keyLabel } from '@esmart/core/labels';
import { Pressable, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Icon } from '@esmart/ui/components/Icon';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Text } from '@esmart/ui/components/Text';
import { Card } from '@esmart/ui/components/Card';
import { Badge } from '@esmart/ui/components/Badge';
import { Button } from '@esmart/ui/components/Button';
import { Sheet } from '@esmart/ui/components/Sheet';
import { ConfirmDialog } from '@esmart/ui/components/ConfirmDialog';
import { Segmented, TextField } from '@esmart/ui/components/Field';
import { useToast } from '@esmart/ui/components/Toast';
import { CityField } from '@esmart/ui/components/pickers/CityField';
import {
  CancelReasonCode,
  EwayBill,
  EwayExtendReasonCode,
  EwayPartBReasonCode,
  TransportMode,
  VehicleType,
} from '@esmart/core/types';
import { useAppStore } from '../../store/appStore';
import { useDocumentRecord } from '../../remote/queries';
import { compliance } from '../../remote';
import { useParties } from '../../store/selectors';
import {
  EWAY_CANCEL_REASONS,
  EWAY_EXTEND_REASONS,
  EWAY_PART_B_REASONS,
  canCancelEwayBill,
  canExtendEwayBill,
  canUpdatePartB,
  ewayBillStatusAt,
  hoursUntilExpiry,
  normalizeVehicleNumber,
} from '@esmart/core/domain/ewayBill';
import { detailRouteFor } from '../documents/DocumentEditor';
import { formatDate, formatDateTime, nowISO } from '@esmart/core/lib/date';
import { formatMoney } from '@esmart/core/lib/format';
import { EWAY_STATUS_META, expiryPhrase } from './complianceMeta';
import { portalToast } from './portalToast';
import { SHOW_SCROLLBAR, useIsDesktop } from '@esmart/ui/theme/breakpoints';
import { buildEwayBillHtml } from '@esmart/core/render/ewayBillHtml';
import { deliverPdf, isUserCancel } from '../reports/exportFiles';
import { usePincodeDistance } from './usePincodeDistance';
import { distanceHint } from './EwayBillForm';

type Entry =
  | { at: string; kind: 'partB'; label: string; detail: string; icon: 'truck-outline' }
  | { at: string; kind: 'extension'; label: string; detail: string; icon: 'clock-plus-outline' };

export function EwayBillDetail({ bill }: { bill: EwayBill }) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const { t: tr } = useTranslation(['compliance', 'common']);
  const router = useRouter();

  // The document behind it, with its party, loaded into the store.
  useDocumentRecord(bill.documentId);
  const documents = useAppStore((s) => s.documents);
  const parties = useParties();

  const [action, setAction] = useState<EwayBillAction | null>(null);

  const now = nowISO();
  const status = ewayBillStatusAt(bill, now);
  const meta = EWAY_STATUS_META[status];
  const hours = hoursUntilExpiry(bill, now);
  const extension = canExtendEwayBill(bill, now);
  const cancellation = canCancelEwayBill(bill, now);
  const partB = canUpdatePartB(bill, now);

  const doc = documents.find((d) => d.id === bill.documentId);
  const party = parties.find((p) => p.id === bill.partyId);

  const history = useEwayBillHistory(bill);
  const print = usePrintEwayBill(bill);

  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ padding: t.spacing.lg, paddingBottom: t.spacing.xl }}
        showsVerticalScrollIndicator={SHOW_SCROLLBAR}
      >
        <Card style={{ gap: t.spacing.md }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' }}>
            <View style={{ gap: 4 }}>
              <Text variant="caption" tone="muted">{tr('compliance:ewb.number')}</Text>
              <Text variant="h3" style={{ letterSpacing: 1 }}>
                {bill.ewayBillNumber}
              </Text>
            </View>
            <Badge
              label={keyLabel(tr, meta.labelKey)}
              tone={status === 'active' && hours <= 24 ? 'warning' : meta.tone}
              icon={meta.icon}
            />
          </View>

          <View style={{ flexDirection: 'row', gap: t.spacing.xl }}>
            <View style={{ gap: 2 }}>
              <Text variant="caption" tone="muted">{tr('compliance:ewb.validFrom')}</Text>
              <Text variant="small">{formatDate(bill.validFrom.slice(0, 10))}</Text>
            </View>
            <View style={{ gap: 2 }}>
              <Text variant="caption" tone="muted">{tr('compliance:ewb.validUntil')}</Text>
              <Text variant="small">{formatDate(bill.validUpto.slice(0, 10))}</Text>
            </View>
          </View>

          {status !== 'cancelled' ? (
            <Text variant="caption" tone={hours <= 24 ? 'warn' : 'muted'}>
              {tr('compliance:ewb.midnightRule', { phrase: expiryPhrase(tr, hours) })}
            </Text>
          ) : (
            <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
              {bill.cancelledAt
                ? tr('compliance:ewb.cancelledAt', { date: formatDateTime(bill.cancelledAt) })
                : tr('compliance:status.eway.cancelled')}
              {bill.cancelReasonCode ? ` · ${tr(`compliance:cancelReason.eway.${bill.cancelReasonCode}`)}` : ''}
              {bill.cancelRemark ? `. ${bill.cancelRemark}` : ''}
            </Text>
          )}

          {doc ? (
            <Pressable
              onPress={() => router.push(detailRouteFor(doc.kind, doc.id) as never)}
              accessibilityRole="button"
              style={({ pressed }) => ({
                flexDirection: 'row',
                alignItems: 'center',
                gap: t.spacing.md,
                paddingTop: t.spacing.sm,
                borderTopWidth: 1,
                borderTopColor: t.c.line,
                opacity: pressed ? 0.6 : 1,
              })}
            >
              <Icon name="file-document-outline" size={20} color={t.c.primary} />
              <View style={{ flex: 1, gap: 2 }}>
                <Text variant="small" weight="600">
                  {doc.number}
                </Text>
                <Text variant="caption" tone="muted">
                  {party?.name ?? tr('common:placeholder.unknown')} · {formatMoney(bill.consignmentValue)}
                </Text>
              </View>
              <Icon name="chevron-right" size={20} color={t.c.muted} />
            </Pressable>
          ) : null}

          <Button title={tr('compliance:ewb.print')} icon="printer-outline" size="sm" variant="secondary" loading={print.busy} onPress={print.run} fullWidth />
        </Card>

        <SectionLabel>{tr('compliance:ewb.consignment')}</SectionLabel>
        <Card style={{ gap: t.spacing.sm }}>
          <Row label={tr('compliance:ewb.supply')} value={tr(`compliance:subSupply.${bill.subSupplyType}`)} />
          <Row label={tr('compliance:ewb.documentType')} value={bill.docType} />
          <Row label={tr('compliance:ewb.taxableValue')} value={formatMoney(bill.taxableValue)} />
          <Row label={tr('compliance:ewb.totalValue')} value={formatMoney(bill.consignmentValue)} />
          <Row label={tr('compliance:ewb.mainHsn')} value={bill.mainHsnCode ?? '—'} />
          <Row label={tr('compliance:ewb.lines')} value={String(bill.itemCount)} />
        </Card>

        <SectionLabel>{tr('compliance:ewb.route')}</SectionLabel>
        <Card style={{ gap: t.spacing.md }}>
          <Leg title={tr('compliance:ewb.from')} place={bill.from} />
          <View style={{ height: 1, backgroundColor: t.c.line }} />
          <Leg title={tr('compliance:ewb.to')} place={bill.to} />
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm }}>
            <Icon name="map-marker-distance" size={16} color={t.c.muted} />
            <Text variant="caption" tone="muted">
              {tr('compliance:ewb.distanceValue', { distance: bill.distanceKm })}
            </Text>
          </View>
        </Card>

        <SectionLabel>{tr('compliance:ewb.transport')}</SectionLabel>
        <Card style={{ gap: t.spacing.sm }}>
          <Row label={tr('compliance:ewb.mode')} value={tr(`compliance:mode.${bill.transportMode}`)} />
          <Row label={tr('compliance:ewb.cargo')} value={tr(bill.vehicleType === 'overDimensional' ? 'compliance:cargo.overDimensionalCargo' : 'compliance:cargo.regular')} />
          {bill.vehicleNumber ? <Row label={tr('compliance:ewb.vehicle')} value={bill.vehicleNumber} /> : null}
          {bill.transportDocNumber ? (
            <Row label={tr('compliance:ewb.transportDocument')} value={bill.transportDocNumber} />
          ) : null}
          {bill.transporterName ? <Row label={tr('compliance:ewb.transporter')} value={bill.transporterName} /> : null}
          {bill.transporterId ? <Row label={tr('compliance:ewb.transporterId')} value={bill.transporterId} /> : null}
        </Card>

        {history.length ? (
          <>
            <SectionLabel>{tr('compliance:ewb.history')}</SectionLabel>
            <Card padded={false}>
              {history.map((entry, i) => (
                <View
                  key={`${entry.at}-${i}`}
                  style={{
                    flexDirection: 'row',
                    gap: t.spacing.md,
                    padding: t.spacing.lg,
                    borderBottomWidth: i < history.length - 1 ? 0.5 : 0,
                    borderBottomColor: t.c.line,
                  }}
                >
                  <Icon
                    name={entry.icon}
                    size={18}
                    color={entry.kind === 'extension' ? t.c.warn : t.c.primary}
                    style={{ marginTop: 2 }}
                  />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text variant="small" weight="600">
                      {entry.label}
                    </Text>
                    <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
                      {entry.detail}
                    </Text>
                    <Text variant="micro" tone="muted">
                      {formatDateTime(entry.at)}
                    </Text>
                  </View>
                </View>
              ))}
            </Card>
          </>
        ) : null}
      </ScrollView>

      {/* Below the scroll rather than over it, so the last of the history never hides behind it, however tall it grows. */}
      <View
        style={{
          padding: t.spacing.lg,
          paddingBottom: insets.bottom + t.spacing.md,
          borderTopWidth: 1,
          borderTopColor: t.c.line,
          backgroundColor: t.c.paper,
          gap: t.spacing.sm,
        }}
      >
        <View style={{ flexDirection: 'row', gap: t.spacing.md }}>
          <Button
            title={tr('compliance:ewb.updatePartB')}
            icon="truck-outline"
            variant="secondary"
            disabled={!partB.allowed}
            onPress={() => setAction('partB')}
            style={{ flex: 1 }}
          />
          <Button
            title={tr('compliance:ewb.extend')}
            icon="clock-plus-outline"
            variant="ghost"
            disabled={!extension.allowed}
            onPress={() => setAction('extend')}
            style={{ flex: 1 }}
          />
        </View>
        {cancellation.allowed ? (
          <Button
            title={tr('compliance:ewb.cancelBill')}
            icon="close-octagon-outline"
            variant="ghost"
            onPress={() => setAction('cancel')}
            fullWidth
          />
        ) : null}
        {/* Saying why an action is shut is more use than hiding it. */}
        {!extension.allowed && status !== 'cancelled' ? (
          <Text variant="micro" tone="muted" center>
            {tr('compliance:ewb.extensionWindow', {
              reason: extension.reason,
              from: formatDateTime(extension.opensAt),
              to: formatDateTime(extension.closesAt),
            })}
          </Text>
        ) : null}
      </View>

      <EwayBillActionSheets bill={bill} open={action} onClose={() => setAction(null)} />
    </View>
  );
}

export type EwayBillAction = 'partB' | 'extend' | 'cancel';

/**
 * The bill printed as the portal prints it, to travel with the goods: the print dialog in a
 * browser (where it saves as a PDF), the share sheet on a phone. The goods are the document's
 * lines when it has loaded.
 */
export function usePrintEwayBill(bill: EwayBill | undefined) {
  const { t: tr } = useTranslation(['sales']);
  const toast = useToast();
  const doc = useAppStore((s) => (bill ? s.documents.find((d) => d.id === bill.documentId) : undefined));
  const [busy, setBusy] = useState(false);
  const run = () => {
    if (busy || !bill) return;
    setBusy(true);
    deliverPdf(`e-way-bill-${bill.ewayBillNumber}.pdf`, buildEwayBillHtml({ bill, document: doc }))
      .catch((err) => {
        if (!isUserCancel(err)) toast.show(tr('sales:print.printUnavailable'), 'warning', { icon: 'printer-off-outline' });
      })
      .finally(() => setBusy(false));
  };
  return { run, busy };
}

/** A bill's Part-B updates and extensions, newest first. */
export function useEwayBillHistory(bill: EwayBill): Entry[] {
  const { t: tr } = useTranslation(['compliance']);
  return useMemo<Entry[]>(() => {
    const out: Entry[] = [
      ...bill.partBUpdates.map<Entry>((u) => ({
        at: u.updatedAt,
        kind: 'partB',
        icon: 'truck-outline',
        label: tr(`compliance:partBReason.${u.reasonCode}`),
        detail: [
          u.vehicleNumber ?? u.transportDocNumber,
          tr(`compliance:mode.${u.mode}`),
          u.fromPlace,
          u.remark,
        ]
          .filter(Boolean)
          .join(' · '),
      })),
      ...bill.extensions.map<Entry>((e) => ({
        at: e.extendedAt,
        kind: 'extension',
        icon: 'clock-plus-outline',
        label: tr('compliance:ewb.historyExtended', { reason: tr(`compliance:extendReason.${e.reasonCode}`) }),
        detail: [
          tr('compliance:ewb.historyLeft', { distance: e.remainingDistanceKm, place: e.currentPlace }),
          tr('compliance:ewb.historyValidTo', { date: formatDate(e.newValidUpto.slice(0, 10)) }),
          e.remark,
        ]
          .filter(Boolean)
          .join(' · '),
      })),
    ];
    return out.sort((a, b) => b.at.localeCompare(a.at));
  }, [bill, tr]);
}

/**
 * The Part-B, extend and cancel sheets for one bill, with what each sends to
 * the portal. Shared by the phone screen and the web's desktop layout.
 */
export function EwayBillActionSheets({ bill, open, onClose }: { bill: EwayBill; open: EwayBillAction | null; onClose: () => void }) {
  const { t: tr } = useTranslation(['compliance']);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [pendingCancel, setPendingCancel] = useState<{ code: CancelReasonCode; remark?: string } | null>(null);
  const cancellation = canCancelEwayBill(bill, nowISO());

  return (
    <>
      <PartBSheet
        visible={open === 'partB'}
        onClose={onClose}
        bill={bill}
        busy={busy}
        onSubmit={async (update) => {
          setBusy(true);
          const outcome = await portalToast(toast, compliance.updateEwayBillPartB(bill.id, update), {
            loading: tr('compliance:ewb.updatingPartB'),
            success: { text: tr('compliance:ewb.partBUpdated'), detail: [bill.ewayBillNumber, update.vehicleNumber].filter(Boolean).join(' · ') },
            failed: tr('compliance:ewb.partBFailed'),
            icon: 'truck-fast-outline',
          });
          setBusy(false);
          if (outcome.ok) onClose();
        }}
      />

      <ExtendSheet
        visible={open === 'extend'}
        onClose={onClose}
        bill={bill}
        busy={busy}
        onSubmit={async (args) => {
          setBusy(true);
          const outcome = await portalToast(toast, compliance.extendEwayBill(bill.id, args), {
            loading: tr('compliance:ewb.extending'),
            success: { text: tr('compliance:ewb.validityExtended'), detail: bill.ewayBillNumber },
            failed: tr('compliance:ewb.extendFailed'),
            icon: 'calendar-clock',
          });
          setBusy(false);
          if (outcome.ok) onClose();
        }}
      />

      <CancelSheet
        visible={open === 'cancel'}
        onClose={onClose}
        deadline={cancellation.deadline}
        onSubmit={(code, remark) => {
          onClose();
          setPendingCancel({ code, remark });
        }}
      />

      <ConfirmDialog
        visible={pendingCancel !== null}
        title={tr('compliance:ewb.cancelTitle')}
        message={tr('compliance:ewb.cancelMessage')}
        confirmLabel={tr('compliance:ewb.cancelConfirm')}
        destructive
        onCancel={() => setPendingCancel(null)}
        onConfirm={async () => {
          const args = pendingCancel;
          setPendingCancel(null);
          if (!args) return;
          await portalToast(toast, compliance.cancelEwayBill(bill.id, args.code, args.remark), {
            loading: tr('compliance:ewb.cancelling'),
            success: { text: tr('compliance:ewb.cancelled'), detail: bill.ewayBillNumber },
            failed: tr('compliance:ewb.cancelFailed'),
            icon: 'truck-remove-outline',
          });
        }}
      />
    </>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  const t = useTheme();
  return (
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
    >
      {children}
    </Text>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
      <Text variant="caption" tone="muted">
        {label}
      </Text>
      <Text variant="small">{value}</Text>
    </View>
  );
}

function Leg({ title, place }: { title: string; place: EwayBill['from'] }) {
  const t = useTheme();
  return (
    <View style={{ gap: 3 }}>
      <Text variant="caption" tone="muted" weight="600">
        {title}
      </Text>
      <Text variant="small" weight="600">
        {place.legalName}
      </Text>
      <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
        {place.address1}
        {place.address2 ? `, ${place.address2}` : ''}
        {'\n'}
        {place.place} {place.pincode}
      </Text>
      <Text variant="micro" tone="muted" style={{ marginTop: 2 }}>
        {place.gstin}
      </Text>
      <View style={{ height: 0, marginBottom: t.spacing.xs }} />
    </View>
  );
}

/** One choice in a sheet's list of reasons. */
function ReasonOption({ label, selected, onPress }: { label: string; selected: boolean; onPress: () => void }) {
  const t = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="radio"
      accessibilityState={{ selected }}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: t.spacing.md,
        paddingVertical: t.spacing.sm,
        paddingHorizontal: t.spacing.md,
        borderRadius: t.radius.md,
        backgroundColor: selected ? t.c.chip : 'transparent',
      }}
    >
      <Icon name={selected ? 'radiobox-marked' : 'radiobox-blank'} size={18} color={selected ? t.c.primary : t.c.muted} />
      <Text variant="small" style={{ flex: 1 }}>
        {label}
      </Text>
    </Pressable>
  );
}

function PartBSheet({
  visible,
  onClose,
  bill,
  busy,
  onSubmit,
}: {
  visible: boolean;
  onClose: () => void;
  bill: EwayBill;
  busy: boolean;
  onSubmit: (update: {
    mode: TransportMode;
    vehicleNumber?: string;
    vehicleType: VehicleType;
    transportDocNumber?: string;
    transportDocDate?: string;
    fromPlace: string;
    fromStateCode: string;
    reasonCode: EwayPartBReasonCode;
    remark?: string;
  }) => void;
}) {
  const t = useTheme();
  const desktop = useIsDesktop();
  const { t: tr } = useTranslation(['compliance', 'common', 'domain']);
  const [mode, setMode] = useState<TransportMode>(bill.transportMode);
  const [vehicleNumber, setVehicleNumber] = useState(bill.vehicleNumber ?? '');
  const [docNumber, setDocNumber] = useState(bill.transportDocNumber ?? '');
  const [fromPlace, setFromPlace] = useState(bill.from.place);
  const [reasonCode, setReasonCode] = useState<EwayPartBReasonCode>('2');
  const [remark, setRemark] = useState('');

  return (
    // A drawer on a desktop: the bill stays in view beside the form.
    <Sheet
      visible={visible}
      onClose={onClose}
      desktopAs="drawer"
      title={tr('compliance:ewb.updatePartB')}
      subtitle={bill.ewayBillNumber}
      footer={
        <Button
          title={tr('compliance:ewb.savePartB')}
          loading={busy}
          onPress={() =>
            onSubmit({
              mode,
              vehicleNumber: mode === 'road' ? vehicleNumber.trim().toUpperCase() : undefined,
              vehicleType: bill.vehicleType,
              transportDocNumber: mode === 'road' ? undefined : docNumber.trim() || undefined,
              transportDocDate: mode === 'road' ? undefined : bill.documentDate,
              fromPlace: fromPlace.trim(),
              fromStateCode: bill.from.stateCode,
              reasonCode,
              remark: remark.trim() || undefined,
            })
          }
          fullWidth={!desktop}
        />
      }
    >
      <View style={{ paddingHorizontal: t.spacing.lg, gap: t.spacing.md }}>
        <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
          {tr('compliance:ewb.partBIntro')}
        </Text>

        <Segmented
          options={[
            { value: 'road', label: tr('compliance:mode.road') },
            { value: 'rail', label: tr('compliance:mode.rail') },
            { value: 'air', label: tr('compliance:mode.air') },
            { value: 'ship', label: tr('compliance:mode.ship') },
          ]}
          value={mode}
          onChange={setMode}
        />

        {mode === 'road' ? (
          <TextField
            label={tr('compliance:ewb.vehicleNumber')}
            required
            value={vehicleNumber}
            onChangeText={(v) => setVehicleNumber(normalizeVehicleNumber(v))}
            autoCapitalize="characters"
            autoCorrect={false}
            placeholder="MH12AB1234"
          />
        ) : (
          <TextField
            label={tr('compliance:ewb.transportDocNumber')}
            required
            value={docNumber}
            onChangeText={setDocNumber}
          />
        )}

        <CityField label={tr('compliance:ewb.legStarts')} value={fromPlace} onChange={setFromPlace} stateCode={bill.from.stateCode} />

        <View style={{ gap: t.spacing.sm }}>
          <Text variant="caption" tone="muted" weight="600">{tr('compliance:ewb.reason')}</Text>
          {/* A list, like the other reasons here: four labels don't fit side by side on a phone. */}
          {(Object.keys(EWAY_PART_B_REASONS) as EwayPartBReasonCode[]).map((code) => (
            <ReasonOption key={code} label={tr(`compliance:partBReason.${code}`)} selected={reasonCode === code} onPress={() => setReasonCode(code)} />
          ))}
        </View>

        <TextField label={tr('compliance:ewb.remark')} value={remark} onChangeText={setRemark} multiline />
      </View>
    </Sheet>
  );
}

function ExtendSheet({
  visible,
  onClose,
  bill,
  busy,
  onSubmit,
}: {
  visible: boolean;
  onClose: () => void;
  bill: EwayBill;
  busy: boolean;
  onSubmit: (args: {
    remainingDistanceKm: number;
    reasonCode: EwayExtendReasonCode;
    remark?: string;
    transitType: 'inTransit' | 'inMovement';
    currentPlace: string;
    currentPincode: string;
    currentStateCode: string;
  }) => void;
}) {
  const t = useTheme();
  const desktop = useIsDesktop();
  const { t: tr } = useTranslation(['compliance', 'common', 'domain']);
  const [remaining, setRemaining] = useState('');
  const [reasonCode, setReasonCode] = useState<EwayExtendReasonCode>('3');
  const [remark, setRemark] = useState('');
  const [transitType, setTransitType] = useState<'inTransit' | 'inMovement'>('inMovement');
  const [place, setPlace] = useState(bill.to.place);
  const [pincode, setPincode] = useState(bill.to.pincode);
  // Filled in from where the goods are now to the bill's destination, as the portal works it out.
  const pinDistance = usePincodeDistance(pincode, bill.to.pincode, (km) => setRemaining(String(km)));

  return (
    // A drawer on a desktop: the bill stays in view beside the form.
    <Sheet
      visible={visible}
      onClose={onClose}
      desktopAs="drawer"
      title={tr('compliance:ewb.extendValidity')}
      subtitle={bill.ewayBillNumber}
      footer={
        <Button
          title={tr('compliance:ewb.extend')}
          loading={busy}
          disabled={!(Number(remaining) > 0)}
          onPress={() =>
            onSubmit({
              remainingDistanceKm: Number(remaining) || 0,
              reasonCode,
              remark: remark.trim() || undefined,
              transitType,
              currentPlace: place.trim(),
              currentPincode: pincode.trim(),
              currentStateCode: bill.to.stateCode,
            })
          }
          fullWidth={!desktop}
        />
      }
    >
      <View style={{ paddingHorizontal: t.spacing.lg, gap: t.spacing.md }}>
        <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
          {tr('compliance:ewb.extendIntro')}
        </Text>

        <TextField
          label={tr('compliance:ewb.distanceLeft')}
          required
          value={remaining}
          onChangeText={setRemaining}
          keyboardType="number-pad"
          suffix={tr('compliance:ewb.km')}
          hint={distanceHint(tr, pinDistance, remaining)}
        />

        <Segmented
          options={[
            { value: 'inMovement', label: tr('compliance:ewb.inMovement') },
            { value: 'inTransit', label: tr('compliance:ewb.inTransit') },
          ]}
          value={transitType}
          onChange={setTransitType}
        />

        <CityField label={tr('compliance:ewb.whereNow')} value={place} onChange={setPlace} stateCode={bill.to.stateCode} />
        <TextField
          label={tr('compliance:ewb.pinCode')}
          value={pincode}
          onChangeText={setPincode}
          keyboardType="number-pad"
          maxLength={6}
        />

        <View style={{ gap: t.spacing.sm }}>
          <Text variant="caption" tone="muted" weight="600">{tr('compliance:ewb.reason')}</Text>
          {(Object.keys(EWAY_EXTEND_REASONS) as EwayExtendReasonCode[]).map((code) => (
            <ReasonOption key={code} label={tr(`compliance:extendReason.${code}`)} selected={reasonCode === code} onPress={() => setReasonCode(code)} />
          ))}
        </View>

        <TextField label={tr('compliance:ewb.remark')} value={remark} onChangeText={setRemark} multiline />
      </View>
    </Sheet>
  );
}

function CancelSheet({
  visible,
  onClose,
  deadline,
  onSubmit,
}: {
  visible: boolean;
  onClose: () => void;
  deadline: string;
  onSubmit: (code: CancelReasonCode, remark?: string) => void;
}) {
  const t = useTheme();
  const desktop = useIsDesktop();
  const { t: tr } = useTranslation(['compliance', 'common', 'domain']);
  const [reasonCode, setReasonCode] = useState<CancelReasonCode>('2');
  const [remark, setRemark] = useState('');

  return (
    // A drawer on a desktop: the bill stays in view beside the form.
    <Sheet
      visible={visible}
      onClose={onClose}
      desktopAs="drawer"
      title={tr('compliance:ewb.cancelEwb')}
      footer={
        <Button
          title={tr('compliance:ewb.continue')}
          variant="danger"
          onPress={() => onSubmit(reasonCode, remark.trim() || undefined)}
          fullWidth={!desktop}
        />
      }
    >
      <View style={{ paddingHorizontal: t.spacing.lg, gap: t.spacing.md }}>
        <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
          {tr('compliance:ewb.cancelIntro', { deadline: formatDateTime(deadline) })}
        </Text>

        {(Object.keys(EWAY_CANCEL_REASONS) as CancelReasonCode[]).map((code) => (
          <ReasonOption key={code} label={tr(`compliance:cancelReason.eway.${code}`)} selected={reasonCode === code} onPress={() => setReasonCode(code)} />
        ))}

        <TextField label={tr('compliance:ewb.remark')} value={remark} onChangeText={setRemark} multiline />
      </View>
    </Sheet>
  );
}
