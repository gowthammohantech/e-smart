import { invalid } from '../../../../http/errors';

/**
 * Documents are read a page at a time, each page with only its own lines, so a business of any size is read in
 * pieces the server and the legacy database handle easily, and nothing is ever cut off.
 */
export const PAGE_SIZE = 5_000;

/** The keys of the last document a page holds: its date (with the time), its number and its id, as the page order compares them. */
export type PageKey = [string, string, string];

/** Where the next page starts: which of a dataset's tables (a dataset may read two, one after the other), and after which document. */
export type Cursor = { t: number; k?: PageKey };

export const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c)).toString('base64url');

/** A cursor this server gave. Anything else is refused: it is only ever handed back as it came. */
export function decodeCursor(text: string | undefined): Cursor | undefined {
  if (!text) return undefined;
  try {
    const c = JSON.parse(Buffer.from(text, 'base64url').toString('utf8')) as { t?: unknown; k?: unknown };
    const keyOk = c.k === undefined || (Array.isArray(c.k) && c.k.length === 3 && c.k.every((x) => typeof x === 'string' && x.length <= 200));
    if (Number.isInteger(c.t) && (c.t as number) >= 0 && (c.t as number) < 4 && keyOk) return { t: c.t as number, ...(c.k !== undefined && { k: c.k as PageKey }) };
  } catch {
    // Falls through to the refusal below.
  }
  throw invalid('cursor', 'That page of the business could not be read. Read the business again from the start.');
}

/**
 * The order a table's documents are read in, and the condition that keeps only those after a page's last one. Each
 * key is text, compared the same way in the ORDER BY as in the WHERE, so a page starts exactly where the one before
 * ended: the date, then the number, then the id, which no two documents share. A document with no date or number
 * sorts first, never lost between pages.
 */
export function pageOrder(cols: { date: string; number: string; id: string }) {
  const keys = [`COALESCE(DATE_FORMAT(${cols.date}, '%Y%m%d%H%i%s'), '')`, `COALESCE(CAST(${cols.number} AS CHAR), '')`, `CAST(${cols.id} AS CHAR)`];
  return {
    /** Columns `pk0`, `pk1`, `pk2`: the keys of each row, for the cursor. */
    select: keys.map((k, i) => `${k} AS pk${i}`).join(', '),
    orderBy: keys.join(', '),
    after(k: PageKey | undefined): { sql: string; params: string[] } {
      if (!k) return { sql: '1 = 1', params: [] };
      return { sql: `(${keys[0]} > ? OR (${keys[0]} = ? AND (${keys[1]} > ? OR (${keys[1]} = ? AND ${keys[2]} > ?))))`, params: [k[0], k[0], k[1], k[1], k[2]] };
    },
  };
}

export const keyOf = (row: Record<string, unknown>): PageKey => [String(row.pk0 ?? ''), String(row.pk1 ?? ''), String(row.pk2 ?? '')];

/** One table's documents after `after`, at most `limit`, and whether that table has more. */
export type Stream<T> = (after: PageKey | undefined, limit: number) => Promise<{ items: T[]; last?: PageKey; more: boolean }>;

/**
 * One page of a dataset that reads its tables one after the other (purchase bills: the bill table, then direct
 * purchases). A page is filled from the next table when the one before runs out, and the cursor says where to go on.
 */
export async function readPage<T>(streams: Stream<T>[], at: Cursor | undefined, size = PAGE_SIZE): Promise<{ items: T[]; next?: Cursor }> {
  let t = at?.t ?? 0;
  let after = at?.k;
  const items: T[] = [];
  while (t < streams.length && items.length < size) {
    const got = await streams[t](after, size - items.length);
    items.push(...got.items);
    if (got.more) return { items, next: { t, k: got.last ?? after } };
    t += 1;
    after = undefined;
  }
  return { items, ...(t < streams.length && { next: { t } }) };
}
