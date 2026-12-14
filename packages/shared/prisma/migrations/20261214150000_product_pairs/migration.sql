-- Bought together (2026-12-14, Instagram plan item 1). Additive: one new table, aggregates only.
CREATE TABLE "product_pairs" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "store_key" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "partner_id" TEXT NOT NULL,
    "together" INTEGER NOT NULL,
    "anchor_orders" INTEGER NOT NULL,
    "confidence" DOUBLE PRECISION NOT NULL,
    "lift" DOUBLE PRECISION NOT NULL,
    "orders_seen" INTEGER NOT NULL,
    "computed_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "product_pairs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "product_pairs_tenant_id_store_key_product_id_partner_id_key" ON "product_pairs"("tenant_id", "store_key", "product_id", "partner_id");

CREATE INDEX "product_pairs_tenant_id_store_key_product_id_idx" ON "product_pairs"("tenant_id", "store_key", "product_id");
