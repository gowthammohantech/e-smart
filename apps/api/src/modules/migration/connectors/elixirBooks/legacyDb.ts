import { featureUnavailable, upstream } from '../../../../http/errors';

/** A read-only line to the legacy Elixir Books MySQL server. */
export type Legacy = {
  /** Runs one SELECT. Every value comes back as text, a number or null; big ids as text. */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  close(): Promise<void>;
};

/**
 * The databases a business of legacy Elixir Books can live in: one per customer (`elxr_2_0_c001`...), and the platform's
 * own main business (`elixir_booksv2_0`), which its team's users belong to. Anything else is never put into a query.
 */
export const TENANT_DB = /^(?:elxr_2_0_c\d{3}|elixir_booksv2_0)$/;

/**
 * Opens a connection for one request and closes it after. The session is set read-only, so even a mistake in a
 * query here could not change the legacy data, and a query that runs long is cut off by the server.
 * The server's address and password come only from `LEGACY_BOOKS_DATABASE_URL`; they are never sent to the app or logged.
 */
export async function openLegacy(url: string | undefined, log?: { error: (obj: unknown, msg?: string) => void }): Promise<Legacy> {
  if (!url) throw featureUnavailable('Importing from Elixir Books is not set up on this server yet.');
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw featureUnavailable('Importing from Elixir Books is not set up correctly on this server.');
  }
  try {
    // Loaded here, so the API starts the same whether or not this source is ever used.
    const { createConnection } = await import('mysql2/promise');
    const conn = await createConnection({
      host: u.hostname,
      port: Number(u.port || 3306),
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: u.searchParams.get('sslVerify') !== 'false' },
      connectTimeout: 10_000,
      dateStrings: true,
      decimalNumbers: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
    });
    await conn.query('SET SESSION TRANSACTION READ ONLY');
    await conn.query('SET SESSION max_execution_time = 60000');
    return {
      async query<T>(sql: string, params: unknown[] = []) {
        const [rows] = await conn.query(sql, params);
        return rows as T[];
      },
      close: () => conn.end().catch(() => undefined),
    };
  } catch (err) {
    // The driver's message can name the server and the user; it goes to the log, never to the caller.
    log?.error({ err: err instanceof Error ? { name: err.name, code: (err as { code?: string }).code, message: err.message } : String(err) }, 'legacy Elixir Books: could not connect');
    throw upstream('LEGACY_UNREACHABLE', 'Elixir Books could not be reached just now. Try again in a minute.');
  }
}
