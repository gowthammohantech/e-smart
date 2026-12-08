import type { PlanTier } from '@esmart/core/types';

/**
 * Which kinds of record a business's plan can hold, so a connector reads only those. Free is the sales side:
 * customers, items and sales invoices. A kind a connector can't read yet is simply not read; when a plan gains
 * one (suppliers and bills on Pro, say), it is added here and to the connectors that have it.
 */
export type Wanted = { customers: boolean; items: boolean; salesInvoices: boolean };

export function wantedFor(_plan: PlanTier): Wanted {
  // Every plan sells; the paid plans add the buying side, which no connector reads yet.
  return { customers: true, items: true, salesInvoices: true };
}
