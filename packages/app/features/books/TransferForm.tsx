import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { KeyboardAvoidingView, Platform, ScrollView, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Button } from '@esmart/ui/components/Button';
import { FormActions } from '@esmart/ui/components/ActionBar';
import { Card } from '@esmart/ui/components/Card';
import { AmountField, PickerField, TextField } from '@esmart/ui/components/Field';
import { FieldRow, FormContainer, FormSection } from '@esmart/ui/components/Layout';
import { ListRow } from '@esmart/ui/components/ListRow';
import { DateField } from '@esmart/ui/components/pickers/DateField';
import { SelectSheet } from '@esmart/ui/components/pickers/SelectSheet';
import { Text } from '@esmart/ui/components/Text';
import { SHOW_SCROLLBAR, useIsDesktop } from '@esmart/ui/theme/breakpoints';
import { formatDate, nowISO, today } from '@esmart/core/lib/date';
import { formatMoney } from '@esmart/core/lib/format';
import { fromMajor, money, toMajor } from '@esmart/core/lib/money';
import { uid } from '@esmart/core/lib/id';
import { defaultTransferType, TRANSFER_TYPES } from '@esmart/core/domain/ledger/voucherRules';
import type { TransferType, Voucher } from '@esmart/core/types';
import { CardRowsSkeleton } from '../../components/ScreenSkeleton';
import { useDirty } from '../../components/useDirty';
import { useServerSave } from '../../components/useServerSave';
import { useVoucherPages } from '../../remote/queries';
import { useAppStore } from '../../store/appStore';
import { useActiveCompany, useBaseCurrency, useDefaultBranchId, usePaymentAccounts } from '../../store/selectors';
import { inactiveChoice } from '../payments/accountChoice';

const PAY = 'pay:';

/**
 * A posted contra this form can show as it is: one cash or bank account in, one out, the same amount,
 * nothing on the lines beyond that. Any other contra (more lines, a cost centre, a line's own note) is
 * edited on the voucher grid, which can hold it.
 */
export function isSimpleTransfer(v: Voucher): boolean {
  if (v.kind !== 'contra' || v.status !== 'posted' || v.lines.length !== 2) return false;
  const into = v.lines.find((l) => l.debit.minor > 0 && !l.credit.minor);
  const out = v.lines.find((l) => l.credit.minor > 0 && !l.debit.minor);
  return (
    !!into &&
    !!out &&
    into.debit.minor === out.credit.minor &&
    into.account.startsWith(PAY) &&
    out.account.startsWith(PAY) &&
    v.lines.every((l) => !l.narration && !l.costCentreId)
  );
}

/**
 * The transfer entry: money from one cash or bank account to another (a deposit, a withdrawal, a
 * transfer between banks), posted as a contra voucher. The server checks it as any contra
 * (apps/api/src/modules/books/handlers.ts): cash and bank only, and never more than the account holds.
 * Given a `voucher`, it edits that contra and hands back to `onSaved`; without one it records a new
 * transfer and lists the latest under the form.
 */
export function TransferForm({ voucher, onSaved }: { voucher?: Voucher; onSaved?: (id: string) => void }) {
  const t = useTheme();
  const desktop = useIsDesktop();
  const router = useRouter();
  const { t: tr } = useTranslation(['books', 'common']);
  const company = useActiveCompany();
  const baseCurrency = useBaseCurrency();
  const defaultBranchId = useDefaultBranchId();
  const accounts = usePaymentAccounts().filter((a) => a.currency === baseCurrency);
  const saveVoucher = useAppStore((s) => s.saveVoucher);
  const { run: serverSave, saving, blocked } = useServerSave();
  const recent = useVoucherPages({ kind: 'contra', status: 'posted' });

  const into = voucher?.lines.find((l) => l.debit.minor > 0);
  const out = voucher?.lines.find((l) => l.credit.minor > 0);
  const [from, setFrom] = useState<string | undefined>(out?.account.slice(PAY.length));
  const [to, setTo] = useState<string | undefined>(into?.account.slice(PAY.length));
  const [amount, setAmount] = useState(into ? String(toMajor(into.debit)) : '');
  const [date, setDate] = useState(voucher?.date ?? today());
  const [reference, setReference] = useState(voucher?.reference ?? '');
  const [narration, setNarration] = useState(voucher?.narration ?? '');
  // Picked by hand, or (until then) worked out from the two accounts.
  const [typePicked, setTypePicked] = useState<TransferType | undefined>(voucher?.transferType);
  const [transactionId, setTransactionId] = useState(voucher?.transactionId ?? '');
  const [picking, setPicking] = useState<'from' | 'to' | 'type' | null>(null);

  const minor = fromMajor(amount || '0', baseCurrency).minor;
  const nameOf = (id?: string) => accounts.find((a) => a.id === id)?.name;
  const typeOf = (id?: string) => accounts.find((a) => a.id === id)?.type;
  const transferType = typePicked ?? defaultTransferType(typeOf(from), typeOf(to));
  const problem = !from || !to ? tr('books:transfer.pickBoth') : from === to ? tr('books:transfer.same') : minor <= 0 ? tr('books:transfer.noAmount') : null;
  // A contra being edited is saved again only once something on it has changed.
  const changed = useDirty([from, to, amount, date, reference, narration, transferType, transactionId], voucher?.id ?? null);
  const unchanged = !!voucher && !changed;
  // What the narration reads when left empty, shown in its place so it can be kept or changed.
  const defaultNarration = from && to && from !== to ? tr('books:transfer.defaultNarration', { from: nameOf(from), to: nameOf(to) }) : undefined;

  const save = async () => {
    if (problem || unchanged || !from || !to) return;
    const record: Voucher = {
      id: voucher?.id ?? uid('vch'),
      companyId: voucher?.companyId ?? company.id,
      branchId: voucher?.branchId ?? defaultBranchId ?? '',
      kind: 'contra',
      number: voucher?.number ?? '',
      status: 'posted',
      date,
      reference: reference.trim() || undefined,
      transferType,
      transactionId: transactionId.trim() || undefined,
      narration: narration.trim() || defaultNarration,
      lines: [
        { account: `${PAY}${to}`, debit: money(minor, baseCurrency), credit: money(0, baseCurrency) },
        { account: `${PAY}${from}`, debit: money(0, baseCurrency), credit: money(minor, baseCurrency) },
      ],
      createdBy: voucher?.createdBy ?? '',
      createdAt: voucher?.createdAt ?? nowISO(),
    };
    const res = await serverSave(() => saveVoucher(record), tr(voucher ? 'books:vouchers.saved' : 'books:transfer.saved'), { icon: 'bank-transfer', detail: formatMoney(money(minor, baseCurrency)) });
    if (!res) return;
    if (voucher) {
      onSaved?.(res.id ?? record.id);
      return;
    }
    setAmount('');
    setReference('');
    setTransactionId('');
    setNarration('');
    void recent.refetch();
  };

  const typeOptions = TRANSFER_TYPES.map((k) => ({ value: k, label: tr(`books:transfer.types.${k}`) }));
  const options = accounts.map((a) => ({ value: a.id, label: a.name, description: tr(a.type === 'cash' ? 'books:group.cashInHand' : 'books:group.bankAccounts'), ...inactiveChoice(tr, a) }));
  const rows = recent.rows.slice(0, 10);

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <FormContainer wide>
        <ScrollView contentContainerStyle={{ padding: t.spacing.lg, paddingBottom: t.spacing.xxxl, gap: t.spacing.lg }} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={SHOW_SCROLLBAR}>
          <Text variant="small" tone="muted">
            {tr('books:transfer.hint')}
          </Text>
          {/* From and to side by side on a desktop, then how it moved, then the amount, date and reference on one row. */}
          <FieldRow>
            <PickerField label={tr('books:transfer.from')} value={nameOf(from)} placeholder={tr('books:transfer.pickAccount')} onPress={() => setPicking('from')} icon="bank-outline" required />
            <PickerField label={tr('books:transfer.to')} value={nameOf(to)} placeholder={tr('books:transfer.pickAccount')} onPress={() => setPicking('to')} icon="bank-outline" required />
          </FieldRow>
          <FieldRow>
            <PickerField label={tr('books:transfer.type')} value={transferType ? tr(`books:transfer.types.${transferType}`) : undefined} placeholder={tr('books:transfer.pickType')} onPress={() => setPicking('type')} icon="swap-horizontal" />
            <TextField label={tr('books:transfer.transactionId')} value={transactionId} onChangeText={setTransactionId} hint={tr('books:transfer.transactionIdHint')} icon="identifier" maxLength={100} autoCapitalize="characters" />
          </FieldRow>
          <FieldRow>
            <AmountField label={tr('books:transfer.amount')} value={amount} onChangeValue={setAmount} currency={baseCurrency} required />
            <DateField label={tr('books:vouchers.date')} value={date} onChange={setDate} maximumDate={new Date()} />
            <TextField label={tr('books:vouchers.reference')} value={reference} onChangeText={setReference} hint={tr('books:transfer.referenceHint')} icon="pound" />
          </FieldRow>
          <TextField label={tr('books:vouchers.narration')} value={narration} onChangeText={setNarration} placeholder={defaultNarration ?? tr('books:vouchers.narrationPlaceholder')} multiline />
          {problem && (from || to || amount) ? (
            <Text variant="caption" tone="bad">
              {problem}
            </Text>
          ) : null}

          {voucher ? null : (
            <FormSection title={tr('books:transfer.recent')} action={<Button title={tr('books:transfer.allContras')} variant="ghost" size="sm" onPress={() => router.push('/(app)/books/vouchers?kind=contra' as never)} />}>
              {/* Not "No transfers yet" while they're on their way. */}
              {!rows.length && recent.isPending ? (
                <Card padded={false}>
                  <CardRowsSkeleton rows={3} kind="list" />
                </Card>
              ) : rows.length ? (
                <Card padded={false}>
                  {rows.map((v, i) => {
                    const vIn = v.lines.find((l) => l.debit.minor > 0);
                    const vOut = v.lines.find((l) => l.credit.minor > 0);
                    const name = (key?: string) => nameOf(key?.replace(/^pay:/, '')) ?? key;
                    return (
                      <ListRow
                        key={v.id}
                        title={`${name(vOut?.account)} → ${name(vIn?.account)}`}
                        subtitle={[v.number, formatDate(v.date), v.transferType && tr(`books:transfer.types.${v.transferType}`), v.transactionId ?? v.reference].filter(Boolean).join(' · ')}
                        right={
                          <Text variant="small" weight="600">
                            {formatMoney(vIn?.debit ?? money(0, baseCurrency))}
                          </Text>
                        }
                        divider={i < rows.length - 1}
                        chevron
                        onPress={() => router.push(`/(app)/books/vouchers/${v.id}` as never)}
                      />
                    );
                  })}
                </Card>
              ) : (
                <Text variant="small" tone="muted">
                  {tr('books:transfer.none')}
                </Text>
              )}
            </FormSection>
          )}
        </ScrollView>
        <View>
          <FormActions>
            <Button title={tr(voucher ? 'books:vouchers.save' : 'books:transfer.save')} onPress={() => void save()} loading={saving} disabled={blocked || !!problem || unchanged} fullWidth={!desktop} shortcut="S" />
          </FormActions>
        </View>
      </FormContainer>
      <SelectSheet
        visible={picking === 'type'}
        onClose={() => setPicking(null)}
        title={tr('books:transfer.pickType')}
        options={typeOptions}
        value={transferType}
        onSelect={(k) => setTypePicked(k as TransferType)}
      />
      <SelectSheet
        visible={picking === 'from' || picking === 'to'}
        onClose={() => setPicking(null)}
        title={tr('books:transfer.pickAccount')}
        options={options.filter((o) => o.value !== (picking === 'from' ? to : from))}
        value={picking === 'from' ? from : to}
        onSelect={(id) => (picking === 'from' ? setFrom(id) : setTo(id))}
      />
    </KeyboardAvoidingView>
  );
}
