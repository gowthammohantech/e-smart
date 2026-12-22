-- A receipt entry settled by a customer's credit notes: the credit applications it made share one receipt,
-- numbered from the payments series (PAY/…), so the entry lists and opens as one receipt. No money moves and
-- nothing is posted: the notes credited the customer when issued. Applications made elsewhere have none.
ALTER TABLE "credit_applications" ADD COLUMN IF NOT EXISTS "receipt_id" varchar(40);--> statement-breakpoint
ALTER TABLE "credit_applications" ADD COLUMN IF NOT EXISTS "receipt_number" varchar(40);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "credit_applications_receipt_id_idx" ON "credit_applications" USING btree ("receipt_id");--> statement-breakpoint
-- The same note on the same invoice may now come from two receipt entries: one row each.
-- contract: a uniqueness guard only, which no code reads (no ON CONFLICT; the previous build looks the row up and adds to it); the next statement rebuilds it without UNIQUE, so a rollback still finds the index.
DROP INDEX IF EXISTS "credit_applications_note_id_document_id_idx";--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "credit_applications_note_id_document_id_idx" ON "credit_applications" USING btree ("note_id","document_id");
