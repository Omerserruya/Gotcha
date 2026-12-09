-- Canned replies (2026-12-09): a workspace's saved replies, inserted with "/" in the composer.
-- Additive only: one new table. Each reply is also a knowledge document (sourceType 'canned_reply'), written by the ai service.
CREATE TABLE IF NOT EXISTS "canned_replies" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "title_key" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "knowledge_document_id" TEXT,
  "created_by" TEXT,
  "updated_by" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "canned_replies_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "canned_replies_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "canned_replies_tenant_id_title_key_key" ON "canned_replies" ("tenant_id", "title_key");
CREATE INDEX IF NOT EXISTS "canned_replies_tenant_id_idx" ON "canned_replies" ("tenant_id");
