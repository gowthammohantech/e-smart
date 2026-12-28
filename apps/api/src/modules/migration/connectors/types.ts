import type { PlanTier } from '@esmart/core/types';
import type { Deps } from '../../../context';

/** One sheet of rows as text, the first row the header: what the Migrator reads from a file, so the same review and import handle it. */
export type Sheet = { name: string; rows: string[][] };

/** The Migrator's kinds of data (apps/migrator/src/lib/kit.ts `EntityId`). */
export type EntityId = 'contacts' | 'items' | 'accounts' | 'openings' | 'sales' | 'quotes' | 'salesReturns' | 'purchases' | 'purchaseOrders' | 'payments' | 'expenses' | 'journals' | 'salesOrders' | 'proformas' | 'deliveries' | 'goodsReceipts' | 'purchaseReturns' | 'debitNotes' | 'supplierDebitNotes' | 'supplierCreditNotes' | 'itemCategories' | 'brands' | 'vehicles' | 'transporters' | 'branches' | 'costCentres' | 'ledgerAccounts' | 'fixedAssets' | 'taxRates' | 'budgets';

/** One way a dataset can be saved. A dataset with several is one the person chooses a place for. */
export type Target = { entity: EntityId; label: string; hint?: string; sheet: Sheet };

/** A plain list of records to look over, the same however they end up being saved. */
export type Preview = { columns: string[]; rows: string[][] };

/** Whether the person can bring a dataset over. Everything found is listed; what cannot be brought is shown, not hidden. */
export type Access = { state: 'available' } | { state: 'locked'; requires: string; message: string };

/**
 * A kind of record found in the other platform. When its `access` is not available it has no targets: it is shown, not selectable.
 * `next`: its sheets hold one page of the records (`count` is all of them); asking again with this as the cursor gives the next page.
 */
export type Dataset = { id: string; title: string; blurb?: string; count: number; preview?: Preview; access: Access; targets: Target[]; next?: string };

export type Extraction = {
  business: string;
  datasets: Dataset[];
  /** Found and left out, with why, so nothing disappears quietly. */
  skipped: { label: string; count: number; reason: string }[];
};

/** Who is asking, so what a connection opens can't be used by anyone else or for another business. */
export type Scope = { companyId: string; userId: string };

export type ConnectorContext = {
  deps: Deps;
  scope: Scope;
  log: { warn: (obj: unknown, msg?: string) => void; error: (obj: unknown, msg?: string) => void };
};

/**
 * A platform people can move from. The platform-specific part stops here: whatever it reads is
 * returned as datasets in the Migrator's own layouts, so the app's screens never learn which platform it was.
 */
export type Connector = {
  id: string;
  /** Finds the person's account(s). Throws a 404 when there is none. Nothing is read yet. */
  connect(args: { email: string; password: string }, ctx: ConnectorContext): Promise<{ accounts: { id: string; name: string; detail?: string }[] }>;
  /**
   * Reads what the plan can use. `connection` is an `id` from `connect`. Never writes to the other platform. Big lists come a page
   * at a time: with `dataset` (and the `cursor` it came back with), only that dataset's next page is read.
   */
  extract(args: { connection: string; plan: PlanTier; dataset?: string; cursor?: string }, ctx: ConnectorContext): Promise<Extraction>;
};
