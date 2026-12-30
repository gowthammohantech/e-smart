import type { IconName } from '@esmart/ui/components/Icon';

/**
 * The pages a hub lists that the menu (`menu.ts`) doesn't: the Books hub's ledgers and statements, the
 * Reports hub's reports and the Stock hub's actions. Each hub shows its own list from here, and global
 * search finds them by name, so a page added to a hub is searchable at once. Routes are without route
 * groups, as in `menu.ts`.
 */

export type BooksLinkKey = 'accounts' | 'vouchers' | 'costCentres' | 'trialBalance' | 'profitLoss' | 'balanceSheet' | 'dayBook' | 'integrity' | 'close';

/** The Books hub, in its order; labels are `books:hub.<key>` and `books:hub.<key>Hint`. */
export const BOOKS_LINKS: { key: BooksLinkKey; route: string; icon: IconName }[] = [
  { key: 'accounts', route: '/books/accounts', icon: 'format-list-bulleted-type' },
  { key: 'vouchers', route: '/books/vouchers', icon: 'swap-horizontal' },
  { key: 'costCentres', route: '/books/cost-centres', icon: 'sitemap-outline' },
  { key: 'trialBalance', route: '/books/trial-balance', icon: 'scale-balance' },
  { key: 'profitLoss', route: '/books/profit-loss', icon: 'chart-line' },
  { key: 'balanceSheet', route: '/books/balance-sheet', icon: 'file-table-outline' },
  { key: 'dayBook', route: '/books/day-book', icon: 'calendar-text-outline' },
  { key: 'integrity', route: '/books/integrity', icon: 'shield-check-outline' },
  { key: 'close', route: '/books/close', icon: 'lock-outline' },
];

export type ReportId =
  | 'salesSummary'
  | 'purchaseSummary'
  | 'expenseSummary'
  | 'receivables'
  | 'payables'
  | 'stock'
  | 'taxSummary'
  | 'payments'
  | 'advances'
  | 'profit'
  | 'tdsRegister'
  | 'tdsPayable'
  | 'tdsReceivable'
  | 'tds26q'
  | 'tdsChallans'
  | 'tcsRegister'
  | 'tcsPayable'
  | 'msmePayables';

/** Each report's route key (`/reports/<key>`), its catalogue entry under `reports:report.<id>`, and its icon. */
export const REPORTS: {
  key: string;
  id: ReportId;
  icon: IconName;
  /** Listed under "TDS & TCS" rather than with the rest; not in the free version. */
  tax?: boolean;
}[] = [
  { key: 'sales-summary', id: 'salesSummary', icon: 'trending-up' },
  { key: 'purchase-summary', id: 'purchaseSummary', icon: 'cart-outline' },
  { key: 'expense-summary', id: 'expenseSummary', icon: 'receipt-text-outline' },
  { key: 'receivables', id: 'receivables', icon: 'clock-alert-outline' },
  { key: 'payables', id: 'payables', icon: 'file-clock-outline' },
  { key: 'stock', id: 'stock', icon: 'warehouse' },
  { key: 'tax-summary', id: 'taxSummary', icon: 'percent-outline' },
  { key: 'payments', id: 'payments', icon: 'cash-sync' },
  { key: 'advances', id: 'advances', icon: 'cash-clock' },
  { key: 'profit', id: 'profit', icon: 'chart-line' },
  { key: 'msme-payables', id: 'msmePayables', icon: 'timer-sand' },
  { key: 'tds-register', id: 'tdsRegister', icon: 'bank-minus', tax: true },
  { key: 'tds-payable', id: 'tdsPayable', icon: 'bank-outline', tax: true },
  { key: 'tds-receivable', id: 'tdsReceivable', icon: 'bank-plus', tax: true },
  { key: 'tds-26q', id: 'tds26q', icon: 'file-table-outline', tax: true },
  { key: 'tds-challans', id: 'tdsChallans', icon: 'bank-transfer-out', tax: true },
  { key: 'tcs-register', id: 'tcsRegister', icon: 'cash-plus', tax: true },
  { key: 'tcs-payable', id: 'tcsPayable', icon: 'cash-lock', tax: true },
];

export type StockActionLabel = 'nav:title.stockAdjustment' | 'nav:title.branchTransfer' | 'inventory:hub.setOpeningStock' | 'inventory:hub.scanBarcode';

/** What the Stock hub's New menu does beyond the menu's own pages (Items, Stock Movements). */
export const STOCK_ACTIONS: { labelKey: StockActionLabel; route: string; icon: IconName }[] = [
  { labelKey: 'nav:title.stockAdjustment', route: '/inventory/adjust', icon: 'tune' },
  { labelKey: 'nav:title.branchTransfer', route: '/inventory/transfer', icon: 'swap-horizontal' },
  { labelKey: 'inventory:hub.setOpeningStock', route: '/inventory/opening-stock', icon: 'database-import-outline' },
  { labelKey: 'inventory:hub.scanBarcode', route: '/inventory/scan', icon: 'barcode-scan' },
];
