-- Skill flow editor, phase 1 (2026-12-10): a skill may carry a graph of intents.
--
-- Additive and nullable: every existing skill stays linear (graph NULL) and
-- reads exactly as before. Once a graph is saved, the steps column is kept
-- unchanged, so a run opened on the linear version finishes on it.

ALTER TABLE "business_skills" ADD COLUMN IF NOT EXISTS "graph" JSONB;
