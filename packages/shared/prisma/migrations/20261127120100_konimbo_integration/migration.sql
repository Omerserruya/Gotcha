-- Konimbo: an Israeli e-commerce platform, per business: the store's API token (and, optionally, its address for
-- product page links) (2026-11-27, Omer's batch item C). Catalog-driven: the marketplace card and the generic API-key
-- connect pick it up; connect probes one item read, registers the store's webhooks and starts the catalogue sync.
-- Additive and idempotent.
-- Rollback: DELETE FROM "catalog_tools" WHERE "integration_id" = 'cat_konimbo'; DELETE FROM "integration_catalog" WHERE "id" = 'cat_konimbo';
--   (only when no tenant connected it: DELETE FROM "tenant_integrations" WHERE "catalog_id" = 'cat_konimbo' first.)

INSERT INTO "integration_catalog"
  ("id", "slug", "name", "description", "category", "auth_type", "auth_schema", "is_published", "sort_order", "created_at", "updated_at")
VALUES
  ('cat_konimbo', 'konimbo', 'Konimbo',
   'Your Konimbo store: products, prices and stock for your customers, and their orders; order status updates with approval.',
   'ECOMMERCE', 'API_KEY',
   '{"required":["apiToken"],"fields":[{"key":"apiToken","label":"API token","type":"password","required":true,"helpText":"Konimbo store admin: the API token for this store."}],"configFields":[{"key":"storeUrl","label":"Store URL","type":"url","required":false,"placeholder":"https://your-store.co.il"}]}',
   true, 41, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("slug") DO UPDATE SET
  "name" = EXCLUDED."name", "description" = EXCLUDED."description", "category" = EXCLUDED."category",
  "auth_type" = EXCLUDED."auth_type", "auth_schema" = EXCLUDED."auth_schema", "is_published" = true;

-- Reads default-enabled; the order status change is opt-in and always needs a person's approval.
INSERT INTO "catalog_tools"
  ("id", "integration_id", "slug", "name", "description", "when_to_use", "category", "risk_level", "is_default", "sort_order", "method", "hitl_policy", "created_at")
VALUES
  ('tool_konimbo_search_items', 'cat_konimbo', 'search_items', 'Search products',
   'Search the store''s products by the customer''s words, price range and stock.',
   'The customer asks for a product, a kind of product, a price or stock.',
   'READ', 'LOW', true, 1, 'GET', '{"mode":"never"}', CURRENT_TIMESTAMP),
  ('tool_konimbo_get_item', 'cat_konimbo', 'get_item', 'Product details',
   'One product, fresh from the store: price, sale price, stock and its page.',
   'You need the current price or stock of a product you found.',
   'READ', 'LOW', true, 2, 'GET', '{"mode":"never"}', CURRENT_TIMESTAMP),
  ('tool_konimbo_get_order', 'cat_konimbo', 'get_order', 'Order details',
   'One order by its number: status, items, total and shipping. Only the customer''s own order is shown.',
   'The customer asks about their order and gave its number.',
   'READ', 'LOW', true, 3, 'GET', '{"mode":"never"}', CURRENT_TIMESTAMP),
  ('tool_konimbo_add_order_status', 'cat_konimbo', 'add_order_status', 'Update order status',
   'Add a status to an order (and move the order to it when it is one of the store''s statuses). A person approves every change.',
   'A person asked to update an order''s status, or the customer''s request needs it.',
   'ACTION', 'HIGH', false, 4, 'PUT', '{"mode":"always","approverRole":"ADMIN","notifyChannels":["in_app"],"expiresAfterMin":60,"allowModification":true}', CURRENT_TIMESTAMP)
ON CONFLICT ("integration_id", "slug") DO NOTHING;
