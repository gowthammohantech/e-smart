import React, { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '../../../../store/appStore';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { VoucherForm, voucherKindParam } from '../../../../features/books/VoucherForm';

/** `?kind=journal|contra|gstJournal|tdsChallan` opens the form on that kind, as a menu entry does. */
export default function NewVoucher() {
  const { t: tr } = useTranslation(['books']);
  const router = useRouter();
  // The lines name this business's accounts; a switch (the page stays on web) starts afresh.
  const companyId = useAppStore((st) => st.activeCompanyId);
  const kind = voucherKindParam(useLocalSearchParams<{ kind?: string }>().kind);
  // A new contra is made in the transfer form: from one account, to another, the amount.
  useEffect(() => {
    if (kind === 'contra') router.replace('/(app)/books/transfer' as never);
  }, [kind, router]);
  if (kind === 'contra') return null;
  return (
    <>
      <Stack.Screen options={{ title: kind ? `${tr('books:vouchers.new')} · ${tr(`books:vouchers.kind.${kind}`)}` : tr('books:vouchers.new') }} />
      <VoucherForm key={companyId} onSaved={(id) => router.replace(`/(app)/books/vouchers/${id}` as never)} />
    </>
  );
}
