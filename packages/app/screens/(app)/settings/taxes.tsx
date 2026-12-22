import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Stack } from 'expo-router';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Text } from '@esmart/ui/components/Text';
import { Card } from '@esmart/ui/components/Card';
import { Badge } from '@esmart/ui/components/Badge';
import { PrimaryActionBar } from '@esmart/ui/components/ActionBar';
import { ListRow } from '@esmart/ui/components/ListRow';
import { Cell, DataTable } from '@esmart/ui/components/DataTable';
import { Sheet } from '@esmart/ui/components/Sheet';
import { Segmented, SwitchField, TextField } from '@esmart/ui/components/Field';
import { DateField } from '@esmart/ui/components/pickers/DateField';
import { EmptyState } from '@esmart/ui/components/EmptyState';
import { ConfirmDialog } from '@esmart/ui/components/ConfirmDialog';
import { TaxCategory } from '@esmart/core/types';
import { useAppStore } from '../../../store/appStore';
import { useActiveCompany, useTaxCategories } from '../../../store/selectors';
import { useCompanyUsage } from '../../../remote/queries';
import { Skeleton, SkeletonGroup } from '@esmart/ui/components/Skeleton';
import { formatPercent } from '@esmart/core/lib/format';
import { formatDate, today } from '@esmart/core/lib/date';
import { uid } from '@esmart/core/lib/id';
import { SHOW_SCROLLBAR, useIsDesktop } from '@esmart/ui/theme/breakpoints';
import { FieldRow } from '@esmart/ui/components/Layout';
import { useSaveShortcut } from '../../../components/useSaveShortcut';
import { SheetActions } from '../../../features/company/SheetActions';
import { useServerSave } from '../../../components/useServerSave';
import { validTaxRate } from '@esmart/core/lib/validators';
import { useDirty } from '../../../components/useDirty';

export default function TaxSettings() {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const desktop = useIsDesktop();
  const { t: tr } = useTranslation(['nav', 'settings', 'errors', 'common']);
  const { run: serverSave, saving } = useServerSave();

  const company = useActiveCompany();
  const categories = useTaxCategories();
  const usageQuery = useCompanyUsage();
  const usage = usageQuery.data;
  // Until the server answers, a count would read 0 ("not used"): a placeholder instead.
  const usagePending = !usage && !usageQuery.isError;
  const saveTaxCategory = useAppStore((s) => s.saveTaxCategory);
  const removeTaxCategory = useAppStore((s) => s.removeTaxCategory);

  const [editing, setEditing] = useState<TaxCategory | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<TaxCategory | null>(null);
  const [name, setName] = useState('');
  const [rate, setRate] = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState(today());
  const [description, setDescription] = useState('');
  // The last day it can be charged; unset runs on.
  const [effectiveTo, setEffectiveTo] = useState<string | undefined>();
  // Inactive: never charged again; what already has it keeps it.
  const [active, setActive] = useState(true);
  const [statusTab, setStatusTab] = useState<'active' | 'inactive'>('active');
  const shown = categories.filter((c) => (c.status ?? 'active') === statusTab);
  const [rateError, setRateError] = useState<string | undefined>();
  // An empty name says so on the field, not by a Save that does nothing.
  const [nameError, setNameError] = useState<string | undefined>();

  const regime = company?.taxRegistration?.regime ?? 'NONE';

  // An existing rate is saved only once something on it has changed; a new one is checked on Save.
  const changed = useDirty([name, rate, effectiveFrom, description, effectiveTo, active], editing);
  const canSave = !editing?.id || changed;

  const open = (c?: TaxCategory) => {
    setEditing(c ?? ({ id: '', companyId: company.id, name: '', rate: 0, type: regime === 'VAT' ? 'VAT' : 'GST', effectiveFrom: today() } as TaxCategory));
    setName(c?.name ?? '');
    setRate(c ? String(c.rate) : '');
    setEffectiveFrom(c?.effectiveFrom ?? today());
    setDescription(c?.description ?? '');
    setEffectiveTo(c?.effectiveTo);
    setActive(c?.status !== 'inactive');
    setRateError(undefined);
    setNameError(undefined);
  };

  const usageOf = (id: string) => usage?.taxCategoryUse[id] ?? 0;
  // A used tax keeps its dates (moving them would change what it charged on documents already made); only a new
  // rate may start on a later day. Until the count is in, an existing one is taken as used.
  const used = !!editing?.id && (usagePending || usageOf(editing.id) > 0);
  const newRate = !!editing?.id && rate.trim() !== '' && Number(rate) !== editing.rate;
  // Used, at the same rate and with no earlier ones, it may still start earlier: documents already made
  // are dated on or after its start, so none changes (the server allows the same).
  const earlierOnly = used && !newRate && !!editing?.id && !editing.history?.length;
  const fromLocked = used && !newRate && !earlierOnly;
  const datesLockedHint = editing?.id ? tr('settings:taxes.datesLocked', { count: usageOf(editing.id) }) : undefined;

  const save = async () => {
    if (!editing || !canSave) return;
    if (!name.trim()) {
      setNameError(tr('errors:validation.required', { field: tr('settings:taxes.name') }));
      return;
    }
    const error = validTaxRate(rate, editing.type);
    setRateError(error);
    if (error) return;
    const category = {
      ...editing,
      id: editing.id || uid('tax'),
      companyId: company.id,
      name: name.trim(),
      rate: Number(rate),
      effectiveFrom,
      effectiveTo: effectiveTo || undefined,
      status: active ? ('active' as const) : ('inactive' as const),
      description: description.trim() || undefined,
    };
    // The sheet stays open until the server has it, so a refusal can be fixed here.
    const res = await serverSave(
      () => saveTaxCategory(category),
      editing.id ? tr('settings:taxes.updated') : tr('settings:taxes.added'),
      { icon: 'percent-outline' },
    );
    if (res) setEditing(null);
  };

  // Ctrl+S (⌘+S) does what Save does, while the form is open.
  useSaveShortcut(save, !!editing && canSave);

  return (
    <View style={{ flex: 1 }}>
      <Stack.Screen options={{ title: tr('nav:title.taxes') }} />

      {/* The add button sits in the page header on a desktop, so no room is kept for a bottom bar. */}
      <ScrollView contentContainerStyle={{ padding: t.spacing.lg, paddingBottom: desktop ? t.spacing.xxl : 140 + insets.bottom }} showsVerticalScrollIndicator={SHOW_SCROLLBAR}>
        <Card variant="flat" style={{ marginBottom: t.spacing.lg, gap: t.spacing.sm }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm }}>
            <Badge label={regime} tone="info" />
            <Text variant="small" weight="600">
              {company?.taxRegistration?.identifier ?? tr('settings:taxes.notRegistered')}
            </Text>
          </View>
          <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
            {regime === 'GST'
              ? tr('settings:taxes.introGst')
              : tr('settings:taxes.intro')}
          </Text>
        </Card>

        {/* Active or inactive rates, as Parties and Payment accounts show theirs. */}
        <View style={{ marginBottom: t.spacing.md, alignSelf: desktop ? 'flex-start' : 'stretch', width: desktop ? 220 : undefined }}>
          <Segmented
            options={[
              { value: 'active', label: tr('common:accountStatus.active') },
              { value: 'inactive', label: tr('common:accountStatus.inactive') },
            ]}
            value={statusTab}
            onChange={(v) => setStatusTab(v as 'active' | 'inactive')}
          />
        </View>

        {desktop && shown.length ? (
          // A desktop lists the rates as a table: rate, the day it starts, and how often it's been used.
          <DataTable
            scroll={false}
            rows={shown}
            rowKey={(c) => c.id}
            rowLabel={(c) => `${c.name}, ${formatPercent(c.rate)}`}
            onRowPress={open}
            columns={[
              { key: 'name', header: tr('settings:taxes.name'), flex: 1, sortValue: (c) => c.name, render: (c) => <Cell weight="600">{c.name}</Cell> },
              { key: 'description', header: tr('settings:taxes.description'), flex: 2, secondary: true, render: (c) => <Cell tone="muted">{c.description || '—'}</Cell> },
              { key: 'rate', header: tr('common:table.tax'), width: 110, sortValue: (c) => c.rate, render: (c) => <Badge label={formatPercent(c.rate)} tone={c.rate === 0 ? 'neutral' : 'info'} size="sm" /> },
              { key: 'from', header: tr('settings:taxes.effectiveFrom'), width: 150, sortValue: (c) => c.effectiveFrom, render: (c) => <Cell tone="muted">{formatDate(c.effectiveFrom)}</Cell> },
              { key: 'to', header: tr('settings:taxes.validTill'), width: 150, sortValue: (c) => c.effectiveTo ?? '9999', render: (c) => <Cell tone={c.effectiveTo && c.effectiveTo < today() ? 'bad' : 'muted'}>{c.effectiveTo ? formatDate(c.effectiveTo) : '—'}</Cell> },
              {
                key: 'used',
                header: tr('settings:taxes.timesUsed'),
                width: 140,
                align: 'right',
                sortValue: (c) => usageOf(c.id),
                render: (c) =>
                  usagePending ? (
                    <SkeletonGroup>
                      <Skeleton height={12} width={32} radius={4} />
                    </SkeletonGroup>
                  ) : (
                    <Cell mono>{String(usageOf(c.id))}</Cell>
                  ),
              },
            ]}
          />
        ) : (
          <Card padded={false}>
            {shown.length === 0 ? (
              <EmptyState icon="percent-outline" title={tr(statusTab === 'inactive' ? 'settings:taxes.noInactive' : 'settings:taxes.none')} compact />
            ) : (
              shown.map((c, i) => (
                <ListRow
                  key={c.id}
                  title={c.name}
                  subtitle={[c.description, c.effectiveTo ? tr('settings:taxes.validTillOn', { date: formatDate(c.effectiveTo) }) : undefined].filter(Boolean).join(' · ') || undefined}
                  // The use count waits for the server; the date is known already.
                  meta={
                    usagePending
                      ? `${tr('settings:taxes.effectiveFrom')} ${formatDate(c.effectiveFrom)}`
                      : tr('settings:taxes.rowMeta', { date: formatDate(c.effectiveFrom), count: usageOf(c.id) })
                  }
                  icon="percent-outline"
                  divider={i < shown.length - 1}
                  right={
                    <View style={{ alignItems: 'flex-end', gap: 4 }}>
                      <Badge label={formatPercent(c.rate)} tone={c.rate === 0 ? 'neutral' : 'info'} />
                      {usagePending ? (
                        <SkeletonGroup>
                          <Skeleton height={10} width={56} radius={4} />
                        </SkeletonGroup>
                      ) : null}
                    </View>
                  }
                  onPress={() => open(c)}
                  chevron
                />
              ))
            )}
          </Card>
        )}

        {regime === 'GST' ? (
          // Fills the page column like the list above; on a desktop the three rules sit side by side
          // as equal cells rather than a label/value block stretched across the width.
          <Card style={{ marginTop: t.spacing.lg, gap: t.spacing.md }}>
            <Text variant="caption" tone="muted" weight="600" style={{ textTransform: 'uppercase', letterSpacing: 0.6 }}>{tr('settings:taxes.howApplied')}</Text>
            <View style={desktop ? { flexDirection: 'row', gap: t.spacing.lg } : { gap: t.spacing.md }}>
              {[
                { label: tr('settings:taxes.applied.intraState'), value: tr('settings:taxes.applied.intraStateValue') },
                { label: tr('settings:taxes.applied.interState'), value: tr('settings:taxes.applied.interStateValue') },
                { label: tr('settings:taxes.applied.rounding'), value: tr('settings:taxes.applied.roundingValue') },
              ].map((r) =>
                desktop ? (
                  <View key={r.label} style={{ flex: 1, minWidth: 0, gap: 4 }}>
                    <Text variant="small" tone="muted">
                      {r.label}
                    </Text>
                    <Text variant="small" weight="600">
                      {r.value}
                    </Text>
                  </View>
                ) : (
                  <View key={r.label} style={{ flexDirection: 'row', justifyContent: 'space-between', gap: t.spacing.md }}>
                    <Text variant="small" tone="muted" style={{ flexShrink: 0 }}>
                      {r.label}
                    </Text>
                    {/* A long value wraps in its own column, right-aligned, instead of under the label. */}
                    <Text variant="small" weight="600" style={{ flex: 1, textAlign: 'right' }}>
                      {r.value}
                    </Text>
                  </View>
                ),
              )}
            </View>
          </Card>
        ) : null}
      </ScrollView>

      <PrimaryActionBar title={tr('settings:taxes.add')} icon="plus" onPress={() => open()} />

      <Sheet
        visible={!!editing}
        onClose={() => setEditing(null)}
        title={editing?.id ? tr('settings:taxes.editTitle') : tr('settings:taxes.add')}
        footer={
          <SheetActions
            saveLabel={tr('settings:taxes.save')}
            onSave={save}
            saving={saving}
            saveDisabled={!canSave}
            deleteLabel={tr('settings:taxes.delete')}
            onDelete={
              editing?.id
                ? () => {
                  const c = editing;
                  setEditing(null);
                  setConfirmDelete(c);
                }
                : undefined
            }
          />
        }
      >
        <View style={{ padding: t.spacing.lg, gap: t.spacing.lg }}>
          <TextField label={tr('settings:taxes.name')} value={name} onChangeText={(v) => {
            setName(v);
            setNameError(undefined);
          }}
          error={nameError} placeholder={tr('settings:taxes.namePlaceholder')} required />
          <FieldRow>
          <TextField
            label={tr('settings:taxes.rate')}
            value={rate}
            onChangeText={(v) => {
              setRate(v.replace(/[^0-9.]/g, ''));
              setRateError(undefined);
            }}
            error={rateError}
            keyboardType="decimal-pad"
            placeholder="18"
            icon="percent-outline"
            required
          />
          {fromLocked ? (
            <TextField label={tr('settings:taxes.effectiveFrom')} value={formatDate(effectiveFrom)} editable={false} hint={datesLockedHint} />
          ) : (
            <DateField
              label={tr('settings:taxes.effectiveFrom')}
              value={effectiveFrom}
              onChange={setEffectiveFrom}
              // A used tax's new rate starts after its current one; at its own rate it may only start earlier.
              minimumDate={used && editing && !earlierOnly ? new Date(`${editing.effectiveFrom}T00:00:00`) : undefined}
              maximumDate={earlierOnly && editing ? new Date(`${editing.effectiveFrom}T00:00:00`) : undefined}
              hint={earlierOnly ? tr('settings:taxes.earlierOnly') : used ? tr('settings:taxes.newRateFrom') : tr('settings:taxes.effectiveHint')}
            />
          )}
          </FieldRow>
          {/* Inactive takes effect at once, so it has no end date to set; an active rate may end on a day. */}
          <SwitchField label={tr('settings:taxes.active')} description={tr('settings:taxes.activeHint')} value={active} onValueChange={setActive} />
          {active ? (
            <>
              <SwitchField
                label={tr('settings:taxes.hasEnd')}
                description={used ? datesLockedHint : tr('settings:taxes.hasEndHint')}
                value={!!effectiveTo}
                onValueChange={(on) => setEffectiveTo(on ? (effectiveFrom > today() ? effectiveFrom : today()) : undefined)}
                disabled={used}
              />
              {effectiveTo ? (
                used ? (
                  <TextField label={tr('settings:taxes.validTill')} value={formatDate(effectiveTo)} editable={false} hint={datesLockedHint} />
                ) : (
                  <DateField label={tr('settings:taxes.validTill')} value={effectiveTo} onChange={setEffectiveTo} minimumDate={new Date(`${effectiveFrom}T00:00:00`)} hint={tr('settings:taxes.validTillHint')} />
                )
              ) : null}
            </>
          ) : null}
          <TextField label={tr('settings:taxes.description')} value={description} onChangeText={setDescription} placeholder={tr('settings:taxes.descriptionPlaceholder')} multiline />
        </View>
      </Sheet>

      <ConfirmDialog
        visible={!!confirmDelete}
        title={tr('settings:taxes.deleteTitle', { name: confirmDelete?.name })}
        message={tr('settings:taxes.deleteMessage')}
        confirmLabel={tr('settings:taxes.delete')}
        destructive
        onCancel={() => setConfirmDelete(null)}
        onConfirm={() => {
          const c = confirmDelete;
          setConfirmDelete(null);
          if (c) void serverSave(() => removeTaxCategory(c.id), tr('settings:taxes.deleted'), { icon: 'percent-outline' });
        }}
      />
    </View>
  );
}
