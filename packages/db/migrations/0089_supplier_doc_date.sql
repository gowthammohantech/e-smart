-- A purchase keeps the date on the supplier's own bill beside its own (booking) date: GSTR-2B shows the
-- supplier's date, so the 2B match compares that one, and a bill entered days after it was issued still matches.
-- Null reads as the document date, as every bill entered before this has it.
ALTER TABLE "documents" ADD COLUMN IF NOT EXISTS "supplier_doc_date" date;--> statement-breakpoint
COMMENT ON COLUMN "documents"."supplier_doc_date" IS 'On a purchase: the date on the supplier''s bill, which GSTR-2B shows; null = the document date';
