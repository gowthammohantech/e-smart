import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, Pressable, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Stack, useRouter } from 'expo-router';
import type { DocumentKind } from '@esmart/core/types';
import { Icon } from '@esmart/ui/components/Icon';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Text } from '@esmart/ui/components/Text';
import { Card } from '@esmart/ui/components/Card';
import { Button } from '@esmart/ui/components/Button';
import { Avatar } from '@esmart/ui/components/Avatar';
import { EmptyState } from '@esmart/ui/components/EmptyState';
import { ConfirmDialog } from '@esmart/ui/components/ConfirmDialog';
import { useToast } from '@esmart/ui/components/Toast';
import { SHOW_SCROLLBAR } from '@esmart/ui/theme/breakpoints';
import { formatMoney } from '@esmart/core/lib/format';
import { formatDate, formatDateTime } from '@esmart/core/lib/date';
import { money } from '@esmart/core/lib/money';
import { useAppStore } from '../../store/appStore';
import { useCurrentUser, useParty } from '../../store/selectors';
import { queryClient, useCreditReceipt } from '../../remote/queries';
import { deleteCreditReceipt } from '../../remote/documents';
import { describeError } from '../../remote/errors';
import { LoadingView } from '../../components/LoadingView';
import { detailRouteFor } from '../documents/DocumentEditor';
import { useGoBack } from '../../navigation/useGoBack';
import { useCreditReceiptPdf } from './paymentActions';

/**
 * An invoice or a note in a receipt, once, with what went between them and the others on the other side. An
 * invoice carries its breakup by note (`parts`): each note's number and what it gave to that invoice.
 */
export type CreditReceiptLine = {
  /** Unique in its table: an invoice's or note's id, or for a part, the invoice's and the note's together. */
  key: string;
  id: string;
  number: string;
  kind?: DocumentKind;
  amount: number;
  currency: string;
  others: string[];
  parts?: CreditReceiptLine[];
};
type Line = CreditReceiptLine;

/**
 * A receipt by credit notes, for its page on a phone or a desktop: the record, each invoice and each note once,
 * and deleting it (behind a confirm). `receipt` is undefined until it is in, or when it isn't found.
 */
export function useCreditReceiptView(id: string) {
  const { t: tr } = useTranslation(['common', 'nav', 'sales']);
  const goBack = useGoBack();
  const toast = useToast();
  const companyId = useAppStore((s) => s.activeCompanyId);
  // The server lets these roles undo a note's credit.
  const canDelete = ['owner', 'admin', 'accountant'].includes(useCurrentUser()?.role ?? '');
  const query = useCreditReceipt(id);
  const receipt = query.data;
  const party = useParty(receipt?.partyId);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Each invoice once, with the notes that went on it; each note once, with what it gave.
  const sumBy = (key: 'document' | 'note'): Line[] => {
    const lines = new Map<string, Line>();
    for (const a of receipt?.applications ?? []) {
      const lineId = key === 'document' ? a.documentId : a.noteId;
      const line: Line = lines.get(lineId) ?? {
        key: lineId,
        id: lineId,
        number: key === 'document' ? a.documentNumber : a.noteNumber,
        kind: key === 'document' ? (a.documentKind as DocumentKind | undefined) : 'creditNote',
        amount: 0,
        currency: a.amount.currency,
        others: [],
        ...(key === 'document' && { parts: [] }),
      };
      line.amount += a.amount.minor;
      const other = key === 'document' ? a.noteNumber : a.documentNumber;
      if (!line.others.includes(other)) line.others.push(other);
      // On an invoice: what each note gave it, a part each (the same note twice joins its part).
      if (line.parts) {
        const part = line.parts.find((p) => p.id === a.noteId);
        if (part) part.amount += a.amount.minor;
        else line.parts.push({ key: `${lineId}:${a.noteId}`, id: a.noteId, number: a.noteNumber, kind: 'creditNote', amount: a.amount.minor, currency: a.amount.currency, others: [a.documentNumber] });
      }
      lines.set(lineId, line);
    }
    return [...lines.values()];
  };
  const documents = sumBy('document');
  const notes = sumBy('note');
  const partyName = party?.name ?? receipt?.partyName ?? tr('common:placeholder.unknown');

  const remove = async () => {
    if (!receipt) return;
    setConfirmDelete(false);
    setDeleting(true);
    try {
      await toast.promise(
        (async () => {
          await deleteCreditReceipt(companyId, receipt.id);
          // What it changed: the receipts, the invoices and notes, what is left to adjust, the customer's account.
          for (const key of [['moneyIn', companyId], ['document'], ['documents', companyId], ['adjustable', companyId], ['partyStatement', companyId], ['parties', companyId], ['creditReceipt', companyId]]) {
            void queryClient.invalidateQueries({ queryKey: key });
          }
        })(),
        {
          loading: tr('sales:creditReceipt.deleting'),
          success: { text: tr('sales:creditReceipt.deleted'), detail: `${receipt.number} · ${partyName}` },
          error: (err) => describeError(err, tr),
          icon: 'cash-remove',
        },
      );
      goBack('/(app)/receipts');
    } catch {
      // The toast said why.
    } finally {
      setDeleting(false);
    }
  };

  const { sharePdf, pdfBusy } = useCreditReceiptPdf(receipt, companyId);
  return { query, receipt, party, partyName, documents, notes, canDelete, confirmDelete, setConfirmDelete, deleting, remove, sharePdf, pdfBusy };
}

/** Its page while it loads, and when it isn't there (deleted, or another company's). */
export function CreditReceiptPending({ loading }: { loading: boolean }) {
  const { t: tr } = useTranslation(['common', 'nav']);
  if (loading) return <LoadingView />;
  return (
    <View style={{ flex: 1 }}>
      <Stack.Screen options={{ title: tr('nav:title.payment') }} />
      <EmptyState illustration="not-found" icon="cash-remove" title={tr('common:notFound.title')} message={tr('common:notFound.payment')} />
    </View>
  );
}

/**
 * A receipt entry settled by a customer's credit notes (PAY/…), on a phone: laid out as any receipt, with what
 * it was applied to and the notes it used, and its PDF. No money moved and nothing was posted, so there is no
 * account or edit: delete it to take the notes' credit back off the invoices. A desktop has its own layout (web).
 */
export function CreditReceiptDetail({ id }: { id: string }) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const { t: tr } = useTranslation(['common', 'nav', 'sales']);
  const router = useRouter();
  const { query, receipt, party, partyName, documents, notes, canDelete, confirmDelete, setConfirmDelete, deleting, remove, sharePdf, pdfBusy } = useCreditReceiptView(id);
  if (!receipt) return <CreditReceiptPending loading={query.isLoading} />;

  const section = (title: string) => (
    <Text variant="caption" tone="muted" weight="600" style={{ marginTop: t.spacing.xl, marginBottom: t.spacing.sm, textTransform: 'uppercase', letterSpacing: 0.8 }}>
      {title}
    </Text>
  );
  const lineList = (lines: Line[], icon: 'file-document-outline' | 'file-document-minus-outline', caption: (l: Line) => string) => (
    <Card padded={false}>
      {lines.map((l, i) => (
        <Pressable
          key={l.id}
          onPress={() => router.push(detailRouteFor(l.kind ?? 'invoice', l.id) as never)}
          accessibilityRole="button"
          accessibilityLabel={tr('sales:payment.openDocument', { number: l.number })}
          style={({ pressed }) => ({
            flexDirection: 'row',
            alignItems: 'center',
            gap: t.spacing.md,
            padding: t.spacing.lg,
            borderBottomWidth: i < lines.length - 1 ? 0.5 : 0,
            borderBottomColor: t.c.line,
            backgroundColor: pressed ? t.c.card2 : 'transparent',
          })}
        >
          <Icon name={icon} size={20} color={t.c.primary} />
          <View style={{ flex: 1, gap: 2 }}>
            <Text variant="body" weight="600">
              {l.number}
            </Text>
            <Text variant="caption" tone="muted">
              {caption(l)}
            </Text>
          </View>
          <Text variant="body" weight="700">
            {formatMoney(money(l.amount, l.currency))}
          </Text>
          <Icon name="chevron-right" size={18} color={t.c.muted} />
        </Pressable>
      ))}
    </Card>
  );

  return (
    <View style={{ flex: 1 }}>
      <Stack.Screen options={{ title: receipt.number }} />

      <ScrollView contentContainerStyle={{ padding: t.spacing.lg, paddingBottom: 140 + insets.bottom }} showsVerticalScrollIndicator={SHOW_SCROLLBAR}>
        <Card style={{ alignItems: 'center', gap: t.spacing.sm, paddingVertical: t.spacing.xxl }}>
          <View style={{ width: 56, height: 56, borderRadius: 28, backgroundColor: t.c.goodSoft, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="arrow-down" size={27} color={t.c.good} />
          </View>
          <Text variant="h1" weight="700" tone="good">
            {formatMoney(receipt.amount)}
          </Text>
          <Text variant="small" tone="muted">
            {tr('sales:payment.receivedFrom', { name: partyName })}
          </Text>
        </Card>

        <Card style={{ marginTop: t.spacing.md, gap: t.spacing.md }}>
          {[
            { label: tr('common:table.date'), value: formatDate(receipt.date) },
            { label: tr('common:table.method'), value: tr('sales:detail.creditApplications.method') },
            { label: tr('sales:creditReceipt.notesUsed'), value: notes.map((n) => n.number).join(', ') },
            ...(receipt.createdAt ? [{ label: tr('sales:payment.recordedAt'), value: formatDateTime(receipt.createdAt) }] : []),
          ].map((r) => (
            <View key={r.label} style={{ flexDirection: 'row', justifyContent: 'space-between', gap: t.spacing.md }}>
              <Text variant="small" tone="muted">
                {r.label}
              </Text>
              <Text variant="small" weight="600" style={{ flexShrink: 1, textAlign: 'right' }}>
                {r.value}
              </Text>
            </View>
          ))}
        </Card>

        {/* Nothing moved through a bank or cash account: the notes credited the customer when issued. */}
        <Card variant="flat" style={{ marginTop: t.spacing.md, flexDirection: 'row', alignItems: 'center', gap: t.spacing.md }}>
          <Icon name="information-outline" size={20} color={t.c.muted} />
          <Text variant="small" tone="muted" style={{ flex: 1 }}>
            {tr('sales:creditReceipt.noMoney')}
          </Text>
        </Card>

        {party ? (
          <Card
            onPress={() => router.push(`/(app)/parties/customers/${party.id}`)}
            style={{ marginTop: t.spacing.md, flexDirection: 'row', alignItems: 'center', gap: t.spacing.md }}
          >
            <Avatar name={party.name} size={40} />
            <View style={{ flex: 1, gap: 2 }}>
              <Text variant="body" weight="600">
                {party.name}
              </Text>
              <Text variant="caption" tone="muted">
                {party.phone ?? party.email ?? party.code}
              </Text>
            </View>
            <Icon name="chevron-right" size={18} color={t.c.muted} />
          </Card>
        ) : null}

        {section(tr('sales:payment.appliedTo'))}
        {lineList(documents, 'file-document-outline', (l) => tr('sales:creditReceipt.fromNotes', { notes: l.others.join(', ') }))}

        {section(tr('sales:creditReceipt.notesUsed'))}
        {lineList(notes, 'file-document-minus-outline', (l) => tr('sales:creditReceipt.onInvoices', { invoices: l.others.join(', ') }))}
      </ScrollView>

      {/* The same order as any receipt: the PDF, then delete. */}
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
          flexDirection: 'row',
          gap: t.spacing.sm,
        }}
      >
        <Button
          title={tr(Platform.OS === 'web' ? 'sales:payment.downloadPdf' : 'sales:payment.sharePdf')}
          variant="secondary"
          icon="file-pdf-box"
          onPress={() => void sharePdf()}
          loading={pdfBusy}
          disabled={pdfBusy}
          style={{ flex: 1 }}
        />
        {canDelete ? (
          <Button title={tr('sales:payment.delete')} variant="danger" icon="trash-can-outline" onPress={() => setConfirmDelete(true)} loading={deleting} disabled={deleting} style={{ flex: 1 }} />
        ) : null}
      </View>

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
