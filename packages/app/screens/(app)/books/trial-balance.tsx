import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Stack, useRouter } from 'expo-router';
import { Segmented } from '@esmart/ui/components/Field';
import { groupTree, type AccountFigures } from '@esmart/core/domain/ledger/accounts';
import { trialBalance } from '@esmart/core/domain/ledger/reports';
import { formatMoney } from '@esmart/core/lib/format';
import { money } from '@esmart/core/lib/money';
import { ReportShell, reportRangeQuery, reportTable, useReportScope, ReportLoading, ReportError, failedQuery } from '../../../features/reports/ReportShell';
import { DataTable, KeyFigures, ReportSection } from '../../../features/reports/reportParts';
import { useBooksView } from '../../../remote/queries';
import { useBaseCurrency } from '../../../store/selectors';
import { useAccountName, useGroupName } from '../../../features/books/names';

type Layout = 'grouped' | 'detailed';
/** A row of the table: an account (its key opens its ledger) or a group's subtotal. */
type Line = { label: string; f: AccountFigures; key?: string; strong?: boolean };

/** Names indented by their depth in the chart: a group's accounts sit under it. */
const indent = (depth: number) => '\u00A0'.repeat(depth * 3);

export default function TrialBalanceScreen() {
  const { t: tr } = useTranslation(['books']);
  const router = useRouter();
  // The year so far: on Today the debit and credit columns would hold only today's entries.
  const { scope, setScope } = useReportScope('thisFY');
  const [layout, setLayout] = useState<Layout>('grouped');
  const baseCurrency = useBaseCurrency();
  const nameOf = useAccountName();
  const groupName = useGroupName();
  const query = useBooksView<ReturnType<typeof trialBalance>>('trial-balance', scope.filters.range);
  const tb = query.data;
  if (failedQuery(query)) return <ReportError title={tr('books:hub.trialBalance')} subtitle={tr('books:tb.basis')} scope={scope} onScopeChange={setScope} onRetry={query.refetch} error={query.error} />;
  if (!tb) return <ReportLoading title={tr('books:hub.trialBalance')} subtitle={tr('books:tb.basis')} scope={scope} onScopeChange={setScope} />;
  const off = tb.totals.closingDebit - tb.totals.closingCredit;
  const m = (minor: number) => formatMoney(money(minor, baseCurrency));
  const amount = (minor: number) => (minor ? m(minor) : '');
  // Opening and closing balances each split into a debit and a credit column, as Tally's trial balance
  // has them, so every column adds up to the Total row and the closing columns' totals are the cards'.
  const dr = (minor: number) => Math.max(minor, 0);
  const cr = (minor: number) => Math.max(-minor, 0);
  const headers = [tr('books:tb.account'), tr('books:tb.openingDebit'), tr('books:tb.openingCredit'), tr('books:tb.debit'), tr('books:tb.credit'), tr('books:tb.closingDebit'), tr('books:tb.closingCredit')];
  const { totals } = tb;

  // Grouped as the chart of accounts is: nature → heading → group → account, each level with its
  // subtotal (a group's balance on its net side). Detailed: every account in one list.
  const lines: Line[] = [];
  if (layout === 'detailed') {
    for (const r of tb.rows) lines.push({ label: nameOf(r.account), f: r, key: r.account.key });
  } else {
    for (const n of groupTree(tb.rows, nameOf).natures) {
      lines.push({ label: tr(`books:accounts.nature.${n.nature}`), f: n.totals, strong: true });
      for (const h of n.headings) {
        lines.push({ label: indent(1) + groupName(h.group), f: h.totals, strong: true });
        for (const g of h.subGroups) {
          lines.push({ label: indent(2) + groupName(g.group), f: g.totals, strong: true });
          for (const a of g.accounts) lines.push({ label: indent(3) + nameOf(a.account), f: a, key: a.account.key });
        }
        for (const a of h.accounts) lines.push({ label: indent(2) + nameOf(a.account), f: a, key: a.account.key });
      }
    }
  }
  const figures = (f: AccountFigures) => [dr(f.opening), cr(f.opening), f.debit, f.credit, dr(f.closing), cr(f.closing)];
  // An account opens its ledger on the same period.
  const openLedger = (key: string) => router.push(`/(app)/books/accounts/${encodeURIComponent(key)}?${reportRangeQuery(scope)}` as never);

  return (
    <>
      <Stack.Screen options={{ title: tr('books:hub.trialBalance') }} />
      <ReportShell
        title={tr('books:hub.trialBalance')}
        subtitle={tr('books:tb.basis')}
        scope={scope}
        onScopeChange={setScope}
        exportRows={() =>
          reportTable(headers, [
            ...lines.map((l) => [l.label, ...figures(l.f).map((v) => v / 100)]),
            [tr('books:tb.total'), totals.openingDebit / 100, totals.openingCredit / 100, totals.debit / 100, totals.credit / 100, totals.closingDebit / 100, totals.closingCredit / 100],
          ])
        }
      >
        <KeyFigures
          rows={[
            { label: tr('books:tb.closingDebits'), value: m(totals.closingDebit) },
            { label: tr('books:tb.closingCredits'), value: m(totals.closingCredit) },
            off ? { label: tr('books:tb.unbalanced', { amount: m(Math.abs(off)) }), value: '!', tone: 'bad' as const } : { label: tr('books:tb.balanced'), value: '✓', tone: 'good' as const },
          ]}
        />
        <Segmented
          size="sm"
          options={[
            { value: 'grouped', label: tr('books:tb.grouped') },
            { value: 'detailed', label: tr('books:tb.detailed') },
          ]}
          value={layout}
          onChange={setLayout}
          style={{ alignSelf: 'flex-start' }}
        />
        <ReportSection title={tr('books:hub.trialBalance')}>
          {/* The same columns as the export: opening, the period's debits and credits, closing. */}
          <DataTable
            headers={headers}
            rows={lines.map((l) => [l.label, ...figures(l.f).map(amount)])}
            widths={[1.8, 1, 1, 1, 1, 1, 1]}
            strong={lines.flatMap((l, i) => (l.strong ? [i] : []))}
            onRowPress={(i) => {
              const key = lines[i]?.key;
              if (key) openLedger(key);
            }}
            canPress={(i) => !!lines[i]?.key}
            rowLabel={(i) => lines[i]?.label.trim() ?? ''}
            total={[tr('books:tb.total'), m(totals.openingDebit), m(totals.openingCredit), m(totals.debit), m(totals.credit), m(totals.closingDebit), m(totals.closingCredit)]}
          />
        </ReportSection>
      </ReportShell>
    </>
  );
}
