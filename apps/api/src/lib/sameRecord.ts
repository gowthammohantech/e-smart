import { sql, type AnyColumn, type SQL } from 'drizzle-orm';

/**
 * How a bulk import tells that a record is already in the books, so sending the same one twice (a retry after a
 * lost answer, a file imported again) never saves it twice. The migrator checks the same way before it sends;
 * this is the check that holds whatever reaches the server.
 */

/** A reference as people write it, compared without case, spaces or punctuation: "INV/001" is "inv001". */
export const refKey = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** The same, worked out by the database for a column. */
export const refKeySql = (column: AnyColumn | SQL): SQL<string> => sql<string>`regexp_replace(lower(coalesce(${column}, '')), '[^a-z0-9]', '', 'g')`;

/**
 * How many records the books already hold under each key. A count, not a yes or no: two real payments alike in every
 * way are two records, and a batch holding both is only a repeat once the books hold both.
 */
export class Seen {
  private readonly counts = new Map<string, number>();

  add(key: string) {
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
  }

  /** Uses up one record under the key: true while the books (or this batch, once added) still hold one. */
  take(key: string): boolean {
    const n = this.counts.get(key) ?? 0;
    if (n <= 0) return false;
    this.counts.set(key, n - 1);
    return true;
  }
}
