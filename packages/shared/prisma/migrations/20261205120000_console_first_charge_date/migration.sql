-- Console first charge date (2026-12-05, Omer). Additive only: no backfill, no default that changes behaviour.
-- A subscription without charge_date_set_at runs today's code paths unchanged.
ALTER TABLE "plans" ADD COLUMN IF NOT EXISTS "annual_discount_percent" INTEGER NOT NULL DEFAULT 10;
ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "charge_date_set_at" TIMESTAMP(3);
ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "charge_date_set_by" TEXT;
ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "credits_override" INTEGER;
ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "trial_ended_at" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "subscriptions_charge_date_set_at_idx" ON "subscriptions" ("charge_date_set_at");
ALTER TABLE "tenant_billing_provisioning_requests" ADD COLUMN IF NOT EXISTS "console_terms" JSONB;
