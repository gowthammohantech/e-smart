// npm run check:migrations: migrations only add (expand); taking something away (contract) is a
// separate, later release, once no running code reads it. The previous build keeps running on the new
// schema while a deploy is under way, and after one that fails or is rolled back. So a migration fails
// this check when it
//   - drops, renames or retypes a column or table, or
//   - tightens a table that already exists: a required column without a default (the previous build's
//     inserts don't fill it), SET NOT NULL, or a dropped constraint (its ON CONFLICT may name it),
// unless that statement carries a line
//   -- contract: <what stopped using it, and in which release>
// Not caught, so look for them in review: a new UNIQUE, CHECK or foreign key on an existing table.
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = fileURLToPath(new URL('../packages/db/migrations', import.meta.url));
/** Everything up to here shipped before the rule; 0007 dropped a column that was already unused. */
const CHECKED_FROM = 19;
/** The tightening rules came later: 0079 and 0086 had already run in production. */
const TIGHTENING_FROM = 90;

const DESTRUCTIVE = /\b(DROP\s+(TABLE|COLUMN|TYPE|INDEX)|RENAME\s+(TO|COLUMN)|ALTER\s+COLUMN\s+\S+\s+(SET\s+DATA\s+)?TYPE|TRUNCATE)\b/i;
const CONTRACT = /--\s*contract:/i;

/** SQL without comments, and with string literals emptied, so that neither can look like a statement. */
const bare = (sql) =>
  sql.replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, (match) => (match[0] === "'" ? "''" : ' '));

const tableName = (raw) => raw.replace(/"/g, '').split('.').pop().toLowerCase();

/** An ALTER TABLE's actions, split at the commas outside brackets. */
function actions(text) {
  const parts = [''];
  let depth = 0;
  for (const char of text) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) parts.push('');
    else parts[parts.length - 1] += char;
  }
  return parts.map((part) => part.trim());
}

function tightens(action) {
  if (/^DROP\s+CONSTRAINT\b/i.test(action)) return true;
  if (/^ALTER\s+(COLUMN\s+)?\S+\s+SET\s+NOT\s+NULL\b/i.test(action)) return true;
  if (!/^ADD\s+(?!CONSTRAINT\b|PRIMARY\b|UNIQUE\b|CHECK\b|FOREIGN\b|EXCLUDE\b)/i.test(action)) return false;
  const required = /\bNOT\s+NULL\b|\bPRIMARY\s+KEY\b/i.test(action);
  // Postgres fills these in itself.
  const filled = /\bDEFAULT\b|\bGENERATED\b|\b(small|big)?serial\b/i.test(action);
  return required && !filled;
}

/** What is wrong with one migration file: a line for each statement that needs a contract note. */
export function checkMigration(file, sql) {
  const number = Number(file.slice(0, 4));
  if (number < CHECKED_FROM) return [];
  const created = new Set(
    [...bare(sql).matchAll(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w".]+)/gi)].map((m) => tableName(m[1])),
  );
  const problems = [];
  sql.split('--> statement-breakpoint').forEach((statement, i) => {
    if (CONTRACT.test(statement)) return;
    const at = `${file} (statement ${i + 1}): `;
    if (DESTRUCTIVE.test(statement)) {
      problems.push(at + statement.trim().split('\n')[0].slice(0, 120));
      return;
    }
    if (number < TIGHTENING_FROM) return;
    const alters = bare(statement).matchAll(/\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([\w".]+)\s+([^;]*)/gi);
    for (const [, table, body] of alters) {
      // A table this migration creates is unknown to the previous build.
      if (created.has(tableName(table))) continue;
      const found = actions(body).find(tightens);
      if (found) problems.push(at + `${table} ${found.replace(/\s+/g, ' ')}`.slice(0, 120));
    }
  });
  return problems;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = readdirSync(DIR)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort()
    .flatMap((file) => checkMigration(file, readFileSync(join(DIR, file), 'utf8')));
  if (problems.length) {
    console.error('Migrations that break the previous build, without a "-- contract:" note:\n- ' + problems.join('\n- '));
    console.error('\nAdd a required column as nullable or with a default first. Ship the removal or the tightening in a');
    console.error('later release than the code that is ready for it, and mark the statement.');
    process.exit(1);
  }
  console.log('Migrations only expand (or are marked as contracting).');
}
