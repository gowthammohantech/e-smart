import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import type { Schema } from '@esmart/api-contract';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { useIsDesktop } from '@esmart/ui/theme/breakpoints';
import { Text } from '@esmart/ui/components/Text';
import { Card } from '@esmart/ui/components/Card';
import { Badge } from '@esmart/ui/components/Badge';
import { Button } from '@esmart/ui/components/Button';
import { ListRow } from '@esmart/ui/components/ListRow';
import { Cell, DataTable } from '@esmart/ui/components/DataTable';
import { EmptyState } from '@esmart/ui/components/EmptyState';
import { Sheet } from '@esmart/ui/components/Sheet';
import { PickerField, Segmented, SwitchField, TextField } from '@esmart/ui/components/Field';
import { SelectSheet } from '@esmart/ui/components/pickers/SelectSheet';
import { useToast } from '@esmart/ui/components/Toast';
import {
  BRANCH_NUMBERING_KINDS,
  MAX_NUMBER_LENGTH,
  buildNumber,
  checkPattern,
  cleanPart,
  followingYear,
  nextSequence,
  numberingYear,
  patternYear,
  yearLabel,
} from '@esmart/core/domain/branchNumbering';
import { PURCHASE_KINDS } from '@esmart/core/domain/documentStates';
import { seriesLabel } from '@esmart/core/labels';
import { today } from '@esmart/core/lib/date';
import { api } from '../../remote/api';
import { describeError } from '../../remote/errors';
import { useAppStore } from '../../store/appStore';
import { useActiveCompany, useBranches, useHasModule } from '../../store/selectors';
import { LoadFailed } from '../company/LoadFailed';

type Row = Schema<'NumberingRow'>;
type VoucherType = Schema<'VoucherType'>;
type Kind = Row['kind'];
type Count = 'off' | 'shared' | 'separate';

type Form = {
  kind: Kind;
  voucherTypeId: string;
  prefix: string;
  digits: string;
  suffix: string;
  lastNoUsed: string;
  isDefault: boolean;
  active: boolean;
  multi: boolean;
  sharing: Record<string, { count: Count; prefix: string }>;
};

const PURCHASE_SIDE = new Set<string>([...PURCHASE_KINDS, 'selfInvoice']);
const versionHeader = (version?: number) => ({ 'If-Match': `"v${version ?? 1}"` });
const sample = (r: Pick<Row, 'prefix' | 'digits' | 'suffix' | 'lastNoUsed' | 'lastIssued'>) =>
  buildNumber({ prefix: r.prefix, digits: r.digits, suffix: r.suffix ?? '' }, nextSequence({ lastNoUsed: r.lastNoUsed ?? 0, lastIssued: r.lastIssued ?? null }));

/**
 * Branch-wise document numbering (Pro and Business): each branch's rows for a financial year, one per
 * transaction and voucher type, Prefix + No. of Digits + Suffix; shared with other branches of the
 * same GSTIN or copied to them; Copy to New Year; the voucher types. Owners and admins edit, others read.
 */
export function BranchNumberingPanel({ canEdit }: { canEdit: boolean }) {
  const t = useTheme();
  const { t: tr } = useTranslation(['settings', 'domain', 'common']);
  const toast = useToast();
  const desktop = useIsDesktop();
  const company = useActiveCompany();
  const branches = useBranches();
  const activeBranchId = useAppStore((s) => s.activeBranchId);
  const hasPurchases = useHasModule('purchases');
  const path = { companyId: company.id };

  const thisYear = numberingYear(today(), company.fiscalYearStartMonth ?? 4);
  const lastYear = `${Number(thisYear.slice(0, 4)) - 1}${thisYear.slice(4)}`;
  const years = [lastYear, thisYear, followingYear(thisYear)];
  const [year, setYear] = useState(thisYear);
  const [branchId, setBranchId] = useState(activeBranchId || branches[0]?.id || '');
  const [rows, setRows] = useState<Row[] | null>(null);
  const [types, setTypes] = useState<VoucherType[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [picker, setPicker] = useState<null | 'branch' | 'year' | 'kind' | 'voucherType' | 'newTypeKind'>(null);

  const kinds = BRANCH_NUMBERING_KINDS.filter((k) => hasPurchases || !PURCHASE_SIDE.has(k)) as Kind[];
  const branchName = (id: string) => branches.find((b) => b.id === id)?.name ?? '—';
  const gstinOf = (id: string) => cleanPart(branches.find((b) => b.id === id)?.gstin || company.taxRegistration?.identifier) || null;
  const typeName = (id: string) => types.find((v) => v.id === id)?.name ?? '—';

  const load = useCallback(() => {
    Promise.all([
      api.GET('/companies/{companyId}/numbering-rows', { params: { path, query: { year } } }),
      api.GET('/companies/{companyId}/voucher-types', { params: { path } }),
    ]).then(
      ([r, v]) => {
        if (r.error || v.error) return setLoadFailed(true);
        setLoadFailed(false);
        setRows(r.data?.data ?? []);
        setTypes(v.data?.data ?? []);
      },
      () => setLoadFailed(true),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [company.id, year]);
  useEffect(load, [load]);

  const run = async (step: () => Promise<{ error?: unknown; data?: unknown }>, done?: (data: unknown) => void) => {
    setBusy(true);
    try {
      const { error, data } = await step();
      if (error) {
        toast.show(describeError(error, tr), 'error');
        return false;
      }
      done?.(data);
      return true;
    } catch (err) {
      toast.show(describeError(err, tr), 'error');
      return false;
    } finally {
      setBusy(false);
    }
  };

  // The branch's own rows, then those another branch shares with it (read only here).
  const own = useMemo(() => (rows ?? []).filter((r) => r.branchId === branchId), [rows, branchId]);
  const sharedIn = useMemo(() => (rows ?? []).filter((r) => r.branchId !== branchId && r.sharedWith?.some((s) => s.branchId === branchId && s.count === 'shared')), [rows, branchId]);
  const listed = [...own, ...sharedIn];

  /* ---- the row editor ---------------------------------------------------- */
  const [editing, setEditing] = useState<Row | 'new' | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const patch = (p: Partial<Form>) => setForm((f) => (f ? { ...f, ...p } : f));
  const editingRow = editing && editing !== 'new' ? editing : null;
  const used = !!editingRow && editingRow.lastIssued !== null && editingRow.lastIssued !== undefined;
  const readOnly = !canEdit || (!!editingRow && editingRow.branchId !== branchId);

  const openNew = () => {
    const kind = kinds.includes('invoice') ? 'invoice' : kinds[0];
    setEditing('new');
    setForm({
      kind,
      voucherTypeId: types.find((v) => v.kind === kind && v.active !== false)?.id ?? '',
      prefix: '',
      digits: '4',
      suffix: `/${yearLabel(year)}`,
      lastNoUsed: '0',
      isDefault: !own.some((r) => r.kind === kind && r.isDefault),
      active: true,
      multi: false,
      sharing: {},
    });
  };
  const openRow = (r: Row) => {
    setEditing(r);
    const sharing: Form['sharing'] = {};
    for (const s of r.sharedWith ?? []) sharing[s.branchId] = { count: s.count, prefix: s.prefix ?? '' };
    setForm({
      kind: r.kind,
      voucherTypeId: r.voucherTypeId,
      prefix: r.prefix,
      digits: String(r.digits),
      suffix: r.suffix ?? '',
      lastNoUsed: String(r.lastNoUsed ?? 0),
      isDefault: !!r.isDefault,
      active: r.active !== false,
      multi: (r.sharedWith ?? []).length > 0,
      sharing,
    });
  };

  const pattern = form ? { prefix: form.prefix, digits: Number(form.digits) || 0, suffix: form.suffix } : null;
  const issues = pattern && form ? checkPattern(pattern, { lastNoUsed: Number(form.lastNoUsed) || 0 }) : [];
  const issueOf = (field: string) => issues.find((i) => i.field === field)?.message;
  const preview = pattern && !issueOf('digits') ? buildNumber(pattern, (Number(form?.lastNoUsed) || 0) + 1) : '';
  const yearCheck = pattern ? patternYear(pattern, year) : 'match';
  const others = branches.filter((b) => b.id !== branchId);

  const save = async () => {
    if (!form || issues.length || !form.voucherTypeId || readOnly) return;
    const body: Row = {
      branchId,
      yearStart: editingRow?.yearStart ?? year,
      kind: form.kind,
      voucherTypeId: form.voucherTypeId,
      prefix: cleanPart(form.prefix),
      digits: Number(form.digits),
      suffix: cleanPart(form.suffix),
      lastNoUsed: Number(form.lastNoUsed) || 0,
      isDefault: form.isDefault,
      active: form.active,
      sharedWith: form.multi
        ? Object.entries(form.sharing)
            .filter(([, s]) => s.count !== 'off')
            .map(([id, s]) => ({ branchId: id, count: s.count as 'shared' | 'separate', ...(s.count === 'separate' && s.prefix.trim() && { prefix: cleanPart(s.prefix) }) }))
        : [],
    } as Row;
    const ok = await run(() =>
      editingRow
        ? api.PUT('/companies/{companyId}/numbering-rows/{id}', { params: { path: { ...path, id: editingRow.id! } }, headers: versionHeader(editingRow.version), body })
        : api.POST('/companies/{companyId}/numbering-rows', { params: { path }, body }),
    );
    if (ok) {
      toast.show(tr('settings:branchNumbering.saved'), 'success', { icon: 'pound' });
      setEditing(null);
      load();
    }
  };

  const remove = async () => {
    if (!editingRow || used) return;
    const ok = await run(() => api.DELETE('/companies/{companyId}/numbering-rows/{id}', { params: { path: { ...path, id: editingRow.id! } } }));
    if (ok) {
      setEditing(null);
      load();
    }
  };

  /* ---- Copy to New Year ---------------------------------------------------- */
  const [copy, setCopy] = useState<{ rows: Row[]; skipped: number; noYear: string[] } | null>(null);
  const previewCopy = () =>
    run(
      () => api.POST('/companies/{companyId}/numbering-rows/copy-year', { params: { path }, body: { branchId, fromYear: year, dryRun: true } }),
      (data) => {
        const d = data as { data: Row[]; skipped: number; noYear?: string[] };
        setCopy({ rows: d.data, skipped: d.skipped, noYear: d.noYear ?? [] });
      },
    );
  const saveCopy = async () => {
    const ok = await run(() => api.POST('/companies/{companyId}/numbering-rows/copy-year', { params: { path }, body: { branchId, fromYear: year } }));
    if (ok) {
      toast.show(tr('settings:branchNumbering.copied', { year: yearLabel(followingYear(year)) }), 'success', { icon: 'content-copy' });
      setCopy(null);
      setYear(followingYear(year));
    }
  };

  /* ---- voucher types ------------------------------------------------------- */
  const [typesOpen, setTypesOpen] = useState(false);
  const [newType, setNewType] = useState<{ kind: Kind; name: string }>({ kind: 'invoice', name: '' });
  const addType = async () => {
    const name = newType.name.trim();
    if (!name) return;
    const ok = await run(() => api.POST('/companies/{companyId}/voucher-types', { params: { path }, body: { kind: newType.kind, name, active: true } }), (data) => {
      const made = data as VoucherType;
      setTypes((all) => [...all, made]);
      // Picked for the row being edited when it is of the same transaction.
      if (form && form.kind === made.kind && !form.voucherTypeId) patch({ voucherTypeId: made.id! });
    });
    if (ok) setNewType((n) => ({ ...n, name: '' }));
  };
  const toggleType = (v: VoucherType) =>
    run(
      () => api.PUT('/companies/{companyId}/voucher-types/{id}', { params: { path: { ...path, id: v.id! } }, headers: versionHeader(v.version), body: { kind: v.kind, name: v.name, active: v.active === false } }),
      (data) => setTypes((all) => all.map((x) => (x.id === v.id ? (data as VoucherType) : x))),
    );

  if (loadFailed && !rows) return <LoadFailed onRetry={load} />;

  const rowTitle = (r: Row) => `${seriesLabel(tr, r.kind)} · ${typeName(r.voucherTypeId)}`;
  const rowBadges = (r: Row) => (
    <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}>
      {r.isDefault ? <Badge label={tr('settings:branchNumbering.default')} tone="info" size="sm" /> : null}
      {r.active === false ? <Badge label={tr('settings:branchNumbering.inactive')} tone="neutral" size="sm" /> : null}
      {r.branchId !== branchId ? <Badge label={tr('settings:branchNumbering.sharedFrom', { branch: branchName(r.branchId) })} tone="warning" size="sm" /> : null}
    </View>
  );

  return (
    <View style={{ gap: t.spacing.lg }}>
      <View style={{ flexDirection: desktop ? 'row' : 'column', gap: t.spacing.md }}>
        <PickerField label={tr('settings:branchNumbering.branch')} value={branchName(branchId)} onPress={() => setPicker('branch')} icon="source-branch" containerStyle={desktop ? { flex: 1 } : undefined} />
        <PickerField label={tr('settings:branchNumbering.year')} value={`FY ${yearLabel(year)}`} onPress={() => setPicker('year')} icon="calendar-range" containerStyle={desktop ? { flex: 1 } : undefined} />
      </View>

      {canEdit ? (
        <View style={{ flexDirection: 'row', gap: t.spacing.sm, flexWrap: 'wrap' }}>
          <Button title={tr('settings:branchNumbering.addRow')} icon="plus" onPress={openNew} disabled={busy} />
          <Button title={tr('settings:branchNumbering.copyToNewYear')} icon="content-copy" variant="secondary" onPress={previewCopy} disabled={busy || !own.length} />
          <Button title={tr('settings:branchNumbering.voucherTypes')} icon="format-list-bulleted-type" variant="ghost" onPress={() => setTypesOpen(true)} />
        </View>
      ) : null}

      {rows && !listed.length ? (
        <EmptyState icon="numeric" title={tr('settings:branchNumbering.emptyTitle')} message={tr('settings:branchNumbering.emptyMessage', { branch: branchName(branchId), year: yearLabel(year) })} compact />
      ) : desktop ? (
        <DataTable
          columns={[
            { key: 'kind', header: tr('settings:branchNumbering.transaction'), flex: 2, render: (r) => <Cell weight="600">{seriesLabel(tr, r.kind)}</Cell>, sortValue: (r) => seriesLabel(tr, r.kind) },
            { key: 'type', header: tr('settings:branchNumbering.voucherType'), flex: 2, render: (r) => <Cell>{typeName(r.voucherTypeId)}</Cell> },
            { key: 'next', header: tr('settings:branchNumbering.nextNumber'), flex: 2, render: (r) => <Cell mono>{sample(r)}</Cell> },
            { key: 'last', header: tr('settings:branchNumbering.lastGiven'), flex: 1, render: (r) => <Cell tone="muted">{r.lastIssued ?? '—'}</Cell> },
            { key: 'status', header: '', flex: 2, render: (r) => rowBadges(r) },
          ]}
          rows={listed}
          rowKey={(r) => r.id!}
          onRowPress={openRow}
          rowLabel={(r) => `${rowTitle(r)}, ${sample(r)}`}
          scroll={false}
        />
      ) : (
        <Card padded={false}>
          {listed.map((r, i) => (
            <ListRow
              key={r.id}
              title={rowTitle(r)}
              subtitle={sample(r)}
              icon="numeric"
              divider={i < listed.length - 1}
              right={rowBadges(r)}
              onPress={() => openRow(r)}
              chevron
            />
          ))}
        </Card>
      )}

      {/* ---- the row editor ---- */}
      <Sheet
        visible={!!editing && !!form}
        onClose={() => setEditing(null)}
        title={editingRow ? rowTitle(editingRow) : tr('settings:branchNumbering.addRow')}
        footer={
          readOnly ? undefined : (
            <View style={{ flexDirection: 'row', gap: t.spacing.sm }}>
              {editingRow && !used ? <Button title={tr('common:action.delete')} variant="danger" onPress={remove} disabled={busy} /> : null}
              <Button shortcut="S" title={tr('settings:numbering.save')} onPress={save} loading={busy} disabled={busy || issues.length > 0 || !form?.voucherTypeId} fullWidth={!desktop} />
            </View>
          )
        }
      >
        {form ? (
          <View style={{ padding: t.spacing.lg, gap: t.spacing.lg }}>
            <Card style={{ alignItems: 'center', gap: 6, paddingVertical: t.spacing.xl }}>
              <Text variant="caption" tone="muted">{tr('settings:numbering.nextWillBe')}</Text>
              <Text variant="h3" weight="700" style={{ color: t.c.primary, fontVariant: ['tabular-nums'] }}>{editingRow && used ? sample(editingRow) : preview || '—'}</Text>
              <Text variant="caption" tone={pattern && pattern.prefix.length + pattern.digits + pattern.suffix.length > MAX_NUMBER_LENGTH ? 'bad' : 'muted'}>
                {tr('settings:branchNumbering.length', { n: pattern ? cleanPart(pattern.prefix).length + pattern.digits + cleanPart(pattern.suffix).length : 0, max: MAX_NUMBER_LENGTH })}
              </Text>
            </Card>
            {readOnly && editingRow && editingRow.branchId !== branchId ? (
              <Text variant="caption" tone="muted">{tr('settings:branchNumbering.sharedReadOnly', { branch: branchName(editingRow.branchId) })}</Text>
            ) : null}

            <PickerField label={tr('settings:branchNumbering.transaction')} value={seriesLabel(tr, form.kind)} onPress={() => setPicker('kind')} disabled={readOnly || used} icon="file-document-outline" />
            <PickerField
              label={tr('settings:branchNumbering.voucherType')}
              value={form.voucherTypeId ? typeName(form.voucherTypeId) : undefined}
              placeholder={tr('settings:branchNumbering.pickVoucherType')}
              onPress={() => setPicker('voucherType')}
              disabled={readOnly || used}
              required
              icon="format-list-bulleted-type"
            />

            <View style={{ flexDirection: 'row', gap: t.spacing.md }}>
              <TextField label={tr('settings:numbering.prefix')} value={form.prefix} onChangeText={(v) => patch({ prefix: v.toUpperCase() })} error={issueOf('prefix')} autoCapitalize="characters" editable={!readOnly && !used} containerStyle={{ flex: 1 }} maxLength={16} />
              <TextField label={tr('settings:branchNumbering.digits')} value={form.digits} onChangeText={(v) => patch({ digits: v.replace(/[^0-9]/g, '').slice(0, 2) })} error={issueOf('digits')} keyboardType="number-pad" editable={!readOnly} containerStyle={{ width: 110 }} />
              <TextField label={tr('settings:branchNumbering.suffix')} value={form.suffix} onChangeText={(v) => patch({ suffix: v.toUpperCase() })} error={issueOf('suffix')} autoCapitalize="characters" editable={!readOnly && !used} containerStyle={{ flex: 1 }} maxLength={16} />
            </View>
            {yearCheck !== 'match' ? (
              <Text variant="caption" tone="warn">{tr(yearCheck === 'none' ? 'settings:branchNumbering.noYear' : 'settings:branchNumbering.yearMismatch', { year: yearLabel(editingRow?.yearStart ?? year) })}</Text>
            ) : null}

            <TextField
              label={tr('settings:branchNumbering.lastNoUsed')}
              value={form.lastNoUsed}
              onChangeText={(v) => patch({ lastNoUsed: v.replace(/[^0-9]/g, '') })}
              error={issueOf('lastNoUsed')}
              hint={used ? tr('settings:branchNumbering.lastNoUsedLocked') : tr('settings:branchNumbering.lastNoUsedHint')}
              keyboardType="number-pad"
              editable={!readOnly && !used}
            />
            <SwitchField label={tr('settings:branchNumbering.defaultLabel')} description={tr('settings:branchNumbering.defaultHint')} value={form.isDefault} onValueChange={(isDefault) => patch({ isDefault })} disabled={readOnly} />
            <SwitchField label={tr('settings:branchNumbering.activeLabel')} description={tr('settings:branchNumbering.activeHint')} value={form.active} onValueChange={(active) => patch({ active })} disabled={readOnly} />

            {others.length ? (
              <SwitchField label={tr('settings:branchNumbering.multi')} description={tr('settings:branchNumbering.multiHint')} value={form.multi} onValueChange={(multi) => patch({ multi })} disabled={readOnly} />
            ) : null}
            {form.multi
              ? others.map((b) => {
                  const entry = form.sharing[b.id] ?? { count: 'off' as Count, prefix: '' };
                  const sameGstin = gstinOf(b.id) === gstinOf(branchId);
                  return (
                    <Card key={b.id} style={{ gap: t.spacing.sm }}>
                      <Text weight="600">{b.name}</Text>
                      <Segmented<Count>
                        options={[
                          { value: 'off', label: tr('settings:branchNumbering.countOff') },
                          ...(sameGstin ? [{ value: 'shared' as Count, label: tr('settings:branchNumbering.countShared') }] : []),
                          { value: 'separate', label: tr('settings:branchNumbering.countSeparate') },
                        ]}
                        value={entry.count}
                        onChange={(count) => patch({ sharing: { ...form.sharing, [b.id]: { ...entry, count } } })}
                        disabled={readOnly}
                        size="sm"
                      />
                      {!sameGstin ? <Text variant="caption" tone="muted">{tr('settings:branchNumbering.otherGstin')}</Text> : null}
                      {entry.count === 'separate' ? (
                        <TextField
                          label={tr('settings:numbering.prefix')}
                          value={entry.prefix}
                          placeholder={cleanPart(form.prefix)}
                          onChangeText={(v) => patch({ sharing: { ...form.sharing, [b.id]: { ...entry, prefix: v.toUpperCase() } } })}
                          hint={sameGstin ? tr('settings:branchNumbering.separatePrefixHint') : undefined}
                          autoCapitalize="characters"
                          editable={!readOnly}
                          maxLength={16}
                        />
                      ) : null}
                    </Card>
                  );
                })
              : null}
          </View>
        ) : null}

        {/* Nested in the sheet, so iOS can present them over it. */}
        <SelectSheet
          visible={picker === 'kind'}
          onClose={() => setPicker(null)}
          title={tr('settings:branchNumbering.transaction')}
          options={kinds.map((k) => ({ value: k, label: seriesLabel(tr, k) }))}
          value={form?.kind ?? 'invoice'}
          onSelect={(v) => {
            const kind = v as Kind;
            patch({ kind, voucherTypeId: types.find((x) => x.kind === kind && x.active !== false)?.id ?? '' });
          }}
          searchable={false}
        />
        <SelectSheet
          visible={picker === 'voucherType'}
          onClose={() => setPicker(null)}
          title={tr('settings:branchNumbering.voucherType')}
          options={types.filter((v) => v.kind === form?.kind && (v.active !== false || v.id === form?.voucherTypeId)).map((v) => ({ value: v.id!, label: v.name }))}
          value={form?.voucherTypeId ?? ''}
          onSelect={(v) => patch({ voucherTypeId: v })}
          emptyMessage={tr('settings:branchNumbering.noVoucherTypes')}
          searchable={false}
        />
      </Sheet>

      {/* ---- Copy to New Year: checked before it is saved ---- */}
      <Sheet
        visible={!!copy}
        onClose={() => setCopy(null)}
        title={tr('settings:branchNumbering.copyTitle', { year: yearLabel(followingYear(year)) })}
        footer={<Button title={tr('settings:numbering.save')} onPress={saveCopy} loading={busy} disabled={busy || !copy?.rows.length} fullWidth={!desktop} />}
      >
        <View style={{ padding: t.spacing.lg, gap: t.spacing.md }}>
          {copy?.skipped ? <Text variant="caption" tone="muted">{tr('settings:branchNumbering.copySkipped', { n: copy.skipped })}</Text> : null}
          {copy && !copy.rows.length ? <Text tone="muted">{tr('settings:branchNumbering.copyNothing')}</Text> : null}
          {copy?.rows.map((r) => (
            <Card key={r.id} style={{ gap: 4 }}>
              <Text weight="600">{rowTitle(r)}</Text>
              <Text variant="small" style={{ fontVariant: ['tabular-nums'] }}>{sample(r)}</Text>
              {copy.noYear.includes(r.id!) ? <Text variant="caption" tone="warn">{tr('settings:branchNumbering.copyNoYear')}</Text> : null}
            </Card>
          ))}
        </View>
      </Sheet>

      {/* ---- voucher types ---- */}
      <Sheet visible={typesOpen} onClose={() => setTypesOpen(false)} title={tr('settings:branchNumbering.voucherTypes')}>
        <View style={{ padding: t.spacing.lg, gap: t.spacing.lg }}>
          <Text variant="caption" tone="muted">{tr('settings:branchNumbering.voucherTypesIntro')}</Text>
          <View style={{ gap: t.spacing.md }}>
            <PickerField label={tr('settings:branchNumbering.transaction')} value={seriesLabel(tr, newType.kind)} onPress={() => setPicker('newTypeKind')} icon="file-document-outline" />
            <TextField label={tr('settings:branchNumbering.voucherTypeName')} value={newType.name} onChangeText={(name) => setNewType((n) => ({ ...n, name }))} placeholder={tr('settings:branchNumbering.voucherTypeExample')} maxLength={40} />
            <Button title={tr('settings:branchNumbering.addVoucherType')} icon="plus" onPress={addType} disabled={busy || !newType.name.trim()} />
          </View>
          <Card padded={false}>
            {types.map((v, i) => (
              <ListRow
                key={v.id}
                title={v.name}
                subtitle={seriesLabel(tr, v.kind)}
                divider={i < types.length - 1}
                right={
                  <Button
                    size="sm"
                    variant="ghost"
                    title={tr(v.active === false ? 'settings:branchNumbering.makeActive' : 'settings:branchNumbering.makeInactive')}
                    onPress={() => toggleType(v)}
                    disabled={busy}
                  />
                }
              />
            ))}
          </Card>
        </View>
        <SelectSheet
          visible={picker === 'newTypeKind' && typesOpen}
          onClose={() => setPicker(null)}
          title={tr('settings:branchNumbering.transaction')}
          options={kinds.map((k) => ({ value: k, label: seriesLabel(tr, k) }))}
          value={newType.kind}
          onSelect={(v) => setNewType((n) => ({ ...n, kind: v as Kind }))}
          searchable={false}
        />
      </Sheet>

      <SelectSheet
        visible={picker === 'branch'}
        onClose={() => setPicker(null)}
        title={tr('settings:branchNumbering.branch')}
        options={branches.map((b) => ({ value: b.id, label: b.name }))}
        value={branchId}
        onSelect={setBranchId}
        searchable={false}
      />
      <SelectSheet
        visible={picker === 'year'}
        onClose={() => setPicker(null)}
        title={tr('settings:branchNumbering.year')}
        options={years.map((y) => ({ value: y, label: `FY ${yearLabel(y)}` }))}
        value={year}
        onSelect={setYear}
        searchable={false}
      />
    </View>
  );
}
