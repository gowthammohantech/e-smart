import { api, type Schema } from './api';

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

/** Reads what the business's plan can use from the connected account. The server only reads; nothing changes there. */
export async function extractSource(companyId: string, source: string, connection: string): Promise<Findings> {
  const { data, error } = await api().POST('/companies/{companyId}/migration/{source}/extract', {
    params: { path: { companyId, source: source as ServerSource } },
    body: { connection },
  });
  if (error || !data) throw error ?? new Error('No answer from the server');
  return data;
}
