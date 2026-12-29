-- Branch-wise document numbering (Smart Pro and Smart Business): each branch numbers its sales and purchase
-- documents from its own rows, one per financial year + document kind + voucher type. Off until a company
-- turns it on; until then the company-wide numbering_series keeps numbering, as before.
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "branch_numbering" boolean DEFAULT false NOT NULL;--> statement-breakpoint
COMMENT ON COLUMN "companies"."branch_numbering" IS 'Sales and purchase documents number from the branch-wise rows (numbering_rows) rather than numbering_series';--> statement-breakpoint

-- The kinds of one transaction that count apart: Domestic and Export invoices, say.
CREATE TABLE IF NOT EXISTS "voucher_types" (
	"id" varchar(40) PRIMARY KEY NOT NULL,
	"company_id" varchar(40) NOT NULL,
	"kind" "numbering_kind" NOT NULL,
	"name" varchar(40) NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "voucher_types" ADD CONSTRAINT "voucher_types_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "voucher_types_company_id_kind_name_key" ON "voucher_types" USING btree ("company_id","kind",lower("name"));--> statement-breakpoint

-- One numbering row: the branch that owns it, its year (by start date), transaction and voucher type, and
-- Prefix + No. of Digits + Suffix. last_issued is the last running number given, null until the first;
-- the next is (last_issued, else last_no_used) + 1. gstin is the registration its numbers are unique under.
CREATE TABLE IF NOT EXISTS "numbering_rows" (
	"id" varchar(40) PRIMARY KEY NOT NULL,
	"company_id" varchar(40) NOT NULL,
	"branch_id" varchar(40) NOT NULL,
	"year_start" date NOT NULL,
	"kind" "numbering_kind" NOT NULL,
	"voucher_type_id" varchar(40) NOT NULL,
	"prefix" varchar(16) DEFAULT '' NOT NULL,
	"digits" smallint DEFAULT 4 NOT NULL,
	"suffix" varchar(16) DEFAULT '' NOT NULL,
	"last_no_used" integer DEFAULT 0 NOT NULL,
	"last_issued" integer,
	"last_date" date,
	"is_default" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"gstin" varchar(15),
	"source_row_id" varchar(40),
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "numbering_rows" ADD CONSTRAINT "numbering_rows_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "numbering_rows" ADD CONSTRAINT "numbering_rows_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "numbering_rows" ADD CONSTRAINT "numbering_rows_voucher_type_id_fkey" FOREIGN KEY ("voucher_type_id") REFERENCES "public"."voucher_types"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "numbering_rows_company_id_year_start_kind_idx" ON "numbering_rows" USING btree ("company_id","year_start","kind");--> statement-breakpoint
COMMENT ON COLUMN "numbering_rows"."source_row_id" IS 'A Separate count row copied from another branch''s row by its multi-branch toggle';--> statement-breakpoint

-- Which row a branch numbers from, for each year + transaction + voucher type: its own row, or one another
-- branch shares with it (same GSTIN). The key keeps a branch to one series for each (NUM-02).
CREATE TABLE IF NOT EXISTS "numbering_branches" (
	"company_id" varchar(40) NOT NULL,
	"branch_id" varchar(40) NOT NULL,
	"year_start" date NOT NULL,
	"kind" "numbering_kind" NOT NULL,
	"voucher_type_id" varchar(40) NOT NULL,
	"row_id" varchar(40) NOT NULL,
	"shared" boolean DEFAULT false NOT NULL,
	CONSTRAINT "numbering_branches_pkey" PRIMARY KEY("branch_id","year_start","kind","voucher_type_id")
);
--> statement-breakpoint
ALTER TABLE "numbering_branches" ADD CONSTRAINT "numbering_branches_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "numbering_branches" ADD CONSTRAINT "numbering_branches_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "numbering_branches" ADD CONSTRAINT "numbering_branches_row_id_fkey" FOREIGN KEY ("row_id") REFERENCES "public"."numbering_rows"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "numbering_branches_row_id_idx" ON "numbering_branches" USING btree ("row_id");--> statement-breakpoint

-- A document numbered the branch-wise way keeps its voucher type, the row its number came from, and the
-- GSTIN + year its number is unique within. Earlier documents keep an empty scope: unique in the company.
ALTER TABLE "documents" ADD COLUMN IF NOT EXISTS "voucher_type_id" varchar(40);--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN IF NOT EXISTS "numbering_row_id" varchar(40);--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN IF NOT EXISTS "number_scope" varchar(24) DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_voucher_type_id_fkey" FOREIGN KEY ("voucher_type_id") REFERENCES "public"."voucher_types"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_numbering_row_id_fkey" FOREIGN KEY ("numbering_row_id") REFERENCES "public"."numbering_rows"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
COMMENT ON COLUMN "documents"."number_scope" IS 'GSTIN:year a branch-wise number is unique within; empty for company-wide numbers';--> statement-breakpoint
-- contract: not a removal. The index is rebuilt two statements on with number_scope added (a branch-wise number is unique per GSTIN and year); nothing stops using it, so a rollback still finds it.
DROP INDEX IF EXISTS "documents_company_id_kind_number_issued_key";--> statement-breakpoint
-- contract: not a removal. The index is rebuilt two statements on with number_scope added (a branch-wise number is unique per GSTIN and year); nothing stops using it, so a rollback still finds it.
DROP INDEX IF EXISTS "documents_company_id_kind_number_ci_key";--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "documents_company_id_kind_number_issued_key" ON "documents" USING btree ("company_id","kind","number_scope","number") WHERE "documents"."number" NOT LIKE '%-DRAFT';--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "documents_company_id_kind_number_ci_key" ON "documents" USING btree ("company_id","kind","number_scope",lower("number")) WHERE "documents"."number" NOT LIKE '%-DRAFT';--> statement-breakpoint

-- Row-level security, as every company table has it (0061, docs/database/rls.md).
ALTER TABLE "voucher_types" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "voucher_types" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant" ON "voucher_types" FOR ALL USING ("company_id" = ANY (app_company_ids())) WITH CHECK ("company_id" = ANY (app_company_ids()));--> statement-breakpoint
ALTER TABLE "numbering_rows" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "numbering_rows" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant" ON "numbering_rows" FOR ALL USING ("company_id" = ANY (app_company_ids())) WITH CHECK ("company_id" = ANY (app_company_ids()));--> statement-breakpoint
ALTER TABLE "numbering_branches" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "numbering_branches" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant" ON "numbering_branches" FOR ALL USING ("company_id" = ANY (app_company_ids())) WITH CHECK ("company_id" = ANY (app_company_ids()));
