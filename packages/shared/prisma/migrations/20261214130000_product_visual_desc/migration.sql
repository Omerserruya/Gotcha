-- What each product's main photo shows, described once by the vision model (2026-12-14, Instagram plan P2), so a
-- customer's photo can be matched to products by sight and not only by the words in their titles.
--
-- Additive only: five nullable columns on product_index. A product with none behaves exactly as before.

ALTER TABLE "product_index" ADD COLUMN IF NOT EXISTS "visual_desc" JSONB;
ALTER TABLE "product_index" ADD COLUMN IF NOT EXISTS "visual_text" TEXT;
ALTER TABLE "product_index" ADD COLUMN IF NOT EXISTS "visual_image_hash" TEXT;
ALTER TABLE "product_index" ADD COLUMN IF NOT EXISTS "visual_model" TEXT;
ALTER TABLE "product_index" ADD COLUMN IF NOT EXISTS "visual_at" TIMESTAMP(3);
