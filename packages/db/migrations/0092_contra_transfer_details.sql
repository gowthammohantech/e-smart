-- A contra (money between the business's own cash and bank accounts) records how it moved and the bank's
-- transaction number. Both are optional; contras entered before this have neither.
ALTER TABLE "vouchers" ADD COLUMN IF NOT EXISTS "transfer_type" varchar(20);--> statement-breakpoint
ALTER TABLE "vouchers" ADD COLUMN IF NOT EXISTS "transaction_id" varchar(100);--> statement-breakpoint
COMMENT ON COLUMN "vouchers"."transfer_type" IS 'On a contra: deposit, withdrawal, neft, rtgs, imps, cheque or upi; null = not given';--> statement-breakpoint
COMMENT ON COLUMN "vouchers"."transaction_id" IS 'On a contra: the bank''s transaction number (UTR, cheque number); optional';
