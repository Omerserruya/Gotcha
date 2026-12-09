-- Meta data-deletion and deauthorize callbacks (2026-12-09, Meta deletion review item 1). One row per callback:
-- the app-scoped id of the business owner who removed the app, what was done, and the confirmation code Meta shows
-- them (the public status page reads it). No tenant column (an owner can span workspaces), no customer data.
-- Additive only: one new table. Idempotent: safe to run twice.
--
-- Rollback:
--   DROP TABLE IF EXISTS "data_deletion_requests";

CREATE TABLE IF NOT EXISTS "data_deletion_requests" (
    "id" TEXT NOT NULL,
    "confirmation_code" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "app" TEXT NOT NULL,
    "meta_user_id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'received',
    "channels_matched" INTEGER NOT NULL DEFAULT 0,
    "detail" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMP(3),
    CONSTRAINT "data_deletion_requests_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "data_deletion_requests_confirmation_code_key" ON "data_deletion_requests"("confirmation_code");
CREATE INDEX IF NOT EXISTS "data_deletion_requests_meta_user_id_idx" ON "data_deletion_requests"("meta_user_id");
