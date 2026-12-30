import type { FileProvider } from './types';

/**
 * The platforms whose exported files have a converter, by the id they have in `lib/sources.ts`. A platform listed
 * here is offered as available, opens its own upload step, and its files go through its converter into the same
 * screens and import as every other source.
 *
 * A new platform: its converter in a folder of its own (`providers/zoho-books/index.ts`, say), and one line here:
 *   [zohoBooks.id]: zohoBooks,
 * Nothing else changes.
 */
export const FILE_PROVIDERS: Record<string, FileProvider> = {};

/** The converter for a source, when it has one. */
export const fileProviderFor = (sourceId: string | null | undefined): FileProvider | undefined => (sourceId ? FILE_PROVIDERS[sourceId] : undefined);
