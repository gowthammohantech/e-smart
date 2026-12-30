/**
 * Where a person's data can come from. A spreadsheet always works; a platform is listed as "coming soon"
 * until it is ready, so people can see what is on the way. A new platform is a new entry here plus a way
 * to read it that produces the same sheets the spreadsheet path does: a file reader for software that
 * exports a file, or (`kind: 'connector'`) an entry in `connectors.ts` and a connector on the server for
 * one that is read by signing in to it. The screens after this one are shared by all of them.
 *
 * Other products are shown with their own logo, only to say which software we can bring data from;
 * the names and logos belong to their owners. One without a logo here gets an initials tile.
 */
import busy from '../assets/sources/busy.png';
import marg from '../assets/sources/marg.png';
import mybillbook from '../assets/sources/mybillbook.png';
import quickbooks from '../assets/sources/quickbooks.svg';
import swipe from '../assets/sources/swipe.png';
import tally from '../assets/sources/tally.png';
import vyapar from '../assets/sources/vyapar.png';
import xero from '../assets/sources/xero.svg';
import zoho from '../assets/sources/zoho.svg';
import { fileProviderFor } from '../providers/registry';

export type Source = {
  id: string;
  name: string;
  blurb: string;
  /** A line icon, for our own sources. */
  icon?: 'sheet' | 'books';
  /** The product's logo, for other software. */
  logo?: string;
  /** Initials shown in a coloured tile, when there is no logo. */
  mono?: string;
  /** Hue (0–360) for the initials tile. */
  hue?: number;
  status: 'available' | 'soon';
  /**
   * `file`: the person brings a spreadsheet (or, later, another software's export file).
   * `connector`: the person signs in to the other platform and the server reads it.
   */
  kind: 'file' | 'connector';
  /** Shown big at the top of the list rather than in the grid. */
  featured?: boolean;
};

/**
 * Whether a source can be used now: marked available here, or a platform whose exported files have a converter in
 * `providers/registry.ts`. Adding a converter is all it takes to open a platform; this list is not edited for it.
 */
export const isAvailable = (s: Source): boolean => s.status === 'available' || (s.kind === 'file' && !!fileProviderFor(s.id));

export const SOURCES: Source[] = [
  { id: 'excel', name: 'Excel or CSV file', blurb: 'Coming from any software, or just have a spreadsheet? Use our template, or bring your own file. We match the columns for you.', icon: 'sheet', status: 'available', kind: 'file', featured: true },
  { id: 'elixir-books', name: 'Elixir Books', blurb: 'Your existing Elixir Books account: customers, items and invoices.', icon: 'books', status: 'available', kind: 'connector' },
  { id: 'tally-prime', name: 'Tally Prime', blurb: 'Masters, vouchers and opening balances.', mono: 'TP', hue: 0, logo: tally, status: 'soon', kind: 'file' },
  { id: 'tally-erp9', name: 'Tally ERP 9', blurb: 'Export from the older Tally release.', mono: 'T9', hue: 350, logo: tally, status: 'soon', kind: 'file' },
  { id: 'zoho-books', name: 'Zoho Books', blurb: 'Contacts, items, invoices and bills.', mono: 'ZB', hue: 140, logo: zoho, status: 'soon', kind: 'file' },
  { id: 'quickbooks', name: 'QuickBooks', blurb: 'Customers, vendors and transactions.', mono: 'QB', hue: 120, logo: quickbooks, status: 'soon', kind: 'file' },
  { id: 'busy', name: 'Busy', blurb: 'Accounts, inventory and GST data.', mono: 'BU', hue: 210, logo: busy, status: 'soon', kind: 'file' },
  { id: 'marg', name: 'Marg ERP', blurb: 'Parties, items and sales.', mono: 'MG', hue: 25, logo: marg, status: 'soon', kind: 'file' },
  { id: 'vyapar', name: 'Vyapar', blurb: 'Parties, items and invoices.', mono: 'VY', hue: 265, logo: vyapar, status: 'soon', kind: 'file' },
  { id: 'mybillbook', name: 'myBillBook', blurb: 'Parties, items and bills.', mono: 'MB', hue: 195, logo: mybillbook, status: 'soon', kind: 'file' },
  { id: 'swipe', name: 'Swipe', blurb: 'Customers, products and invoices.', mono: 'SW', hue: 285, logo: swipe, status: 'soon', kind: 'file' },
  { id: 'khatabook', name: 'Khatabook', blurb: 'Customers and their balances.', mono: 'KB', hue: 225, status: 'soon', kind: 'file' },
  { id: 'xero', name: 'Xero', blurb: 'Contacts, items and invoices.', mono: 'XE', hue: 190, logo: xero, status: 'soon', kind: 'file' },
];
