import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';
import { useTheme } from '@esmart/ui/theme/ThemeProvider';
import { Icon } from '@esmart/ui/components/Icon';
import { Text } from '@esmart/ui/components/Text';
import { Button } from '@esmart/ui/components/Button';
import { Sheet } from '@esmart/ui/components/Sheet';
import { AmountField } from '@esmart/ui/components/Field';
import { DateField } from '@esmart/ui/components/pickers/DateField';
import { fromMajor, money, type Money } from '@esmart/core/lib/money';
import { formatMoney, toAmountInput } from '@esmart/core/lib/format';
import { today } from '@esmart/core/lib/date';
import { uid } from '@esmart/core/lib/id';
import type { BusinessDocument, Payment, PaymentMethod } from '@esmart/core/types';
import { useServerSave } from '../../components/useServerSave';
import { useAppStore } from '../../store/appStore';
import { useBaseCurrency, usePaymentAccounts } from '../../store/selectors';
import { useServerAccountBalances } from '../../remote/queries';
import { isInactiveAccount } from './accountChoice';

const METHOD_FOR: Record<'cash' | 'bank' | 'wallet', PaymentMethod> = { cash: 'cash', bank: 'bank', wallet: 'wallet' };

/**
 * Pays a customer back the credit left on a credit note: a payment out that settles nothing, no more than
 * the note's balance, prefilled with all of it. No GST of its own (the note carried it). The server keeps
 * the note's balance, and closes it at nothing left. Mounted while open, so each opening offers the
 * balance then.
 */
export function RefundNoteSheet({
  note,
  balance,
  visible,
  onClose,
  onSaved,
}: {
  note: Pick<BusinessDocument, 'id' | 'number' | 'date' | 'companyId' | 'branchId' | 'partyId' | 'currency' | 'exchangeRate'>;
  balance: Money;
  visible: boolean;
  onClose: () => void;
  onSaved?: (id: string) => void;
}) {
  const t = useTheme();
  const { t: tr } = useTranslation(['sales', 'common']);
  const { run: serverSave, saving } = useServerSave();
  const savePayment = useAppStore((s) => s.savePayment);
  const accounts = usePaymentAccounts().filter((a) => a.currency === note.currency || a.type === 'cash');

  // What was left when the refund was sent: the note's balance drops while the sheet is still open for that
  // moment, and checked against it the refund just made would read as more than is left.
  const [sentLeft, setSentLeft] = useState<Money | null>(null);
  const left = sentLeft ?? balance;
  const [amountText, setAmountText] = useState(() => toAmountInput(left));
  const [date, setDate] = useState(today());
  const [accountId, setAccountId] = useState(() => accounts.find((a) => !isInactiveAccount(a))?.id ?? '');

  const amount = fromMajor(amountText || '0', note.currency);
  // Lowered, never raised: no more than the note has left.
  const tooMuch = amount.minor > left.minor;
  const early = date < note.date;
  const account = accounts.find((a) => a.id === accountId);
  // Money going out can't exceed what the account holds, as the server checks.
  const baseCurrency = useBaseCurrency();
  const balances = useServerAccountBalances();
  const held = account ? balances?.[account.id] : undefined;
  const short = !saving && sentLeft === null && held !== undefined && Math.round(amount.minor * (note.exchangeRate || 1)) > held;
  const canSave = amount.minor > 0 && !tooMuch && !early && !!account && !short;

  const save = async () => {
    if (!canSave || !account) return;
    const refund: Payment = {
      id: uid('pay'),
      companyId: note.companyId,
      branchId: note.branchId,
      number: '',
      direction: 'paid',
      partyId: note.partyId,
      date,
      amount,
      currency: note.currency,
      exchangeRate: note.exchangeRate,
      method: METHOD_FOR[account.type],
      accountId: account.id,
      allocations: [],
      // All of it goes to the credit note it pays back.
      unallocated: { minor: 0, currency: note.currency },
      refundOfNote: note.id,
      refundOfNoteNumber: note.number,
      notes: tr('sales:noteCredit.sheet.note', { number: note.number }),
      attachmentIds: [],
      createdBy: '',
      createdAt: new Date().toISOString(),
    };
    setSentLeft(balance);
    const res = await serverSave(() => savePayment(refund), tr('sales:noteCredit.sheet.saved'), { icon: 'cash-refund' });
    if (!res) {
      setSentLeft(null);
      return;
    }
    onClose();
    onSaved?.(res.id ?? refund.id);
  };

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      title={tr('sales:noteCredit.sheet.title')}
      subtitle={tr('sales:noteCredit.sheet.subtitle', { number: note.number, amount: formatMoney(left) })}
      footer={<Button title={tr('sales:noteCredit.sheet.save')} icon="cash-refund" onPress={() => void save()} loading={saving} disabled={!canSave} fullWidth />}
    >
      {/* Inset as the sheet's title and footer are: the sheet leaves its body's sides to what it holds. */}
      <View style={{ gap: t.spacing.md, paddingHorizontal: t.spacing.lg, paddingTop: t.spacing.sm, paddingBottom: t.spacing.md }}>
        <AmountField
          label={tr('sales:noteCredit.sheet.amount')}
          value={amountText}
          onChangeValue={setAmountText}
          currency={note.currency}
          error={tooMuch ? tr('sales:noteCredit.sheet.tooMuch', { amount: formatMoney(left) }) : undefined}
        />
        <DateField label={tr('common:table.date')} value={date} onChange={setDate} error={early ? tr('sales:noteCredit.sheet.beforeNote') : undefined} />
        <Text variant="caption" tone="muted" weight="600">
          {tr('sales:refund.paidFrom')}
        </Text>
        {short && account ? (
          <Text variant="caption" tone="bad">
            {tr('sales:payment.insufficientInAccount', { account: account.name, balance: formatMoney(money(Math.max(held ?? 0, 0), baseCurrency)) })}
          </Text>
        ) : null}
        {accounts.map((a) => {
          const selected = a.id === accountId;
          // Listed but greyed out: an inactive account pays nothing out.
          const inactive = isInactiveAccount(a);
          return (
            <Pressable
              key={a.id}
              onPress={() => setAccountId(a.id)}
              disabled={inactive}
              accessibilityRole="radio"
              accessibilityState={{ selected, disabled: inactive }}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: t.spacing.md,
                padding: t.spacing.md,
                borderRadius: t.radius.md,
                borderWidth: 1,
                borderColor: selected ? t.c.primary : t.c.line,
                backgroundColor: selected ? t.c.chip : 'transparent',
                opacity: inactive ? 0.5 : 1,
              }}
            >
              <Icon name={a.type === 'cash' ? 'cash' : a.type === 'bank' ? 'bank-outline' : 'wallet-outline'} size={20} color={selected ? t.c.primary : t.c.muted} />
              <Text variant="body" weight={selected ? '600' : '400'} style={{ flex: 1 }}>
                {a.name}
              </Text>
              {inactive ? (
                <Text variant="caption" tone="muted">
                  {tr('common:accountStatus.inactive')}
                </Text>
              ) : null}
              {selected ? <Icon name="check" size={18} color={t.c.primary} /> : null}
            </Pressable>
          );
        })}
        <Text variant="caption" tone="muted" style={{ lineHeight: 18 }}>
          {tr('sales:noteCredit.sheet.hint')}
        </Text>
      </View>
    </Sheet>
  );
}
