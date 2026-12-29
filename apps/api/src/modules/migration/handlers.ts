import { defineHandlers, type Ctx } from '../../context';
import { notFound } from '../../http/errors';
import { elixirBooks } from './connectors/elixirBooks';
import type { Connector, ConnectorContext } from './connectors/types';

/**
 * Where people can move from. A new platform is one more entry here (and its value in the contract's
 * `MigrationSource` list); the handlers below, and the Migrator's screens, are the same for all of them.
 */
const CONNECTORS: Record<string, Connector> = { [elixirBooks.id]: elixirBooks };

function connectorFor(source: string): Connector {
  const connector = CONNECTORS[source];
  if (!connector) throw notFound('source');
  return connector;
}

function contextOf(ctx: Ctx<'connectMigrationSource'> | Ctx<'extractMigrationSource'>): ConnectorContext {
  return { deps: ctx.deps, scope: { companyId: ctx.company.id, userId: ctx.user.id }, log: ctx.req.log };
}

/**
 * Reading a business's data out of the platform it is moving from. Nothing here writes anything: it only reads and
 * hands the rows back, laid out like the Migrator's templates, and the Migrator then checks and imports them through the
 * same import endpoints a spreadsheet uses.
 */
export const migrationHandlers = defineHandlers({
  async connectMigrationSource(ctx) {
    const source = ctx.params.source;
    // Emails are compared in lower case. The password is never logged, kept or echoed.
    const email = ctx.body.email.trim().toLowerCase();
    const { accounts } = await connectorFor(source).connect({ email, password: ctx.body.password }, contextOf(ctx));
    return { source, email, accounts };
  },

  async extractMigrationSource(ctx) {
    const source = ctx.params.source;
    const found = await connectorFor(source).extract({ connection: ctx.body.connection, plan: ctx.company.plan, dataset: ctx.body.dataset, cursor: ctx.body.cursor }, contextOf(ctx));
    // Counting again after an import, to reconcile: the counts alone, nothing to read through.
    if (ctx.body.countsOnly) return { source, ...found, datasets: found.datasets.map(({ preview: _preview, next: _next, ...d }) => ({ ...d, targets: [] })) };
    return { source, ...found };
  },
});
