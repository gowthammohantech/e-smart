import type { Findings } from '../lib/connect';

/**
 * A platform whose data comes as a file it exports (Zoho Books, Tally, Busy…), brought in by a converter of its own.
 *
 * A converter's one job is to turn the platform's files into our template format: the same sheets, columns, dates and
 * amounts our own templates use, grouped as datasets. From there the screens, the check, the import and the
 * reconciliation are the ones every source shares, unchanged. Everything that is particular to the platform stays in
 * its converter: how its files are read, what its columns are called, how it writes dates, amounts and statuses,
 * and its own checks (a void invoice it lists, say, is left out there, and said so in `skipped`).
 *
 * A new platform is a folder of its own under `providers/` and one line in `providers/registry.ts`; no other file changes.
 */
export type FileProvider = {
  /** The same id as the platform's entry in `lib/sources.ts`. */
  id: string;
  /** What to call it in a sentence: "Zoho Books". */
  title: string;
  /** What to ask the person for, in a line: "The Contacts, Items and Invoices exports from Zoho Books, as .csv or .xlsx". */
  fileHint: string;
  /** The file types to offer: ".csv,.xlsx". */
  accept: string;
  /** Whether the platform's data comes in more than one file. */
  multiple?: boolean;
  /**
   * The platform's files as our template format. Each dataset's `count` is how many of its records are brought
   * (reconciliation counts the source by it); a record the converter leaves out on purpose (a void invoice, say) is
   * not counted there but listed in `skipped`, with why, as the Elixir Books connector does with cancelled ones.
   */
  convert(files: ProviderFile[], context: ConvertContext): Promise<Findings>;
};

/** A file the person chose, read into memory. */
export type ProviderFile = { name: string; data: Uint8Array };

/** What a converter may want to know about where the data is going. */
export type ConvertContext = {
  /** The business the data is for, by name, to say so. */
  businessName: string;
};
