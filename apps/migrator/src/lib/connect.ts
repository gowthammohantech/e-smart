import { api, type Schema } from './api';
import { failureOf, pool, sendTiming } from './kit';

/** The platforms the server can read from; the same list the API's contract gives. */
type ServerSource = 'elixir-books';

export type Connected = Schema<'MigrationConnected'>;
export type Findings = Schema<'MigrationExtract'>;
export type Dataset = Findings['datasets'][number];
export type Target = Dataset['targets'][number];

/** Asks the server to find the person's account in the platform they are moving from. Nothing is read yet. */
export async function connectSource(companyId: string, source: string, email: string, password: string): Promise<Connected> {
  const { data, error } = await api().POST('/companies/{companyId}/migration/{source}/connect', {
    params: { path: { companyId, source: source as ServerSource } },
    body: { email, password },
  });
  if (error || !data) throw error ?? new Error('No answer from the server');
  return data;
}

/** How many kinds of document have their later pages read at once. */
export const PAGES_ALONGSIDE = 3;

/** How far reading has got: the kind of record being read, and how many of it so far. */
export type ReadProgress = { title: string; done: number; total: number };

/** A read that failed only because the server could not be reached is tried again after the same waits as a save. */
async function withRetries<T>(read: () => Promise<T>): Promise<T> {
  for (let tried = 0; ; tried += 1) {
    try {
      return await read();
    } catch (err) {
      if (failureOf(err) !== 'temporary' || tried >= sendTiming.waits.length) throw err;
      await sendTiming.sleep(sendTiming.waits[tried]);
    }
  }
}

/**
 * Reads what the business's plan can use from the connected account. The server only reads; nothing changes there.
 * Documents come a page at a time, however many there are: a dataset that says `next` is asked for again, page after
 * page, and each page's rows are added to its sheets, so what comes back holds every record.
 */
export async function extractSource(companyId: string, source: string, connection: string, onProgress?: (p: ReadProgress) => void): Promise<Findings> {
  const read = async (more?: { dataset: string; cursor: string }) => {
    const { data, error } = await withRetries(() =>
      api().POST('/companies/{companyId}/migration/{source}/extract', {
        params: { path: { companyId, source: source as ServerSource } },
        body: { connection, ...more },
      }),
    );
    if (error || !data) throw error ?? new Error('No answer from the server');
    return data;
  };
  const found = await read();
  // Each kind's pages come in order, one after another; a few kinds are read side by side (the legacy database is
  // only read, and each kind is its own table), so a big business takes a fraction of the time.
  await pool(found.datasets.filter((d) => d.next), PAGES_ALONGSIDE, async (dataset) => {
    let next = dataset.next;
    const records = (rows: string[][]) => new Set(rows.slice(1).map((r) => r[0])).size;
    let done = records(dataset.targets[0]?.sheet.rows ?? []);
    while (next) {
      onProgress?.({ title: dataset.title, done, total: dataset.count });
      const page = (await read({ dataset: dataset.id, cursor: next })).datasets.find((d) => d.id === dataset.id);
      if (!page) break;
      for (const [i, target] of dataset.targets.entries()) {
        const more = page.targets.find((t) => t.entity === target.entity && t.label === target.label) ?? page.targets[i];
        if (more) target.sheet.rows.push(...more.sheet.rows.slice(1));
      }
      done += records(page.targets[0]?.sheet.rows ?? []);
      next = page.next;
    }
    delete dataset.next;
  });
  return found;
}

/**
 * How many records each dataset holds now, asked of the platform again after an import, to reconcile against: the
 * counts alone, by dataset id. The server only reads.
 */
export async function countSource(companyId: string, source: string, connection: string): Promise<Record<string, number>> {
  const { data, error } = await withRetries(() =>
    api().POST('/companies/{companyId}/migration/{source}/extract', {
      params: { path: { companyId, source: source as ServerSource } },
      body: { connection, countsOnly: true },
    }),
  );
  if (error || !data) throw error ?? new Error('No answer from the server');
  return Object.fromEntries(data.datasets.map((d) => [d.id, d.count]));
}
