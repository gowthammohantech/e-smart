import React from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, View } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { Icon } from '@esmart/ui/components/Icon';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { focusRing, type WebPressState } from '@esmart/ui/theme/interaction';
import { Text } from '@esmart/ui/components/Text';
import { useBreakpoint } from '@esmart/ui/theme/breakpoints';
import { Card } from '@esmart/ui/components/Card';
import { Button } from '@esmart/ui/components/Button';
import { Avatar } from '@esmart/ui/components/Avatar';
import { ConfirmDialog } from '@esmart/ui/components/ConfirmDialog';
import { Cell, DataTable, TABLE_PAGE_SIZE } from '@esmart/ui/components/DataTable';
import { CreditReceiptPending, useCreditReceiptView, type CreditReceiptLine } from '@esmart/app/features/payments/CreditReceiptDetail';
import { detailRouteFor } from '@esmart/app/features/documents/DocumentEditor';
import { formatMoney } from '@esmart/core/lib/format';
import { money } from '@esmart/core/lib/money';
import { formatDate, formatDateTime } from '@esmart/core/lib/date';

const SIDE_WIDTH = 360;

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ flex: 1, minWidth: 140, gap: 4 }}>
      <Text variant="micro" tone="muted" weight="700" style={{ textTransform: 'uppercase', letterSpacing: 0.8 }}>
        {label}
      </Text>
      <Text weight="600" numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

function SectionTitle({ children }: { children: string }) {
  return (
    <Text variant="micro" tone="muted" weight="700" style={{ textTransform: 'uppercase', letterSpacing: 0.8 }}>
      {children}
    </Text>
  );
}

/**
 * A receipt entry settled by a customer's credit notes (PAY/…), laid out for a wide window as any receipt is
 * (PaymentDetailDesktop): the amount and who it is from on top, then the invoices it settled beside the
 * details, the customer and the notes it used. No money moved and nothing was posted, so there is no account
 * or edit; Delete takes the notes' credit back off the invoices. Same data and actions as the phone screen.
 */
export function CreditReceiptDetailDesktop({ id }: { id: string }) {
  const t = useTheme();
  const { t: tr } = useTranslation(['common', 'nav', 'sales', 'books']);
  const router = useRouter();
  const stacked = useBreakpoint() === 'tablet';
  const { query, receipt, party, partyName, documents, notes, canDelete, confirmDelete, setConfirmDelete, deleting, remove, sharePdf, pdfBusy } = useCreditReceiptView(id);
  if (!receipt) return <CreditReceiptPending loading={query.isLoading} />;

  const open = (l: CreditReceiptLine) => router.push(detailRouteFor(l.kind ?? 'invoice', l.id) as never);
  const amountOf = (l: CreditReceiptLine) => money(l.amount, l.currency);
  const details = [
    { label: tr('books:receipts.creditNotes'), value: notes.map((n) => n.number).join(', ') },
    ...(receipt.createdAt ? [{ label: tr('sales:payment.recordedAt'), value: formatDateTime(receipt.createdAt) }] : []),
  ];

  return (
    <View style={{ flex: 1 }}>
      <Stack.Screen
        options={{
          title: receipt.number,
          headerRight: () => (
            <View style={{ flexDirection: 'row', gap: t.spacing.sm }}>
              {canDelete ? <Button title={tr('sales:payment.delete')} variant="danger" icon="trash-can-outline" onPress={() => setConfirmDelete(true)} loading={deleting} disabled={deleting} /> : null}
              <Button title={tr('sales:payment.downloadPdf')} variant="secondary" icon="file-pdf-box" onPress={() => void sharePdf()} loading={pdfBusy} disabled={pdfBusy} />
            </View>
          ),
        }}
      />

      <ScrollView contentContainerStyle={{ paddingHorizontal: t.spacing.lg, paddingBottom: 48, gap: t.spacing.lg, width: '100%' }}>
        {/* The headline: amount, who, and the facts that identify it */}
        <Card style={{ padding: t.spacing.xxl, gap: t.spacing.xl }}>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: t.spacing.xl }}>
            <View style={{ width: 64, height: 64, borderRadius: 32, backgroundColor: t.c.goodSoft, alignItems: 'center', justifyContent: 'center' }}>
              <Icon name="arrow-down" size={30} color={t.c.good} />
            </View>
            <View style={{ flexGrow: 1, flexBasis: 280, gap: 4 }}>
              <SectionTitle>{tr('sales:payment.received')}</SectionTitle>
              <Text variant="display" weight="700" style={{ color: t.c.good }}>
                {formatMoney(receipt.amount)}
              </Text>
              <Text tone="muted">{tr('sales:payment.receivedFrom', { name: partyName })}</Text>
            </View>
          </View>

          <View style={{ height: 1, backgroundColor: t.c.line }} />

          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: t.spacing.xl }}>
            <Fact label={tr('common:table.date')} value={formatDate(receipt.date)} />
            <Fact label={tr('common:table.method')} value={tr('sales:detail.creditApplications.method')} />
            <Fact label={tr('sales:payment.depositedInto')} value="—" />
            <Fact label={tr('books:receipts.creditNotes')} value={notes.length > 1 ? `${notes[0].number} +${notes.length - 1}` : (notes[0]?.number ?? '—')} />
          </View>
        </Card>

        <View style={stacked ? { gap: t.spacing.lg } : { flexDirection: 'row', gap: t.spacing.lg, alignItems: 'flex-start' }}>
          {/* What it settled */}
          <View style={{ flex: stacked ? undefined : 1, gap: t.spacing.md, minWidth: 0 }}>
            <SectionTitle>{tr('sales:payment.appliedTo')}</SectionTitle>
            <DataTable<CreditReceiptLine>
              pageSize={TABLE_PAGE_SIZE}
              scroll={false}
              columns={[
                {
                  key: 'document',
                  header: tr('common:table.number'),
                  flex: 2,
                  // An invoice, or under it (its breakup) a credit note that went on it.
                  render: (l) => (
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.sm }}>
                      <Icon name={l.parts ? 'file-document-outline' : 'file-document-minus-outline'} size={18} color={l.parts ? t.c.primary : t.c.muted} />
                      <Cell weight={l.parts ? '600' : undefined}>{l.number}</Cell>
                    </View>
                  ),
                },
                // The notes that went on it; on a note's row, that it was used as a receipt here.
                {
                  key: 'notes',
                  header: tr('books:receipts.creditNotes'),
                  flex: 2,
                  render: (l) => <Cell tone="muted">{l.parts ? l.others.join(', ') : tr('sales:creditReceipt.usedHere')}</Cell>,
                },
                {
                  key: 'amount',
                  header: tr('common:table.applied'),
                  flex: 1,
                  align: 'right',
                  render: (l) => (
                    <Cell weight="700" mono>
                      {formatMoney(amountOf(l))}
                    </Cell>
                  ),
                },
              ]}
              rows={documents}
              rowKey={(l) => l.key}
              // Each invoice's breakup by credit note, a press away under it.
              subRows={(l) => l.parts ?? []}
              subRowsClosed
              onRowPress={open}
              rowLabel={(l) => tr('sales:payment.openDocument', { number: l.number })}
              footer={{
                document: <Cell weight="700">{tr('sales:payment.totalApplied')}</Cell>,
                amount: (
                  <Cell weight="700" mono>
                    {formatMoney(receipt.amount)}
                  </Cell>
                ),
              }}
            />

            {/* Nothing moved through a bank or cash account: the notes credited the customer when issued. */}
            <Card variant="flat" style={{ flexDirection: 'row', alignItems: 'center', gap: t.spacing.md }}>
              <Icon name="information-outline" size={20} color={t.c.muted} />
              <Text variant="small" tone="muted" style={{ flex: 1 }}>
                {tr('sales:creditReceipt.noMoney')}
              </Text>
            </Card>
          </View>

          {/* The record, the customer and the notes it used */}
          <View style={{ width: stacked ? undefined : SIDE_WIDTH, gap: t.spacing.lg, minWidth: 0 }}>
            <View style={{ gap: t.spacing.md }}>
              <SectionTitle>{tr('sales:detail.tabDetails')}</SectionTitle>
              <Card style={{ gap: t.spacing.md }}>
                {details.map((r, i) => (
                  <View
                    key={r.label}
                    style={{
                      flexDirection: 'row',
                      justifyContent: 'space-between',
                      gap: t.spacing.md,
                      paddingBottom: i < details.length - 1 ? t.spacing.md : 0,
                      borderBottomWidth: i < details.length - 1 ? 1 : 0,
                      borderBottomColor: t.c.line,
                    }}
                  >
                    <Text variant="small" tone="muted">
                      {r.label}
                    </Text>
                    <Text variant="small" weight="600" style={{ flexShrink: 1, textAlign: 'right' }}>
                      {r.value}
                    </Text>
                  </View>
                ))}
              </Card>
            </View>

            {party ? (
              <View style={{ gap: t.spacing.md }}>
                <SectionTitle>{tr('common:table.customer')}</SectionTitle>
                <Pressable
                  onPress={() => router.push(`/(app)/parties/customers/${party.id}`)}
                  accessibilityRole="link"
                  accessibilityLabel={party.name}
                  style={(state) => {
                    const { hovered, focused } = state as WebPressState;
                    return [
                      {
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: t.spacing.md,
                        padding: t.spacing.lg,
                        borderRadius: t.radius.lg,
                        backgroundColor: hovered ? t.c.card2 : t.c.card,
                        borderWidth: t.scheme === 'dark' ? 1 : 0,
                        borderColor: t.c.line,
                      },
                      focusRing(t, focused),
                    ];
                  }}
                >
                  <Avatar name={party.name} size={44} />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text weight="600" numberOfLines={1}>
                      {party.name}
                    </Text>
                    <Text variant="caption" tone="muted" numberOfLines={1}>
                      {party.phone ?? party.email ?? party.code}
                    </Text>
                  </View>
                  <Icon name="chevron-right" size={20} color={t.c.muted} />
                </Pressable>
              </View>
            ) : null}

            <View style={{ gap: t.spacing.md }}>
              <SectionTitle>{tr('sales:creditReceipt.notesUsed')}</SectionTitle>
              <Card padded={false}>
                {notes.map((n, i) => (
                  <Pressable
                    key={n.id}
                    onPress={() => open(n)}
                    accessibilityRole="link"
                    accessibilityLabel={tr('sales:payment.openDocument', { number: n.number })}
                    style={(state) => {
                      const { hovered, focused } = state as WebPressState;
                      return [
                        {
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: t.spacing.md,
                          paddingHorizontal: t.spacing.lg,
                          paddingVertical: t.spacing.md,
                          borderBottomWidth: i < notes.length - 1 ? 1 : 0,
                          borderBottomColor: t.c.line,
                          backgroundColor: hovered ? t.c.card2 : 'transparent',
                        },
                        focusRing(t, focused),
                      ];
                    }}
                  >
                    <Icon name="file-document-minus-outline" size={18} color={t.c.primary} />
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text variant="small" weight="600">
                        {n.number}
                      </Text>
                      <Text variant="caption" tone="muted" numberOfLines={1}>
                        {tr('sales:creditReceipt.onInvoices', { invoices: n.others.join(', ') })}
                      </Text>
                    </View>
                    <Text variant="small" weight="700">
                      {formatMoney(amountOf(n))}
                    </Text>
                    <Icon name="chevron-right" size={18} color={t.c.muted} />
                  </Pressable>
                ))}
              </Card>
            </View>
          </View>
        </View>
      </ScrollView>

      <ConfirmDialog
        visible={confirmDelete}
        title={tr('sales:payment.deleteTitle')}
        message={tr('sales:creditReceipt.deleteMessage')}
        confirmLabel={tr('sales:payment.delete')}
        destructive
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => void remove()}
      />
    </View>
  );
}
