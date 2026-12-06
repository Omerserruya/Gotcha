-- Every workspace's Tenant.default_locale beside the language of its own content (2026-11-25, READ-ONLY).
--
-- The rule is services/ai/src/services/business-language.ts businessLanguage(), in SQL: letters counted over the
-- business profile (organization name, description), its 30 newest knowledge documents (first 2000 characters each)
-- and its 50 newest imported customer questions. Hebrew when Hebrew is at least 20% of the letters (a Hebrew store's
-- product names are often English); no answer under 200 letters. `differs` marks the rows a backfill would change; `content_lang` NULL is never backfilled.
--
-- Run: psql ... -f tenant-locale-report.sql   (SELECT only; no customer text is printed, only letter counts)
WITH txt AS (
  SELECT t.id, t.name, t.status, t.default_locale,
    coalesce(bp.organization_name, '') || ' ' || coalesce(bp.business_description, '') || ' ' ||
    coalesce((SELECT string_agg(left(d.content, 2000), ' ') FROM (
      SELECT content FROM knowledge_documents d WHERE d.tenant_id = t.id ORDER BY d.updated_at DESC LIMIT 30) d), '') || ' ' ||
    coalesce((SELECT string_agg(q.question, ' ') FROM (
      SELECT question FROM knowledge_candidates c WHERE c.tenant_id = t.id ORDER BY c.created_at DESC LIMIT 50) q), '') AS s
  FROM tenants t
  LEFT JOIN business_profiles bp ON bp.tenant_id = t.id
), counted AS (
  SELECT id, name, status, default_locale,
    length(regexp_replace(s, '[^א-ת]', '', 'g')) AS he_letters,
    length(regexp_replace(s, '[^A-Za-z]', '', 'g')) AS en_letters
  FROM txt
)
SELECT id, name, status, default_locale, he_letters, en_letters,
  CASE WHEN he_letters + en_letters < 200 THEN NULL WHEN he_letters >= 0.2 * (he_letters + en_letters) THEN 'he' ELSE 'en' END AS content_lang,
  (CASE WHEN he_letters + en_letters < 200 THEN NULL WHEN he_letters >= 0.2 * (he_letters + en_letters) THEN 'he' ELSE 'en' END) IS NOT NULL
    AND lower(left(default_locale, 2)) <> (CASE WHEN he_letters >= 0.2 * (he_letters + en_letters) THEN 'he' ELSE 'en' END) AS differs
FROM counted
ORDER BY differs DESC, name;

-- The backfill, for Omer's approval only (do NOT run without it). Only en -> he is proposed: a workspace set to "he"
-- whose content reads English is looked at by a person first, never flipped by this.
-- UPDATE tenants t SET default_locale = r.content_lang
-- FROM (<the SELECT above>) r WHERE r.id = t.id AND r.differs AND r.content_lang = 'he';
