-- Money paid back to a customer out of the credit left on a credit note (a note on an invoice already paid,
-- or a direct note): the note it refunds. Like refund_of_payment_id for an advance, it settles no document.
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "refund_of_note_id" varchar(40);--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "payments" ADD CONSTRAINT "payments_refund_of_note_id_fkey" FOREIGN KEY ("refund_of_note_id") REFERENCES "public"."documents"("id");
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payments_refund_of_note_id_idx" ON "payments" USING btree ("refund_of_note_id");
