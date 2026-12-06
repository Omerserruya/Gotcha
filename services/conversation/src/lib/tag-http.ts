import type { Response } from "express";
import { TagError } from "../services/tag.service";

/** A TagError as { error, code, data? } with its status; anything else a 500. */
export function sendTagError(res: Response, err: unknown, fallback: string): void {
  if (err instanceof TagError) {
    res.status(err.status).json({ error: err.code, code: err.code, ...(err.data !== undefined ? { data: err.data } : {}) });
    return;
  }
  console.error(`${fallback}:`, (err as any)?.message ?? err);
  res.status(500).json({ error: fallback, code: "TAGS_FAILED" });
}
