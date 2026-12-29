import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { Stack } from 'expo-router';
import type { Schema } from '@esmart/api-contract';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { useIsDesktop } from '@esmart/ui/theme/breakpoints';
import { Text } from '@esmart/ui/components/Text';
import { Card } from '@esmart/ui/components/Card';
import { Screen } from '@esmart/ui/components/Screen';
import { Badge } from '@esmart/ui/components/Badge';
import { ListRow } from '@esmart/ui/components/ListRow';
import { Cell, DataTable } from '@esmart/ui/components/DataTable';
import { EmptyState } from '@esmart/ui/components/EmptyState';
import { PrimaryActionBar } from '@esmart/ui/components/ActionBar';
import { Sheet } from '@esmart/ui/components/Sheet';
import { ConfirmDialog } from '@esmart/ui/components/ConfirmDialog';
import { PhoneField, PickerField, Segmented, SwitchField, TextField, usePhoneInput } from '@esmart/ui/components/Field';
import { SelectSheet } from '@esmart/ui/components/pickers/SelectSheet';
import { CityField } from '@esmart/ui/components/pickers/CityField';
import { DateField } from '@esmart/ui/components/pickers/DateField';
import { useToast } from '@esmart/ui/components/Toast';
import type { Warehouse } from '@esmart/core/types';
import {
  STORAGE_TYPES,
  WAREHOUSE_CODE,
  WAREHOUSE_TYPES,
  canShare,
  cleanWarehouseCode,
  needsAddress,
  needsParty,
  storageAllowed,
  storageFor,
  typeAllowed,
  type StorageType,
  type WarehouseType,
} from '@esmart/core/domain/warehouses';
import { INDIAN_STATES, stateName } from '@esmart/core/data/masters';
import { citiesForState } from '@esmart/core/data/cities';
import { today } from '@esmart/core/lib/date';
import { api } from '../../../remote/api';
import { applyChanges } from '../../../remote/apply';
import { describeError } from '../../../remote/errors';
import { useActiveCompany, useBranches, useCurrentUser, useParties, useWarehouses } from '../../../store/selectors';
import { SheetActions } from '../../../features/company/SheetActions';
import { useSaveShortcut } from '../../../components/useSaveShortcut';

type Link = { branchId: string; receiving: boolean; delivery: boolean };
type Form = {
  branchId: string;
  code: string;
  name: string;
  type: WarehouseType;
  storage: StorageType;
  validTill: string;
  partyId: string;
  line1: string;
  city: string;
  stateCode: string;
  postalCode: string;
  active: boolean;
  /** Every branch using it, the owner included. */
  links: Link[];
};

const versionHeader = (version?: number) => ({ 'If-Match': `"v${version ?? 1}"` });

/**
 * Warehouses (Smart Pro and Smart Business): where each branch receives and delivers stock. A warehouse
 * has one owner branch and may be shared with branches of the same GSTIN; each branch ticks its own
 * defaults. Its type decides the documents it can be picked on, its storage whether it is a real place.
 */
export default function WarehouseSettings() {
  const t = useTheme();
  const desktop = useIsDesktop();
  const { t: tr } = useTranslation(['nav', 'settings', 'common', 'errors']);
  const toast = useToast();
  const company = useActiveCompany();
  const branches = useBranches();
  const warehouses = useWarehouses();
  const parties = useParties();
  const role = useCurrentUser()?.role;
  const canEdit = role === 'owner' || role === 'admin';

  const [editing, setEditing] = useState<Warehouse | 'new' | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const phone = usePhoneInput();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [picker, setPicker] = useState<'branch' | 'type' | 'party' | 'state' | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Warehouse | null>(null);
  // WH-10: leaving EXTERNAL clears its party, once the user agrees.
  const [pendingType, setPendingType] = useState<WarehouseType | null>(null);

  const current = editing && editing !== 'new' ? editing : null;
  const used = !!current?.used;
  const branchName = (id: string) => branches.find((b) => b.id === id)?.name ?? '—';
  const gstinOf = (id: string) => branches.find((b) => b.id === id)?.gstin || company?.taxRegistration?.identifier;
  const typeLabel = (type: WarehouseType) => tr(`settings:warehouses.type.${type}`);
  const storageLabel = (storage: StorageType) => tr(`settings:warehouses.storage.${storage}`);
  const patch = (p: Partial<Form>) => setForm((f) => (f ? { ...f, ...p } : f));

  const open = (w?: Warehouse) => {
    const owner = w?.branchId ?? branches.find((b) => b.isPrimary)?.id ?? branches[0]?.id ?? '';
    setEditing(w ?? 'new');
    setError(undefined);
    phone.reset(w?.phone);
    setForm({
      branchId: owner,
      code: w?.code ?? '',
      name: w?.name ?? '',
      type: w?.type ?? 'general',
      storage: w?.storage ?? 'main',
      validTill: w?.validTill ?? '',
      partyId: w?.partyId ?? '',
      line1: w?.address?.line1 ?? '',
      city: w?.address?.city ?? '',
      stateCode: w?.address?.stateCode ?? company?.address.stateCode ?? '',
      postalCode: w?.address?.postalCode ?? '',
      active: w?.active ?? true,
      links: w?.branches.length ? w.branches.map((l) => ({ ...l })) : [{ branchId: owner, receiving: false, delivery: false }],
    });
  };
  const close = () => {
    setEditing(null);
    setForm(null);
  };

  /** Reloads the list: a default ticked here unticks another warehouse's. */
  const refresh = async () => {
    if (!company) return;
    const { data } = await api.GET('/companies/{companyId}/warehouses', { params: { path: { companyId: company.id } } });
    const rows = data?.data ?? [];
    const gone = warehouses.filter((w) => !rows.some((r) => r.id === w.id));
    applyChanges([
      ...rows.map((r) => ({ op: 'upsert', entityType: 'warehouse', entityId: r.id!, data: r })),
      ...gone.map((w) => ({ op: 'delete', entityType: 'warehouse', entityId: w.id })),
    ]);
  };

  const run = async (step: () => Promise<{ error?: unknown }>, done: string) => {
    setBusy(true);
    try {
      const { error: failed } = await step();
      if (failed) {
        setError(describeError(failed, tr));
        return false;
      }
      toast.show(done, 'success', { icon: 'warehouse' });
      await refresh();
      return true;
    } catch (err) {
      setError(describeError(err, tr));
      return false;
    } finally {
      setBusy(false);
    }
  };

  // Checked as typed: Warehouse Id., name, and what the type and storage need.
  const code = cleanWarehouseCode(form?.code ?? '');
  const codeError = !form ? undefined : !code ? undefined : !WAREHOUSE_CODE.test(code) ? tr('settings:warehouses.codeInvalid') : warehouses.some((w) => w.code.toUpperCase() === code && w.id !== current?.id) ? tr('settings:warehouses.codeTaken') : undefined;
  const realPlace = form ? needsAddress(form.storage) : false;
  const missing =
    !form ||
    !code ||
    !form.name.trim() ||
    (form.storage === 'temporary' && !form.validTill) ||
    (needsParty(form.type) && !form.partyId) ||
    (realPlace && (!form.line1.trim() || !form.city.trim() || !/^\d{6}$/.test(form.postalCode) || !form.stateCode));

  const save = async () => {
    if (!form || !company || missing || codeError || busy || !canEdit) return;
    const body = {
      branchId: form.branchId,
      code,
      name: form.name.trim(),
      type: form.type,
      storage: form.storage,
      validTill: form.storage === 'temporary' ? form.validTill : null,
      partyId: needsParty(form.type) ? form.partyId : null,
      phone: phone.value || undefined,
      address: realPlace
        ? { line1: form.line1.trim(), city: form.city.trim(), state: stateName(form.stateCode), stateCode: form.stateCode, postalCode: form.postalCode, country: company.address.country }
        : undefined,
      active: form.active,
      branches: form.links,
    } as Schema<'Warehouse'>;
    const path = { companyId: company.id };
    const ok = await run(
      () =>
        current
          ? api.PUT('/companies/{companyId}/warehouses/{id}', { params: { path: { ...path, id: current.id } }, headers: versionHeader(current.version), body })
          : api.POST('/companies/{companyId}/warehouses', { params: { path }, body }),
      current ? tr('settings:warehouses.updated') : tr('settings:warehouses.added'),
    );
    if (ok) close();
  };
  useSaveShortcut(save, !!form && !picker && !missing && !codeError);

  /** WH-02: a type's storage follows it; TRANSIT is LOGICAL and locked. */
  const setType = (type: WarehouseType) => {
    if (!form) return;
    const { storage } = storageFor(type, form.storage);
    // A default tick stays only for what the new type does (WH-01).
    const links = form.links.map((l) => ({ ...l, receiving: l.receiving && typeAllowed(type, 'receipt'), delivery: l.delivery && typeAllowed(type, 'delivery') }));
    patch({ type, storage, links, partyId: needsParty(type) ? form.partyId : '' });
  };
  const pickType = (type: WarehouseType) => {
    if (form && form.type === 'external' && type !== 'external' && form.partyId) setPendingType(type);
    else setType(type);
  };

  /** WH-10: the party's phone and address fill in; they can be changed, the godown may be elsewhere. */
  const pickParty = (id: string) => {
    const p = parties.find((x) => x.id === id);
    const a = p?.shippingAddress ?? p?.billingAddress;
    patch({ partyId: id, ...(a ? { line1: a.line1, city: a.city, stateCode: a.stateCode ?? form?.stateCode ?? '', postalCode: a.postalCode } : {}) });
    if (p?.phone) phone.reset(p.phone);
  };

  const linkOf = (branchId: string) => form?.links.find((l) => l.branchId === branchId);
  const setLink = (branchId: string, next: Link | null) =>
    setForm((f) => (f ? { ...f, links: next ? (f.links.some((l) => l.branchId === branchId) ? f.links.map((l) => (l.branchId === branchId ? next : l)) : [...f.links, next]) : f.links.filter((l) => l.branchId !== branchId) } : f));

  const defaultsLabel = (w: Warehouse) => {
    const own = w.branches.find((l) => l.branchId === w.branchId);
    return [own?.receiving ? tr('settings:warehouses.defaultIn') : null, own?.delivery ? tr('settings:warehouses.defaultOut') : null].filter(Boolean).join(' · ');
  };
  const badges = (w: Warehouse) => (
    <View style={{ flexDirection: 'row', gap: 4, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
      {!w.active ? <Badge label={tr('settings:warehouses.inactive')} tone="neutral" size="sm" /> : null}
      {w.branches.length > 1 ? <Badge label={tr('settings:warehouses.sharedCount', { n: w.branches.length - 1 })} tone="info" size="sm" /> : null}
    </View>
  );

  const shareable = form ? branches.filter((b) => b.id !== form.branchId && canShare(gstinOf(form.branchId), gstinOf(b.id))) : [];
  const owner = form ? linkOf(form.branchId) : undefined;

  return (
    <>
      <Stack.Screen options={{ title: tr('nav:title.warehouses') }} />
      <Screen bottomInset={100} contentStyle={{ gap: t.spacing.lg }}>
        <Card>
          <Text variant="small" tone="muted" style={{ lineHeight: 20 }}>
            {tr('settings:warehouses.intro')}
          </Text>
        </Card>

        {warehouses.length === 0 ? (
          <Card padded={false}>
            <EmptyState icon="warehouse" title={tr('settings:warehouses.none')} message={tr('settings:warehouses.noneBody')} compact />
          </Card>
        ) : desktop ? (
          <DataTable
            scroll={false}
            rows={warehouses}
            rowKey={(w) => w.id}
            rowLabel={(w) => w.name}
            onRowPress={(w) => open(w)}
            columns={[
              { key: 'code', header: tr('settings:warehouses.code'), width: 140, sortValue: (w) => w.code, render: (w) => <Cell mono weight="600">{w.code}</Cell> },
              { key: 'name', header: tr('settings:warehouses.name'), flex: 2, sortValue: (w) => w.name, render: (w) => <Cell>{w.name}</Cell> },
              { key: 'branch', header: tr('settings:warehouses.branch'), flex: 1, sortValue: (w) => branchName(w.branchId), render: (w) => <Cell tone="muted">{branchName(w.branchId)}</Cell> },
              { key: 'type', header: tr('settings:warehouses.typeLabel'), width: 130, render: (w) => <Cell>{typeLabel(w.type)}</Cell> },
              { key: 'storage', header: tr('settings:warehouses.storageLabel'), width: 130, secondary: true, render: (w) => <Cell tone="muted">{storageLabel(w.storage)}</Cell> },
              { key: 'defaults', header: tr('settings:warehouses.defaults'), width: 170, secondary: true, render: (w) => <Cell tone="muted">{defaultsLabel(w) || '—'}</Cell> },
              { key: 'status', header: tr('common:table.status'), width: 150, render: (w) => badges(w) },
            ]}
          />
        ) : (
          <Card padded={false}>
            {warehouses.map((w, i) => (
              <ListRow
                key={w.id}
                title={w.name}
                subtitle={[w.code, branchName(w.branchId), typeLabel(w.type)].join(' · ')}
                meta={defaultsLabel(w) || undefined}
                icon="warehouse"
                right={badges(w)}
                divider={i < warehouses.length - 1}
                onPress={() => open(w)}
                chevron
              />
            ))}
          </Card>
        )}
      </Screen>

      {canEdit ? <PrimaryActionBar title={tr('settings:warehouses.add')} icon="plus" onPress={() => open()} /> : null}

      <Sheet
        visible={!!form}
        onClose={close}
        desktopAs="drawer"
        title={current ? tr('settings:warehouses.editTitle') : tr('settings:warehouses.add')}
        footer={
          canEdit ? (
            <SheetActions
              saveLabel={tr('settings:warehouses.save')}
              onSave={save}
              saving={busy}
              saveDisabled={missing || !!codeError}
              deleteLabel={tr('settings:warehouses.delete')}
              onDelete={
                current && !used
                  ? () => {
                      const w = current;
                      close();
                      setConfirmDelete(w);
                    }
                  : undefined
              }
            />
          ) : undefined
        }
      >
        {form ? (
          <View style={{ padding: t.spacing.lg, gap: t.spacing.md }}>
            {used ? (
              <Card variant="flat">
                <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
                  {tr('settings:warehouses.usedHint')}
                </Text>
              </Card>
            ) : null}
            <PickerField label={tr('settings:warehouses.branch')} value={branchName(form.branchId)} onPress={() => setPicker('branch')} icon="office-building-outline" disabled={used || !canEdit} required />
            <View style={{ flexDirection: 'row', gap: t.spacing.md }}>
              <TextField
                label={tr('settings:warehouses.code')}
                value={form.code}
                onChangeText={(v) => patch({ code: v.toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 20) })}
                placeholder="CHN-MAIN"
                autoCapitalize="characters"
                editable={!used && canEdit}
                error={codeError}
                required
                containerStyle={{ flex: 1 }}
              />
              <TextField label={tr('settings:warehouses.name')} value={form.name} onChangeText={(name) => patch({ name: name.slice(0, 100) })} placeholder={tr('settings:warehouses.namePlaceholder')} editable={canEdit} required containerStyle={{ flex: 2 }} />
            </View>
            <PickerField label={tr('settings:warehouses.typeLabel')} value={typeLabel(form.type)} onPress={() => setPicker('type')} icon="shape-outline" disabled={!canEdit} hint={tr(`settings:warehouses.typeHelp.${form.type}`)} required />
            <View style={{ gap: t.spacing.xs }}>
              <Text variant="caption" tone="muted">{tr('settings:warehouses.storageLabel')}</Text>
              <Segmented<StorageType>
                value={form.storage}
                onChange={(storage) => patch({ storage })}
                options={STORAGE_TYPES.filter((s) => storageAllowed(form.type, s)).map((s) => ({ value: s, label: storageLabel(s) }))}
                disabled={!canEdit || form.type === 'transit'}
              />
              <Text variant="caption" tone="muted">{tr(`settings:warehouses.storageHelp.${form.storage}`)}</Text>
            </View>
            {form.storage === 'temporary' ? (
              <DateField label={tr('settings:warehouses.validTill')} value={form.validTill || today()} onChange={(validTill) => patch({ validTill })} hint={tr('settings:warehouses.validTillHint')} required />
            ) : null}
            {needsParty(form.type) ? (
              <PickerField
                label={tr('settings:warehouses.party')}
                value={parties.find((p) => p.id === form.partyId)?.name}
                placeholder={tr('settings:warehouses.pickParty')}
                onPress={() => setPicker('party')}
                icon="account-outline"
                disabled={!canEdit || (used && (current?.stock ?? 0) !== 0 && !!current?.partyId)}
                hint={tr('settings:warehouses.partyHint')}
                required
              />
            ) : null}
            {realPlace ? (
              <>
                <TextField label={tr('settings:warehouses.address')} value={form.line1} onChangeText={(line1) => patch({ line1 })} icon="map-marker-outline" multiline editable={canEdit} required />
                <View style={{ flexDirection: 'row', gap: t.spacing.md }}>
                  <PickerField label={tr('settings:warehouses.state')} value={form.stateCode ? stateName(form.stateCode) : undefined} onPress={() => setPicker('state')} icon="map-outline" disabled={!canEdit} containerStyle={{ flex: 1 }} />
                  <CityField label={tr('settings:warehouses.city')} value={form.city} onChange={(city) => patch({ city })} stateCode={form.stateCode} containerStyle={{ flex: 1 }} disabled={!canEdit} />
                </View>
                <View style={{ flexDirection: 'row', gap: t.spacing.md }}>
                  <TextField
                    label={tr('settings:warehouses.pin')}
                    value={form.postalCode}
                    onChangeText={(v) => patch({ postalCode: v.replace(/[^0-9]/g, '').slice(0, 6) })}
                    placeholder="600001"
                    keyboardType="number-pad"
                    icon="mailbox-outline"
                    editable={canEdit}
                    containerStyle={{ flex: 1 }}
                  />
                  <PhoneField label={tr('settings:warehouses.phone')} {...phone.field} disabled={!canEdit} containerStyle={{ flex: 1 }} />
                </View>
              </>
            ) : (
              <Text variant="caption" tone="muted">{tr('settings:warehouses.logicalAddress', { branch: branchName(form.branchId) })}</Text>
            )}

            <View style={{ gap: t.spacing.sm, marginTop: t.spacing.sm }}>
              <Text variant="small" weight="600">{tr('settings:warehouses.defaultsTitle', { branch: branchName(form.branchId) })}</Text>
              <SwitchField
                label={tr('settings:warehouses.defaultIn')}
                value={!!owner?.receiving}
                onValueChange={(receiving) => setLink(form.branchId, { branchId: form.branchId, receiving, delivery: !!owner?.delivery })}
                disabled={!canEdit || !form.active || !typeAllowed(form.type, 'receipt')}
              />
              <SwitchField
                label={tr('settings:warehouses.defaultOut')}
                value={!!owner?.delivery}
                onValueChange={(delivery) => setLink(form.branchId, { branchId: form.branchId, receiving: !!owner?.receiving, delivery })}
                disabled={!canEdit || !form.active || !typeAllowed(form.type, 'delivery')}
              />
            </View>

            {/* WH-09: other branches of the same GSTIN may use it too, each with its own defaults. */}
            {shareable.length ? (
              <View style={{ gap: t.spacing.sm, marginTop: t.spacing.sm }}>
                <Text variant="small" weight="600">{tr('settings:warehouses.shareTitle')}</Text>
                <Text variant="caption" tone="muted">{tr('settings:warehouses.shareHint')}</Text>
                {shareable.map((b) => {
                  const l = linkOf(b.id);
                  return (
                    <Card key={b.id} variant="flat">
                      <SwitchField label={b.name} value={!!l} onValueChange={(on) => setLink(b.id, on ? { branchId: b.id, receiving: false, delivery: false } : null)} disabled={!canEdit} />
                      {l ? (
                        <View style={{ flexDirection: 'row', gap: t.spacing.md }}>
                          <SwitchField label={tr('settings:warehouses.defaultIn')} value={l.receiving} onValueChange={(receiving) => setLink(b.id, { ...l, receiving })} disabled={!canEdit || !form.active || !typeAllowed(form.type, 'receipt')} style={{ flex: 1 }} />
                          <SwitchField label={tr('settings:warehouses.defaultOut')} value={l.delivery} onValueChange={(delivery) => setLink(b.id, { ...l, delivery })} disabled={!canEdit || !form.active || !typeAllowed(form.type, 'delivery')} style={{ flex: 1 }} />
                        </View>
                      ) : null}
                    </Card>
                  );
                })}
              </View>
            ) : null}

            <SwitchField
              label={tr('settings:warehouses.active')}
              description={tr('settings:warehouses.activeHint')}
              value={form.active}
              onValueChange={(active) => patch({ active, ...(active ? {} : { links: form.links.map((l) => ({ ...l, receiving: false, delivery: false })) }) })}
              disabled={!canEdit}
            />
            {error ? (
              <Text variant="caption" tone="bad">
                {error}
              </Text>
            ) : null}
          </View>
        ) : null}
      </Sheet>

      <SelectSheet
        visible={picker === 'branch'}
        onClose={() => setPicker(null)}
        title={tr('settings:warehouses.branch')}
        options={branches.map((b) => ({ value: b.id, label: b.name, description: b.code }))}
        value={form?.branchId ?? ''}
        onSelect={(id) => {
          // Another owner: only branches of its GSTIN may share it.
          if (form) patch({ branchId: id, links: [{ branchId: id, receiving: false, delivery: false }] });
          setPicker(null);
        }}
        searchable={false}
      />
      <SelectSheet
        visible={picker === 'type'}
        onClose={() => setPicker(null)}
        title={tr('settings:warehouses.typeLabel')}
        options={WAREHOUSE_TYPES.map((type) => ({ value: type, label: typeLabel(type), description: tr(`settings:warehouses.typeHelp.${type}`) }))}
        value={form?.type ?? 'general'}
        onSelect={(type) => {
          pickType(type as WarehouseType);
          setPicker(null);
        }}
        searchable={false}
      />
      <SelectSheet
        visible={picker === 'party'}
        onClose={() => setPicker(null)}
        title={tr('settings:warehouses.party')}
        options={parties.map((p) => ({ value: p.id, label: p.name, description: p.taxId }))}
        value={form?.partyId ?? ''}
        onSelect={(id) => {
          pickParty(id);
          setPicker(null);
        }}
      />
      <SelectSheet
        visible={picker === 'state'}
        onClose={() => setPicker(null)}
        title={tr('settings:warehouses.state')}
        options={INDIAN_STATES.map((s) => ({ value: s.code, label: s.name, trailing: s.code }))}
        value={form?.stateCode ?? ''}
        onSelect={(stateCode) => {
          patch({ stateCode, ...(form?.city && !citiesForState(stateCode).includes(form.city) ? { city: '' } : {}) });
          setPicker(null);
        }}
      />

      <ConfirmDialog
        visible={!!pendingType}
        title={tr('settings:warehouses.clearPartyTitle')}
        message={tr('settings:warehouses.clearPartyMessage')}
        confirmLabel={tr('settings:warehouses.clearPartyConfirm')}
        onCancel={() => setPendingType(null)}
        onConfirm={() => {
          if (pendingType) setType(pendingType);
          setPendingType(null);
        }}
      />
      <ConfirmDialog
        visible={!!confirmDelete}
        title={tr('settings:warehouses.deleteTitle', { name: confirmDelete?.code ?? '' })}
        message={tr('settings:warehouses.deleteMessage')}
        confirmLabel={tr('settings:warehouses.delete')}
        destructive
        onCancel={() => setConfirmDelete(null)}
        onConfirm={() => {
          const w = confirmDelete;
          setConfirmDelete(null);
          if (w && company) void run(() => api.DELETE('/companies/{companyId}/warehouses/{id}', { params: { path: { companyId: company.id, id: w.id } } }), tr('settings:warehouses.removed'));
        }}
      />
    </>
  );
}
