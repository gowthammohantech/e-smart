import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { Schema } from '@esmart/api-contract';
import {
  NUMBERING_MESSAGES,
  buildNumber,
  checkPattern,
  cleanPart,
  copyToNewYear,
  followingYear,
  lockedChanges,
  nextSequence,
  nextYearText,
  numberingYear,
  samePattern,
  sequenceState,
  voucherTypeChoice,
  type NumberPattern,
} from '@esmart/core/domain/branchNumbering';
import { schema } from '@esmart/db';
import { defineHandlers, type AuthUser, type CompanyRow } from '../../context';
import { checkIfMatch, setEtag } from '../../http/etag';
import { conflict, invalid, notFound, preconditionFailed, unprocessable } from '../../http/errors';
import type { DbOrTx } from '../../lib/audit';
import { branchSeries, usesBranchNumbering } from '../../lib/branchNumbering';
import { newId } from '../../lib/ids';
import { kindName } from '../../lib/names';
import { companyToWire } from '../companies/wire';
import { audit } from './shared';

const VT = schema.voucherTypes;
const R = schema.numberingRows;
const NB = schema.numberingBranches;
const B = schema.branches;

type Row = typeof R.$inferSelect;
type Kind = Row['kind'];
type Sharing = NonNullable<Schema<'NumberingRow'>['sharedWith']>;

const voucherTypeToWire = (row: typeof VT.$inferSelect): Schema<'VoucherType'> => ({
  id: row.id,
  companyId: row.companyId,
  kind: row.kind as Schema<'VoucherType'>['kind'],
  name: row.name,
  active: row.active,
  version: row.version,
});

function rowToWire(row: Row, sharedWith: Sharing = []): Schema<'NumberingRow'> {
  return {
    id: row.id,
    companyId: row.companyId,
    branchId: row.branchId,
    yearStart: row.yearStart,
    kind: row.kind as Schema<'NumberingRow'>['kind'],
    voucherTypeId: row.voucherTypeId,
    prefix: row.prefix,
    digits: row.digits,
    suffix: row.suffix,
    lastNoUsed: row.lastNoUsed,
    lastIssued: row.lastIssued,
    lastDate: row.lastDate,
    isDefault: row.isDefault,
    active: row.active,
    gstin: row.gstin,
    sourceRowId: row.sourceRowId,
    sharedWith,
    version: row.version,
  };
}

/** The other branches on each row: those counting from it (shared) and its Separate count copies. */
async function sharingOf(db: DbOrTx, rows: Row[]): Promise<Map<string, Sharing>> {
  const out = new Map<string, Sharing>(rows.map((r) => [r.id, []]));
  const ids = rows.map((r) => r.id);
  if (!ids.length) return out;
  const [claims, copies] = await Promise.all([
    db.select({ rowId: NB.rowId, branchId: NB.branchId }).from(NB).where(and(inArray(NB.rowId, ids), eq(NB.shared, true))),
    db.select().from(R).where(inArray(R.sourceRowId, ids)),
  ]);
  for (const c of claims) out.get(c.rowId)?.push({ branchId: c.branchId, count: 'shared' });
  for (const c of copies) out.get(c.sourceRowId!)?.push({ branchId: c.branchId, count: 'separate', prefix: c.prefix, rowId: c.id });
  return out;
}

async function wireOne(db: DbOrTx, row: Row) {
  return rowToWire(row, (await sharingOf(db, [row])).get(row.id));
}

async function findRow(db: DbOrTx, companyId: string, id: string) {
  const [row] = await db.select().from(R).where(and(eq(R.companyId, companyId), eq(R.id, id)));
  if (!row) throw notFound('Numbering row');
  return row;
}

async function findBranch(db: DbOrTx, companyId: string, id: string, field = 'branchId') {
  const [branch] = await db.select({ id: B.id, name: B.name, gstin: B.gstin }).from(B).where(and(eq(B.companyId, companyId), eq(B.id, id)));
  if (!branch) throw invalid(field, 'No such branch in this business');
  return branch;
}

/** The registration a branch's numbers are unique under: its own GSTIN, else the business's. */
const gstinOf = (company: CompanyRow, branch: { gstin: string | null }) => cleanPart(branch.gstin || company.taxIdentifier) || null;

const refuse = (field: string, message: string, code: string) => unprocessable([{ field, message, severity: 'blocking' }], code);

function refusePattern(pattern: NumberPattern, lastNoUsed: number, field?: string) {
  const issues = checkPattern(pattern, { lastNoUsed });
  if (issues.length) throw unprocessable(issues.map((i) => ({ field: field ?? i.field, message: i.message, severity: 'blocking' as const })), issues[0].code);
}

/**
 * NUM-02: a branch has one series for a year + transaction + voucher type (its own row or one shared
 * with it), and no two rows give the same numbers under one GSTIN, year and transaction.
 */
async function refuseClashes(
  tx: DbOrTx,
  company: CompanyRow,
  row: { id?: string; branchId: string; yearStart: string; kind: Kind; voucherTypeId: string; gstin: string | null } & NumberPattern,
  opts: { field?: string; except?: string[]; pattern?: boolean } = {},
) {
  const except = [row.id, ...(opts.except ?? [])].filter((x): x is string => !!x);
  const [claim] = await tx
    .select({ rowId: NB.rowId })
    .from(NB)
    .where(and(eq(NB.branchId, row.branchId), eq(NB.yearStart, row.yearStart), eq(NB.kind, row.kind), eq(NB.voucherTypeId, row.voucherTypeId)));
  if (claim && !except.includes(claim.rowId)) {
    const branch = await findBranch(tx, company.id, row.branchId);
    throw refuse(opts.field ?? 'voucherTypeId', `${branch.name}: ${NUMBERING_MESSAGES.duplicate}`, 'NUMBERING_DUPLICATE');
  }
  // A branch joining a shared row takes the row's own pattern: only its own series for the same would stop it.
  if (opts.pattern === false) return;
  const others = await tx
    .select({ id: R.id, prefix: R.prefix, digits: R.digits, suffix: R.suffix, gstin: R.gstin, branch: B.name, voucherType: VT.name })
    .from(R)
    .innerJoin(B, eq(B.id, R.branchId))
    .innerJoin(VT, eq(VT.id, R.voucherTypeId))
    .where(and(eq(R.companyId, company.id), eq(R.yearStart, row.yearStart), eq(R.kind, row.kind), eq(R.active, true)));
  const same = others.find((o) => !except.includes(o.id) && (o.gstin ?? null) === row.gstin && samePattern(o, row));
  if (same) throw refuse(opts.field ?? 'prefix', NUMBERING_MESSAGES.samePattern(`${same.branch} / ${same.voucherType}`), 'NUMBERING_SAME_PATTERN');
}

/** The voucher type a row numbers: of this business and transaction, and active for a new or changed row. */
async function checkVoucherType(db: DbOrTx, companyId: string, id: string, kind: Kind, mustBeActive: boolean) {
  const [vt] = await db.select().from(VT).where(and(eq(VT.companyId, companyId), eq(VT.id, id)));
  if (!vt || vt.kind !== kind) throw invalid('voucherTypeId', `No such voucher type for the ${kindName(kind)}`);
  if (mustBeActive && !vt.active) throw invalid('voucherTypeId', `${vt.name} is inactive`);
  return vt;
}

/** A branch's claim on its own row, for the row's year, transaction and voucher type. */
async function claimOwn(tx: DbOrTx, row: Row) {
  await tx
    .insert(NB)
    .values({ companyId: row.companyId, branchId: row.branchId, yearStart: row.yearStart, kind: row.kind, voucherTypeId: row.voucherTypeId, rowId: row.id, shared: false })
    .onConflictDoNothing();
}

/** Ticking a row default unticks the branch's other default for the year and transaction. */
async function untickOthers(tx: DbOrTx, row: Row) {
  if (!row.isDefault) return;
  await tx
    .update(R)
    .set({ isDefault: false, version: sql`${R.version} + 1`, updatedAt: new Date() })
    .where(and(eq(R.branchId, row.branchId), eq(R.yearStart, row.yearStart), eq(R.kind, row.kind), ne(R.id, row.id), eq(R.isDefault, true)));
}

/**
 * NUM-04, the multi-branch toggle: `shared` branches count from this row (same GSTIN only),
 * `separate` ones get a copy of the pattern that counts on its own. A branch taken off keeps the
 * numbers it has; a copy that has given numbers stays as that branch's own row.
 */
async function applySharing(tx: DbOrTx, company: CompanyRow, row: Row, wanted: Sharing) {
  const now = new Date();
  const [claims, copies] = await Promise.all([
    tx.select().from(NB).where(and(eq(NB.rowId, row.id), eq(NB.shared, true))),
    tx.select().from(R).where(eq(R.sourceRowId, row.id)),
  ]);
  const seen = new Set<string>();
  const dropCopy = async (copy: Row) => {
    await tx.delete(NB).where(eq(NB.rowId, copy.id));
    if (copy.lastIssued === null) await tx.delete(R).where(eq(R.id, copy.id));
    else await tx.update(R).set({ sourceRowId: null, version: copy.version + 1, updatedAt: now }).where(eq(R.id, copy.id));
  };
  for (const entry of wanted) {
    if (entry.branchId === row.branchId || seen.has(entry.branchId)) continue;
    seen.add(entry.branchId);
    const branch = await findBranch(tx, company.id, entry.branchId, 'sharedWith');
    const gstin = gstinOf(company, branch);
    const claim = claims.find((c) => c.branchId === entry.branchId);
    const copy = copies.find((c) => c.branchId === entry.branchId);
    if (entry.count === 'shared') {
      if (gstin !== row.gstin) throw refuse('sharedWith', `${branch.name} has another GSTIN, so it can only have a Separate count.`, 'NUMBERING_SHARED_GSTIN');
      if (claim) continue;
      // Its Separate count copy goes; one that has given numbers stays, inactive, for the documents numbered from it.
      if (copy) {
        await tx.delete(NB).where(eq(NB.rowId, copy.id));
        if (copy.lastIssued === null) await tx.delete(R).where(eq(R.id, copy.id));
        else await tx.update(R).set({ active: false, sourceRowId: null, version: copy.version + 1, updatedAt: now }).where(eq(R.id, copy.id));
      }
      await refuseClashes(tx, company, { ...row, id: undefined, branchId: entry.branchId }, { field: 'sharedWith', except: [row.id], pattern: false });
      await tx.insert(NB).values({ companyId: company.id, branchId: entry.branchId, yearStart: row.yearStart, kind: row.kind, voucherTypeId: row.voucherTypeId, rowId: row.id, shared: true });
      continue;
    }
    // Separate count: a copy of the pattern in that branch's name, under the same GSTIN with its own prefix.
    if (claim) await tx.delete(NB).where(and(eq(NB.branchId, claim.branchId), eq(NB.yearStart, claim.yearStart), eq(NB.kind, claim.kind), eq(NB.voucherTypeId, claim.voucherTypeId)));
    const prefix = cleanPart(entry.prefix ?? copy?.prefix ?? row.prefix);
    const pattern = { prefix, digits: row.digits, suffix: row.suffix };
    if (copy) {
      if (copy.lastIssued !== null || cleanPart(copy.prefix) === prefix) continue;
      refusePattern(pattern, copy.lastNoUsed, 'sharedWith');
      await refuseClashes(tx, company, { ...copy, ...pattern, gstin: copy.gstin }, { field: 'sharedWith' });
      await tx.update(R).set({ prefix, version: copy.version + 1, updatedAt: now }).where(eq(R.id, copy.id));
      continue;
    }
    refusePattern(pattern, 0, 'sharedWith');
    const made = { id: newId('nbr'), companyId: company.id, branchId: entry.branchId, yearStart: row.yearStart, kind: row.kind, voucherTypeId: row.voucherTypeId, ...pattern, lastNoUsed: 0, isDefault: row.isDefault, gstin, sourceRowId: row.id };
    await refuseClashes(tx, company, made, { field: 'sharedWith' });
    const [created] = await tx.insert(R).values(made).returning();
    await claimOwn(tx, created);
    await untickOthers(tx, created);
  }
  for (const claim of claims) {
    if (!seen.has(claim.branchId)) await tx.delete(NB).where(and(eq(NB.branchId, claim.branchId), eq(NB.yearStart, claim.yearStart), eq(NB.kind, claim.kind), eq(NB.voucherTypeId, claim.voucherTypeId)));
  }
  for (const copy of copies) if (!seen.has(copy.branchId)) await dropCopy(copy);
}

/** Row columns from a body: checked as GST reads a number, and the year a financial year's first day. */
function rowColumns(company: CompanyRow, body: Schema<'NumberingRow'>) {
  if (numberingYear(body.yearStart, company.fiscalYearStartMonth) !== body.yearStart) throw invalid('yearStart', 'The year is given by its first day');
  const cols = {
    branchId: body.branchId,
    yearStart: body.yearStart,
    kind: body.kind as Kind,
    voucherTypeId: body.voucherTypeId,
    prefix: cleanPart(body.prefix),
    digits: body.digits,
    suffix: cleanPart(body.suffix),
    lastNoUsed: body.lastNoUsed ?? 0,
    isDefault: body.isDefault ?? false,
    active: body.active ?? true,
  };
  refusePattern(cols, cols.lastNoUsed);
  return cols;
}

async function recordRow(tx: DbOrTx, user: AuthUser, row: Row, action: 'created' | 'updated' | 'deleted', before?: Row) {
  const label = buildNumber(row, nextSequence(row));
  await audit(tx, user, row.companyId, 'numbering_row', action, row, label, { ...(before && { before: rowToWire(before) }), ...(action !== 'deleted' && { after: rowToWire(row) }) });
}

export const branchNumberingHandlers = defineHandlers({
  async setBranchNumbering(ctx) {
    const current = ctx.company;
    const updated = await ctx.db.transaction(async (tx) => {
      if (current.branchNumbering === ctx.body.enabled) return current;
      const [row] = await tx
        .update(schema.companies)
        .set({ branchNumbering: ctx.body.enabled, version: current.version + 1, updatedAt: ctx.now })
        .where(and(eq(schema.companies.id, current.id), eq(schema.companies.version, current.version)))
        .returning();
      if (!row) throw preconditionFailed();
      await audit(tx, ctx.user, current.id, 'company', 'updated', row, row.name, { before: { branchNumbering: current.branchNumbering }, after: { branchNumbering: row.branchNumbering } });
      return row;
    });
    setEtag(ctx.reply, updated.version);
    return companyToWire(ctx.deps, updated);
  },

  async listVoucherTypes(ctx) {
    const rows = await ctx.db.select().from(VT).where(eq(VT.companyId, ctx.company.id)).orderBy(asc(VT.kind), asc(VT.name));
    return { data: rows.map(voucherTypeToWire) };
  },

  async createVoucherType(ctx) {
    const name = ctx.body.name.trim();
    if (!name) throw invalid('name', 'Name is required');
    const [dupe] = await ctx.db
      .select({ id: VT.id })
      .from(VT)
      .where(and(eq(VT.companyId, ctx.company.id), eq(VT.kind, ctx.body.kind as Kind), sql`lower(${VT.name}) = lower(${name})`));
    if (dupe) throw invalid('name', `The ${kindName(ctx.body.kind)} already has a voucher type called ${name}`, 'VOUCHER_TYPE_EXISTS');
    const row = await ctx.db.transaction(async (tx) => {
      const [created] = await tx.insert(VT).values({ id: newId('vty'), companyId: ctx.company.id, kind: ctx.body.kind as Kind, name, active: ctx.body.active ?? true }).returning();
      await audit(tx, ctx.user, ctx.company.id, 'voucher_type', 'created', created, created.name, { after: voucherTypeToWire(created) });
      return created;
    });
    setEtag(ctx.reply, row.version);
    return voucherTypeToWire(row);
  },

  async saveVoucherType(ctx) {
    const [current] = await ctx.db.select().from(VT).where(and(eq(VT.companyId, ctx.company.id), eq(VT.id, ctx.params.id)));
    if (!current) throw notFound('Voucher type');
    checkIfMatch(ctx.req, current.version);
    if (ctx.body.kind !== current.kind) throw invalid('kind', 'A voucher type keeps its transaction');
    const name = ctx.body.name.trim();
    if (!name) throw invalid('name', 'Name is required');
    const [dupe] = await ctx.db
      .select({ id: VT.id })
      .from(VT)
      .where(and(eq(VT.companyId, ctx.company.id), eq(VT.kind, current.kind), ne(VT.id, current.id), sql`lower(${VT.name}) = lower(${name})`));
    if (dupe) throw invalid('name', `The ${kindName(current.kind)} already has a voucher type called ${name}`, 'VOUCHER_TYPE_EXISTS');
    const row = await ctx.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(VT)
        .set({ name, active: ctx.body.active ?? current.active, version: current.version + 1, updatedAt: ctx.now })
        .where(and(eq(VT.id, current.id), eq(VT.version, current.version)))
        .returning();
      if (!updated) throw preconditionFailed();
      await audit(tx, ctx.user, ctx.company.id, 'voucher_type', 'updated', updated, updated.name, { before: voucherTypeToWire(current), after: voucherTypeToWire(updated) });
      return updated;
    });
    setEtag(ctx.reply, row.version);
    return voucherTypeToWire(row);
  },

  async listNumberingRows(ctx) {
    const filters = [eq(R.companyId, ctx.company.id)];
    if (ctx.query.year) filters.push(eq(R.yearStart, ctx.query.year));
    const rows = await ctx.db.select().from(R).where(and(...filters)).orderBy(asc(R.yearStart), asc(R.kind), asc(R.createdAt));
    const sharing = await sharingOf(ctx.db, rows);
    return { data: rows.map((r) => rowToWire(r, sharing.get(r.id))) };
  },

  async createNumberingRow(ctx) {
    const cols = rowColumns(ctx.company, ctx.body);
    const branch = await findBranch(ctx.db, ctx.company.id, cols.branchId);
    await checkVoucherType(ctx.db, ctx.company.id, cols.voucherTypeId, cols.kind, true);
    const gstin = gstinOf(ctx.company, branch);
    const row = await ctx.db.transaction(async (tx) => {
      const made = { id: newId('nbr'), companyId: ctx.company.id, ...cols, gstin };
      if (made.active) await refuseClashes(tx, ctx.company, made);
      const [created] = await tx.insert(R).values(made).returning();
      if (created.active) {
        await claimOwn(tx, created);
        await untickOthers(tx, created);
        await applySharing(tx, ctx.company, created, ctx.body.sharedWith ?? []);
      }
      await recordRow(tx, ctx.user, created, 'created');
      return created;
    });
    setEtag(ctx.reply, row.version);
    return wireOne(ctx.db, row);
  },

  async saveNumberingRow(ctx) {
    const current = await findRow(ctx.db, ctx.company.id, ctx.params.id);
    checkIfMatch(ctx.req, current.version);
    const cols = rowColumns(ctx.company, ctx.body);
    if (cols.branchId !== current.branchId) throw invalid('branchId', 'A row keeps its branch; add a row for the other branch');
    const locked = lockedChanges(current, cols);
    if (locked.length) throw unprocessable(locked.map((i) => ({ field: i.field, message: i.message, severity: 'blocking' as const })), locked[0].code);
    await checkVoucherType(ctx.db, ctx.company.id, cols.voucherTypeId, cols.kind, cols.voucherTypeId !== current.voucherTypeId);
    // Shared rows are changed by their owner branch only: a branch counting from it has nothing of its own here.
    const row = await ctx.db.transaction(async (tx) => {
      const moved = cols.yearStart !== current.yearStart || cols.kind !== current.kind || cols.voucherTypeId !== current.voucherTypeId;
      if (cols.active) await refuseClashes(tx, ctx.company, { ...cols, id: current.id, gstin: current.gstin });
      // The year, transaction or voucher type moved (only before a number is given): its claims move with it.
      if (moved || !cols.active) await tx.delete(NB).where(eq(NB.rowId, current.id));
      const [updated] = await tx
        .update(R)
        .set({ ...cols, version: current.version + 1, updatedAt: ctx.now })
        .where(and(eq(R.id, current.id), eq(R.version, current.version)))
        .returning();
      if (!updated) throw preconditionFailed();
      if (updated.active) {
        await claimOwn(tx, updated);
        await untickOthers(tx, updated);
        if (ctx.body.sharedWith !== undefined) await applySharing(tx, ctx.company, updated, ctx.body.sharedWith);
      }
      await recordRow(tx, ctx.user, updated, 'updated', current);
      return updated;
    });
    setEtag(ctx.reply, row.version);
    return wireOne(ctx.db, row);
  },

  async removeNumberingRow(ctx) {
    const current = await findRow(ctx.db, ctx.company.id, ctx.params.id);
    if (current.lastIssued !== null) throw conflict('NUMBERING_IN_USE', 'Numbers are already given from this row. Make it inactive instead.');
    await ctx.db.transaction(async (tx) => {
      await tx.delete(NB).where(eq(NB.rowId, current.id));
      // Its Separate count copies stay, as their branches' own rows.
      await tx.update(R).set({ sourceRowId: null, updatedAt: ctx.now }).where(eq(R.sourceRowId, current.id));
      await tx.delete(R).where(eq(R.id, current.id));
      await recordRow(tx, ctx.user, current, 'deleted', current);
    });
    return undefined;
  },

  async copyNumberingYear(ctx) {
    const { branchId, fromYear, dryRun = false } = ctx.body;
    await findBranch(ctx.db, ctx.company.id, branchId);
    if (numberingYear(fromYear, ctx.company.fiscalYearStartMonth) !== fromYear) throw invalid('fromYear', 'The year is given by its first day');
    const toYear = followingYear(fromYear);
    return ctx.db.transaction(async (tx) => {
      // The branch's own rows only: a row shared with it is copied by its owner.
      const rows = await tx
        .select()
        .from(R)
        .where(and(eq(R.companyId, ctx.company.id), eq(R.branchId, branchId), eq(R.yearStart, fromYear), eq(R.active, true), isNull(R.sourceRowId)))
        .orderBy(asc(R.kind), asc(R.createdAt));
      const sharing = await sharingOf(tx, rows);
      const made: Schema<'NumberingRow'>[] = [];
      const noYear: string[] = [];
      let skipped = 0;
      for (const [i, row] of rows.entries()) {
        const [exists] = await tx
          .select({ rowId: NB.rowId })
          .from(NB)
          .where(and(eq(NB.branchId, branchId), eq(NB.yearStart, toYear), eq(NB.kind, row.kind), eq(NB.voucherTypeId, row.voucherTypeId)));
        if (exists) {
          skipped++;
          continue;
        }
        const copy = copyToNewYear(row);
        const next = { ...row, id: dryRun ? `preview-${i}` : newId('nbr'), yearStart: toYear, prefix: copy.prefix, suffix: copy.suffix, lastNoUsed: 0, lastIssued: null, lastDate: null, sourceRowId: null, version: 1, createdAt: ctx.now, updatedAt: ctx.now };
        refusePattern(next, 0, 'fromYear');
        await refuseClashes(tx, ctx.company, next, { field: 'fromYear' });
        if (copy.noYear) noYear.push(next.id);
        // The branches on it come along: shared ones count from the new row, separate ones get their own copy.
        const shared = (sharing.get(row.id) ?? []).map((s) => (s.count === 'separate' ? { branchId: s.branchId, count: s.count, prefix: nextYearText(cleanPart(s.prefix)) } : { branchId: s.branchId, count: s.count }));
        if (!dryRun) {
          const [created] = await tx.insert(R).values({ ...next, createdAt: undefined, updatedAt: undefined }).returning();
          await claimOwn(tx, created);
          // A branch already set up for the new year keeps what it has.
          const open: Sharing = [];
          for (const s of shared) {
            const [taken] = await tx
              .select({ rowId: NB.rowId })
              .from(NB)
              .where(and(eq(NB.branchId, s.branchId), eq(NB.yearStart, toYear), eq(NB.kind, row.kind), eq(NB.voucherTypeId, row.voucherTypeId)));
            if (!taken) open.push(s);
          }
          await applySharing(tx, ctx.company, created, open);
          await recordRow(tx, ctx.user, created, 'created');
          made.push(await wireOne(tx, created));
        } else {
          made.push(rowToWire(next, shared));
        }
      }
      return { data: made, skipped, noYear };
    });
  },

  async numberingOptions(ctx) {
    const kind = ctx.query.kind as Kind;
    if (!usesBranchNumbering(ctx.company, kind)) return { enabled: false, voucherTypes: [] };
    const branch = await findBranch(ctx.db, ctx.company.id, ctx.query.branchId);
    const yearStart = numberingYear(ctx.query.date, ctx.company.fiscalYearStartMonth);
    const series = await branchSeries(ctx.db, ctx.company.id, branch.id, kind, yearStart);
    const rows = series.length ? await ctx.db.select().from(R).where(inArray(R.id, series.map((s) => s.rowId))) : [];
    const owners = rows.length ? await ctx.db.select({ id: B.id, name: B.name }).from(B).where(inArray(B.id, rows.map((r) => r.branchId))) : [];
    const choice = voucherTypeChoice(series);
    return {
      enabled: true,
      yearStart,
      mode: choice.mode,
      voucherTypeId: choice.voucherTypeId,
      voucherTypes: series.map((s) => {
        const row = rows.find((r) => r.id === s.rowId)!;
        return {
          voucherTypeId: s.voucherTypeId,
          name: s.voucherType,
          isDefault: s.isDefault,
          sharedFrom: s.shared ? (owners.find((o) => o.id === row.branchId)?.name ?? null) : null,
          next: buildNumber(row, nextSequence(row)),
          state: sequenceState(row, row),
          lastDate: row.lastDate,
        };
      }),
    };
  },
});
