import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Icon } from '@esmart/ui/components/Icon';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { FormContainer } from '@esmart/ui/components/Layout';
import { Text } from '@esmart/ui/components/Text';
import { Card } from '@esmart/ui/components/Card';
import { Button } from '@esmart/ui/components/Button';
import { SectionHeader } from '@esmart/ui/components/Screen';
import { PickerField, Segmented, TextField } from '@esmart/ui/components/Field';
import { DateField } from '@esmart/ui/components/pickers/DateField';
import { SelectSheet } from '@esmart/ui/components/pickers/SelectSheet';
import { CityField } from '@esmart/ui/components/pickers/CityField';
import { useToast } from '@esmart/ui/components/Toast';
import {
  BusinessDocument,
  EwayPlace,
  EwaySubSupplyType,
  TransportMode,
  VehicleType,
} from '@esmart/core/types';
import { useAppStore } from '../../store/appStore';
import { compliance } from '../../remote';
import { useActiveCompany, useComplianceSettings, useTransporters } from '../../store/selectors';
import {
  EWAY_OUTWARD_DOC_TYPES,
  ewayDocTypeFor,
  ewayMainHsnCode,
  subSupplyDescriptionFor,
  subSupplyTypeFor,
  subSupplyTypesFor,
  validUptoFor,
  validityDays,
  normalizeVehicleNumber,
  validVehicleNumber,
} from '@esmart/core/domain/ewayBill';
import { INDIAN_STATES, stateName } from '@esmart/core/data/masters';
import { EWB_EXPORT_PINCODE, EWB_OTHER_COUNTRY_CODE, OTHER_COUNTRY_CODE } from '@esmart/core/domain/stateCodes';
import { citiesForState } from '@esmart/core/data/cities';
import { formatDate, nowISO } from '@esmart/core/lib/date';
import { formatMoney } from '@esmart/core/lib/format';
import { SHOW_SCROLLBAR } from '@esmart/ui/theme/breakpoints';
import { portalToast } from './portalToast';
import { TransporterFinder } from './TransporterFinder';
import { useSaveShortcut } from '../../components/useSaveShortcut';
import { hasErrors, shownError, validGstin, validPostalCode } from '@esmart/core/lib/validators';
import { isValidTransporterId } from '@esmart/core/domain/gstin';
import { usePincodeDistance } from './usePincodeDistance';
import type { Translate } from '@esmart/core/labels';

/**
 * Everything the e-way bill form holds and does, apart from how it is laid
 * out: the phone form below and the desktop one (apps/web) both use it.
 */
export function useEwayBillForm(doc: BusinessDocument) {
  const { t: tr } = useTranslation(['compliance', 'settings']);
  const router = useRouter();
  const toast = useToast();
  const company = useActiveCompany();
  const settings = useComplianceSettings();

  const parties = useAppStore((s) => s.parties);
  const branches = useAppStore((s) => s.branches);
  const items = useAppStore((s) => s.items);
  // The goods' HSN, as the server sends it: never a service's SAC.
  const mainHsnCode = useMemo(() => ewayMainHsnCode(doc, items), [doc, items]);

  const buyer = parties.find((p) => p.id === doc.partyId);
  const branch = branches.find((b) => b.id === doc.branchId);
  // Where the goods go: the invoice's own ship-to, else the buyer's shipping (or billing) address.
  const shipTo = doc.shipTo?.address ?? buyer?.shippingAddress ?? buyer?.billingAddress;
  // An export (a buyer abroad): the bill goes as sub-supply Export, and its "to" is the port the goods
  // leave India from (NIC). The portal names the buyer's state Other Country itself.
  const exported = buyer?.gstRegistrationType === 'overseas' || doc.placeOfSupplyStateCode === OTHER_COUNTRY_CODE;
  const exportable = exported && EWAY_OUTWARD_DOC_TYPES.export.includes(ewayDocTypeFor(doc.kind));
  // A ship-to already in India (the port, typed on the invoice) is the place; an address abroad isn't.
  const portShipTo = shipTo?.stateCode && INDIAN_STATES.some((s) => s.code === shipTo.stateCode) ? shipTo : undefined;
  const toAddress = exported ? portShipTo : shipTo;
  // How they go, as the invoice says: one of the business's transporters, or its own vehicle.
  const docTransporter = useAppStore((s) => (doc.transporterId ? s.transporters.find((x) => x.id === doc.transporterId) : undefined));
  const docVehicle = useAppStore((s) => (doc.vehicleId ? s.vehicles.find((v) => v.id === doc.vehicleId) : undefined));

  const [subSupplyType, setSubSupplyType] = useState<EwaySubSupplyType>(exportable ? 'export' : subSupplyTypeFor(doc.kind));
  const [subSupplyDescription, setSubSupplyDescription] = useState(subSupplyDescriptionFor(doc.kind));
  const [subSupplyOpen, setSubSupplyOpen] = useState(false);

  const [from, setFrom] = useState<EwayPlace>({
    legalName: company.legalName ?? company.name,
    gstin: company.taxRegistration?.identifier ?? 'URP',
    address1: branch?.address.line1 ?? company.address.line1,
    address2: branch?.address.line2 ?? company.address.line2,
    place: branch?.address.city ?? company.address.city,
    pincode: branch?.address.postalCode ?? company.address.postalCode,
    stateCode: branch?.address.stateCode ?? company.address.stateCode ?? '',
  });
  const [to, setTo] = useState<EwayPlace>({
    legalName: buyer?.name ?? '',
    gstin: exported ? 'URP' : (buyer?.taxId ?? 'URP'),
    address1: toAddress?.line1 ?? '',
    address2: toAddress?.line2,
    place: toAddress?.city ?? '',
    pincode: toAddress?.postalCode ?? '',
    stateCode: toAddress?.stateCode ?? '',
  });
  const [stateSheet, setStateSheet] = useState<'from' | 'to' | null>(null);

  const [transporterId, setTransporterId] = useState(docTransporter?.transporterId ?? settings.defaultTransporterId ?? '');
  const [transporterName, setTransporterName] = useState(docTransporter?.name ?? settings.defaultTransporterName ?? '');
  const transporters = useTransporters({ activeOnly: true });
  const [transporterOpen, setTransporterOpen] = useState(false);
  const [transportMode, setTransportMode] = useState<TransportMode>(settings.defaultTransportMode);
  const [vehicleType, setVehicleType] = useState<VehicleType>(settings.defaultVehicleType);
  const [vehicleNumber, setVehicleNumber] = useState(docVehicle?.registration ?? '');
  const [transportDocNumber, setTransportDocNumber] = useState('');
  const [transportDocDate, setTransportDocDate] = useState(doc.date);
  const [distanceKm, setDistanceKm] = useState(String(settings.defaultDistanceKm));
  // Filled in from the two PIN codes as the portal works it out (again when either changes); still the person's to change.
  const pinDistance = usePincodeDistance(from.pincode, to.pincode, (km) => setDistanceKm(String(km)));

  const [busy, setBusy] = useState(false);
  const [savedErrors, setErrors] = useState<Record<string, string>>({});
  // What each field held when Generate was pressed: an error it brought back holds only until that field changes.
  const [submitted, setSubmitted] = useState<Record<string, string>>({});
  const byRoad = transportMode === 'road';
  // Checked as typed: a GSTIN (URP aside), PIN or vehicle number filled in wrong is red at once, and Generate waits.
  const liveOf = (prefix: 'from' | 'to', p: EwayPlace): Record<string, string | undefined> => ({
    [`${prefix}.gstin`]: /^URP$/.test(p.gstin.trim()) ? undefined : validGstin(p.gstin),
    [`${prefix}.pincode`]: validPostalCode(p.pincode, 'IN', p.stateCode),
  });
  const typedTransporter = transporterId.trim().toUpperCase();
  const live = {
    ...liveOf('from', from),
    ...liveOf('to', to),
    transporterId: typedTransporter && !isValidTransporterId(typedTransporter) ? tr('settings:transporters.idInvalid') : undefined,
    vehicleNumber: byRoad && vehicleNumber.trim() ? validVehicleNumber(vehicleNumber) : undefined,
  };
  const invalid = hasErrors(live);
  // Every field Generate can send back an error for, as it stands now.
  const placeValues = (prefix: 'from' | 'to', p: EwayPlace) => ({
    [`${prefix}.legalName`]: p.legalName ?? '',
    [`${prefix}.gstin`]: p.gstin,
    [`${prefix}.address1`]: p.address1 ?? '',
    [`${prefix}.place`]: p.place ?? '',
    [`${prefix}.pincode`]: p.pincode,
    [`${prefix}.stateCode`]: p.stateCode ?? '',
  });
  const valueOf: Record<string, string> = {
    ...placeValues('from', from),
    ...placeValues('to', to),
    subSupplyType,
    subSupplyDescription: subSupplyDescription ?? '',
    transporterId,
    transporterName,
    vehicleNumber,
    transportDocNumber,
    transportDocDate: transportDocDate ?? '',
    distanceKm,
  };
  // What each field shows: the portal's error from Generate until the field is changed, and the check as typed.
  const errors: Record<string, string> = Object.fromEntries(Object.entries(savedErrors).filter(([k]) => !(k in valueOf) || valueOf[k] === submitted[k]));
  for (const [k, v] of Object.entries(live)) {
    const shown = shownError(valueOf[k], v, errors[k]);
    if (shown) errors[k] = shown;
    else delete errors[k];
  }

  const distance = Number(distanceKm) || 0;
  const preview = useMemo(() => {
    const days = validityDays(distance, vehicleType);
    return { days, validUpto: validUptoFor(nowISO(), distance, vehicleType) };
  }, [distance, vehicleType]);

  const submit = async () => {
    if (invalid) return;
    setBusy(true);
    const outcome = await portalToast(toast, compliance.generateEwayBill({
      documentId: doc.id,
      subSupplyType,
      subSupplyDescription: subSupplyDescription.trim() || undefined,
      transactionType: 1,
      from,
      // An export's consignee is always URP, whoever the GSTIN field held before Export was picked.
      to: subSupplyType === 'export' ? { ...to, gstin: 'URP' } : to,
      transporterId: transporterId.trim() || undefined,
      transporterName: transporterName.trim() || undefined,
      transportMode,
      vehicleNumber: byRoad ? vehicleNumber.trim().toUpperCase() : undefined,
      vehicleType,
      transportDocNumber: byRoad ? undefined : transportDocNumber.trim() || undefined,
      transportDocDate: byRoad ? undefined : transportDocDate,
      distanceKm: distance,
    }), {
      loading: tr('compliance:ewb.generating'),
      success: { text: tr('compliance:ewb.generated'), detail: [doc.number, byRoad ? vehicleNumber.trim().toUpperCase() : ''].filter(Boolean).join(' · ') },
      failed: tr('compliance:ewb.raiseFailed'),
      icon: 'truck-check-outline',
    });
    setBusy(false);

    if (outcome.ok && outcome.ewayBillId) {
      router.replace(`/(app)/compliance/eway/${outcome.ewayBillId}`);
      return;
    }

    const next: Record<string, string> = {};
    outcome.issues
      .filter((i) => i.severity === 'blocking')
      .forEach((i) => {
        next[i.field] = i.message;
      });
    setErrors(next);
    setSubmitted(valueOf);
  };

  // Ctrl+S (⌘+S) generates the bill, as the button does.
  useSaveShortcut(() => void submit(), !busy);

  return {
    doc,
    mainHsnCode,
    subSupplyType,
    setSubSupplyType,
    subSupplyDescription,
    setSubSupplyDescription,
    subSupplyOpen,
    setSubSupplyOpen,
    from,
    setFrom,
    to,
    setTo,
    stateSheet,
    setStateSheet,
    transporterId,
    setTransporterId,
    transporterName,
    setTransporterName,
    transporters,
    transporterOpen,
    setTransporterOpen,
    transportMode,
    setTransportMode,
    vehicleType,
    setVehicleType,
    vehicleNumber,
    setVehicleNumber,
    transportDocNumber,
    setTransportDocNumber,
    transportDocDate,
    setTransportDocDate,
    distanceKm,
    setDistanceKm,
    pinDistance,
    preview,
    byRoad,
    busy,
    errors,
    invalid,
    submit,
  };
}

export type EwayBillFormState = ReturnType<typeof useEwayBillForm>;

/** Under a distance field: that it is being worked out from the PIN codes, or that it was (while it still holds that figure). */
export function distanceHint(
  tr: Translate,
  pin: { km?: number; from: string; to: string; loading: boolean; failed: boolean; waiting?: 'pins' | 'same' },
  value: string,
): string | undefined {
  if (pin.waiting === 'pins') return tr('compliance:ewb.distanceNeedsPins');
  if (pin.waiting === 'same') return tr('compliance:ewb.distanceSamePin');
  if (pin.loading) return tr('compliance:ewb.distanceFinding');
  if (pin.failed) return tr('compliance:ewb.distanceUnknown', { from: pin.from, to: pin.to });
  if (pin.km !== undefined && value.trim() === String(pin.km)) return tr('compliance:ewb.distanceFromPins', { from: pin.from, to: pin.to });
  return undefined;
}

/**
 * Raising an e-way bill (FRD 16).
 *
 * Part-A comes off the document and is shown read-only; Part-B is what the
 * user actually has to supply. The validity preview recomputes on every
 * keystroke, which is the clearest way to show the one-day-per-200-km rule
 * doing its work.
 */
export function EwayBillForm({ document: doc }: { document: BusinessDocument }) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const { t: tr } = useTranslation(['compliance']);
  const form = useEwayBillForm(doc);
  const {
    subSupplyType,
    subSupplyDescription,
    setSubSupplyDescription,
    setSubSupplyOpen,
    from,
    setFrom,
    to,
    setTo,
    setStateSheet,
    transporterId,
    setTransporterId,
    transporterName,
    setTransporterName,
    setTransporterOpen,
    transportMode,
    setTransportMode,
    vehicleType,
    setVehicleType,
    vehicleNumber,
    setVehicleNumber,
    transportDocNumber,
    setTransportDocNumber,
    transportDocDate,
    setTransportDocDate,
    distanceKm,
    setDistanceKm,
    pinDistance,
    byRoad,
    busy,
    errors,
    submit,
  } = form;

  return (
    <View style={{ flex: 1 }}>
      <FormContainer wide>
        <ScrollView
          contentContainerStyle={{ padding: t.spacing.lg, paddingBottom: 140 + insets.bottom }}
          showsVerticalScrollIndicator={SHOW_SCROLLBAR}
          keyboardShouldPersistTaps="handled"
        >
          {/* ---------------- Part-A ---------------- */}
          <Card style={{ gap: t.spacing.sm }}>
            <Text variant="caption" tone="muted" weight="600">{tr('compliance:ewb.consignment')}</Text>
            <Row label={tr('compliance:ewb.document')} value={doc.number} />
            <Row label={tr('compliance:ewb.dated')} value={formatDate(doc.date)} />
            <Row label={tr('compliance:ewb.value')} value={formatMoney(doc.totals.grandTotal)} />
            <Row label={tr('compliance:ewb.lines')} value={String(doc.lines.length)} />
            <Row label={tr('compliance:ewb.mainHsn')} value={form.mainHsnCode ?? '—'} />
          </Card>

          <View style={{ height: t.spacing.md }} />

          <PickerField
            label={tr('compliance:ewb.subSupplyType')}
            value={tr(`compliance:subSupply.${subSupplyType}`)}
            onPress={() => setSubSupplyOpen(true)}
            icon="tag-outline"
            error={errors.subSupplyType}
          />
          {subSupplyType === 'others' ? (
            <TextField
              label={tr('compliance:ewb.describeSubSupply')}
              required
              value={subSupplyDescription}
              onChangeText={setSubSupplyDescription}
              error={errors.subSupplyDescription}
              placeholder={tr('compliance:ewb.whatMoving')}
            />
          ) : null}

          <SectionHeader title={tr('compliance:ewb.from')} />
          <PlaceFields
            place={from}
            onChange={setFrom}
            errors={errors}
            prefix="from"
            onPickState={() => setStateSheet('from')}
          />

          {subSupplyType === 'export' ? (
            <>
              {/* An export: billed to the buyer abroad (Other Country, 999999), shipped to the port of export. */}
              <SectionHeader title={tr('compliance:ewb.toBuyer')} />
              <ExportBuyerFields place={to} onChange={setTo} errors={errors} />
              <SectionHeader title={tr('compliance:ewb.portOfExport')} />
              <Text variant="caption" tone="muted" style={{ marginTop: -t.spacing.sm, marginBottom: t.spacing.sm }}>
                {tr('compliance:ewb.toPortHint')}
              </Text>
              <PlaceFields place={to} onChange={setTo} errors={errors} prefix="to" onPickState={() => setStateSheet('to')} portOnly />
            </>
          ) : (
            <>
              <SectionHeader title={tr('compliance:ewb.to')} />
              <PlaceFields place={to} onChange={setTo} errors={errors} prefix="to" onPickState={() => setStateSheet('to')} />
            </>
          )}

          {/* ---------------- Part-B ---------------- */}
          <SectionHeader title={tr('compliance:ewb.transport')} />

          <TextField
            label={tr('compliance:ewb.transporterId')}
            value={transporterId}
            onChangeText={setTransporterId}
            autoCapitalize="characters"
            error={errors.transporterId}
            placeholder={tr('compliance:ewb.transporterIdHint')}
          />
          <TextField label={tr('compliance:ewb.transporterName')} value={transporterName} onChangeText={setTransporterName} />
          {/* As Find HSN / SAC code does: the saved transporters, searched, or a new one added; the ID and name above stay editable. */}
          <Button title={tr('compliance:ewb.findTransporter')} variant="ghost" size="sm" icon="magnify" onPress={() => setTransporterOpen(true)} style={{ alignSelf: 'flex-start', marginTop: -t.spacing.sm }} />

          <View style={{ gap: t.spacing.sm, marginBottom: t.spacing.md }}>
            <Text variant="caption" tone="muted" weight="600">{tr('compliance:ewb.mode')}</Text>
            <Segmented
              options={[
                { value: 'road', label: tr('compliance:mode.road') },
                { value: 'rail', label: tr('compliance:mode.rail') },
                { value: 'air', label: tr('compliance:mode.air') },
                { value: 'ship', label: tr('compliance:mode.ship') },
              ]}
              value={transportMode}
              onChange={setTransportMode}
            />
          </View>

          <View style={{ gap: t.spacing.sm, marginBottom: t.spacing.md }}>
            <Text variant="caption" tone="muted" weight="600">{tr('compliance:ewb.cargo')}</Text>
            <Segmented
              options={[
                { value: 'regular', label: tr('compliance:cargo.regular') },
                { value: 'overDimensional', label: tr('compliance:cargo.overDimensional') },
              ]}
              value={vehicleType}
              onChange={setVehicleType}
            />
          </View>

          {byRoad ? (
            <TextField
              label={tr('compliance:ewb.vehicleNumber')}
              required
              value={vehicleNumber}
              onChangeText={(v) => setVehicleNumber(normalizeVehicleNumber(v))}
              autoCapitalize="characters"
              autoCorrect={false}
              error={errors.vehicleNumber}
              placeholder="MH12AB1234"
            />
          ) : (
            <>
              <TextField
                label={tr('compliance:ewb.transportDocNumber')}
                required
                value={transportDocNumber}
                onChangeText={setTransportDocNumber}
                error={errors.transportDocNumber}
                placeholder={tr('compliance:ewb.transportDocHint')}
              />
              <DateField
                label={tr('compliance:ewb.transportDocDate')}
                required
                value={transportDocDate}
                onChange={setTransportDocDate}
                error={errors.transportDocDate}
              />
            </>
          )}

          <TextField
            label={tr('compliance:ewb.approxDistance')}
            required
            value={distanceKm}
            onChangeText={setDistanceKm}
            keyboardType="number-pad"
            suffix={tr('compliance:ewb.km')}
            error={errors.distanceKm}
            hint={distanceHint(tr, pinDistance, distanceKm)}
          />

          {/* The rule, made visible. */}
          <ValidityNote form={form} />
        </ScrollView>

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
          }}
        >
          <Button
            title={tr('compliance:ewb.generate')}
            shortcut="S"
            icon="truck-fast-outline"
            loading={busy}
            disabled={form.invalid}
            onPress={submit}
            fullWidth
          />
        </View>

        <EwayBillFormSheets form={form} />
      </FormContainer>
    </View>
  );
}

/** How long the bill will last, and the rule behind it. */
export function ValidityNote({ form }: { form: EwayBillFormState }) {
  const t = useTheme();
  const { t: tr } = useTranslation(['compliance']);
  const { preview, vehicleType } = form;
  return (
    <Card variant="flat" style={{ flexDirection: 'row', gap: t.spacing.md, alignItems: 'center' }}>
      <Icon name="clock-outline" size={20} color={t.c.primary} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text variant="small" weight="600">
          {tr('compliance:ewb.validityPreview', { count: preview.days, date: formatDate(preview.validUpto.slice(0, 10)) })}
        </Text>
        <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
          {vehicleType === 'overDimensional' ? tr('compliance:ewb.ruleOdc') : tr('compliance:ewb.ruleRegular')}{' '}
          {tr('compliance:ewb.midnight')}
        </Text>
      </View>
    </Card>
  );
}

/** The sub-supply, transporter and state pickers, shared by the phone and desktop forms. */
export function EwayBillFormSheets({ form }: { form: EwayBillFormState }) {
  const { t: tr } = useTranslation(['compliance']);
  const {
    subSupplyOpen,
    setSubSupplyOpen,
    subSupplyType,
    setSubSupplyType,
    transporterOpen,
    setTransporterOpen,
    transporters,
    transporterId,
    setTransporterId,
    setTransporterName,
    stateSheet,
    setStateSheet,
    from,
    setFrom,
    to,
    setTo,
  } = form;
  return (
    <>
      <SelectSheet
        visible={subSupplyOpen}
        onClose={() => setSubSupplyOpen(false)}
        title={tr('compliance:ewb.subSupplyType')}
        options={subSupplyTypesFor(ewayDocTypeFor(form.doc.kind)).map((key) => ({
          value: key,
          label: tr(`compliance:subSupply.${key}`),
        }))}
        value={subSupplyType}
        onSelect={(v) => {
          setSubSupplyType(v as EwaySubSupplyType);
          setSubSupplyOpen(false);
        }}
        searchable={false}
      />

      <TransporterFinder
        visible={transporterOpen}
        onClose={() => setTransporterOpen(false)}
        value={transporters.find((x) => x.transporterId === transporterId.trim().toUpperCase())?.id}
        onPick={(picked) => {
          setTransporterId(picked.transporterId);
          setTransporterName(picked.name);
        }}
      />
      <SelectSheet
        visible={stateSheet !== null}
        onClose={() => setStateSheet(null)}
        title={stateSheet === 'from' ? tr('compliance:ewb.despatchState') : tr('compliance:ewb.deliveryState')}
        // Both ends are in India: an export's "to" is the port it leaves from.
        options={INDIAN_STATES.map((s) => ({ value: s.code, label: s.name, trailing: s.code }))}
        value={stateSheet === 'from' ? from.stateCode : to.stateCode}
        onSelect={(code) => {
          // A place picked for the previous state no longer belongs.
          const moved = (p: EwayPlace): EwayPlace => ({
            ...p,
            stateCode: code,
            place: p.place && !citiesForState(code).includes(p.place) ? '' : p.place,
          });
          if (stateSheet === 'from') setFrom(moved(from));
          else setTo(moved(to));
          setStateSheet(null);
        }}
      />
    </>
  );
}

/**
 * An export's bill-to: the buyer abroad, by name. Its GSTIN (URP), state (Other Country, 99) and PIN
 * (999999) are fixed, so they show locked; the port's state and PIN below are what the portal ships to.
 */
export function ExportBuyerFields({ place, onChange, errors }: { place: EwayPlace; onChange: (p: EwayPlace) => void; errors: Record<string, string> }) {
  const { t: tr } = useTranslation(['compliance']);
  return (
    <>
      <TextField
        label={tr('compliance:ewb.legalName')}
        value={place.legalName}
        onChangeText={(v) => onChange({ ...place, legalName: v })}
        error={errors['to.legalName']}
      />
      <TextField label="GSTIN" value="URP" editable={false} />
      <TextField label={tr('compliance:ewb.state')} value={tr('compliance:ewb.otherCountry', { code: EWB_OTHER_COUNTRY_CODE })} editable={false} />
      <TextField label={tr('compliance:ewb.pinCode')} value={EWB_EXPORT_PINCODE} editable={false} />
    </>
  );
}

function PlaceFields({
  place,
  onChange,
  errors,
  prefix,
  onPickState,
  portOnly,
}: {
  place: EwayPlace;
  onChange: (p: EwayPlace) => void;
  errors: Record<string, string>;
  prefix: 'from' | 'to';
  onPickState: () => void;
  /** An export's port: only where it is, the buyer's name and GSTIN being above. */
  portOnly?: boolean;
}) {
  const { t: tr } = useTranslation(['compliance', 'common', 'domain']);
  return (
    <>
      {portOnly ? null : (
        <>
          <TextField
            label={tr('compliance:ewb.legalName')}
            value={place.legalName}
            onChangeText={(v) => onChange({ ...place, legalName: v })}
            error={errors[`${prefix}.legalName`]}
          />
          <TextField
            label="GSTIN"
            value={place.gstin}
            onChangeText={(v) => onChange({ ...place, gstin: v.toUpperCase() })}
            autoCapitalize="characters"
            autoCorrect={false}
            // URP (unregistered) is typed in here too; anything else is checked as a GSTIN as it is typed.
            error={errors[`${prefix}.gstin`]}
            hint={tr('compliance:ewb.urpHint')}
          />
        </>
      )}
      <TextField
        label={tr('compliance:ewb.address')}
        value={place.address1}
        onChangeText={(v) => onChange({ ...place, address1: v })}
        error={errors[`${prefix}.address1`]}
      />
      <PickerField
        label={tr('compliance:ewb.state')}
        value={place.stateCode ? stateName(place.stateCode) : undefined}
        placeholder={tr('compliance:ewb.chooseState')}
        onPress={onPickState}
        icon="map-marker-outline"
        error={errors[`${prefix}.stateCode`]}
      />
      <CityField
        label={tr('compliance:ewb.place')}
        value={place.place}
        onChange={(v) => onChange({ ...place, place: v })}
        stateCode={place.stateCode}
        error={errors[`${prefix}.place`]}
      />
      <TextField
        label={tr('compliance:ewb.pinCode')}
        value={place.pincode}
        onChangeText={(v) => onChange({ ...place, pincode: v })}
        keyboardType="number-pad"
        maxLength={6}
        error={errors[`${prefix}.pincode`]}
      />
    </>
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
