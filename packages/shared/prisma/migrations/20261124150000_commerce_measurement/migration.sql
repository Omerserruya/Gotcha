-- Commerce measurement (2026-11-24). Additive only: two new tables, nothing existing changes, no backfill.
-- commerce_events: add-to-cart (success), failed add-to-cart, attributed orders; ids and amounts only.
-- commerce_link_tokens: the opaque gc= token of a conversation's store links.

-- CreateTable
CREATE TABLE "commerce_events" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "conversation_id" TEXT,
    "channel" TEXT,
    "source" TEXT,
    "store_platform" TEXT NOT NULL,
    "product_id" TEXT,
    "variant_id" TEXT,
    "quantity" INTEGER,
    "unit_price" DECIMAL(14,2),
    "currency" TEXT,
    "line_value" DECIMAL(14,2),
    "order_id" TEXT,
    "order_total" DECIMAL(14,2),
    "matched_by" TEXT,
    "fail_code" TEXT,
    "dedupe_key" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "commerce_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "commerce_link_tokens" (
    "token" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "conversation_id" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "commerce_link_tokens_pkey" PRIMARY KEY ("token")
);

-- CreateIndex
CREATE INDEX "commerce_events_tenant_id_kind_at_idx" ON "commerce_events"("tenant_id", "kind", "at");

-- CreateIndex
CREATE UNIQUE INDEX "commerce_events_tenant_id_dedupe_key_key" ON "commerce_events"("tenant_id", "dedupe_key");

-- CreateIndex
CREATE UNIQUE INDEX "commerce_link_tokens_conversation_id_key" ON "commerce_link_tokens"("conversation_id");

-- CreateIndex
CREATE INDEX "commerce_link_tokens_tenant_id_idx" ON "commerce_link_tokens"("tenant_id");

-- AddForeignKey
ALTER TABLE "commerce_events" ADD CONSTRAINT "commerce_events_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commerce_link_tokens" ADD CONSTRAINT "commerce_link_tokens_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
