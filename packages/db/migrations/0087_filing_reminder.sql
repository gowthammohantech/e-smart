-- The filing reminder counts from the day it started watching a GSTIN (the business joined, or added it):
-- returns for periods before that are asked about rather than shown as late.
CREATE TABLE IF NOT EXISTS "gstin_tracking" (
	"company_id" varchar(40) NOT NULL,
	"gstin" varchar(15) NOT NULL,
	"since" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gstin_tracking_pkey" PRIMARY KEY("company_id","gstin")
);--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "gstin_tracking" ADD CONSTRAINT "gstin_tracking_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id");
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
-- What the business said of a return due before it joined: filed elsewhere, or not yet. Read by the
-- reminder only; unlike a filed gst_returns row it closes nothing in the books.
CREATE TABLE IF NOT EXISTS "filing_answers" (
	"company_id" varchar(40) NOT NULL,
	"gstin" varchar(15) NOT NULL,
	"kind" varchar(10) NOT NULL,
	"period" char(6) NOT NULL,
	"answer" varchar(10) NOT NULL,
	"answered_by" varchar(40),
	"answered_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "filing_answers_pkey" PRIMARY KEY("company_id","gstin","kind","period"),
	CONSTRAINT "filing_answers_answer_check" CHECK ("answer" IN ('filed', 'notFiled'))
);--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "filing_answers" ADD CONSTRAINT "filing_answers_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id");
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
