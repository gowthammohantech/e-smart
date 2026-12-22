import { useTranslation } from 'react-i18next';
import { Platform } from 'react-native';
import { useRouter } from 'expo-router';
import { useToast } from '@esmart/ui/components/Toast';
import type { Payment } from '@esmart/core/types';
import { api } from '../../remote/api';
import { RemoteError, describeError } from '../../remote/errors';
import { deliverFile } from '../reports/exportFiles';
import { useSingleFlight } from '../../components/useSingleFlight';

const fileName = (number: string) => `${(number || 'payment').replace(/[^A-Za-z0-9._-]+/g, '-')}.pdf`;

/** The server's receipt (money in) or payment voucher (money out) for one payment, as bytes. */
export async function paymentPdf(companyId: string, id: string): Promise<Uint8Array> {
  const { data } = await api.GET('/companies/{companyId}/payments/{id}/receipt', {
    params: { path: { companyId, id } },
    parseAs: 'arrayBuffer',
  });
  if (!data) throw new RemoteError('noPdf', 'The server returned no PDF');
  return new Uint8Array(data as unknown as ArrayBuffer);
}

/**
 * The actions a payment's page offers besides edit and delete: its PDF (downloaded in a browser,
 * handed to the share sheet on a phone, one at a time) and adjusting the advance it left.
 */
export function usePaymentActions(payment: Payment | undefined) {
  const { t: tr } = useTranslation(['sales', 'common']);
  const toast = useToast();
  const router = useRouter();
  const pdf = useSingleFlight();

  const sharePdf = () =>
    payment &&
    pdf.run(async () => {
      try {
        await toast.promise(
          (async () => {
            const bytes = await paymentPdf(payment.companyId, payment.id);
            await deliverFile(fileName(payment.number), bytes, 'application/pdf');
          })(),
          {
            loading: tr('sales:detail.pdfPreparing'),
            success: { text: tr(Platform.OS === 'web' ? 'sales:detail.pdfDownloaded' : 'sales:detail.pdfReady'), detail: fileName(payment.number) },
            error: (err) => `${tr('sales:detail.pdfFailed')} ${describeError(err, tr)}`,
            icon: 'file-pdf-box',
          },
        );
      } catch {
        // The toast has said what went wrong.
      }
    });

  // Not applied here: the adjustment page opens with the party filled in, for the person to choose what goes where.
  const adjustAdvance = () => payment && router.push(adjustRouteFor(payment.partyId, payment.direction) as never);

  return { sharePdf, adjustAdvance, pdfBusy: pdf.busy };
}

/** The server's printed receipt for a receipt entry settled by credit notes (PAY/…, id crc_…), as bytes. */
export async function creditReceiptPdf(companyId: string, id: string): Promise<Uint8Array> {
  const { data } = await api.GET('/companies/{companyId}/credit-receipts/{id}/pdf', {
    params: { path: { companyId, id } },
    parseAs: 'arrayBuffer',
  });
  if (!data) throw new RemoteError('noPdf', 'The server returned no PDF');
  return new Uint8Array(data as unknown as ArrayBuffer);
}

/** A receipt settled by credit notes: its PDF, downloaded in a browser or shared from a phone, one at a time. */
export function useCreditReceiptPdf(receipt: { id: string; number: string } | undefined, companyId: string) {
  const { t: tr } = useTranslation(['sales', 'common']);
  const toast = useToast();
  const pdf = useSingleFlight();
  const sharePdf = () =>
    receipt &&
    pdf.run(async () => {
      try {
        await toast.promise(
          (async () => {
            const bytes = await creditReceiptPdf(companyId, receipt.id);
            await deliverFile(fileName(receipt.number), bytes, 'application/pdf');
          })(),
          {
            loading: tr('sales:detail.pdfPreparing'),
            success: { text: tr(Platform.OS === 'web' ? 'sales:detail.pdfDownloaded' : 'sales:detail.pdfReady'), detail: fileName(receipt.number) },
            error: (err) => `${tr('sales:detail.pdfFailed')} ${describeError(err, tr)}`,
            icon: 'file-pdf-box',
          },
        );
      } catch {
        // The toast has said what went wrong.
      }
    });
  return { sharePdf, pdfBusy: pdf.busy };
}

/** The adjustment page for a party, nothing chosen on it: a payment made is the supplier side. */
export function adjustRouteFor(partyId: string, direction: Payment['direction']): string {
  return `/(app)/receipts/adjust?partyId=${partyId}${direction === 'paid' ? '&side=supplier' : ''}`;
}
