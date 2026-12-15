-- A product's gallery after its main image (A2, 2026-12-14): the photo describe reads other sides of the item.
-- Additive and nullable: rows fill on the next catalogue sync.
ALTER TABLE "product_index" ADD COLUMN IF NOT EXISTS "image_urls" JSONB;
