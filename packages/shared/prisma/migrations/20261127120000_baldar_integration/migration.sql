-- Baldar: an Israeli courier's delivery system (SOAP), per business: the courier's server URL and the business's
-- customer code with that courier (2026-11-27, Omer's batch item B). Catalog-driven: the marketplace card and the
-- generic API-key connect pick it up; connect probes the courier's WSDL. Additive and idempotent.
-- Rollback: DELETE FROM "catalog_tools" WHERE "integration_id" = 'cat_baldar'; DELETE FROM "integration_catalog" WHERE "id" = 'cat_baldar';
--   (only when no tenant connected it: DELETE FROM "tenant_integrations" WHERE "catalog_id" = 'cat_baldar' first.)

INSERT INTO "integration_catalog"
  ("id", "slug", "name", "description", "category", "auth_type", "auth_schema", "is_published", "sort_order", "created_at", "updated_at")
VALUES
  ('cat_baldar', 'baldar', 'Baldar',
   'Courier deliveries (Baldar): delivery status and recent deliveries for your customers; book a courier with approval.',
   'SHIPPING', 'API_KEY',
   '{"required":["serverUrl","customerCode"],"fields":[{"key":"serverUrl","label":"Server URL","type":"url","required":true,"placeholder":"http://<courier-host>/baldarp/service.asmx"},{"key":"customerCode","label":"Customer code","type":"text","required":true}]}',
   true, 40, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("slug") DO UPDATE SET
  "name" = EXCLUDED."name", "description" = EXCLUDED."description", "category" = EXCLUDED."category",
  "auth_type" = EXCLUDED."auth_type", "auth_schema" = EXCLUDED."auth_schema", "is_published" = true;

-- Reads default-enabled; the booking is opt-in and always needs a person's approval.
INSERT INTO "catalog_tools"
  ("id", "integration_id", "slug", "name", "description", "when_to_use", "category", "risk_level", "is_default", "sort_order", "method", "hitl_policy", "created_at")
VALUES
  ('tool_baldar_get_delivery_status', 'cat_baldar', 'get_delivery_status', 'Delivery status',
   'The status of one delivery with the business''s courier, by its delivery number.',
   'The customer asks where a delivery is and you have its delivery number.',
   'READ', 'LOW', true, 1, 'POST', '{"mode":"never"}', CURRENT_TIMESTAMP),
  ('tool_baldar_list_recent_deliveries', 'cat_baldar', 'list_recent_deliveries', 'Recent deliveries',
   'The business''s recent deliveries with its courier, only the ones for the customer''s phone or name.',
   'The customer asks about a delivery and you need to find it by their phone or name.',
   'READ', 'LOW', true, 2, 'POST', '{"mode":"never"}', CURRENT_TIMESTAMP),
  ('tool_baldar_create_delivery', 'cat_baldar', 'create_delivery', 'Book a delivery',
   'Book a delivery or a pickup with the business''s courier. A person approves every booking.',
   'Someone asked to send or collect something and every detail was given, none guessed.',
   'ACTION', 'HIGH', false, 3, 'POST', '{"mode":"always","approverRole":"ADMIN","notifyChannels":["in_app"],"expiresAfterMin":60,"allowModification":true}', CURRENT_TIMESTAMP)
ON CONFLICT ("integration_id", "slug") DO NOTHING;
