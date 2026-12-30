-- Expenses by the account they were paid from. Saving any payment or expense works out what its cash or bank account
-- holds (no account pays out more than it holds, RULES 6.26), and that sums the account's expenses; payments already
-- have this index, expenses did not, so the database read every company's expenses to do it. Nothing else changes.
CREATE INDEX IF NOT EXISTS "expenses_account_id_idx" ON "expenses" USING btree ("account_id");
