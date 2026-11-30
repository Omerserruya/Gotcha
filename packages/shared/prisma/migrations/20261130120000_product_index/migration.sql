-- Product index (2026-11-30). Additive only: one new table and its indexes, no backfill.
-- One row per product of a connected store, for search by meaning (services/ai product-index.service.ts).
-- embedding is REAL[] (no pgvector extension); cosine is computed in the ai service.
-- No foreign key: rows of a disconnected store are removed by that store's next sync.
-- Idempotent: safe to run twice.
--
-- Rollback:
--   DROP TABLE IF EXISTS "product_index";

-- CreateTable
CREATE TABLE IF NOT EXISTS "product_index" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "store_key" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "categories" TEXT[],
    "doc_text" TEXT NOT NULL,
    "doc_hash" TEXT NOT NULL,
    "embedding" REAL[],
    "price_snapshot" TEXT,
    "stock_snapshot" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "product_index_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "product_index_tenant_id_store_key_product_id_key" ON "product_index"("tenant_id", "store_key", "product_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "product_index_tenant_id_store_key_idx" ON "product_index"("tenant_id", "store_key");
