-- Product copy (2026-12-07, Omer: the employee answers price, stock and promotions from the copy). Additive only:
-- nullable columns on product_index, no backfill (the next sync fills them), no index, no data change.
-- regular_price / sale_price: the product's prices as the store states them; sale_from / sale_to: the sale's window
-- (Woo date_on_sale_from/to; Shopify has none, its compareAtPrice is the regular price). variants: per variant
-- price, regular and sale price, sale window, stock (and Shopify's inventory item id, for inventory webhooks).
-- copy_hash: change detection of these facts. refreshed_at: the last time a sync or a webhook confirmed the row.
-- Idempotent: safe to run twice.
--
-- Rollback:
--   ALTER TABLE "product_index" DROP COLUMN IF EXISTS "regular_price", DROP COLUMN IF EXISTS "sale_price",
--     DROP COLUMN IF EXISTS "sale_from", DROP COLUMN IF EXISTS "sale_to", DROP COLUMN IF EXISTS "currency",
--     DROP COLUMN IF EXISTS "image_url", DROP COLUMN IF EXISTS "variants", DROP COLUMN IF EXISTS "copy_hash",
--     DROP COLUMN IF EXISTS "refreshed_at";

ALTER TABLE "product_index" ADD COLUMN IF NOT EXISTS "regular_price" TEXT;
ALTER TABLE "product_index" ADD COLUMN IF NOT EXISTS "sale_price" TEXT;
ALTER TABLE "product_index" ADD COLUMN IF NOT EXISTS "sale_from" TIMESTAMP(3);
ALTER TABLE "product_index" ADD COLUMN IF NOT EXISTS "sale_to" TIMESTAMP(3);
ALTER TABLE "product_index" ADD COLUMN IF NOT EXISTS "currency" TEXT;
ALTER TABLE "product_index" ADD COLUMN IF NOT EXISTS "image_url" TEXT;
ALTER TABLE "product_index" ADD COLUMN IF NOT EXISTS "variants" JSONB;
ALTER TABLE "product_index" ADD COLUMN IF NOT EXISTS "copy_hash" TEXT;
ALTER TABLE "product_index" ADD COLUMN IF NOT EXISTS "refreshed_at" TIMESTAMP(3);
