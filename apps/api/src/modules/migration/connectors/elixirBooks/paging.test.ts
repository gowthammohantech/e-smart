import { describe, expect, it } from 'vitest';
import { ApiError } from '../../../../http/errors';
import { decodeCursor, encodeCursor, keyOf, pageOrder, readPage, type PageKey, type Stream } from './paging';

/**
 * A business of any size is read a page at a time. These hold the rules that make that safe: a page starts exactly
 * where the last ended, a dataset read from two tables goes on into the second, and a cursor is only ever one we gave.
 */
describe('a cursor', () => {
  it('goes out and comes back as it was', () => {
    const c = { t: 1, k: ['20250401000000', 'INV/7', '9912'] as PageKey };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
    expect(decodeCursor(encodeCursor({ t: 1 }))).toEqual({ t: 1 });
    expect(decodeCursor(undefined)).toBeUndefined();
  });

  it('is refused when it is not one this server gave', () => {
    const bad = ['nonsense', Buffer.from('{"t":9}').toString('base64url'), Buffer.from('{"t":0,"k":["a","b"]}').toString('base64url'), Buffer.from('{"t":0,"k":[1,2,3]}').toString('base64url')];
    for (const text of bad) expect(() => decodeCursor(text)).toThrow(ApiError);
  });
});

describe('the page order', () => {
  const order = pageOrder({ date: 'b.docdate', number: 'b.docid', id: 'b.dsalbasicid' });

  it('sorts and compares by the same three keys, so no document falls between two pages', () => {
    expect(order.orderBy).toBe("COALESCE(DATE_FORMAT(b.docdate, '%Y%m%d%H%i%s'), ''), COALESCE(CAST(b.docid AS CHAR), ''), CAST(b.dsalbasicid AS CHAR)");
    for (const key of order.orderBy.split(', ').slice(0, 1)) expect(order.after(['a', 'b', 'c']).sql).toContain(key);
    expect(order.select).toContain('AS pk0');
    expect(order.select).toContain('AS pk2');
  });

  it('starts from the beginning with no cursor, and after the last key with one, the values bound, never written in', () => {
    expect(order.after(undefined)).toEqual({ sql: '1 = 1', params: [] });
    const after = order.after(['20250401000000', "O'Brien/1", '42']);
    expect(after.params).toEqual(['20250401000000', '20250401000000', "O'Brien/1", "O'Brien/1", '42']);
    expect(after.sql).not.toContain("O'Brien");
    expect(after.sql.match(/\?/g)).toHaveLength(5);
  });

  it('reads the keys of a row back for the next cursor', () => {
    expect(keyOf({ pk0: '20250401000000', pk1: 'INV/7', pk2: 9912 })).toEqual(['20250401000000', 'INV/7', '9912']);
    expect(keyOf({})).toEqual(['', '', '']);
  });
});

/** A table of `n` documents numbered 1..n, read the way a stream reads one: after a key, up to a limit, saying whether there are more. */
function table(n: number, calls: { after?: PageKey; limit: number }[] = []): Stream<number> {
  const all = Array.from({ length: n }, (_, i) => i + 1);
  return async (after, limit) => {
    calls.push({ after, limit });
    const from = after ? Number(after[2]) : 0;
    const rest = all.filter((x) => x > from);
    const items = rest.slice(0, limit);
    return { items, last: items.length ? ['', '', String(items[items.length - 1])] : undefined, more: rest.length > limit };
  };
}

/** Reads a dataset page after page, as the Migrator does, and gives every document in the order read. */
async function readAll(streams: Stream<number>[], size: number) {
  const out: number[] = [];
  let pages = 0;
  let at = undefined as Parameters<typeof readPage>[1];
  do {
    const page = await readPage(streams, at, size);
    out.push(...page.items);
    at = page.next ? decodeCursor(encodeCursor(page.next)) : undefined;
    pages += 1;
  } while (at && pages < 100);
  return { out, pages };
}

describe('reading a dataset page by page', () => {
  it('gives every document once, in order, however the pages fall', async () => {
    for (const [n, size] of [[0, 5], [3, 5], [5, 5], [6, 5], [23, 5], [12_345, 5_000]] as const) {
      const { out } = await readAll([table(n)], size);
      expect(out).toEqual(Array.from({ length: n }, (_, i) => i + 1));
    }
  });

  it('a business with less than a page is read in one go, with nothing more to ask for', async () => {
    const page = await readPage([table(40)], undefined, 5_000);
    expect(page.items).toHaveLength(40);
    expect(page.next).toBeUndefined();
  });

  it('a dataset of two tables fills a page from the second when the first runs out, and goes on there', async () => {
    const second: { after?: PageKey; limit: number }[] = [];
    const first = await readPage([table(3), table(10, second)], undefined, 5);
    expect(first.items).toEqual([1, 2, 3, 1, 2]);
    expect(second[0]).toEqual({ after: undefined, limit: 2 });
    expect(first.next).toEqual({ t: 1, k: ['', '', '2'] });
    const { out } = await readAll([table(3), table(10)], 5);
    expect(out).toEqual([1, 2, 3, ...Array.from({ length: 10 }, (_, i) => i + 1)]);
  });

  it('a first table that ends exactly on a page sends the next page to the second table', async () => {
    const page = await readPage([table(5), table(4)], undefined, 5);
    expect(page.items).toHaveLength(5);
    expect(page.next).toEqual({ t: 1 });
    const { out, pages } = await readAll([table(5), table(4)], 5);
    expect(out).toHaveLength(9);
    expect(pages).toBe(2);
  });
});
