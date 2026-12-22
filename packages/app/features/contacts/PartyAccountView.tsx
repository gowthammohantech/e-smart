import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Button } from '@esmart/ui/components/Button';
import { Card } from '@esmart/ui/components/Card';
import { EmptyState } from '@esmart/ui/components/EmptyState';
import { ListRow } from '@esmart/ui/components/ListRow';
import { Text } from '@esmart/ui/components/Text';
import { Cell, DataTable, TABLE_PAGE_SIZE, TABLE_PAGE_SIZES } from '@esmart/ui/components/DataTable';
import { Segmented } from '@esmart/ui/components/Field';
import { useIsDesktop } from '@esmart/ui/theme/breakpoints';
import { seriesColor } from '@esmart/ui/theme/chartColors';
import { documentKindLabel, paymentMethodLabel } from '@esmart/core/labels';
import { formatDate } from '@esmart/core/lib/date';
import { formatMoney } from '@esmart/core/lib/format';
import type { Money } from '@esmart/core/lib/money';
import type { DocumentKind, Party, PaymentMethod } from '@esmart/core/types';
import { usePartyStatement } from '../../remote/parties';
import { useDocumentPages } from '../../remote/queries';
import { useDocuments } from '../../store/selectors';
import { detailRouteFor } from '../documents/DocumentEditor';
import { describeError } from '../../remote/errors';
import { ReportSkeleton } from '../../components/ScreenSkeleton';

type Entry = NonNullable<ReturnType<typeof usePartyStatement>['data']>['entries'] extends (infer E)[] | undefined ? E : never;
type Group = 'billed' | 'debit' | 'credit' | 'returns' | 'payments' | 'other';
/** All: every line in order, with the balance after each; then a tab per kind. */
type TabKey = 'all' | Group;

/** Which table each line goes in. */
const GROUP_OF: Record<string, Group> = {
  invoice: 'billed',
  openingInvoice: 'billed',
  purchaseBill: 'billed',
  openingBill: 'billed',
  debitNote: 'debit',
  supplierDebitNote: 'debit',
  creditNote: 'credit',
  supplierCreditNote: 'credit',
  salesReturn: 'returns',
  purchaseReturn: 'returns',
  receipt: 'payments',
  advanceReceipt: 'payments',
  payment: 'payments',
  refund: 'payments',
  // A credit note used on an invoice from the receipt entry: listed with the receipts.
  creditNoteReceipt: 'payments',
};
const GROUPS: Group[] = ['billed', 'debit', 'credit', 'returns', 'payments', 'other'];
const OWN_KINDS = ['tds', 'receipt', 'advanceReceipt', 'payment', 'refund', 'journal', 'creditNoteReceipt'];
/** A credit note used as a receipt: shown with an amount, but it moves nothing (the note credited the account when issued). */
const isNoteReceipt = (e: { kind?: string }) => e.kind === 'creditNoteReceipt';
/** Every date: the account from its first line, the opening balance at its start. */
const ALL_TIME = { from: '2000-01-01' };

/**
 * A party's whole account on their page: the opening balance, what was invoiced, the debit notes, the
 * credit notes, the returns, and what was received, adding up to the balance; then a tab for each of
 * those, its table line by line with its particulars (taxable value and GST, or how it was paid). The
 * figures are the server's statement's.
 */
/** `owed`: what is still unpaid on their open documents (the party record's outstanding). */
export function PartyAccountView({ party, owed }: { party: Party; owed?: Money }) {
  const t = useTheme();
  const desktop = useIsDesktop();
  const router = useRouter();
  const { t: tr } = useTranslation(['contacts', 'common', 'books', 'sales']);
  const statement = usePartyStatement(party.id, ALL_TIME);
  const [picked, setPicked] = useState<TabKey | undefined>();
  // Back on the page after adjusting an advance, recording a receipt or raising a note: read it again.
  // The first focus is the page opening, which reads it already.
  const refetchStatement = statement.refetch;
  const focusedOnce = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (focusedOnce.current) void refetchStatement();
      focusedOnce.current = true;
    }, [refetchStatement]),
  );
  // A supplier's account reads the other way: positive is what we owe them.
  const supplier = party.kind === 'supplier';

  const data = statement.data;
  const lines = (data?.entries ?? []).filter((e) => e.entityType !== 'opening');
  const currency = data?.closingBalance?.currency ?? party.currency;
  const groupOf = (e: Entry): Group => GROUP_OF[e.kind ?? ''] ?? 'other';
  // What a line does to the balance: up for what they owe us more (a customer's debit, a supplier's credit).
  const effect = (e: Entry) => (supplier ? (e.credit?.minor ?? 0) - (e.debit?.minor ?? 0) : (e.debit?.minor ?? 0) - (e.credit?.minor ?? 0));
  // A customer's sales returns bring goods back only (their credit notes carry the money), so the statement
  // leaves them out: their tab lists the returns themselves, with no amount, and the summary doesn't count them.
  const allDocs = useDocuments();
  const salesReturnDocs = allDocs.filter((d) => d.kind === 'salesReturn');
  // Read from the server (this device may not hold them all), with any this device has and any the statement lists.
  const returnPages = useDocumentPages({ kinds: ['salesReturn'], partyId: party.id, sort: 'date' }, !supplier);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = returnPages;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  const live = (status: string) => !['draft', 'requested', 'cancelled', 'rejected'].includes(status);
  const salesReturns: Entry[] = (() => {
    if (supplier) return [];
    const byId = new Map<string, Entry>();
    const add = (id: string, date: string, number: string) =>
      byId.set(id, { date, entityType: 'document', entityId: id, number, kind: 'salesReturn', returnReason: salesReturnDocs.find((d) => d.id === id)?.returnReason } as unknown as Entry);
    for (const d of returnPages.rows) if (d.id && live(d.status ?? '')) add(d.id, d.date ?? '', d.number ?? '');
    for (const d of salesReturnDocs) if (d.partyId === party.id && live(d.status)) add(d.id, d.date, d.number);
    for (const e of lines) if (e.kind === 'salesReturn' && e.entityId && !byId.has(e.entityId)) byId.set(e.entityId, e);
    return [...byId.values()].sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''));
  })();
  const amountless = (g: Group) => g === 'returns' && !supplier;
  // Oldest first from the statement (so each line's running balance follows the one before); each tab shows newest first.
  const rowsOf = (g: Group) => [...(amountless(g) ? salesReturns : lines.filter((e) => groupOf(e) === g))].reverse();
  const totalOf = (g: Group) => (amountless(g) ? 0 : rowsOf(g).reduce((a, e) => a + effect(e), 0));
  const amountOf = (e: Entry) => (isNoteReceipt(e) ? e.amount : e.debit?.minor ? e.debit : e.credit) ?? { minor: 0, currency };

  const typeOf = (e: Entry) =>
    e.kind && OWN_KINDS.includes(e.kind)
      ? tr(`contacts:account.kind.${e.kind}` as 'contacts:account.kind.receipt')
      : e.kind
        ? documentKindLabel(tr, e.kind as DocumentKind, 1)
        : tr(`contacts:statement.type.${e.entityType ?? 'document'}`);
  const particulars = (e: Entry) => {
    // A sales return's line says why the goods came back.
    const reason = (e as Entry & { returnReason?: string }).returnReason;
    if (reason) return tr(`sales:return.reasonOption.${reason}` as never);
    // Its amount is in the credit notes already: said so, as the receipts' total leaves it out.
    // A receipt entry (PAY/…) names the notes it drew on as well.
    if (isNoteReceipt(e))
      return e.receiptId && e.notesUsed
        ? tr('contacts:account.noteReceiptFrom', { notes: e.notesUsed, invoice: e.appliedTo ?? '' })
        : tr('contacts:account.noteReceiptOn', { invoice: e.appliedTo ?? '' });
    return e.taxable
      ? tr('contacts:account.taxableGst', { taxable: formatMoney(e.taxable), tax: formatMoney(e.tax ?? { ...e.taxable, minor: 0 }) })
      : e.method
        ? [paymentMethodLabel(tr, e.method as PaymentMethod), e.reference].filter(Boolean).join(' · ')
        : '';
  };
  const open = (e: Entry) => {
    if (!e.entityId) return;
    // Its own page (an invoice's, a note's, a return's), not the print preview; a TDS line opens its document.
    if (e.entityType === 'document') {
      // A credit note used as a receipt opens the note, which says where it went.
      const kind = (isNoteReceipt(e) ? 'creditNote' : e.kind && !OWN_KINDS.includes(e.kind) ? e.kind : allDocs.find((d) => d.id === e.entityId)?.kind) as DocumentKind | undefined;
      router.push((kind ? detailRouteFor(kind, e.entityId) : `/(app)/documents/${e.entityId}`) as never);
    }
    else if (e.entityType === 'payment') router.push(`/(app)/payments/${e.entityId}` as never);
    else if (e.entityType === 'voucher') router.push(`/(app)/books/vouchers/${e.entityId}` as never);
  };

  const groupInfo: Record<Group, { title: string; label: string; color: string }> = {
    billed: { title: tr(supplier ? 'contacts:account.sections.bills' : 'contacts:account.sections.invoices'), label: tr(supplier ? 'contacts:account.billed' : 'contacts:account.invoiced'), color: seriesColor(t.scheme, 2) },
    debit: { title: tr('contacts:account.debitNotes'), label: tr('contacts:account.debitNotes'), color: seriesColor(t.scheme, 4) },
    credit: { title: tr('contacts:account.creditNotes'), label: tr('contacts:account.creditNotes'), color: seriesColor(t.scheme, 0) },
    // Goods sent back, apart from credit notes (a price cut, no goods).
    returns: { title: tr(supplier ? 'contacts:account.purchaseReturns' : 'contacts:account.salesReturns'), label: tr(supplier ? 'contacts:account.purchaseReturns' : 'contacts:account.salesReturns'), color: seriesColor(t.scheme, 1) },
    payments: { title: tr(supplier ? 'contacts:account.sections.payments' : 'contacts:account.sections.receipts'), label: tr(supplier ? 'contacts:account.paid' : 'contacts:account.received'), color: t.c.good },
    other: { title: tr('contacts:account.other'), label: tr('contacts:account.other'), color: seriesColor(t.scheme, 3) },
  };

  const opening = data?.openingBalance ?? { minor: 0, currency };
  const closing = data?.closingBalance ?? { minor: 0, currency };
  /** A balance in words rather than Dr and Cr: ₹1,280.00 due, or ₹85,025.00 paid ahead. */
  const sided = (m: Money) => {
    if (m.minor === 0) return formatMoney(m);
    const word = m.minor > 0 ? (supplier ? 'contacts:account.side.toPay' : 'contacts:account.side.due') : 'contacts:account.side.ahead';
    return `${formatMoney({ ...m, minor: Math.abs(m.minor) })} ${tr(word)}`;
  };
  // Where things stand, in two plain parts that add up to the balance: what is unpaid on their open
  // documents, and their money with us not used on one yet (advances, and credits over what was owed).
  const unpaid = Math.max(0, owed?.minor ?? 0);
  const held = Math.max(0, unpaid - closing.minor);
  const netWords =
    closing.minor === 0
      ? tr('contacts:account.standing.settled')
      : closing.minor > 0
        ? tr(supplier ? 'contacts:account.standing.youOwe' : 'contacts:account.standing.theyOwe')
        : tr(supplier ? 'contacts:account.standing.theyHold' : 'contacts:account.standing.youHold');
  const netTone = closing.minor > 0 ? (supplier ? 'bad' : 'warn') : 'good';

  const breakdownRow = (key: string, color: string, label: string, sign: string, value: Money | null, count?: number) => (
    <View key={key} style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm, paddingVertical: 6 }}>
      <View style={{ width: 10, height: 10, borderRadius: 3, backgroundColor: color }} />
      <Text variant="small" style={{ flex: 1 }} numberOfLines={1}>
        {label}
      </Text>
      {count ? (
        <Text variant="caption" tone="muted" style={{ fontVariant: ['tabular-nums'] }}>
          {count}
        </Text>
      ) : null}
      <Text variant="small" weight="600" style={{ minWidth: 130, textAlign: 'right', fontVariant: ['tabular-nums'] }}>
        {value ? `${sign ? `${sign} ` : ''}${formatMoney(value)}` : ''}
      </Text>
    </View>
  );

  // Opening, then each kind that has lines (Invoiced and Received always), signed as they move the balance.
  const shownGroups = GROUPS.filter((g) => rowsOf(g).length || g === 'billed' || g === 'payments');
  const summary = (
    <Card style={{ gap: t.spacing.lg }}>
      <Text variant="body" weight="700">
        {tr('contacts:account.summary')}
      </Text>
      <View style={{ flexDirection: desktop ? 'row' : 'column', gap: desktop ? t.spacing.xl : t.spacing.lg }}>
        <View style={{ flex: 1 }}>
          {/* Only a party that has an opening balance: a new one has none, the form no longer taking it. */}
          {opening.minor !== 0 ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm, paddingVertical: 6 }}>
              <View style={{ width: 10, height: 10, borderRadius: 3, backgroundColor: t.c.muted }} />
              <Text variant="small" style={{ flex: 1 }}>
                {tr('contacts:account.opening')}
              </Text>
              <Text variant="small" weight="600" style={{ minWidth: 130, textAlign: 'right', fontVariant: ['tabular-nums'] }}>
                {sided(opening)}
              </Text>
            </View>
          ) : null}
          {shownGroups.map((g) => {
            const total = totalOf(g);
            // A customer's sales returns carry no amount here: listed with their count, the amount left blank.
            // Counted as they move the balance: credit notes used as receipts are in the credit notes' line already.
            return breakdownRow(g, groupInfo[g].color, groupInfo[g].label, total < 0 ? '−' : '+', amountless(g) ? null : { minor: Math.abs(total), currency }, rowsOf(g).filter((e) => !isNoteReceipt(e)).length);
          })}
          <View style={{ height: 1, backgroundColor: t.c.line, marginVertical: t.spacing.xs }} />
          <View style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 6 }}>
            <Text variant="small" weight="700" style={{ flex: 1 }}>
              {tr('contacts:account.balance')}
            </Text>
            <Text variant="small" weight="700" style={{ fontVariant: ['tabular-nums'] }}>
              {sided(closing)}
            </Text>
          </View>
        </View>
        {/* The answer in plain words: what is unpaid, their money with us, and so who owes whom overall. */}
        <View
          style={{
            width: desktop ? 320 : undefined,
            gap: t.spacing.sm,
            padding: t.spacing.lg,
            borderRadius: t.radius.md,
            backgroundColor: t.c.card2,
          }}
        >
          <Text variant="caption" tone="muted" weight="600" style={{ textTransform: 'uppercase', letterSpacing: 0.6 }}>
            {tr('contacts:account.standing.title')}
          </Text>
          <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: t.spacing.sm }}>
            <Text variant="small" style={{ flex: 1 }}>
              {tr(supplier ? 'contacts:account.standing.unpaidBills' : 'contacts:account.standing.unpaidInvoices')}
            </Text>
            <Text variant="small" weight="700" tone={unpaid > 0 ? (supplier ? 'bad' : 'warn') : undefined} style={{ fontVariant: ['tabular-nums'] }}>
              {formatMoney({ minor: unpaid, currency })}
            </Text>
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: t.spacing.sm }}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text variant="small">
                {tr(supplier ? 'contacts:account.standing.yourMoney' : 'contacts:account.standing.theirMoney')}
              </Text>
              <Text variant="caption" tone="muted">
                {tr(supplier ? 'contacts:account.standing.yourMoneyHint' : 'contacts:account.standing.theirMoneyHint')}
              </Text>
            </View>
            <Text variant="small" weight="700" tone={held > 0 ? 'good' : undefined} style={{ fontVariant: ['tabular-nums'] }}>
              {formatMoney({ minor: held, currency })}
            </Text>
          </View>
          <View style={{ height: 1, backgroundColor: t.c.line, marginVertical: t.spacing.xs }} />
          <Text variant="small" weight="600">
            {netWords}
          </Text>
          <Text variant="h2" weight="700" tone={netTone} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7} style={{ fontVariant: ['tabular-nums'] }}>
            {formatMoney({ ...closing, minor: Math.abs(closing.minor) })}
          </Text>
          {/* Both at once: their money could clear what is unpaid, one tap away. */}
          {!supplier && unpaid > 0 && held > 0 ? (
            <View style={{ gap: t.spacing.sm, marginTop: t.spacing.xs }}>
              <Text variant="caption" tone="muted">
                {tr('contacts:account.standing.adjustHint')}
              </Text>
              <Button title={tr('contacts:account.standing.adjust')} icon="swap-horizontal" variant="secondary" size="sm" onPress={() => router.push(`/(app)/receipts/adjust?partyId=${party.id}` as never)} />
            </View>
          ) : null}
        </View>
      </View>
    </Card>
  );

  const table = (g: Group) => {
    const rows = rowsOf(g);
    const total = totalOf(g);
    return (
      <View key={g} style={{ gap: t.spacing.sm }}>
        {/* What the tab's lines come to, beside its colour in the summary. None for sales returns. */}
        {amountless(g) ? null : (
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: t.spacing.sm }}>
          <View style={{ width: 10, height: 10, borderRadius: 3, backgroundColor: groupInfo[g].color }} />
          <Text variant="small" tone="muted">
            {tr('contacts:account.tabTotal')}
          </Text>
          <Text variant="small" weight="700" style={{ fontVariant: ['tabular-nums'] }}>
            {formatMoney({ minor: Math.abs(total), currency })}
          </Text>
        </View>
        )}
        {desktop ? (
          <DataTable
            scroll={false}
            pageSize={TABLE_PAGE_SIZE}
            pageSizeOptions={TABLE_PAGE_SIZES}
            alwaysPaged
            tableKey={`party-account-${g}`}
            rows={rows}
            // A credit note shows once as itself and once per invoice it was a receipt on.
            rowKey={(e) => `${e.entityType}-${e.entityId}-${e.number}-${e.kind}-${rows.indexOf(e)}`}
            rowLabel={(e) => e.number ?? ''}
            onRowPress={open}
            columns={[
              { key: 'date', header: tr('common:table.date'), width: 120, render: (e) => <Cell tone="muted">{e.date ? formatDate(e.date) : ''}</Cell> },
              { key: 'number', header: tr('common:table.number'), width: 170, render: (e) => <Cell weight="600">{e.number ?? ''}</Cell> },
              { key: 'type', header: tr('common:table.type'), width: 150, render: (e) => <Cell tone="muted">{typeOf(e)}</Cell> },
              { key: 'particulars', header: tr('contacts:account.particulars'), flex: 1, render: (e) => <Cell tone="muted">{particulars(e)}</Cell> },
              // No amount column for sales returns: they carry none here.
              ...(amountless(g) ? [] : [{ key: 'amount', header: tr('common:table.amount'), width: 150, align: 'right' as const, render: (e: Entry) => <Cell weight="700" mono>{formatMoney(amountOf(e))}</Cell> }]),
            ]}
          />
        ) : (
          <Card padded={false}>
            {rows.map((e, i) => (
              <ListRow
                key={`${e.entityType}-${e.entityId}-${e.number}-${e.kind}-${i}`}
                title={e.number ?? ''}
                subtitle={[e.date ? formatDate(e.date) : '', typeOf(e), particulars(e)].filter(Boolean).join(' · ')}
                right={
                  amountless(g) ? undefined : (
                    <Text variant="small" weight="700" style={{ fontVariant: ['tabular-nums'] }}>
                      {formatMoney(amountOf(e))}
                    </Text>
                  )
                }
                chevron
                divider={i < rows.length - 1}
                onPress={() => open(e)}
              />
            ))}
          </Card>
        )}
      </View>
    );
  };

  // All: the statement, newest first down to the opening, each line with its type (in its colour), debit,
  // credit and the balance after it; the footer the totals and the net balance.
  // A customer's sales returns sit among the lines on their dates, amount and balance blank: they move nothing.
  const extraReturns = salesReturns.filter((r) => !lines.some((e) => e.entityId === r.entityId));
  const entries = (data?.entries ?? []).reduce<Entry[]>((out, e) => {
    // No opening row for a party without an opening balance.
    if (e.entityType === 'opening' && opening.minor === 0) return out;
    if (e.entityType !== 'opening') out.push(...extraReturns.filter((r) => (r.date ?? '') < (e.date ?? '') && !out.includes(r)));
    out.push(e);
    return out;
  }, []);
  entries.push(...extraReturns.filter((r) => !entries.includes(r)));
  // Built oldest first, each line's balance after the one before it; shown newest first, the opening at the foot.
  entries.reverse();
  const totalDebit = lines.reduce((a, e) => a + (e.debit?.minor ?? 0), 0);
  const totalCredit = lines.reduce((a, e) => a + (e.credit?.minor ?? 0), 0);
  const colorOf = (e: Entry) => (e.entityType === 'opening' ? t.c.muted : groupInfo[groupOf(e)].color);
  const typeCell = (e: Entry) => (e.entityType === 'opening' ? tr('contacts:account.opening') : typeOf(e));
  const allTable = (
    <View style={{ gap: t.spacing.sm }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: t.spacing.sm }}>
        <Text variant="small" tone="muted">
          {tr('contacts:account.balance')}
        </Text>
        <Text variant="small" weight="700" style={{ fontVariant: ['tabular-nums'] }}>
          {sided(closing)}
        </Text>
      </View>
      {desktop ? (
        <DataTable
          scroll={false}
          pageSize={TABLE_PAGE_SIZE}
          pageSizeOptions={TABLE_PAGE_SIZES}
          alwaysPaged
          tableKey="party-account-all"
          // Wider than the page beside the side panel: its bar shows it scrolls to the running balance.
          scrollbarId="party-account-all"
          rows={entries}
          rowKey={(e) => `${e.entityType}-${e.entityId}-${e.number}-${entries.indexOf(e)}`}
          rowLabel={(e) => e.number ?? tr('contacts:account.opening')}
          canPress={(e) => e.entityType !== 'opening'}
          onRowPress={open}
          columns={[
            { key: 'date', header: tr('common:table.date'), width: 120, render: (e) => <Cell tone="muted">{e.date ? formatDate(e.date) : ''}</Cell> },
            {
              key: 'type',
              header: tr('common:table.type'),
              width: 170,
              render: (e) => (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <View style={{ width: 9, height: 9, borderRadius: 2, backgroundColor: colorOf(e) }} />
                  <Cell weight={e.entityType === 'opening' ? '600' : '400'}>{typeCell(e)}</Cell>
                </View>
              ),
            },
            { key: 'number', header: tr('common:table.number'), width: 160, render: (e) => <Cell weight="600">{e.entityType === 'opening' ? '' : (e.number ?? '')}</Cell> },
            { key: 'particulars', header: tr('contacts:account.particulars'), flex: 1, render: (e) => <Cell tone="muted">{particulars(e)}</Cell> },
            { key: 'debit', header: tr('books:accounts.debitSide'), width: 130, align: 'right', render: (e) => <Cell mono>{e.debit?.minor ? formatMoney(e.debit) : ''}</Cell> },
            { key: 'credit', header: tr('books:accounts.creditSide'), width: 130, align: 'right', render: (e) => <Cell mono>{e.credit?.minor ? formatMoney(e.credit) : ''}</Cell> },
            { key: 'balance', header: tr('contacts:account.runningBalance'), width: 190, align: 'right', render: (e) => <Cell weight="600" mono>{e.balance ? sided(e.balance) : ''}</Cell> },
          ]}
          footer={{
            particulars: <Cell weight="700">{tr('contacts:account.balance')}</Cell>,
            debit: <Cell weight="700" mono>{formatMoney({ minor: totalDebit, currency })}</Cell>,
            credit: <Cell weight="700" mono>{formatMoney({ minor: totalCredit, currency })}</Cell>,
            balance: <Cell weight="700" mono>{sided(closing)}</Cell>,
          }}
        />
      ) : (
        <Card padded={false}>
          {entries.map((e, i) => (
            <ListRow
              key={`${e.entityType}-${e.entityId}-${e.number}-${i}`}
              title={e.entityType === 'opening' ? typeCell(e) : `${typeCell(e)} · ${e.number ?? ''}`}
              subtitle={[e.date ? formatDate(e.date) : '', particulars(e)].filter(Boolean).join(' · ')}
              right={
                <View style={{ alignItems: 'flex-end' }}>
                  <Text variant="small" weight="600" tone={isNoteReceipt(e) ? 'muted' : undefined} style={{ fontVariant: ['tabular-nums'] }}>
                    {e.debit?.minor ? `+ ${formatMoney(e.debit)}` : e.credit?.minor ? `− ${formatMoney(e.credit)}` : isNoteReceipt(e) && e.amount ? formatMoney(e.amount) : ''}
                  </Text>
                  <Text variant="caption" tone="muted" style={{ fontVariant: ['tabular-nums'] }}>
                    {e.balance ? sided(e.balance) : ''}
                  </Text>
                </View>
              }
              chevron={e.entityType !== 'opening'}
              divider={i < entries.length - 1}
              onPress={e.entityType === 'opening' ? undefined : () => open(e)}
            />
          ))}
        </Card>
      )}
    </View>
  );

  if (statement.isLoading || statement.isPlaceholderData) return <ReportSkeleton />;
  if (statement.isError) {
    return <EmptyState icon="alert-circle-outline" title={tr('contacts:statement.loadFailed')} message={describeError(statement.error, tr)} actionLabel={tr('common:action.retry')} onAction={() => void statement.refetch()} />;
  }
  // All first, then a tab for each kind that has lines, with how many; All until one is picked.
  const kinds = GROUPS.filter((g) => rowsOf(g).length);
  const tab: TabKey | undefined = lines.length || extraReturns.length ? (picked && (picked === 'all' || kinds.includes(picked)) ? picked : 'all') : undefined;
  return (
    <View style={{ gap: t.spacing.xl }}>
      {summary}
      {tab ? (
        <View style={{ gap: t.spacing.md }}>
          <View style={{ alignSelf: desktop ? 'flex-start' : 'stretch', maxWidth: '100%' }}>
            <Segmented
              size="sm"
              options={[
                { value: 'all' as TabKey, label: `${tr('contacts:account.all')} (${lines.length + extraReturns.length})` },
                ...kinds.map((g) => ({ value: g as TabKey, label: `${groupInfo[g].title} (${rowsOf(g).length})`, color: groupInfo[g].color })),
              ]}
              value={tab}
              onChange={(v) => setPicked(v)}
            />
          </View>
          {tab === 'all' ? allTable : table(tab)}
        </View>
      ) : (
        <EmptyState icon="book-open-outline" title={tr('contacts:account.empty')} compact />
      )}
    </View>
  );
}
