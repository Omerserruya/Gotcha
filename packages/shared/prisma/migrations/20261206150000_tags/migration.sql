-- Tags (2026-12-06, Omer's roadmap 2): a workspace's coloured labels on conversations and customers.
-- Additive only. The backfill turns each workspace's distinct Contact.tags strings into customer tags and links them;
-- contacts.tags (JSON) stays as it is and keeps being written (segments and broadcasts read it).
CREATE TABLE IF NOT EXISTS "tags" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "name_key" TEXT NOT NULL,
  "color" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'BOTH',
  "archived_at" TIMESTAMP(3),
  "created_by" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "tags_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "tags_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "tags_tenant_id_name_key_key" ON "tags" ("tenant_id", "name_key");
CREATE INDEX IF NOT EXISTS "tags_tenant_id_idx" ON "tags" ("tenant_id");

CREATE TABLE IF NOT EXISTS "conversation_tags" (
  "conversation_id" TEXT NOT NULL,
  "tag_id" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "added_by" TEXT,
  "added_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "conversation_tags_pkey" PRIMARY KEY ("conversation_id", "tag_id"),
  CONSTRAINT "conversation_tags_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "conversation_tags_tag_id_fkey" FOREIGN KEY ("tag_id") REFERENCES "tags"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "conversation_tags_tag_id_idx" ON "conversation_tags" ("tag_id");
CREATE INDEX IF NOT EXISTS "conversation_tags_tenant_id_tag_id_idx" ON "conversation_tags" ("tenant_id", "tag_id");

CREATE TABLE IF NOT EXISTS "contact_tags" (
  "contact_id" TEXT NOT NULL,
  "tag_id" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "added_by" TEXT,
  "added_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "contact_tags_pkey" PRIMARY KEY ("contact_id", "tag_id"),
  CONSTRAINT "contact_tags_contact_id_fkey" FOREIGN KEY ("contact_id") REFERENCES "contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "contact_tags_tag_id_fkey" FOREIGN KEY ("tag_id") REFERENCES "tags"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "contact_tags_tag_id_idx" ON "contact_tags" ("tag_id");
CREATE INDEX IF NOT EXISTS "contact_tags_tenant_id_tag_id_idx" ON "contact_tags" ("tenant_id", "tag_id");

-- Backfill: the distinct trimmed strings in contacts.tags, per workspace (first spelling wins), as customer tags.
-- The colour is the same name-hash palette the service uses (lib/tag-palette): 12 colours, by md5 of the name key.
WITH names AS (
  SELECT c.tenant_id, btrim(t.value) AS name, lower(btrim(t.value)) AS name_key
    FROM contacts c, jsonb_array_elements_text(CASE WHEN jsonb_typeof(c.tags) = 'array' THEN c.tags ELSE '[]'::jsonb END) AS t(value)
   WHERE c.merged_into_id IS NULL AND length(btrim(t.value)) BETWEEN 1 AND 40
), firsts AS (
  SELECT DISTINCT ON (tenant_id, name_key) tenant_id, name, name_key FROM names ORDER BY tenant_id, name_key, name
)
INSERT INTO "tags" ("id", "tenant_id", "name", "name_key", "color", "kind", "created_by", "updated_at")
SELECT 'tag_' || md5(f.tenant_id || ':' || f.name_key), f.tenant_id, f.name, f.name_key,
       (ARRAY['#2563EB','#15803D','#DC2626','#B45309','#7C3AED','#DB2777','#0E7490','#4D7C0F','#C2410C','#4F46E5','#0F766E','#9333EA'])
         [1 + (('x' || substr(md5(f.name_key), 1, 8))::bit(32)::bigint % 12)::int],
       'CUSTOMER', 'backfill', CURRENT_TIMESTAMP
  FROM firsts f
ON CONFLICT ("tenant_id", "name_key") DO NOTHING;

INSERT INTO "contact_tags" ("contact_id", "tag_id", "tenant_id", "added_by")
SELECT DISTINCT c.id, tg.id, c.tenant_id, 'backfill'
  FROM contacts c
  CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(c.tags) = 'array' THEN c.tags ELSE '[]'::jsonb END) AS t(value)
  JOIN "tags" tg ON tg.tenant_id = c.tenant_id AND tg.name_key = lower(btrim(t.value))
 WHERE c.merged_into_id IS NULL
ON CONFLICT DO NOTHING;
