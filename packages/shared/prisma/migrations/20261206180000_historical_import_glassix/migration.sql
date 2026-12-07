-- A business moving from Glassix brings its history through the existing import pipeline (2026-12-06).
-- Additive: one enum value, no table or row changes.
ALTER TYPE "HistoricalImportSource" ADD VALUE IF NOT EXISTS 'GLASSIX';
