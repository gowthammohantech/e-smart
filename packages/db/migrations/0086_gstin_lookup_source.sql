-- The GSTIN lookup cache records which register answered (gateway + environment), and is keyed by it, so a
-- sandbox's sample answer is never served where a live register would be asked, nor one gateway's for another's.
-- Rows already cached don't say who answered them (some are sandbox samples), so they go: it is only a cache,
-- and each GSTIN is fetched again on its next lookup.
DELETE FROM "gstin_lookups";--> statement-breakpoint
ALTER TABLE "gstin_lookups" ADD COLUMN IF NOT EXISTS "gsp_provider" varchar(20) NOT NULL;--> statement-breakpoint
ALTER TABLE "gstin_lookups" ADD COLUMN IF NOT EXISTS "gsp_environment" varchar(20) NOT NULL;--> statement-breakpoint
ALTER TABLE "gstin_lookups" DROP CONSTRAINT IF EXISTS "gstin_lookups_pkey";--> statement-breakpoint
ALTER TABLE "gstin_lookups" ADD CONSTRAINT "gstin_lookups_pkey" PRIMARY KEY ("gstin", "gsp_provider", "gsp_environment");--> statement-breakpoint
COMMENT ON COLUMN "gstin_lookups"."gsp_provider" IS 'Who answered: adaequare, whitebooks (or simulator)';--> statement-breakpoint
COMMENT ON COLUMN "gstin_lookups"."gsp_environment" IS 'sandbox or production (or simulator)';
