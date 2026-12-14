-- The brand's Instagram stories, posts and reels, and the products matched to them (2026-12-14, Instagram plan B1.5
-- and P2).
--
-- Additive only: two new tables. Only our own uploads links and the permalink are kept, never Meta's CDN links.
-- Both cascade from the tenant; the content also cascades from its channel account, so a deleted account leaves
-- no rows behind.

CREATE TABLE IF NOT EXISTS "instagram_content" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "channel_account_id" TEXT NOT NULL,
    "media_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "media_type" TEXT NOT NULL,
    "media_url" TEXT,
    "thumbnail_url" TEXT,
    "download_error" TEXT,
    "permalink" TEXT,
    "caption" TEXT,
    "published_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3),
    "fetched_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "instagram_content_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "instagram_content_tenant_id_media_id_key" ON "instagram_content"("tenant_id", "media_id");
CREATE INDEX IF NOT EXISTS "instagram_content_tenant_id_kind_published_at_idx" ON "instagram_content"("tenant_id", "kind", "published_at");
CREATE INDEX IF NOT EXISTS "instagram_content_channel_account_id_idx" ON "instagram_content"("channel_account_id");

CREATE TABLE IF NOT EXISTS "instagram_content_matches" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "content_id" TEXT NOT NULL,
    "product_source" TEXT NOT NULL,
    "product_ref" TEXT NOT NULL,
    "title" TEXT,
    "image_url" TEXT,
    "confidence" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'proposed',
    "decided_by_user_id" TEXT,
    "decided_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "instagram_content_matches_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "instagram_content_matches_content_id_product_source_product_key" ON "instagram_content_matches"("content_id", "product_source", "product_ref");
CREATE INDEX IF NOT EXISTS "instagram_content_matches_tenant_id_status_idx" ON "instagram_content_matches"("tenant_id", "status");

DO $$ BEGIN
  ALTER TABLE "instagram_content" ADD CONSTRAINT "instagram_content_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "instagram_content" ADD CONSTRAINT "instagram_content_channel_account_id_fkey" FOREIGN KEY ("channel_account_id") REFERENCES "channel_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "instagram_content_matches" ADD CONSTRAINT "instagram_content_matches_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "instagram_content_matches" ADD CONSTRAINT "instagram_content_matches_content_id_fkey" FOREIGN KEY ("content_id") REFERENCES "instagram_content"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
