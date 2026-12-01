import React from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { Stack, useLocalSearchParams } from 'expo-router';
import { Icon, type IconName } from '@esmart/ui/components/Icon';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Text } from '@esmart/ui/components/Text';
import { Card } from '@esmart/ui/components/Card';
import { Button } from '@esmart/ui/components/Button';
import { EmptyState } from '@esmart/ui/components/EmptyState';
import { FieldRow, FormSection, SplitPane } from '@esmart/ui/components/Layout';
import { usePageAction } from '@esmart/ui/components/PageHeader';
import { PickerField, Segmented, TextField } from '@esmart/ui/components/Field';
import { DateField } from '@esmart/ui/components/pickers/DateField';
import { CityField } from '@esmart/ui/components/pickers/CityField';
import type { BusinessDocument, EwayPlace } from '@esmart/core/types';
import { EWAY_SUB_SUPPLY_TYPES, normalizeVehicleNumber } from '@esmart/core/domain/ewayBill';
import { mainHsnCodeOf } from '@esmart/core/domain/eInvoice';
import { stateName } from '@esmart/core/data/masters';
import { EWB_EXPORT_PINCODE, EWB_OTHER_COUNTRY_CODE } from '@esmart/core/domain/stateCodes';
import { formatDate } from '@esmart/core/lib/date';
import { formatMoney } from '@esmart/core/lib/format';
import { useDocument, useParties } from '@esmart/app/store/selectors';
import { useDocumentRecord } from '@esmart/app/remote/queries';
import { LoadingView } from '@esmart/app/components/LoadingView';
import { EwayBillFormSheets, distanceHint, useEwayBillForm, type EwayBillFormState } from '@esmart/app/features/compliance/EwayBillForm';

function Label({ children }: { children: string }) {
  return (
    <Text variant="micro" tone="muted" weight="700" style={{ textTransform: 'uppercase', letterSpacing: 0.8 }}>
      {children}
    </Text>
  );
}

/** One end of the journey: its heading, then the fields in pairs. */
function PlaceColumn({
  title,
  hint,
  icon,
  place,
  onChange,
  errors,
  prefix,
  onPickState,
  exported,
}: {
  title: string;
  /** A line under the heading. */
  hint?: string;
  icon: IconName;
  place: EwayPlace;
  onChange: (p: EwayPlace) => void;
  errors: Record<string, string>;
  prefix: 'from' | 'to';
  onPickState: () => void;
  /** An export's "to": the buyer abroad (fixed Other Country, 999999), then the port of export. */
  exported?: boolean;
}) {
  const t = useTheme();
  const { t: tr } = useTranslation(['compliance']);
  return (
    <View style={{ flex: 1, minWidth: 0, gap: t.spacing.md }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm }}>
        <View style={{ width: 28, height: 28, borderRadius: 14, backgroundColor: t.c.chip, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name={icon} size={16} color={t.c.primary} />
        </View>
        <Text weight="700">{title}</Text>
      </View>
      {hint ? (
        <Text variant="caption" tone="muted" style={{ marginTop: -t.spacing.sm }}>
          {hint}
        </Text>
      ) : null}
      {exported ? (
        <>
          {/* Billed to the buyer abroad: name, then URP, Other Country (99) and 999999, fixed. */}
          <TextField
            label={tr('compliance:ewb.legalName')}
            value={place.legalName}
            onChangeText={(v) => onChange({ ...place, legalName: v })}
            error={errors[`${prefix}.legalName`]}
          />
          <FieldRow>
            <TextField label="GSTIN" value="URP" editable={false} />
            <TextField label={tr('compliance:ewb.pinCode')} value={EWB_EXPORT_PINCODE} editable={false} />
          </FieldRow>
          <TextField label={tr('compliance:ewb.state')} value={tr('compliance:ewb.otherCountry', { code: EWB_OTHER_COUNTRY_CODE })} editable={false} />
          {/* Shipped to the port of export: what the portal takes as the ship-to. */}
          <Text weight="700" style={{ marginTop: t.spacing.sm }}>
            {tr('compliance:ewb.portOfExport')}
          </Text>
          <Text variant="caption" tone="muted" style={{ marginTop: -t.spacing.sm }}>
            {tr('compliance:ewb.toPortHint')}
          </Text>
          <TextField
            label={tr('compliance:ewb.address')}
            value={place.address1}
            onChangeText={(v) => onChange({ ...place, address1: v })}
            error={errors[`${prefix}.address1`]}
          />
          <FieldRow>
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
          </FieldRow>
          <TextField
            label={tr('compliance:ewb.pinCode')}
            value={place.pincode}
            onChangeText={(v) => onChange({ ...place, pincode: v })}
            keyboardType="number-pad"
            maxLength={6}
            error={errors[`${prefix}.pincode`]}
          />
        </>
      ) : (
        <>
      <TextField
        label={tr('compliance:ewb.legalName')}
        value={place.legalName}
        onChangeText={(v) => onChange({ ...place, legalName: v })}
        error={errors[`${prefix}.legalName`]}
      />
      <FieldRow>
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
        <TextField
          label={tr('compliance:ewb.pinCode')}
          value={place.pincode}
          onChangeText={(v) => onChange({ ...place, pincode: v })}
          keyboardType="number-pad"
          maxLength={6}
          error={errors[`${prefix}.pincode`]}
        />
      </FieldRow>
      <TextField
        label={tr('compliance:ewb.address')}
        value={place.address1}
        onChangeText={(v) => onChange({ ...place, address1: v })}
        error={errors[`${prefix}.address1`]}
      />
      <FieldRow>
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
      </FieldRow>
        </>
      )}
    </View>
  );
}

/** Label-value rows divided by hairlines, as on the e-way bill's own desktop page. */
function SummaryRows({ rows }: { rows: { label: string; value: string }[] }) {
  const t = useTheme();
  return (
    <View>
      {rows.map((r, i) => (
        <View
          key={r.label}
          style={{
            flexDirection: 'row',
            justifyContent: 'space-between',
            gap: t.spacing.md,
            paddingVertical: t.spacing.sm,
            borderTopWidth: i ? 1 : 0,
            borderTopColor: t.c.line,
          }}
        >
          <Text variant="small" tone="muted">
            {r.label}
          </Text>
          <Text variant="small" weight="600" numberOfLines={1} style={{ flexShrink: 1, textAlign: 'right' }}>
            {r.value}
          </Text>
        </View>
      ))}
    </View>
  );
}

/** How long the bill will last, large, with the rule behind it. */
function ValidityCard({ form }: { form: EwayBillFormState }) {
  const t = useTheme();
  const { t: tr } = useTranslation(['compliance']);
  const { preview, vehicleType } = form;
  return (
    <Card style={{ gap: t.spacing.md }}>
      <Label>{tr('compliance:ewb.validUntil')}</Label>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.md }}>
        <View style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: t.c.chip, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name="clock-outline" size={22} color={t.c.primary} />
        </View>
        <View style={{ flex: 1, gap: 2 }}>
          <Text variant="title" weight="700">
            {formatDate(preview.validUpto.slice(0, 10))}
          </Text>
          <Text variant="small" tone="muted">
            {tr('compliance:ewb.validityDaysToMidnight', { count: preview.days })}
          </Text>
        </View>
      </View>
      <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
        {vehicleType === 'overDimensional' ? tr('compliance:ewb.ruleOdc') : tr('compliance:ewb.ruleRegular')}{' '}
        {tr('compliance:ewb.ruleUpdates')}
      </Text>
    </Card>
  );
}

/**
 * Raising an e-way bill, laid out for a wide window: the route's two ends side
 * by side and the transport details in pairs, beside a summary of the
 * consignment and the validity it will get; the button to raise it is in the
 * page header. Same state
 * and submit as the phone form (`useEwayBillForm`), whose pickers it reuses.
 */
export function NewEwayBillDesktop() {
  const { t: tr } = useTranslation(['compliance', 'nav']);
  const { documentId } = useLocalSearchParams<{ documentId?: string }>();
  const document = useDocument(documentId);
  // The form fills from the document's party, so it waits for the fresh copy (which brings the party):
  // filled from a half-loaded one it would raise the bill to a blank consignee.
  const remote = useDocumentRecord(documentId);
  if (remote.isLoading) return <LoadingView variant="form" title={tr('nav:title.newEWayBill')} />;

  return (
    <View style={{ flex: 1 }}>
      <Stack.Screen options={{ title: tr('nav:title.newEWayBill') }} />
      {document ? (
        <EwayBillFormDesktop doc={document} />
      ) : (
        <EmptyState illustration="not-found" title={tr('compliance:notFound.docTitle')} message={tr('compliance:notFound.docBody')} />
      )}
    </View>
  );
}

function EwayBillFormDesktop({ doc }: { doc: BusinessDocument }) {
  const t = useTheme();
  const { t: tr } = useTranslation(['compliance']);
  const form = useEwayBillForm(doc);
  const party = useParties().find((p) => p.id === doc.partyId);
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

  // The button to raise it sits at the top right, beside the page title. It
  // commits to the portal, so the header's "N" shortcut doesn't run it.
  const inHeader = usePageAction({ label: tr('compliance:ewb.generate'), icon: 'truck-fast-outline', onPress: () => void submit(), loading: busy, shortcut: false, keyHint: 'S' });

  const distanceField = (
    <TextField
      label={tr('compliance:ewb.approxDistance')}
      required
      value={distanceKm}
      onChangeText={setDistanceKm}
      keyboardType="number-pad"
      suffix={tr('compliance:ewb.km')}
      error={errors.distanceKm}
      // Worked out from the two PIN codes, as on the phone.
      hint={distanceHint(tr, pinDistance, distanceKm)}
    />
  );

  const main = (
    <View style={{ gap: t.spacing.lg }}>
      <FormSection title={tr('compliance:ewb.route')}>
        <View style={{ flexDirection: 'row', gap: t.spacing.xl }}>
          <PlaceColumn
            title={tr('compliance:ewb.from')}
            icon="warehouse"
            place={from}
            onChange={setFrom}
            errors={errors}
            prefix="from"
            onPickState={() => setStateSheet('from')}
          />
          <View style={{ width: 1, backgroundColor: t.c.line }} />
          <PlaceColumn
            title={subSupplyType === 'export' ? tr('compliance:ewb.toBuyer') : tr('compliance:ewb.to')}
            exported={subSupplyType === 'export'}
            icon="map-marker-radius-outline"
            place={to}
            onChange={setTo}
            errors={errors}
            prefix="to"
            onPickState={() => setStateSheet('to')}
          />
        </View>
      </FormSection>

      <FormSection title={tr('compliance:ewb.transportPartB')}>
        <FieldRow>
          <TextField
            label={tr('compliance:ewb.transporterId')}
            value={transporterId}
            onChangeText={setTransporterId}
            autoCapitalize="characters"
            error={errors.transporterId}
            placeholder={tr('compliance:ewb.transporterIdHint')}
          />
          <TextField label={tr('compliance:ewb.transporterName')} value={transporterName} onChangeText={setTransporterName} />
        </FieldRow>
        {/* As Find HSN / SAC code does: the saved transporters, searched, or a new one added; the ID and name above stay editable. */}
        <Button title={tr('compliance:ewb.findTransporter')} variant="ghost" size="sm" icon="magnify" onPress={() => setTransporterOpen(true)} style={{ alignSelf: 'flex-start', marginTop: -t.spacing.sm }} />
        <FieldRow>
          <View style={{ gap: t.spacing.sm }}>
            <Text variant="caption" tone="muted" weight="600">
              {tr('compliance:ewb.mode')}
            </Text>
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
          <View style={{ gap: t.spacing.sm }}>
            <Text variant="caption" tone="muted" weight="600">
              {tr('compliance:ewb.cargo')}
            </Text>
            <Segmented
              options={[
                { value: 'regular', label: tr('compliance:cargo.regular') },
                { value: 'overDimensional', label: tr('compliance:cargo.overDimensional') },
              ]}
              value={vehicleType}
              onChange={setVehicleType}
            />
          </View>
        </FieldRow>
        {byRoad ? (
          <FieldRow>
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
            {distanceField}
          </FieldRow>
        ) : (
          // The document number, its date and the distance share one row of thirds.
          <FieldRow>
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
            {distanceField}
          </FieldRow>
        )}
      </FormSection>
    </View>
  );

  const side = (
    <>
      <Card style={{ gap: t.spacing.md }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.md }}>
          <View style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: t.c.chip, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="truck-fast-outline" size={22} color={t.c.primary} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Label>{tr('compliance:ewb.consignment')}</Label>
            <Text variant="title" weight="700" numberOfLines={1}>
              {doc.number}
            </Text>
          </View>
        </View>
        <SummaryRows
          rows={[
            ...(party ? [{ label: tr('compliance:ewb.to'), value: party.name }] : []),
            { label: tr('compliance:ewb.dated'), value: formatDate(doc.date) },
            { label: tr('compliance:ewb.value'), value: formatMoney(doc.totals.grandTotal) },
            { label: tr('compliance:ewb.lines'), value: String(doc.lines.length) },
            { label: tr('compliance:ewb.mainHsn'), value: mainHsnCodeOf(doc) ?? '—' },
          ]}
        />
        <PickerField
          label={tr('compliance:ewb.subSupplyType')}
          value={EWAY_SUB_SUPPLY_TYPES[subSupplyType].label}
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
      </Card>

      <ValidityCard form={form} />

      {inHeader ? null : <Button shortcut="S" title={tr('compliance:ewb.generate')} icon="truck-fast-outline" loading={busy} disabled={form.invalid} onPress={submit} fullWidth />}
    </>
  );

  return (
    <>
      <ScrollView contentContainerStyle={{ padding: t.spacing.lg, paddingBottom: t.spacing.xxxl }} keyboardShouldPersistTaps="handled">
        {/* The form and its summary span the page, like the other two-column forms. */}
        <SplitPane main={main} side={side} sideWidth={360} />
      </ScrollView>
      <EwayBillFormSheets form={form} />
    </>
  );
}
