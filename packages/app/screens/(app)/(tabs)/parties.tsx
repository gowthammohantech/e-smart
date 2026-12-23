import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, SectionList, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Icon } from '@esmart/ui/components/Icon';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Cell, DataTable } from '@esmart/ui/components/DataTable';
import { Button } from '@esmart/ui/components/Button';
import { AppHeader } from '../../../components/AppHeader';
import { Card } from '@esmart/ui/components/Card';
import { Text } from '@esmart/ui/components/Text';
import { Avatar } from '@esmart/ui/components/Avatar';
import { SearchBar } from '@esmart/ui/components/SearchBar';
import { Segmented } from '@esmart/ui/components/Field';
import { EmptyState } from '@esmart/ui/components/EmptyState';
import { Fab } from '@esmart/ui/components/Fab';
import { Badge } from '@esmart/ui/components/Badge';
import { StatTile } from '@esmart/ui/components/StatTile';
import { StatGrid } from '@esmart/ui/components/Layout';
import { useBaseCurrency, useHasModule } from '../../../store/selectors';
import { fetchPartyRecord, usePartyPages, usePartySummary } from '../../../remote/queries';
import { describeError } from '../../../remote/errors';
import { useToast } from '@esmart/ui/components/Toast';
import { useDebounced } from '../../../components/useDebounced';
import { pagedTableProps, useRowsExport, useTableSelection } from '../../../components/pagedTable';
import { useServerSave } from '../../../components/useServerSave';
import { useAppStore } from '../../../store/appStore';
import type { Party } from '@esmart/core/types';
import { zero, type Money } from '@esmart/core/lib/money';
import { formatMoney } from '@esmart/core/lib/format';
import { SHOW_SCROLLBAR, useIsDesktop } from '@esmart/ui/theme/breakpoints';
import { ListSkeleton, MoreRowsSkeleton } from '../../../components/ScreenSkeleton';
import { Skeleton, SkeletonGroup, SkeletonStatGrid } from '@esmart/ui/components/Skeleton';
import { LoadFailed } from '../../../features/company/LoadFailed';

/** general: contacts with no account (a landlord, the auditor), which read like customers here. */
type Tab = 'customer' | 'supplier' | 'both' | 'general';

export default function ContactsTab() {
  const t = useTheme();
  const { t: tr } = useTranslation(['contacts', 'common']);
  const router = useRouter();

  const baseCurrency = useBaseCurrency();
  const hasSuppliers = useHasModule('purchases');
  const [pickedTab, setTab] = useState<Tab>('customer');
  // Suppliers belong to buying; a Sales-plan company only sees customers.
  const tab: Tab = hasSuppliers ? pickedTab : 'customer';
  const asCustomer = tab !== 'supplier';
  const [query, setQuery] = useState('');
  // Active parties, or the ones set inactive (to reactivate).
  const [status, setStatus] = useState<'active' | 'inactive'>('active');
  const inactiveTab = status === 'inactive';
  const desktop = useIsDesktop();

  // Read from the server by name, 50 at a time, each with its balance; the count and total cover every page.
  const search = useDebounced(query);
  const pages = usePartyPages({ kind: tab, q: search, status });
  const summaryQuery = usePartySummary({ kind: tab, q: search, status });
  // A tab or search change keeps the last list's rows and figures as placeholder: a customer's row
  // would open as a supplier. Those show the shimmer until the new ones arrive.
  const summary = summaryQuery.isPlaceholderData ? undefined : summaryQuery.data;
  const rowsPending = pages.isLoading || pages.isPlaceholderData;
  const filtered = pages.rows as unknown as (Party & { outstanding?: Money; advance?: Money })[];
  /** What a party owes (a customer) or is owed (a supplier), in its own currency. */
  const owed = (p: { outstanding?: Money }) => p.outstanding?.minor ?? 0;
  /** Paid ahead and not yet applied: not "settled". */
  const ahead = (p: { advance?: Money }) => p.advance?.minor ?? 0;
  // "Other" contacts have no account: no receivable, no "customers".
  const general = tab === 'general';
  const newRoute = tab === 'supplier' ? '/(app)/parties/suppliers/new' : tab === 'general' || tab === 'both' ? `/(app)/parties/customers/new?kind=${tab}` : '/(app)/parties/customers/new';
  const count = summary?.count ?? filtered.length;
  const countLabel = general ? tr('contacts:hub.otherCount', { count }) : tab === 'both' ? tr('contacts:hub.bothCount', { count }) : asCustomer ? tr('contacts:hub.customerCount', { count }) : tr('contacts:hub.supplierCount', { count });
  const loadMore = () => {
    if (pages.hasNextPage && !pages.isFetchingNextPage) void pages.fetchNextPage();
  };
  // Desktop bulk actions: the chosen contacts as a CSV, or set inactive (active again, on Inactive) in one save.
  const selection = useTableSelection(`${tab}|${status}|${search}`);
  const exportRows = useRowsExport();
  const saveParty = useAppStore((s) => s.saveParty);
  const { run: serverSave, saving } = useServerSave();
  const toast = useToast();
  const companyId = useAppStore((s) => s.activeCompanyId);
  const detailRoute = (p: { id: string }) => (asCustomer ? `/(app)/parties/customers/${p.id}` : `/(app)/parties/suppliers/${p.id}`);
  const chosen = (keys: string[]) => filtered.filter((p) => keys.includes(p.id));
  const exportChosen = (keys: string[]) =>
    exportRows(
      asCustomer ? tr('common:table.customer') : tr('common:table.supplier'),
      {
        headers: [tr('common:table.name'), tr('common:table.code'), tr('common:table.taxId'), tr('common:table.phone'), tr('common:table.email'), tr('common:table.outstanding')],
        rows: chosen(keys).map((p) => [p.name, p.code ?? '', p.taxId ?? '', p.phone ?? '', p.email ?? '', owed(p) / 100]),
      },
      tr('common:table.exportCancelled'),
    );
  /** Sets the chosen parties inactive, or (from the Inactive tab) active again. */
  const setStatusOf = async (keys: string[], next: 'active' | 'inactive') => {
    const parties = chosen(keys).filter((p) => (p.status === 'inactive' ? 'inactive' : 'active') !== next);
    if (!parties.length) return;
    // Each one read from the server first and kept at its version: a list row the device has never
    // kept would otherwise go up as a new party, a duplicate of the one being changed.
    let records: Party[];
    try {
      await Promise.all(parties.map((p) => fetchPartyRecord(companyId, p.id)));
      const stored = useAppStore.getState().parties;
      records = parties.map((p) => stored.find((s) => s.id === p.id)).filter((p): p is Party => !!p);
    } catch (err) {
      toast.show(describeError(err, tr), 'error');
      return;
    }
    if (!records.length) return;
    const res = await serverSave(
      () => {
        for (const party of records) saveParty({ ...party, status: next });
      },
      next === 'inactive' ? tr('common:table.deactivated', { count: records.length }) : tr('common:table.reactivated', { count: records.length }),
      { icon: next === 'inactive' ? 'minus-circle-outline' : 'check-circle-outline' },
    );
    if (res) {
      selection.clear();
      void pages.refetch();
    }
  };

  const moreFooter = pages.hasNextPage ? (
    <View style={{ alignItems: 'center', paddingVertical: t.spacing.md }}>
      {pages.isFetchingNextPage ? <MoreRowsSkeleton /> : <Button title={tr('common:documentList.loadMore')} variant="ghost" size="sm" onPress={loadMore} />}
    </View>
  ) : null;

  const sections = useMemo(() => {
    const map = new Map<string, typeof filtered>();
    filtered.forEach((p) => {
      const letter = p.name[0]?.toUpperCase() ?? '#';
      map.set(letter, [...(map.get(letter) ?? []), p]);
    });
    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([title, data]) => ({ title, data }));
  }, [filtered]);

  const totalOutstanding = (summary?.outstanding as Money | undefined) ?? zero(baseCurrency);
  const noneAtAll = !search && summary?.count === 0;

  const emptyTitle =
    !noneAtAll
      ? tr('common:component.noMatches')
      : inactiveTab
        ? tr('contacts:hub.noInactive')
        : asCustomer
        ? general
          ? tr('contacts:hub.noOther')
          : tr('contacts:hub.noCustomers')
        : tr('contacts:hub.noSuppliers');
  const emptyMessage = noneAtAll ? (inactiveTab ? tr('contacts:hub.noInactiveBody') : tr('contacts:hub.emptyBody')) : tr('contacts:hub.noMatchesBody');
  const statusTabs = (
    <View style={desktop ? { flexBasis: 200, flexShrink: 0 } : undefined}>
      <Segmented
        options={[
          { value: 'active', label: tr('contacts:hub.statusActive') },
          { value: 'inactive', label: tr('contacts:hub.inactive') },
        ]}
        value={status}
        onChange={(v) => setStatus(v as 'active' | 'inactive')}
      />
    </View>
  );

  return (
    <View style={{ flex: 1 }}>
      <AppHeader
        title={hasSuppliers ? tr('contacts:hub.title') : tr('contacts:hub.titleCustomersOnly')}
        subtitle={hasSuppliers ? tr('contacts:hub.subtitle') : tr('contacts:hub.subtitleCustomersOnly')}
      />

      <View
        style={
          desktop
            ? { paddingHorizontal: t.spacing.lg, paddingBottom: t.spacing.md, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: t.spacing.md }
            : { paddingHorizontal: t.spacing.lg, gap: t.spacing.md, paddingBottom: t.spacing.md }
        }
      >
        {hasSuppliers ? (
          <View style={desktop ? { flexBasis: 340, flexShrink: 1, minWidth: 260 } : undefined}>
          <Segmented
            options={[
              { value: 'customer', label: tr('contacts:hub.customers') },
              { value: 'supplier', label: tr('contacts:hub.suppliers') },
              // Parties that buy and sell under one ledger: also among the customers and the suppliers.
              { value: 'both', label: tr('contacts:hub.tabBoth') },
              { value: 'general', label: tr('contacts:hub.tabOther') },
            ]}
            value={tab}
            onChange={(v) => setTab(v as Tab)}
          />
          </View>
        ) : null}
        {statusTabs}
        {/* Import sits in the search field's row, right-aligned at its far end with a gap after the field. */}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm, ...(desktop ? { flexGrow: 1, flexBasis: 480, flexShrink: 1, minWidth: 320 } : null) }}>
          <View style={desktop ? { flexBasis: 380, flexShrink: 1, minWidth: 200 } : { flex: 1 }}>
            <SearchBar
              compact
              value={query}
              onChangeText={setQuery}
              placeholder={general ? tr('contacts:hub.searchOther') : asCustomer ? tr('contacts:hub.searchCustomers') : tr('contacts:hub.searchSuppliers')}
            />
          </View>
          <Button title={tr('contacts:import.action')} icon="upload" variant="ghost" size="sm" style={{ flexShrink: 0, marginLeft: 'auto' }} onPress={() => router.push('/(app)/parties/import' as never)} />
        </View>
        {/* Count and balance read together on a line of their own, so Import stays the right-most item of
            the search line. */}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.md, ...(desktop ? { flexBasis: '100%', justifyContent: 'flex-end' } : null) }}>
          {/* No "0 customers" before the count is in. */}
          {!summary && !summaryQuery.isError ? (
            <View style={desktop ? { width: 200 } : { flex: 1 }}>
              <Skeleton height={12} width={180} />
            </View>
          ) : (
          <Text variant="caption" tone="muted" numberOfLines={1} style={{ flexShrink: 1, ...(desktop ? null : { flex: 1 }) }}>
            {countLabel}
            {!general && summary ? (
              <Text variant="caption" weight="600" tone={asCustomer ? 'warn' : 'bad'}>
                {'  ·  '}
                {asCustomer
                  ? tr('contacts:hub.receivable', { amount: formatMoney(totalOutstanding) })
                  : tr('contacts:hub.payable', { amount: formatMoney(totalOutstanding) })}
              </Text>
            ) : null}
          </Text>
          )}
        </View>
      </View>

      {desktop ? (
        <View style={{ flex: 1, paddingHorizontal: t.spacing.lg, paddingBottom: t.spacing.lg, gap: t.spacing.md }}>
          {summary ? (
            <StatGrid>
              <StatTile
                label={asCustomer ? tr('contacts:hub.customers') : tr('contacts:hub.suppliers')}
                value={String(summary.count)}
                icon="account-group-outline"
              />
              <StatTile
                label={asCustomer ? tr('contacts:hub.tile.toReceive') : tr('contacts:hub.tile.toPay')}
                value={totalOutstanding}
                tone={asCustomer ? 'warn' : 'bad'}
                icon="cash-clock"
              />
              <StatTile label={tr('contacts:hub.tile.overdue')} value={summary.overdue as Money} tone="bad" icon="alert-outline" caption={tr('contacts:hub.tile.overdueCaption')} />
              <StatTile label={tr('contacts:hub.tile.advance')} value={summary.advance as Money} icon="cash-fast" caption={tr('contacts:hub.tile.advanceCaption')} />
            </StatGrid>
          ) : summaryQuery.isError ? null : (
            <SkeletonGroup>
              <SkeletonStatGrid tiles={4} across />
            </SkeletonGroup>
          )}
          <DataTable
            columns={[
              {
                key: 'name',
                header: tr('common:table.name'),
                flex: 2,
                render: (p) => (
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm, maxWidth: '100%' }}>
                    <Avatar name={p.name} size={28} />
                    {/* The name gives way first; the chips keep their full words. */}
                    <View style={{ flexShrink: 1, minWidth: 0 }}>
                      <Cell weight="600">{p.name}</Cell>
                    </View>
                    {p.status === 'inactive' ? (
                      <View style={{ flexShrink: 0 }}>
                        <Badge label={tr('contacts:hub.inactive')} tone="neutral" size="sm" />
                      </View>
                    ) : null}
                    {p.currency !== baseCurrency ? (
                      <View style={{ flexShrink: 0 }}>
                        <Badge label={p.currency} tone="info" size="sm" />
                      </View>
                    ) : null}
                  </View>
                ),
              },
              { key: 'code', header: tr('common:table.code'), width: 110, render: (p) => <Cell tone="muted">{p.code}</Cell> },
              { key: 'taxId', secondary: true, header: tr('common:table.taxId'), width: 180, render: (p) => <Cell tone="muted">{p.taxId || '—'}</Cell> },
              { key: 'phone', header: tr('common:table.phone'), width: 150, render: (p) => <Cell tone="muted">{p.phone || '—'}</Cell> },
              { key: 'email', secondary: true, header: tr('common:table.email'), flex: 1.5, render: (p) => <Cell tone="muted">{p.email || '—'}</Cell> },
              {
                key: 'outstanding',
                // "Balance", not "Balance due": the column also carries advances, so each amount says which it is.
                header: tr('contacts:hub.balanceColumn'),
                width: 170,
                align: 'right',
                render: (p) =>
                  owed(p) > 0 ? (
                    <Cell weight="700" tone={asCustomer ? 'warn' : 'bad'} mono>
                      {tr('contacts:hub.dueAmount', { amount: formatMoney(p.outstanding!) })}
                    </Cell>
                  ) : ahead(p) > 0 ? (
                    <Cell tone="good" mono>
                      {tr('contacts:hub.advanceAmount', { amount: formatMoney(p.advance!) })}
                    </Cell>
                  ) : (
                    <Cell tone="muted">{general ? '—' : tr('contacts:hub.settled')}</Cell>
                  ),
              },
            ]}
            rows={rowsPending ? [] : filtered}
            rowKey={(p) => p.id}
            onRowPress={(p) => router.push(detailRoute(p) as never)}
            rowLabel={(p) => p.name}
            {...pagedTableProps(pages, tr('common:table.loadFailed'), `contacts-${tab}`)}
            loading={rowsPending}
            totalCount={summary?.count}
            selectable
            selectedKeys={selection.selected}
            onSelectionChange={selection.setSelected}
            bulkActions={(keys) => (
              <>
                <Button title={tr('common:table.exportCsv')} icon="file-export-outline" variant="ghost" size="sm" onPress={() => void exportChosen(keys)} />
                {inactiveTab ? (
                  <Button title={tr('common:table.reactivate')} icon="check-circle-outline" variant="ghost" size="sm" loading={saving} onPress={() => void setStatusOf(keys, 'active')} />
                ) : (
                  <Button title={tr('common:table.deactivate')} icon="minus-circle-outline" variant="ghost" size="sm" loading={saving} onPress={() => void setStatusOf(keys, 'inactive')} />
                )}
              </>
            )}
            rowActions={(p) => [
              { key: 'open', label: tr('common:table.open'), icon: 'eye-outline', onPress: () => router.push(detailRoute(p) as never) },
              { key: 'edit', label: tr('common:action.edit'), icon: 'pencil-outline', onPress: () => router.push(`${detailRoute(p)}/edit` as never) },
              // One party at a time, as the bulk action does for several.
              p.status === 'inactive'
                ? { key: 'reactivate', label: tr('common:table.reactivate'), icon: 'check-circle-outline', onPress: () => void setStatusOf([p.id], 'active') }
                : { key: 'deactivate', label: tr('common:table.deactivate'), icon: 'minus-circle-outline', onPress: () => void setStatusOf([p.id], 'inactive') },
            ]}
            empty={<EmptyState illustration="no-contacts" icon="account-group-outline" title={emptyTitle} message={emptyMessage} compact />}
          />
        </View>
      ) : pages.isError && !filtered.length ? (
        <ScrollView contentContainerStyle={{ padding: t.spacing.lg }}>
          <Card padded={false}>
            <LoadFailed onRetry={pages.refetch} compact />
          </Card>
        </ScrollView>
      ) : (pages.isLoading && !filtered.length) || pages.isPlaceholderData ? (
        <ListSkeleton />
      ) : sections.length === 0 ? (
        <ScrollView contentContainerStyle={{ padding: t.spacing.lg }}>
          <Card padded={false}>
            <EmptyState
              illustration="no-contacts" icon="account-group-outline"
              title={emptyTitle}
              message={emptyMessage}
              actionLabel={noneAtAll ? tr('contacts:hub.addContact') : undefined}
              onAction={noneAtAll ? () => router.push(newRoute as never) : undefined}
              compact
            />
          </Card>
        </ScrollView>
      ) : (
        <SectionList
          sections={sections}
          keyExtractor={(p) => p.id}
          contentContainerStyle={{ paddingHorizontal: t.spacing.lg, paddingBottom: 120 }}
          stickySectionHeadersEnabled={false}
          onEndReached={loadMore}
          onEndReachedThreshold={0.5}
          ListFooterComponent={moreFooter}
          showsVerticalScrollIndicator={SHOW_SCROLLBAR}
          renderSectionHeader={({ section }) => (
            <Text variant="caption" tone="muted" weight="700" style={{ paddingVertical: t.spacing.sm }}>
              {section.title}
            </Text>
          )}
          renderItem={({ item: p }) => {
            const outstanding = owed(p);
            return (
              <Pressable
                onPress={() =>
                  router.push(
                    asCustomer
                      ? `/(app)/parties/customers/${p.id}`
                      : `/(app)/parties/suppliers/${p.id}`,
                  )
                }
                accessibilityRole="button"
                accessibilityLabel={p.name}
                style={({ pressed }) => ({
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: t.spacing.md,
                  padding: t.spacing.md,
                  borderRadius: t.radius.md,
                  backgroundColor: pressed ? t.c.card2 : t.c.card,
                  borderWidth: t.scheme === 'dark' ? 1 : 0,
                  borderColor: t.c.line,
                  marginBottom: t.spacing.sm,
                })}
              >
                <Avatar name={p.name} size={42} />
                <View style={{ flex: 1, gap: 3 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    <Text variant="body" weight="600" numberOfLines={1} style={{ flexShrink: 1 }}>
                      {p.name}
                    </Text>
                    {p.status === 'inactive' ? <Badge label={tr('contacts:hub.inactive')} tone="neutral" size="sm" /> : null}
                    {p.currency !== baseCurrency ? <Badge label={p.currency} tone="info" size="sm" /> : null}
                  </View>
                  <Text variant="caption" tone="muted" numberOfLines={1}>
                    {p.phone ?? p.email ?? p.code}
                  </Text>
                </View>
                <View style={{ alignItems: 'flex-end', gap: 2 }}>
                  {outstanding > 0 ? (
                    <>
                      <Text variant="small" weight="700" tone={asCustomer ? 'warn' : 'bad'}>
                        {formatMoney(p.outstanding!)}
                      </Text>
                      <Text variant="micro" tone="muted">
                        {asCustomer ? tr('contacts:hub.owesYou') : tr('contacts:hub.youOwe')}
                      </Text>
                    </>
                  ) : ahead(p) > 0 ? (
                    <>
                      <Text variant="small" weight="700" tone="good">
                        {formatMoney(p.advance!)}
                      </Text>
                      <Text variant="micro" tone="muted">
                        {tr('contacts:hub.inAdvance')}
                      </Text>
                    </>
                  ) : general ? null : (
                    <Text variant="micro" tone="muted">{tr('contacts:hub.settled')}</Text>
                  )}
                </View>
                <Icon name="chevron-right" size={18} color={t.c.muted} />
              </Pressable>
            );
          }}
        />
      )}

      <Fab
        icon="account-plus"
        label={tab === 'supplier' ? tr('contacts:hub.newSupplier') : general ? tr('contacts:hub.newContact') : tab === 'both' ? tr('contacts:hub.newParty') : tr('contacts:hub.newCustomer')}
        onPress={() => router.push(newRoute as never)}
      />
    </View>
  );
}
