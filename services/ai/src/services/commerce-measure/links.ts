/**
 * Store-link tracking (2026-11-24, measurement). Every link the bot sends to the tenant's OWN store gets
 *   utm_source=gotcha&utm_medium=<channel>&utm_campaign=ai_chat&gc=<token>
 * so an order that starts from it can be traced back. The token is opaque and maps to the conversation on our
 * side only (store.ts); no tenant id, conversation id or customer detail is ever put in a URL.
 *
 * Pure and careful with the link itself:
 *   - only hosts of the tenant's stores (www. ignored); every other link is left exactly as it was
 *   - the original text of the URL is kept (a Hebrew path stays readable); the parameters are appended to it
 *   - an existing query string and #fragment are kept; a utm_* the link already has is never overwritten
 *   - a link that already has gc= is not tagged again
 *   - trailing punctuation, WhatsApp *bold* / _italic_ marks and an unbalanced ")" stay outside the link
 *   - images (by extension) are not tagged
 */
import { storeHostKey } from "@chatcenter/shared";

export type StoreHosts = ReadonlySet<string>;

export interface LinkTags {
  /** ChannelType of the conversation, e.g. WHATSAPP; becomes utm_medium. */
  channel: string;
  /** The conversation's opaque token, or null when there is no durable store to map it (utm only then). */
  token: string | null;
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+/gi;
const TRAILING = /[.,!?;:…»"'*_~״׳\]}]+$/;
const IMAGE = /\.(?:jpe?g|png|gif|webp|avif|svg|bmp|ico)$/i;

const MEDIUM: Record<string, string> = {
  WHATSAPP: "whatsapp",
  INSTAGRAM: "instagram",
  MESSENGER: "messenger",
  FACEBOOK: "messenger",
  WEBCHAT: "webchat",
  SHOPIFY_LIVE_CHAT: "shopify_chat",
  EMAIL: "email",
  SMS: "sms",
  TELEGRAM: "telegram",
};

export function utmMedium(channel: string | null | undefined): string {
  const c = String(channel ?? "").toUpperCase();
  return MEDIUM[c] ?? (c.toLowerCase().replace(/[^a-z0-9_]/g, "") || "chat");
}

/** A host as we compare it: lower case, no www., no port. */
export function hostKey(host: string | null | undefined): string | null {
  const h = String(host ?? "").trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  if (!h || !/^[a-z0-9.-]+$/.test(h) || !h.includes(".")) return null;
  return h.replace(/^www\./, "");
}

/**
 * The store key of a URL or a bare domain ("store.co.il", "https://www.store.co.il/shop"): the shared storeHostKey,
 * the same compare the Woo plugin connect and frontend-v2 use (www or not is one store; a non-default port is not).
 */
export function hostOf(urlOrDomain: string | null | undefined): string | null {
  const k = storeHostKey(urlOrDomain);
  // Only a real domain is a store here (no "localhost", no word that parsed as a host).
  return k && hostKey(k.split(":")[0]) ? k : null;
}

/** Split a matched URL from the punctuation the sentence put after it. */
function splitTrailing(match: string): { url: string; tail: string } {
  let url = match;
  let tail = "";
  for (;;) {
    const t = url.match(TRAILING);
    if (t) { tail = t[0] + tail; url = url.slice(0, -t[0].length); continue; }
    if (url.endsWith(")") && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) {
      tail = ")" + tail; url = url.slice(0, -1); continue;
    }
    break;
  }
  return { url, tail };
}

/** One URL with our parameters, or null when it is not a store link (or already ours). */
export function tagUrl(raw: string, hosts: StoreHosts, tags: LinkTags): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = storeHostKey(u.href);
  if (!host || !hosts.has(host)) return null;
  if (IMAGE.test(u.pathname)) return null;
  if (u.searchParams.has("gc")) return null;
  const add: Array<[string, string]> = [];
  if (!u.searchParams.has("utm_source")) add.push(["utm_source", "gotcha"]);
  if (!u.searchParams.has("utm_medium")) add.push(["utm_medium", utmMedium(tags.channel)]);
  if (!u.searchParams.has("utm_campaign")) add.push(["utm_campaign", "ai_chat"]);
  if (tags.token) add.push(["gc", tags.token]);
  if (!add.length) return null;
  const hashAt = raw.indexOf("#");
  const base = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
  const frag = hashAt >= 0 ? raw.slice(hashAt) : "";
  const sep = !base.includes("?") ? "?" : (base.endsWith("?") || base.endsWith("&") ? "" : "&");
  return base + sep + add.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&") + frag;
}

/** Every store link in a text, tagged. `tagged` counts the links changed. */
export function tagStoreLinks(text: string, hosts: StoreHosts, tags: LinkTags): { text: string; tagged: number } {
  if (!text || !hosts.size) return { text, tagged: 0 };
  let tagged = 0;
  const out = text.replace(URL_IN_TEXT, (m) => {
    const { url, tail } = splitTrailing(m);
    const t = tagUrl(url, hosts, tags);
    if (!t) return m;
    tagged++;
    return t + tail;
  });
  return { text: out, tagged };
}

/** Keys in card metadata whose value is a link the shopper follows (never an image or a base address). */
const LINK_KEYS = /^(?:productUrl|cartUrl|checkoutUrl|url|link|href)$/;

/** Card metadata with its store links tagged; a new object, the input is not changed. */
export function tagMetadataLinks<T>(value: T, hosts: StoreHosts, tags: LinkTags, depth = 0): { value: T; tagged: number } {
  if (depth > 6 || value == null || typeof value !== "object") return { value, tagged: 0 };
  let tagged = 0;
  if (Array.isArray(value)) {
    const arr = value.map((v) => { const r = tagMetadataLinks(v, hosts, tags, depth + 1); tagged += r.tagged; return r.value; });
    return { value: arr as unknown as T, tagged };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string" && LINK_KEYS.test(k)) {
      const t = tagUrl(v, hosts, tags);
      if (t) { tagged++; out[k] = t; continue; }
      out[k] = v;
    } else if (v && typeof v === "object") {
      const r = tagMetadataLinks(v, hosts, tags, depth + 1);
      tagged += r.tagged;
      out[k] = r.value;
    } else {
      out[k] = v;
    }
  }
  return { value: out as T, tagged };
}

/** The values we read back from an order's landing page / referrer. */
export function trackingFromUrl(raw: string | null | undefined): { token: string | null; utmSource: string | null } {
  const s = String(raw ?? "").trim();
  if (!s) return { token: null, utmSource: null };
  let params: URLSearchParams;
  try {
    params = /^https?:\/\//i.test(s) ? new URL(s).searchParams : new URLSearchParams(s.includes("?") ? s.slice(s.indexOf("?") + 1) : s.replace(/^\//, ""));
  } catch {
    return { token: null, utmSource: null };
  }
  const gc = params.get("gc");
  return {
    token: gc && TOKEN.test(gc) ? gc : null,
    utmSource: params.get("utm_source")?.trim().toLowerCase() || null,
  };
}

/** Our token's shape: 10 base62 characters. */
export const TOKEN = /^[0-9A-Za-z]{10}$/;
