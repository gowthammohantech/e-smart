import React from 'react';
import { useTranslation } from 'react-i18next';
import { Stack, useLocalSearchParams } from 'expo-router';
import { EmptyState } from '@esmart/ui/components/EmptyState';
import { VoucherForm } from '../../../../../features/books/VoucherForm';
import { TransferForm, isSimpleTransfer } from '../../../../../features/books/TransferForm';
import { useVouchers } from '../../../../../store/books';
import { useVoucherRecord } from '../../../../../remote/queries';
import { LoadingView } from '../../../../../components/LoadingView';
import { useGoBack } from '../../../../../navigation/useGoBack';

export default function EditVoucher() {
  const { t: tr } = useTranslation(['books', 'common']);
  const goBack = useGoBack();
  const { id } = useLocalSearchParams<{ id: string }>();
  const voucher = useVouchers().find((v) => v.id === id);
  const remote = useVoucherRecord(id);
  // isPending, not isLoading: a query not yet started isn't "not found".
  if (!voucher && !!id && remote.isPending) return <LoadingView variant="items-form" />;
  if (!voucher) return <EmptyState illustration="not-found" icon="file-remove-outline" title={tr('common:notFound.title')} />;
  return (
    <>
      <Stack.Screen options={{ title: voucher.status === 'draft' ? tr('books:vouchers.draftTitle') : voucher.number }} />
      {/* A contra from one account to another opens in the transfer form it was made in; any other on the grid. */}
      {isSimpleTransfer(voucher) ? (
        <TransferForm voucher={voucher} onSaved={() => goBack(`/(app)/books/vouchers/${voucher.id}`)} />
      ) : (
        <VoucherForm voucher={voucher} onSaved={() => goBack(`/(app)/books/vouchers/${voucher.id}`)} />
      )}
    </>
  );
}
