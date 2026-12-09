-- monday.find_items catalog tool (2026-12-09, item 6)
--
-- A dotted adapter tool with no catalog_tools row is denied by the tool gate,
-- so the adapter tool needs this row to be callable. Data only, additive:
-- same columns as the 20260506100000 Monday rows, no endpoint (the adapter
-- executes it). READ / LOW, on by default for a Monday connection.

INSERT INTO "catalog_tools"
  ("id", "slug", "integration_id", "name", "description",
   "category", "risk_level", "is_default", "sort_order", "method", "created_at")
VALUES
  ('tool_monday_find_items', 'find_items', 'cat_monday', 'Find Items',
   'Find items on a board whose column matches a value (exact, phone or contains).',
   'READ', 'LOW', true, 7, 'POST', CURRENT_TIMESTAMP)
ON CONFLICT ("integration_id", "slug") DO NOTHING;
