import { useLocalSearchParams } from 'expo-router';
import PaymentDetail from '@esmart/app/screens/(app)/payments/[id]';
import { PaymentDetailDesktop } from '../../../src/screens/PaymentDetailDesktop';
import { CreditReceiptDetailDesktop } from '../../../src/screens/CreditReceiptDetailDesktop';
import { useIsDesktop } from '../../../src/layout';

/**
 * A desktop gets its own two-column layout; narrower windows get the phone screen. A receipt entry settled by
 * credit notes (crc_…) has its own, as it has no account, PDF or edit; the phone screen tells them apart itself.
 */
export default function WebPaymentDetail() {
  const desktop = useIsDesktop();
  const { id } = useLocalSearchParams<{ id: string }>();
  if (!desktop) return <PaymentDetail />;
  return id?.startsWith('crc_') ? <CreditReceiptDetailDesktop id={id} /> : <PaymentDetailDesktop />;
}
