-- Warehouses: the places stock is received into and delivered from. A branch can have many; each has one
-- owner branch and can be shared with other branches of the same GSTIN (one stock total for all of them).
-- Its type decides which documents may use it (WH-01), its storage type whether it is a real place (WH-02).
CREATE TYPE "public"."warehouse_type" AS ENUM('general', 'packing', 'quarantine', 'reject', 'scrap', 'bonded', 'transit', 'service', 'internal', 'external');--> statement-breakpoint
CREATE TYPE "public"."warehouse_storage" AS ENUM('main', 'temporary', 'logical');--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "warehouses" (
	"id" varchar(40) PRIMARY KEY NOT NULL,
	"company_id" varchar(40) NOT NULL,
	"branch_id" varchar(40) NOT NULL,
	"code" varchar(20) NOT NULL,
	"name" varchar(100) NOT NULL,
	"type" "warehouse_type" DEFAULT 'general' NOT NULL,
	"storage" "warehouse_storage" DEFAULT 'main' NOT NULL,
	"valid_till" date,
	"party_id" varchar(40),
	"phone" varchar(20),
	"address_line1" varchar(200),
	"address_line2" varchar(200),
	"address_city" varchar(100),
	"address_state" varchar(100),
	"address_state_code" varchar(2),
	"address_postal_code" varchar(12),
	"address_country" char(2),
	"active" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "warehouses" ADD CONSTRAINT "warehouses_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouses" ADD CONSTRAINT "warehouses_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouses" ADD CONSTRAINT "warehouses_party_id_fkey" FOREIGN KEY ("party_id") REFERENCES "public"."parties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "warehouses_company_id_code_key" ON "warehouses" USING btree ("company_id",upper("code"));--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "warehouses_branch_id_idx" ON "warehouses" USING btree ("branch_id");--> statement-breakpoint
COMMENT ON COLUMN "warehouses"."branch_id" IS 'The owner branch (WH-09): only it shares the warehouse with others';--> statement-breakpoint
COMMENT ON COLUMN "warehouses"."party_id" IS 'Who holds our stock, for an EXTERNAL warehouse (job worker, rented godown); null for every other type';--> statement-breakpoint
COMMENT ON COLUMN "warehouses"."valid_till" IS 'TEMPORARY storage only: after this day goods can still go out, but none come in';--> statement-breakpoint

-- The branches that use a warehouse, the owner included, and each one's own default ticks. A branch has at
-- most one default for receiving and one for delivery.
CREATE TABLE IF NOT EXISTS "warehouse_branches" (
	"warehouse_id" varchar(40) NOT NULL,
	"branch_id" varchar(40) NOT NULL,
	"company_id" varchar(40) NOT NULL,
	"receiving" boolean DEFAULT false NOT NULL,
	"delivery" boolean DEFAULT false NOT NULL,
	CONSTRAINT "warehouse_branches_pkey" PRIMARY KEY("warehouse_id","branch_id")
);
--> statement-breakpoint
ALTER TABLE "warehouse_branches" ADD CONSTRAINT "warehouse_branches_warehouse_id_fkey" FOREIGN KEY ("warehouse_id") REFERENCES "public"."warehouses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse_branches" ADD CONSTRAINT "warehouse_branches_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse_branches" ADD CONSTRAINT "warehouse_branches_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "warehouse_branches_branch_id_idx" ON "warehouse_branches" USING btree ("branch_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "warehouse_branches_receiving_key" ON "warehouse_branches" USING btree ("branch_id") WHERE "receiving";--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "warehouse_branches_delivery_key" ON "warehouse_branches" USING btree ("branch_id") WHERE "delivery";--> statement-breakpoint

-- Every branch starts with one GENERAL + MAIN warehouse at its address, ticked for both receiving and delivery.
INSERT INTO "warehouses" ("id", "company_id", "branch_id", "code", "name", "address_line1", "address_line2", "address_city", "address_state", "address_state_code", "address_postal_code", "address_country", "phone")
SELECT 'whs_' || substr(md5("id" || ':main'), 1, 26), "company_id", "id", "code" || '-MAIN', left("name", 95) || ' Main', "address_line1", "address_line2", "address_city", "address_state", "address_state_code", "address_postal_code", "address_country", "phone"
FROM "branches"
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "warehouse_branches" ("warehouse_id", "branch_id", "company_id", "receiving", "delivery")
SELECT 'whs_' || substr(md5("id" || ':main'), 1, 26), "id", "company_id", true, true FROM "branches"
ON CONFLICT DO NOTHING;--> statement-breakpoint

-- A branch made later gets its own the same way, whichever path made it.
CREATE OR REPLACE FUNCTION branch_default_warehouse() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE wid text := 'whs_' || substr(md5(NEW.id || ':main'), 1, 26);
BEGIN
  INSERT INTO "warehouses" ("id", "company_id", "branch_id", "code", "name", "address_line1", "address_line2", "address_city", "address_state", "address_state_code", "address_postal_code", "address_country", "phone")
  VALUES (wid, NEW.company_id, NEW.id, NEW.code || '-MAIN', left(NEW.name, 95) || ' Main', NEW.address_line1, NEW.address_line2, NEW.address_city, NEW.address_state, NEW.address_state_code, NEW.address_postal_code, NEW.address_country, NEW.phone)
  ON CONFLICT DO NOTHING;
  IF FOUND THEN
    INSERT INTO "warehouse_branches" ("warehouse_id", "branch_id", "company_id", "receiving", "delivery") VALUES (wid, NEW.id, NEW.company_id, true, true) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "branches_default_warehouse" AFTER INSERT ON "branches" FOR EACH ROW EXECUTE FUNCTION branch_default_warehouse();--> statement-breakpoint

-- Where each movement happened. One written without it lands in its branch's default warehouse: receiving
-- for stock in, delivery for stock out, else any the branch owns.
ALTER TABLE "stock_movements" ADD COLUMN IF NOT EXISTS "warehouse_id" varchar(40);--> statement-breakpoint
UPDATE "stock_movements" m SET "warehouse_id" = 'whs_' || substr(md5(m."branch_id" || ':main'), 1, 26) WHERE m."warehouse_id" IS NULL;--> statement-breakpoint
CREATE OR REPLACE FUNCTION stock_movement_warehouse() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.warehouse_id IS NULL THEN
    SELECT wb.warehouse_id INTO NEW.warehouse_id FROM "warehouse_branches" wb
      WHERE wb.branch_id = NEW.branch_id AND (CASE WHEN NEW.quantity >= 0 THEN wb.receiving ELSE wb.delivery END)
      LIMIT 1;
  END IF;
  IF NEW.warehouse_id IS NULL THEN
    SELECT w.id INTO NEW.warehouse_id FROM "warehouses" w WHERE w.branch_id = NEW.branch_id AND w.type <> 'transit' ORDER BY w.created_at, w.id LIMIT 1;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "stock_movements_warehouse" BEFORE INSERT ON "stock_movements" FOR EACH ROW EXECUTE FUNCTION stock_movement_warehouse();--> statement-breakpoint
-- contract: not a tightening the previous build meets. It never writes warehouse_id, and the BEFORE INSERT
-- trigger above fills it with the branch's default warehouse, so its inserts still succeed.
ALTER TABLE "stock_movements" ALTER COLUMN "warehouse_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_warehouse_id_fkey" FOREIGN KEY ("warehouse_id") REFERENCES "public"."warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_movements_company_id_warehouse_id_item_id_idx" ON "stock_movements" USING btree ("company_id","warehouse_id","item_id");--> statement-breakpoint

-- The header warehouse (copied to each line, WH-03), each line's own, and a copy of the address printed (WH-07).
ALTER TABLE "documents" ADD COLUMN IF NOT EXISTS "warehouse_id" varchar(40);--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN IF NOT EXISTS "warehouse_address" jsonb;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_warehouse_id_fkey" FOREIGN KEY ("warehouse_id") REFERENCES "public"."warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
COMMENT ON COLUMN "documents"."warehouse_address" IS 'The warehouse address as it was when the document was issued; a later change to the warehouse leaves it';--> statement-breakpoint
ALTER TABLE "document_lines" ADD COLUMN IF NOT EXISTS "warehouse_id" varchar(40);--> statement-breakpoint
ALTER TABLE "document_lines" ADD CONSTRAINT "document_lines_warehouse_id_fkey" FOREIGN KEY ("warehouse_id") REFERENCES "public"."warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint

-- A transfer between two branches waits in the sending branch's TRANSIT warehouse until the other confirms
-- (WH-06). One in the same branch, or to a job worker, moves at once and is recorded here as received.
CREATE TABLE IF NOT EXISTS "stock_transfers" (
	"id" varchar(40) PRIMARY KEY NOT NULL,
	"company_id" varchar(40) NOT NULL,
	"item_id" varchar(40) NOT NULL,
	"quantity" numeric(18, 3) NOT NULL,
	"from_branch_id" varchar(40) NOT NULL,
	"from_warehouse_id" varchar(40) NOT NULL,
	"to_branch_id" varchar(40) NOT NULL,
	"to_warehouse_id" varchar(40) NOT NULL,
	"via_warehouse_id" varchar(40),
	"status" varchar(12) DEFAULT 'received' NOT NULL,
	"sent_date" date NOT NULL,
	"received_date" date,
	"notes" text,
	"created_by" varchar(40) NOT NULL,
	"received_by" varchar(40),
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "stock_transfers" ADD CONSTRAINT "stock_transfers_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_transfers" ADD CONSTRAINT "stock_transfers_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "public"."items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_transfers" ADD CONSTRAINT "stock_transfers_from_warehouse_id_fkey" FOREIGN KEY ("from_warehouse_id") REFERENCES "public"."warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_transfers" ADD CONSTRAINT "stock_transfers_to_warehouse_id_fkey" FOREIGN KEY ("to_warehouse_id") REFERENCES "public"."warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_transfers" ADD CONSTRAINT "stock_transfers_via_warehouse_id_fkey" FOREIGN KEY ("via_warehouse_id") REFERENCES "public"."warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_transfers_company_id_status_idx" ON "stock_transfers" USING btree ("company_id","status");--> statement-breakpoint

ALTER TABLE "warehouses" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "warehouses" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant" ON "warehouses" FOR ALL USING ("company_id" = ANY (app_company_ids())) WITH CHECK ("company_id" = ANY (app_company_ids()));--> statement-breakpoint
ALTER TABLE "warehouse_branches" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "warehouse_branches" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant" ON "warehouse_branches" FOR ALL USING ("company_id" = ANY (app_company_ids())) WITH CHECK ("company_id" = ANY (app_company_ids()));--> statement-breakpoint
ALTER TABLE "stock_transfers" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "stock_transfers" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant" ON "stock_transfers" FOR ALL USING ("company_id" = ANY (app_company_ids())) WITH CHECK ("company_id" = ANY (app_company_ids()));
