-- Channel account handler (2026-11-29). Additive only: one nullable column and one index, no backfill.
-- handler_user_id: the one workspace member who handles this account (null = the whole team).
-- No foreign key, matching connected_by: readers ignore an inactive or deleted user.
-- Idempotent: safe to run twice.
--
-- Rollback:
--   DROP INDEX IF EXISTS "channel_accounts_tenant_id_handler_user_id_idx";
--   ALTER TABLE "channel_accounts" DROP COLUMN IF EXISTS "handler_user_id";

-- AlterTable
ALTER TABLE "channel_accounts" ADD COLUMN IF NOT EXISTS "handler_user_id" TEXT;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "channel_accounts_tenant_id_handler_user_id_idx" ON "channel_accounts"("tenant_id", "handler_user_id");
