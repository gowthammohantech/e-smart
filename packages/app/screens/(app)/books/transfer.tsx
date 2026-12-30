import React from 'react';
import { useTranslation } from 'react-i18next';
import { Stack } from 'expo-router';
import { useAppStore } from '../../../store/appStore';
import { TransferForm } from '../../../features/books/TransferForm';

/**
 * The transfer entry, which is also where a new contra voucher is made: money from one cash or bank
 * account to another, posted as a contra (features/books/TransferForm.tsx).
 */
export default function TransferScreen() {
  const { t: tr } = useTranslation(['books']);
  // On web the page stays put across a business switch; the picked accounts belong to the old one.
  const companyId = useAppStore((s) => s.activeCompanyId);
  return (
    <>
      <Stack.Screen options={{ title: tr('books:transfer.title') }} />
      <TransferForm key={companyId} />
    </>
  );
}
