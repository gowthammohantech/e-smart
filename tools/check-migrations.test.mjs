import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkMigration } from './check-migrations.mjs';

const count = (sql, file = '0090_x.sql') => checkMigration(file, sql).length;
const real = (file) => readFileSync(new URL(`../packages/db/migrations/${file}`, import.meta.url), 'utf8');

test('a required column needs a default', () => {
  assert.equal(count('ALTER TABLE "a" ADD COLUMN "b" varchar(20) NOT NULL;'), 1);
  assert.equal(count('ALTER TABLE a\n  ADD b numeric(6, 3) NOT NULL;'), 1);
  assert.equal(count(`ALTER TABLE "a" ADD COLUMN "b" text DEFAULT 'x' NOT NULL;`), 0);
  assert.equal(count('ALTER TABLE "a" ADD COLUMN "b" bigserial NOT NULL;'), 0);
  assert.equal(count('ALTER TABLE "a" ADD COLUMN "b" date;'), 0);
});

test('each column of one ALTER TABLE is judged by itself', () => {
  assert.equal(count('ALTER TABLE "a" ADD COLUMN "b" int DEFAULT 0 NOT NULL, ADD COLUMN "c" numeric(6, 3) NOT NULL;'), 1);
  assert.equal(count('ALTER TABLE "a" ADD COLUMN "b" int DEFAULT 0, ADD COLUMN "c" int;'), 0);
});

test('SET NOT NULL and dropped constraints are caught, also inside a DO block', () => {
  assert.equal(count('ALTER TABLE "a" ALTER COLUMN "b" SET NOT NULL;'), 1);
  assert.equal(count('ALTER TABLE "public"."a" DROP CONSTRAINT IF EXISTS "a_pkey";'), 1);
  assert.equal(count('DO $$ BEGIN\n  ALTER TABLE "a" DROP CONSTRAINT "a_pkey";\nEND $$;'), 1);
  assert.equal(count('ALTER TABLE "a" ALTER COLUMN "b" DROP NOT NULL;'), 0);
});

test('a contract note allows its own statement only', () => {
  const noted = '-- contract: nothing inserts without it since 3.2\nALTER TABLE "a" ALTER COLUMN "b" SET NOT NULL;';
  assert.equal(count(noted), 0);
  assert.equal(count(`${noted}--> statement-breakpoint\nALTER TABLE "a" ALTER COLUMN "c" SET NOT NULL;`), 1);
});

test('a table created in the same migration is free to change', () => {
  assert.equal(count('CREATE TABLE IF NOT EXISTS "a" ("id" int);--> statement-breakpoint\nALTER TABLE "public"."a" ADD COLUMN "b" int NOT NULL;'), 0);
});

test('comments and strings are not statements', () => {
  assert.equal(count('-- ALTER TABLE "a" ALTER COLUMN "b" SET NOT NULL;\nSELECT 1;'), 0);
  assert.equal(count(`COMMENT ON TABLE "a" IS 'ALTER TABLE a DROP CONSTRAINT b; it''s text';`), 0);
});

test('drops, renames and retypes are still caught', () => {
  assert.equal(count('ALTER TABLE "a" DROP COLUMN "b";', '0050_x.sql'), 1);
  assert.equal(count('ALTER TABLE "a" RENAME COLUMN "b" TO "c";'), 1);
  assert.equal(count('ALTER TABLE "a" ALTER COLUMN "b" SET DATA TYPE text;'), 1);
});

test('0086 would be caught if it were written today, and is left alone as shipped', () => {
  const sql = real('0086_gstin_lookup_source.sql');
  assert.equal(count(sql, '0090_gstin_lookup_source.sql'), 3);
  assert.equal(count(sql, '0086_gstin_lookup_source.sql'), 0);
});

test('0085, 0087, 0088 and 0089 pass under the new rules', () => {
  for (const name of ['0085_credit_note_refunds', '0087_filing_reminder', '0088_credit_note_receipts', '0089_supplier_doc_date']) {
    assert.deepEqual(checkMigration('0090_x.sql', real(`${name}.sql`)), [], name);
  }
});
