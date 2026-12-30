import React, { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, Pressable, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Stack } from 'expo-router';
import { Icon, type IconName } from '@esmart/ui/components/Icon';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Text } from '@esmart/ui/components/Text';
import { Card } from '@esmart/ui/components/Card';
import { EmptyState } from '@esmart/ui/components/EmptyState';
import { ApiError } from '@esmart/api-client';
import { Button } from '@esmart/ui/components/Button';
import { Menu, MenuDivider, MenuItem, useMenuAnchor } from '@esmart/ui/components/Menu';
import { Sheet } from '@esmart/ui/components/Sheet';
import { SelectSheet } from '@esmart/ui/components/pickers/SelectSheet';
import { DateField } from '@esmart/ui/components/pickers/DateField';
import { useToast } from '@esmart/ui/components/Toast';
import { DATE_RANGE_PRESET_KEYS, DateRangePreset, formatDate, formatDateTime, resolveRange, today } from '@esmart/core/lib/date';
import { dateRangeLabel } from '@esmart/core/labels';
import { useActiveCompany, useBranches, useParties } from '../../store/selectors';
import { usePartyRecord, usePartySearch } from '../../remote/queries';
import { useDebounced } from '../../components/useDebounced';
import { ReportFilters } from '@esmart/core/domain/reports';
import { DIALOG_WIDTH, SHOW_SCROLLBAR, useIsDesktop } from '@esmart/ui/theme/breakpoints';
import { deliverFile, deliverPdf, isUserCancel } from './exportFiles';
import { presetParam, useQueryParams } from '../../navigation/queryParams';
import { ReportTable, XLSX_MIME, exportName, tableHtml, toCsv, xlsxBytes } from './reportTable';
import { ReportSkeleton } from '../../components/ScreenSkeleton';
import { partyLine } from '../contacts/partyLine';
import { Skeleton, SkeletonGroup } from '@esmart/ui/components/Skeleton';

export type ReportScope = {
  filters: ReportFilters;
  preset: DateRangePreset;
};

/**
 * Shared chrome for every report: the filter bar the PRD requires
 * (date range, branch, party, currency), a stated basis, and export.
 */
export function ReportShell({
  title,
  subtitle,
  scope,
  onScopeChange,
  showPartyFilter,
  children,
  exportRows,
  extraExports = [],
  generatedAt,
  asAt = false,
  exportPlacement = 'auto',
}: {
  title: string;
  subtitle?: string;
  scope: ReportScope;
  onScopeChange: (s: ReportScope) => void;
  showPartyFilter?: boolean;
  children: React.ReactNode;
  exportRows?: () => ReportTable;
  /** Files only this report offers, e.g. GSTR-1 for the portal; listed after the standard formats. */
  extraExports?: { key: string; icon: IconName; label: string; run: () => Promise<void> }[];
  /**
   * When the figures were fetched (ms, a query's `dataUpdatedAt`), printed as "Generated …" on the
   * report and its PDF. Left out, it is when the report was opened or its filters last changed.
   */
  generatedAt?: number;
  /** A statement "as at" a date (balance sheet): the period chip names the closing date, not a range. */
  asAt?: boolean;
  /** `header` puts Export in the page header on a phone too, for a screen whose bottom bar does something else. */
  exportPlacement?: 'auto' | 'header';
}) {
  const t = useTheme();
  const { t: tr, i18n } = useTranslation(['common', 'reports']);
  const toast = useToast();
  const insets = useSafeAreaInsets();
  // Always false in the native apps, so the desktop header action only ever reaches a browser.
  const desktop = useIsDesktop();

  const company = useActiveCompany();
  const branches = useBranches();
  const parties = useParties();
  // The picker searches the server; the chosen contact is loaded into the store to be named.
  const [partyQuery, setPartyQuery] = useState('');

  const [filterOpen, setFilterOpen] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  const [partyOpen, setPartyOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  // On a desktop, Export and the period drop down from their buttons instead of opening a sheet.
  const exportMenu = useMenuAnchor();
  const rangeMenu = useMenuAnchor();
  // The report's basis: behind an ⓘ beside the title on a desktop, folded to a line on a phone.
  const basisMenu = useMenuAnchor();
  const [basisOpen, setBasisOpen] = useState(false);
  const partySearch = usePartySearch(undefined, useDebounced(partyQuery), partyOpen);
  const partyRecord = usePartyRecord(scope.filters.partyId ?? undefined);

  const branch = branches.find((b) => b.id === scope.filters.branchId);
  const party = parties.find((p) => p.id === scope.filters.partyId);
  // Several contacts picked: the chip counts them.
  const partyCount = scope.filters.partyIds?.length ?? 0;
  // Opened with ?partyId= for a contact not yet in the store: shimmer the chip, not "All contacts".
  const partyPending = !!scope.filters.partyId && !party && partyRecord.isLoading;
  const rangeLabel = asAt
    ? tr('reports:shell.asAt', { date: formatDate(scope.filters.range.to < today() ? scope.filters.range.to : today()) })
    : DATE_RANGE_PRESET_KEYS.includes(scope.preset)
      ? dateRangeLabel(tr, scope.preset)
      : tr('reports:shell.customLabel', { from: formatDate(scope.filters.range.from), to: formatDate(scope.filters.range.to) });

  // The custom range being picked in the date sheet, applied together.
  const [customOpen, setCustomOpen] = useState(false);
  const [customFrom, setCustomFrom] = useState(scope.filters.range.from);
  const [customTo, setCustomTo] = useState(scope.filters.range.to);
  const customBad = !customFrom || !customTo || customFrom > customTo;
  const openRangeSheet = () => {
    // Start the custom fields from the range on screen, a real one rather than "all time".
    const r = scope.preset === 'all' ? resolveRange('thisFY', undefined, company?.fiscalYearStartMonth) : scope.filters.range;
    setCustomFrom(r.from);
    setCustomTo(r.to);
    setCustomOpen(scope.preset === 'custom');
    if (desktop) rangeMenu.open();
    else setFilterOpen(true);
  };
  // Desktop: "Custom range" in the period menu opens a small dialog with just the two dates.
  const openCustomDialog = () => {
    rangeMenu.close();
    setCustomOpen(true);
    setFilterOpen(true);
  };

  const setPreset = (preset: DateRangePreset) =>
    changeScope({ preset, filters: { ...scope.filters, range: resolveRange(preset, undefined, company?.fiscalYearStartMonth) } });

  const basisParams = {
    company: company?.name ?? '',
    from: formatDate(scope.filters.range.from),
    to: formatDate(scope.filters.range.to),
    branch: branch?.name ?? tr('reports:shell.allBranches'),
    currency: company?.baseCurrency ?? '',
  };
  // When the figures are from: the caller's fetch time, or else when the report was opened or
  // its filters last changed (set where they change, not while rendering).
  const [askedAt, setAskedAt] = useState(() => Date.now());
  const changeScope = (next: ReportScope) => {
    setAskedAt(new Date().getTime());
    onScopeChange(next);
  };
  const generatedLine = tr('reports:shell.generatedAt', { at: formatDateTime(new Date(generatedAt || askedAt).toISOString()) });
  const basisLine = () => `${tr('reports:shell.basisLine', basisParams)} · ${generatedLine}`;

  const doExport = async (format: 'pdf' | 'xlsx' | 'csv') => {
    if (!exportRows) return;
    setExportOpen(false);
    exportMenu.close();
    const table = exportRows();
    const name = exportName(title, scope.filters.range.from, scope.filters.range.to);
    try {
      if (format === 'pdf') await deliverPdf(`${name}.pdf`, tableHtml(title, basisLine(), table, i18n.language));
      else if (format === 'xlsx') await deliverFile(`${name}.xlsx`, xlsxBytes(title, table), XLSX_MIME);
      else await deliverFile(`${name}.csv`, new TextEncoder().encode(toCsv(table)), 'text/csv');
    } catch (err) {
      // Neither the share sheet nor the print dialog fails when it is dismissed, so this is a real
      // failure; only an AbortError (a share the person backed out of) reads as cancelled.
      if (isUserCancel(err)) toast.show(tr('reports:shell.exportCancelled'), 'info', { icon: 'file-cancel-outline' });
      else toast.show(tr('reports:shell.exportFailed'), 'error', { icon: 'file-alert-outline' });
    }
  };

  const EXPORTS: { format: 'pdf' | 'xlsx' | 'csv'; icon: IconName; label: string }[] = [
    { format: 'pdf', icon: 'file-pdf-box', label: tr('reports:shell.exportPdf') },
    { format: 'xlsx', icon: 'file-excel-box', label: tr('reports:shell.exportExcel') },
    { format: 'csv', icon: 'file-delimited-outline', label: tr('reports:shell.exportCsv') },
  ];

  const exportItems = [
    ...EXPORTS.map((e) => ({ key: e.format, icon: e.icon, label: e.label, onPress: () => doExport(e.format) })),
    ...extraExports.map((e) => ({
      key: e.key,
      icon: e.icon,
      label: e.label,
      onPress: () => {
        setExportOpen(false);
        exportMenu.close();
        e.run().catch(() => toast.show(tr('reports:shell.exportFailed'), 'error', { icon: 'file-alert-outline' }));
      },
    })),
  ];

  // Chips are a full 40pt tall; a set filter's clear button is its own target beside the label.
  const chip = (label: string, active: boolean, onPress: () => void, onClear?: () => void, anchor?: (node: View | null) => void) => (
    <View
      ref={anchor}
      collapsable={false}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 40,
        borderRadius: t.radius.pill,
        backgroundColor: active ? t.c.chip : t.c.card,
        borderWidth: 1,
        borderColor: active ? t.c.primary : t.c.line,
      }}
    >
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityState={{ selected: active }}
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 5,
          minHeight: 40,
          paddingLeft: t.spacing.md,
          paddingRight: active && onClear ? t.spacing.xs : t.spacing.md,
        }}
      >
        <Text variant="caption" weight="600" tone={active ? 'primary' : 'muted'}>
          {label}
        </Text>
        {active && onClear ? null : <Icon name="chevron-down" size={16} color={active ? t.c.primary : t.c.muted} />}
      </Pressable>
      {active && onClear ? (
        <Pressable
          onPress={onClear}
          hitSlop={4}
          accessibilityRole="button"
          accessibilityLabel={tr('reports:shell.clearFilter', { label })}
          style={{ minHeight: 40, minWidth: 36, alignItems: 'center', justifyContent: 'center', paddingRight: t.spacing.xs }}
        >
          <Icon name="close-circle" size={18} color={t.c.primary} />
        </Pressable>
      ) : null}
    </View>
  );

  const filterChips = (
    <>
      {chip(rangeLabel, true, openRangeSheet, undefined, rangeMenu.setAnchor)}
      {branches.length > 1
        ? chip(branch?.name ?? tr('common:component.allBranches'), !!branch, () => setBranchOpen(true), () =>
            changeScope({ ...scope, filters: { ...scope.filters, branchId: null } }),
          )
        : null}
      {showPartyFilter && partyPending ? (
        <SkeletonGroup>
          <Skeleton height={40} width={120} radius={t.radius.pill} />
        </SkeletonGroup>
      ) : showPartyFilter
        ? chip(
            partyCount > 1 ? tr('reports:shell.contactsPicked', { count: partyCount }) : (party?.name ?? tr('reports:shell.allContacts')),
            !!party || partyCount > 1,
            () => setPartyOpen(true),
            () => changeScope({ ...scope, filters: { ...scope.filters, partyId: null, partyIds: null } }),
          )
        : null}
    </>
  );
  // What the report covers and how: the period, branch, currency basis and when it was made.
  const basisText = (
    <View style={{ gap: 4 }}>
      <Text variant="caption" tone="muted" weight="600" style={{ textTransform: 'uppercase', letterSpacing: 0.6 }}>{tr('reports:shell.basis')}</Text>
      <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
        {tr('reports:shell.basisFull', basisParams)}
      </Text>
      <Text variant="caption" tone="muted" style={{ fontVariant: ['tabular-nums'] }}>
        {generatedLine}
      </Text>
      {subtitle ? (
        <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
          {subtitle}
        </Text>
      ) : null}
    </View>
  );

  return (
    <View style={{ flex: 1 }}>
      {desktop ? (
        // A desktop keeps the page to its report: the filters, the basis (behind ⓘ) and Export share the title row.
        <Stack.Screen
          options={{
            headerRight: () => (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm }}>
                {filterChips}
                <View ref={basisMenu.setAnchor} collapsable={false}>
                  <Pressable
                    onPress={basisMenu.open}
                    accessibilityRole="button"
                    accessibilityLabel={tr('reports:shell.basis')}
                    style={{ width: 40, height: 40, borderRadius: t.radius.pill, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: t.c.line, backgroundColor: t.c.card }}
                  >
                    <Icon name="information-outline" size={18} color={t.c.muted} />
                  </Pressable>
                </View>
                {exportRows ? (
                  <View ref={exportMenu.setAnchor} collapsable={false}>
                    <Button title={tr('reports:shell.export')} icon="file-export-outline" variant="secondary" onPress={exportMenu.open} />
                  </View>
                ) : null}
              </View>
            ),
          }}
        />
      ) : exportPlacement === 'header' && exportRows ? (
        // A phone screen whose bottom bar does something else: Export goes in the header.
        <Stack.Screen
          options={{
            headerRight: () => (
              <View ref={exportMenu.setAnchor} collapsable={false}>
                <Button
                  title={tr('reports:shell.export')}
                  icon="file-export-outline"
                  variant="ghost"
                  size="sm"
                  onPress={() => setExportOpen(true)}
                />
              </View>
            ),
          }}
        />
      ) : null}
      {desktop ? null : (
      <View
        style={
          Platform.OS === 'web'
            ? // In a browser the report scrolls up under the filters; keep a gap below the chips.
              { paddingHorizontal: t.spacing.lg, paddingTop: t.spacing.md, paddingBottom: t.spacing.md, gap: t.spacing.md }
            : { paddingHorizontal: t.spacing.lg, paddingTop: t.spacing.md, gap: t.spacing.md }
        }
      >
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: t.spacing.sm, paddingRight: t.spacing.lg }}>
          {filterChips}
        </ScrollView>
      </View>
      )}

      <ScrollView
        // Only a phone has the export bar to scroll clear of.
        contentContainerStyle={desktop ? { padding: t.spacing.lg, paddingBottom: t.spacing.xxxl } : { padding: t.spacing.lg, paddingBottom: 120 }}
        showsVerticalScrollIndicator={SHOW_SCROLLBAR}
      >
        {/* A phone: the basis folded to one line, opened on a tap. */}
        {desktop ? null : (
          <View style={{ marginBottom: t.spacing.lg }}>
            <Pressable
              onPress={() => setBasisOpen((o) => !o)}
              accessibilityRole="button"
              accessibilityState={{ expanded: basisOpen }}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', minHeight: 32 }}
            >
              <Icon name="information-outline" size={16} color={t.c.muted} />
              <Text variant="caption" tone="muted" weight="600">
                {tr('reports:shell.basis')}
              </Text>
              <Icon name={basisOpen ? 'chevron-up' : 'chevron-down'} size={14} color={t.c.muted} />
            </Pressable>
            {basisOpen ? <Card variant="flat" style={{ marginTop: t.spacing.xs }}>{basisText}</Card> : null}
          </View>
        )}

        {children}
      </ScrollView>

      {exportRows && !desktop && exportPlacement === 'auto' ? (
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
          <Button title={tr('reports:shell.export')} icon="file-export-outline" variant="secondary" onPress={() => setExportOpen(true)} fullWidth />
        </View>
      ) : null}

      <Menu anchor={basisMenu.rect} onClose={basisMenu.close} align="right" width={380}>
        <View style={{ padding: t.spacing.md }}>{basisText}</View>
      </Menu>
      <Menu anchor={exportMenu.rect} onClose={exportMenu.close} align="right" width={240}>
        {exportItems.map((e) => (
          <MenuItem key={e.key} icon={e.icon} label={e.label} onPress={() => void e.onPress()} />
        ))}
      </Menu>
      <Menu anchor={rangeMenu.rect} onClose={rangeMenu.close} width={260}>
        {DATE_RANGE_PRESET_KEYS.map((p) => (
          <MenuItem
            key={p}
            label={dateRangeLabel(tr, p)}
            selected={scope.preset === p}
            onPress={() => {
              rangeMenu.close();
              setPreset(p);
            }}
          />
        ))}
        <MenuDivider />
        <MenuItem icon="calendar-range" label={tr('reports:shell.customRange')} selected={scope.preset === 'custom'} onPress={openCustomDialog} />
      </Menu>

      <Sheet visible={exportOpen} onClose={() => setExportOpen(false)} title={tr('reports:shell.export')}>
        {exportItems.map((e) => (
          <Pressable
            key={e.key}
            onPress={e.onPress}
            accessibilityRole="button"
            style={({ pressed }) => ({
              flexDirection: 'row',
              alignItems: 'center',
              gap: t.spacing.md,
              paddingVertical: t.spacing.md,
              paddingHorizontal: t.spacing.lg,
              backgroundColor: pressed ? t.c.card2 : 'transparent',
            })}
          >
            <Icon name={e.icon} size={20} color={t.c.text} />
            <Text variant="body" style={{ flex: 1 }}>
              {e.label}
            </Text>
          </Pressable>
        ))}
      </Sheet>

      <Sheet visible={filterOpen} onClose={() => setFilterOpen(false)} title={tr(desktop ? 'reports:shell.customRange' : 'reports:shell.dateRange')} desktopWidth={DIALOG_WIDTH.sm}>
        {/* A desktop picks a preset from the period menu; this is only the custom dates there. */}
        {desktop ? null : (
          <>
            {DATE_RANGE_PRESET_KEYS.map((p) => (
              <Pressable
                key={p}
                onPress={() => {
                  setPreset(p);
                  setFilterOpen(false);
                }}
                accessibilityRole="button"
                accessibilityState={{ selected: scope.preset === p }}
                style={({ pressed }) => ({
                  flexDirection: 'row',
                  alignItems: 'center',
                  paddingVertical: t.spacing.md,
                  paddingHorizontal: t.spacing.lg,
                  backgroundColor: pressed ? t.c.card2 : 'transparent',
                })}
              >
                <Text variant="body" style={{ flex: 1 }} weight={scope.preset === p ? '600' : '400'}>
                  {dateRangeLabel(tr, p)}
                </Text>
                {scope.preset === p ? <Icon name="check" size={19} color={t.c.primary} /> : null}
              </Pressable>
            ))}
            <Pressable
              onPress={() => setCustomOpen((o) => !o)}
              accessibilityRole="button"
              accessibilityState={{ selected: scope.preset === 'custom', expanded: customOpen }}
              style={({ pressed }) => ({
                flexDirection: 'row',
                alignItems: 'center',
                paddingVertical: t.spacing.md,
                paddingHorizontal: t.spacing.lg,
                backgroundColor: pressed ? t.c.card2 : 'transparent',
              })}
            >
              <Text variant="body" style={{ flex: 1 }} weight={scope.preset === 'custom' ? '600' : '400'}>
                {tr('reports:shell.customRange')}
              </Text>
              <Icon name={customOpen ? 'chevron-up' : 'chevron-down'} size={19} color={scope.preset === 'custom' ? t.c.primary : t.c.muted} />
            </Pressable>
          </>
        )}
        {customOpen ? (
          <View style={{ paddingHorizontal: t.spacing.lg, paddingBottom: t.spacing.md, gap: t.spacing.md, alignItems: desktop ? 'flex-end' : undefined }}>
            <View style={[{ flexDirection: 'row', gap: t.spacing.md }, desktop && { alignSelf: 'stretch' }]}>
              <View style={{ flex: 1 }}>
                <DateField label={tr('reports:shell.from')} value={customFrom} onChange={setCustomFrom} />
              </View>
              <View style={{ flex: 1 }}>
                <DateField label={tr('reports:shell.to')} value={customTo} onChange={setCustomTo} error={customFrom && customTo && customFrom > customTo ? tr('reports:shell.toBeforeFrom') : undefined} />
              </View>
            </View>
            <Button
              title={tr('reports:shell.applyRange')}
              disabled={customBad}
              onPress={() => {
                changeScope({ preset: 'custom', filters: { ...scope.filters, range: { from: customFrom, to: customTo } } });
                setFilterOpen(false);
              }}
              fullWidth={!desktop}
            />
          </View>
        ) : null}
      </Sheet>

      <SelectSheet
        visible={branchOpen}
        onClose={() => setBranchOpen(false)}
        title={tr('reports:shell.branch')}
        options={[
          { value: '', label: tr('common:component.allBranches') },
          ...branches.map((b) => ({ value: b.id, label: b.name, description: b.code })),
        ]}
        value={scope.filters.branchId ?? ''}
        onSelect={(v) => changeScope({ ...scope, filters: { ...scope.filters, branchId: v || null } })}
        searchable={false}
      />

      <SelectSheet
        visible={partyOpen}
        onClose={() => setPartyOpen(false)}
        title={tr('reports:shell.contact')}
        subtitle={tr('reports:shell.pickContacts')}
        options={(partySearch.data ?? []).map((p) => ({ value: p.id!, label: p.name!, description: partyLine(p, tr(p.kind === 'supplier' ? 'common:table.supplier' : 'common:table.customer')) }))}
        onQueryChange={setPartyQuery}
        loading={partySearch.isFetching && !partySearch.isFetchingNextPage}
        onMore={partySearch.more}
        loadingMore={partySearch.isFetchingNextPage}
        // Tick one or several; none confirmed is every contact again.
        multiple
        confirmLabel={(count) => (count ? tr('reports:shell.showContacts', { count }) : tr('reports:shell.allContacts'))}
        onConfirm={(ids) => {
          setPartyOpen(false);
          changeScope({ ...scope, filters: { ...scope.filters, ...partyFilters(ids) } });
        }}
      />
    </View>
  );
}

/** The contacts picked, as filters: one is `partyId` (statements and links read it), several `partyIds`. */
function partyFilters(ids: string[]): Pick<ReportFilters, 'partyId' | 'partyIds'> {
  const unique = [...new Set(ids.filter(Boolean))];
  return unique.length > 1 ? { partyId: null, partyIds: unique } : { partyId: unique[0] ?? null, partyIds: null };
}

/** The contact or contacts as the URL and the server take them: one id, or several comma-separated. */
export function reportPartyParam(f: Pick<ReportFilters, 'partyId' | 'partyIds'>): string | undefined {
  return f.partyIds?.length ? f.partyIds.join(',') : (f.partyId ?? undefined);
}

/** The report's filters, kept in the URL (`?range=lastMonth&branch=…&party=…&currency=…`). */
export function useReportScope(initial: DateRangePreset = 'today') {
  const [params, setParams] = useQueryParams();
  // "This FY" is the company's own financial year, which needn't start in April.
  const fyStartMonth = useActiveCompany()?.fiscalYearStartMonth;
  const scope = useMemo<ReportScope>(() => {
    // A custom range travels as `?range=custom&from=…&to=…`; a broken one falls back to the default.
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    const custom =
      params.range === 'custom' && params.from && params.to && iso.test(params.from) && iso.test(params.to) && params.from <= params.to
        ? { from: params.from, to: params.to }
        : undefined;
    const preset: DateRangePreset = custom ? 'custom' : presetParam(params.range, initial);
    return {
      preset,
      filters: { range: resolveRange(preset, custom, fyStartMonth), branchId: params.branch ?? null, ...partyFilters((params.party ?? '').split(',')), currency: params.currency ?? null },
    };
  }, [params, initial, fyStartMonth]);
  const setScope = useCallback(
    (s: ReportScope) =>
      setParams({
        range: s.preset === initial ? undefined : s.preset,
        from: s.preset === 'custom' ? s.filters.range.from : undefined,
        to: s.preset === 'custom' ? s.filters.range.to : undefined,
        branch: s.filters.branchId ?? undefined,
        party: reportPartyParam(s.filters),
        currency: s.filters.currency ?? undefined,
      }),
    [setParams, initial],
  );
  return { scope, setScope };
}

/** A report's period as a link's query (`range=thisFY`, or `range=custom&from=…&to=…`), so the report it opens keeps it. */
export function reportRangeQuery(s: ReportScope): string {
  const q = new URLSearchParams({ range: s.preset });
  if (s.preset === 'custom') {
    q.set('from', s.filters.range.from);
    q.set('to', s.filters.range.to);
  }
  return q.toString();
}

/** A report's export: what the PDF, Excel and CSV files are built from. */
export function reportTable(headers: string[], rows: (string | number)[][]): ReportTable {
  return { headers, rows };
}

/**
 * A report whose figures are still on their way: the shell (title, period, branch) is up
 * and can be changed already; shapes stand where the figures and table will be.
 */
export function ReportLoading({
  title,
  subtitle,
  scope,
  onScopeChange,
  showPartyFilter,
  skeleton,
  asAt,
}: {
  title: string;
  subtitle?: string;
  scope: ReportScope;
  onScopeChange: (s: ReportScope) => void;
  showPartyFilter?: boolean;
  skeleton?: React.ComponentProps<typeof ReportSkeleton>;
  asAt?: boolean;
}) {
  return (
    <>
      <Stack.Screen options={{ title }} />
      <ReportShell title={title} subtitle={subtitle} scope={scope} onScopeChange={onScopeChange} showPartyFilter={showPartyFilter} asAt={asAt}>
        <ReportSkeleton {...skeleton} />
      </ReportShell>
    </>
  );
}

/**
 * A report whose figures didn't come: the shell stays (so the period can still be changed) and
 * says so, with Retry, instead of a spinner that never ends or zeros that look real.
 */
export function ReportError({
  title,
  subtitle,
  scope,
  onScopeChange,
  showPartyFilter,
  onRetry,
  asAt,
  error,
}: {
  title: string;
  subtitle?: string;
  scope: ReportScope;
  onScopeChange: (s: ReportScope) => void;
  showPartyFilter?: boolean;
  onRetry: () => unknown;
  asAt?: boolean;
  /** The query's error: a refusal for someone limited to some branches says so instead. */
  error?: unknown;
}) {
  return (
    <>
      <Stack.Screen options={{ title }} />
      <ReportShell title={title} subtitle={subtitle} scope={scope} onScopeChange={onScopeChange} showPartyFilter={showPartyFilter} asAt={asAt}>
        <ReportFailed onRetry={onRetry} error={error} />
      </ReportShell>
    </>
  );
}

/** The failed-to-load card on its own, for a section of a screen. */
export function ReportFailed({ onRetry, error }: { onRetry: () => unknown; error?: unknown }) {
  const { t: tr } = useTranslation(['reports']);
  // Books for the whole business are kept from someone who works in only some branches.
  if (error instanceof ApiError && error.code === 'BOOKS_ALL_BRANCHES') {
    return (
      <Card>
        <EmptyState icon="lock-outline" title={tr('reports:shell.branchLimitedTitle')} message={tr('reports:dash.accounts.booksAllBranches')} />
      </Card>
    );
  }
  return (
    <Card>
      <EmptyState
        icon="cloud-off-outline"
        title={tr('reports:dash.state.failedTitle')}
        message={tr('reports:dash.state.failedBody')}
        actionLabel={tr('reports:dash.state.retry')}
        onAction={() => void onRetry()}
      />
    </Card>
  );
}

/** A query's figures are missing or belong to another period, and the fetch failed. */
export const failedQuery = (q: { data: unknown; isError: boolean; isPlaceholderData?: boolean }) =>
  q.isError && (q.data === undefined || !!q.isPlaceholderData);
