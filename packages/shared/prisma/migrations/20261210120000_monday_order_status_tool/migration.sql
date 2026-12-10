-- monday.order_status catalog tool (2026-12-10)
--
-- A dotted adapter tool with no catalog_tools row is denied by the tool gate.
-- Data only, additive, same columns as tool_monday_find_items. READ / LOW, on
-- by default for a Monday connection; it answers only once the business has
-- set up order status on the connection (config.orderStatus).

INSERT INTO "catalog_tools"
  ("id", "slug", "integration_id", "name", "description",
   "category", "risk_level", "is_default", "sort_order", "method", "created_at")
VALUES
  ('tool_monday_order_status', 'order_status', 'cat_monday', 'Order Status',
   'The customer''s order status from the boards set up for it, in the business''s own wording.',
   'READ', 'LOW', true, 8, 'POST', CURRENT_TIMESTAMP)
ON CONFLICT ("integration_id", "slug") DO NOTHING;
