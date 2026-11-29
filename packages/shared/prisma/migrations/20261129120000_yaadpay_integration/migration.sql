-- Hyp (Yaad Pay / Yaad Sarig): the business's own invoice for an order, as a link (2026-11-29, Omer, from Teva
-- Market). Catalog-driven: the marketplace card and the generic API-key connect pick it up; connect checks the
-- credentials' form (Hyp documents no read-only call for them). Additive and idempotent.
-- Rollback: DELETE FROM "catalog_tools" WHERE "integration_id" = 'cat_yaadpay'; DELETE FROM "integration_catalog" WHERE "id" = 'cat_yaadpay';
--   (only when no tenant connected it: DELETE FROM "tenant_integrations" WHERE "catalog_id" = 'cat_yaadpay' first.)

INSERT INTO "integration_catalog"
  ("id", "slug", "name", "description", "category", "auth_type", "auth_schema", "is_published", "sort_order", "created_at", "updated_at")
VALUES
  ('cat_yaadpay', 'yaadpay', 'Hyp (Yaad Pay)',
   'Your payment provider''s invoices: the AI employee sends a customer the invoice of their own order.',
   'PAYMENTS', 'API_KEY',
   '{"required":["masof","apiKey","passP"],"fields":[{"key":"masof","label":"Terminal number (Masof)","type":"text","required":true},{"key":"apiKey","label":"API key (KEY)","type":"password","required":true},{"key":"passP","label":"API password (PassP)","type":"password","required":true}]}',
   true, 41, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("slug") DO UPDATE SET
  "name" = EXCLUDED."name", "description" = EXCLUDED."description", "category" = EXCLUDED."category",
  "auth_type" = EXCLUDED."auth_type", "auth_schema" = EXCLUDED."auth_schema", "is_published" = true;

-- A read, default-enabled, no approval: it only sends the customer the link to their own order's invoice, after the
-- platform's access guard has decided the order is theirs.
INSERT INTO "catalog_tools"
  ("id", "integration_id", "slug", "name", "description", "when_to_use", "category", "risk_level", "is_default", "sort_order", "method", "hitl_policy", "created_at")
VALUES
  ('tool_yaadpay_get_order_invoice', 'cat_yaadpay', 'get_order_invoice', 'Order invoice',
   'The invoice of one of the customer''s own orders, as a link to the business''s document from Hyp.',
   'The customer asks for the invoice or receipt of an order of theirs and you have the order''s id.',
   'READ', 'LOW', true, 1, 'GET', '{"mode":"never"}', CURRENT_TIMESTAMP)
ON CONFLICT ("integration_id", "slug") DO NOTHING;
