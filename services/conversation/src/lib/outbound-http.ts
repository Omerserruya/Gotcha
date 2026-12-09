import type { Response } from "express";
import { OutboundError } from "../services/outbound-start.service";

/** An outbound refusal as the API answers it: { error, code, ...extra }; anything else a 500 OUTBOUND_FAILED. */
export function sendOutboundError(res: Response, err: unknown, fallback: string): void {
  if (err instanceof OutboundError) {
    res.status(err.status).json({ error: (err.extra.error as string) ?? err.code, code: err.code, ...Object.fromEntries(Object.entries(err.extra).filter(([k]) => k !== "error")) });
    return;
  }
  console.error(`${fallback}:`, (err as any)?.message ?? err);
  res.status(500).json({ error: fallback, code: "OUTBOUND_FAILED" });
}
