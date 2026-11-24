/**
 * One key for "is this the same store?" (2026-11-24, prod Teva Market: the store is https://binyaminamarket.co.il, the
 * Woo plugin sends site www.binyaminamarket.co.il, and the exact host compare answered 409 STORE_NOT_CONNECTED).
 *
 * The same rule in frontend-v2 (Frontend-Team's storeHostKey; the same cases are tested on both sides):
 *   1. a bare domain ("www.x.co.il") is read as https://<it>; parsed with URL; not http(s) or unparseable: ""
 *   2. the host, lower case: URL already drops the scheme's default port (443, 80); any other port stays in the key
 *   3. one leading "www." is stripped, unless nothing (or no dot) would be left
 * Two hosts are the same store when their keys are equal and not "". A key is for comparing only, never shown.
 */
export function storeHostKey(url: unknown): string {
  const raw = String(url ?? "").trim();
  if (!raw) return "";
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return "";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "";
  const host = u.host.toLowerCase().replace(/\.(?=:|$)/, "");
  if (!host) return "";
  const bare = host.replace(/^www\./, "");
  return bare && bare.split(":")[0].includes(".") ? bare : host;
}

/** The same store: equal keys, never two empty ones. */
export function sameStoreHost(a: unknown, b: unknown): boolean {
  const ka = storeHostKey(a);
  return ka !== "" && ka === storeHostKey(b);
}
