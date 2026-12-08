-- Product copy, the product's link (2026-12-07): answers built from the copy carry the product's page, as the
-- live answers did (the engine's product links and the widget's cards read it). Woo: the product's permalink;
-- Shopify: onlineStoreUrl (null when the product is not on the online store). Additive only: one nullable column,
-- no backfill (the next sync fills it), no index. Idempotent: safe to run twice.
--
-- Rollback:
--   ALTER TABLE "product_index" DROP COLUMN IF EXISTS "permalink";

ALTER TABLE "product_index" ADD COLUMN IF NOT EXISTS "permalink" TEXT;
