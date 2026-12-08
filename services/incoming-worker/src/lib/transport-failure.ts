/**
 * The ai service was not reached, as opposed to answering with an error (2026-12-08, prod, Teva: a message arrived in
 * the second the ai container was recreated; "connect ECONNREFUSED 172.18.0.10:4006" handed the conversation to a
 * person 0.26 s later). A refused, reset or unresolved connection, "fetch failed", "socket hang up", or a 502/503 from
 * in front of it: nothing was decided, so the caller waits and tries again instead of deciding.
 */
const CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);
const MESSAGE = /\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)\b|fetch failed|socket hang up/i;

export function isTransportFailure(err: unknown): boolean {
  const e = err as any;
  if (!e) return false;
  const status = Number(e?.response?.status ?? e?.status);
  if (status === 502 || status === 503) return true;
  if (e?.response) return false;
  for (const c of [e?.code, e?.cause?.code, e?.errors?.[0]?.code]) if (typeof c === "string" && CODES.has(c)) return true;
  return MESSAGE.test(String(e?.message ?? "")) || MESSAGE.test(String(e?.cause?.message ?? ""));
}

/** The waits between tries while the ai service is unreachable: about a minute in all, then a person takes it. */
export const UNREACHABLE_BACKOFF_MS = [2_000, 4_000, 8_000, 15_000, 30_000] as const;
