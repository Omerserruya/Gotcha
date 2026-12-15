/**
 * The site crawl, and the deterministic signal extraction over what it reads.
 *
 * This is the LLM-free half of business discovery: a light same-origin crawl of
 * a business's public pages, plus a regex pass that detects the tech stack and
 * the channels it publishes. It was module-level inside
 * `routes/onboarding.ts`, reachable only by running onboarding.
 *
 * ── Why it moved, and why onboarding calls it ──
 *
 * Screen 11b needs "Scan again" outside onboarding. The tempting shortcut is a
 * second crawler for the rescan, and it is the wrong one: two crawlers sharing
 * a name drift, and then a rescan reports something the original scan would
 * never have found - or misses something it would. So there is ONE crawler, and
 * the onboarding flow goes through this module rather than keeping a copy.
 *
 * ── What belongs to a crawl, and therefore lives here ──
 *
 * Link discovery, the well-known candidate paths, the fetch cap and the
 * per-page text slices are all part of what "a crawl" MEANS here, so they are
 * inside `crawlSite` rather than at whichever route calls it. A caller that had
 * to reassemble them would be free to assemble them differently.
 *
 * Note the cap that matters is on FETCHES (16). The 8-page limit some callers
 * assume is applied later and elsewhere - `/discover-business` in services/ai
 * slices the pages it is handed - so the two are different numbers doing
 * different jobs.
 *
 * ── The fetcher is injectable, for one specific reason ──
 *
 * `safeFetch` blocks private and loopback addresses by design, so the crawl
 * cannot be pointed at a local fixture server and there is no offline way to
 * exercise the orchestration end to end. Injecting the page fetcher makes the
 * part that can actually drift - which URLs are requested, the dedupe, the cap,
 * the slicing - testable without a network, which is what let this extraction
 * be verified against a golden captured from the pre-extraction code rather
 * than by reading the diff.
 */
import { safeFetch } from "@chatcenter/shared";
import { promises as dns } from "dns";

/** Fetch a page returning BOTH raw HTML (for signal regexes) and stripped text
 *  (for the LLM). Best-effort - returns null on any failure. */
// ─── HTML to text (2026-10-14) ──────────────────────────────
//
// Every page doc of the dev store started `Ø "> HALVØ &#8211; …`: the tag
// strip ran over the whole document, and the favicon's data-URI attribute
// (an <svg> holding "Ø") ended a tag match early; numeric entities were never
// decoded. Text now comes from <body> only, with svg/template dropped and
// entities decoded.

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", ndash: "-", mdash: "-",
  hellip: "...", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', laquo: '"', raquo: '"', middot: "·", bull: "·", copy: "©", reg: "®", trade: "™",
};

/** Decode HTML entities; a dash entity becomes a plain hyphen. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff) return m;
      // En/em dashes and the horizontal bar read as a hyphen in our knowledge.
      if (n === 0x2013 || n === 0x2014 || n === 0x2015) return "-";
      return String.fromCodePoint(n);
    }
    const v = NAMED_ENTITIES[code.toLowerCase()];
    return v ?? m;
  });
}

/** The readable text of a page: its <body>, without scripts, styles, svg or markup. */
export function htmlToText(html: string): string {
  const bodyMatch = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html);
  const body = bodyMatch ? bodyMatch[1]! : html.replace(/<head[\s\S]*?<\/head>/i, " ");
  return decodeEntities(
    body
      // Accessibility skip links ("Skip to content") are for screen readers, not knowledge.
      .replace(/<a\b[^>]*class=["'][^"']*\b(skip-link|skip-to-content|screen-reader-text|skip)\b[^"']*["'][^>]*>[\s\S]*?<\/a>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
      .replace(/<template[\s\S]*?<\/template>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      // Quoted attribute values may hold ">"; drop them before the tag strip.
      .replace(/<([a-z][^\s>\/]*)(?:\s+[^\s=>\/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*\s*\/?>/gi, " ")
      .replace(/<\/[a-z][^>]*>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(skip to (the )?(main )?content|דלג(ו)? לתוכן( הראשי| העיקרי)?)\s*/i, "");
}

/**
 * The page's own content, without the site's chrome (2026-12-14, the size-guide document carried the whole menu and
 * footer): its <main>, else its <article>s, else the body without <header>, <nav>, <footer>, <aside> and the
 * navigation / banner / contentinfo roles. Text, as htmlToText reads it. Empty when the page has no body to read.
 */
export function mainContentText(html: string): string {
  const main = /<main\b[^>]*>([\s\S]*)<\/main>/i.exec(html);
  if (main) return htmlToText(`<body>${main[1]}</body>`);
  const article = /<article\b[^>]*>([\s\S]*)<\/article>/i.exec(html);
  if (article) return htmlToText(`<body>${article[1]}</body>`);
  const bodyMatch = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html);
  if (!bodyMatch) return "";
  const chrome = /<(header|nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi;
  const roles = /<([a-z][a-z0-9]*)\b[^>]*\brole=["'](?:navigation|banner|contentinfo)["'][^>]*>[\s\S]*?<\/\1>/gi;
  return htmlToText(`<body>${bodyMatch[1]!.replace(chrome, " ").replace(roles, " ")}</body>`);
}

/**
 * Cloudflare's email protection, decoded (2026-10-14). A site behind Cloudflare
 * has every address rewritten to `<span class="__cf_email__"
 * data-cfemail="HEX">[email&#160;protected]</span>` and links to
 * `/cdn-cgi/l/email-protection#HEX`, decoded by a script in the browser. The
 * crawl reads no script, so the model saw "[email protected]" and no address:
 * common on Israeli WooCommerce sites. The encoding is fixed and public: the
 * first byte is a key, every following byte is XORed with it.
 */
export function decodeCfEmail(hex: string): string | null {
  if (!/^(?:[0-9a-f]{2}){2,}$/i.test(hex) || hex.length > 512) return null;
  const key = parseInt(hex.slice(0, 2), 16);
  let out = "";
  for (let i = 2; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key);
  try { out = decodeURIComponent(escape(out)); } catch { /* plain ASCII */ }
  return /^[^\s<>@"']+@[^\s<>@"']+\.[^\s<>@"']+$/.test(out) ? out : null;
}

export function decodeCfEmails(html: string): string {
  if (!html.includes("cfemail") && !html.includes("email-protection")) return html;
  return html
    // The visible element, whatever it is wrapped in: replaced by the address.
    .replace(/<([a-z][a-z0-9]*)\b[^>]*\bdata-cfemail=["']([0-9a-f]+)["'][^>]*>[\s\S]*?<\/\1>/gi, (m, _t, hex) => decodeCfEmail(hex) ?? m)
    // The link: a mailto again.
    .replace(/(["'])\/cdn-cgi\/l\/email-protection#([0-9a-f]+)\1/gi, (m, q, hex) => {
      const email = decodeCfEmail(hex);
      return email ? `${q}mailto:${email}${q}` : m;
    });
}

/**
 * The element at `start` (an opening tag) through its matching close, counting
 * nested elements of the same name. The end index, or -1 when it never closes.
 */
function elementEnd(html: string, start: number, tag: string): number {
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, "gi");
  re.lastIndex = start;
  let depth = 0;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    if (m[0].endsWith("/>")) continue;
    depth += m[1] ? -1 : 1;
    if (depth === 0) return m.index + m[0].length;
  }
  return -1;
}

/**
 * Product tiles, by the markup the two platforms give them: WooCommerce's
 * `type-product` / block-grid products, and a Shopify theme's product card
 * around a /products/ link.
 */
const WOO_TILE = /\b(type-product|wc-block-grid__product|wc-block-product)\b/;
const SHOPIFY_TILE = /\b(product-card|product-item|card-wrapper|grid-product)\b/;

/**
 * The page with its product tiles taken out, for the rescan's checksum only
 * (2026-10-14). A store's home page lists products whose order and choice
 * change on their own ("Best Sellers" with tied sales swapped its 4th tile in
 * about one crawl in 18 on the demo store), which made the site read as
 * changed. Products reach the AI through the store integration. What the
 * model and the knowledge read is the page as it is; never this.
 */
export function withoutProductTiles(html: string): string {
  const open = /<([a-z][a-z0-9]*)\b[^>]*\bclass=["']([^"']*)["'][^>]*>/gi;
  let out = "";
  let from = 0;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    const [tagText, tag, cls] = m;
    const woo = WOO_TILE.test(cls!);
    if (!woo && !SHOPIFY_TILE.test(cls!)) continue;
    const end = elementEnd(html, m.index, tag!);
    if (end < 0) continue;
    if (!woo && !/\/products\//.test(html.slice(m.index + tagText.length, end))) continue;
    out += html.slice(from, m.index) + " ";
    from = end;
    open.lastIndex = end;
  }
  return out + html.slice(from);
}

/** What the rescan compares for one page: its text without product tiles. */
export function stableTextOf(html: string): string {
  return htmlToText(withoutProductTiles(html));
}

/** The site's own name: og:site_name, else the first part of the <title>. Null when neither. */
export function siteNameOf(html: string): string | null {
  const og = /<meta\b[^>]*property=["']og:site_name["'][^>]*>/i.exec(html);
  const content = og ? /content=["']([^"']+)["']/i.exec(og[0]) : null;
  if (content) return decodeEntities(content[1]!).trim().slice(0, 120) || null;
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!title) return null;
  const t = decodeEntities(title[1]!.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim().split(/\s+[-|·:]\s+/)[0]!.trim();
  return t ? t.slice(0, 120) : null;
}

/**
 * A page's title for people: its first <h1>, else its <title> without the
 * site-name suffix ("FAQ - HALVØ" -> "FAQ"). Null when it has neither.
 */
export function pageTitle(html: string): string | null {
  const clean = (v: string) => decodeEntities(v.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  if (h1) {
    const t = clean(h1[1]!);
    if (t) return t.slice(0, 200);
  }
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (title) {
    const t = clean(title[1]!).split(/\s+[-|·:]\s+/)[0]!.trim();
    if (t) return t.slice(0, 200);
  }
  return null;
}

/** The page's own <link rel="canonical">, absolute, or null. */
export function canonicalOf(html: string, base: string): string | null {
  const m = /<link\b[^>]*rel=["']?canonical["']?[^>]*>/i.exec(html);
  if (!m) return null;
  const href = /href=["']([^"']+)["']/i.exec(m[0]);
  if (!href) return null;
  try { return new URL(decodeEntities(href[1]!), base).toString(); } catch { return null; }
}

export async function fetchPageRaw(url: string, timeoutMs = 8000): Promise<FetchedPage | null> {
  const r = await fetchPageForCrawl(url, timeoutMs);
  return r && !("unreadable" in r) && !("blocked" in r) ? r : null;
}

export type FetchedPage = { html: string; text: string; title?: string | null; canonical?: string | null; siteName?: string | null };

/**
 * A page the crawl could not read THIS time: no answer in time, a network
 * error, a 5xx or a 429. Not the same fact as a page that is gone (404, not
 * HTML), and the rescan treats it differently: unknown, never "changed" or
 * "removed" (2026-10-14). The demo store answers most pages in under a second
 * and one or two per crawl in 5-6 seconds, so a timeout says nothing about
 * the page.
 */
export type UnreadablePage = { unreadable: true };
/** A page that refused an identified crawler: a 401/403, a 429, or a bot challenge. */
export type BlockedPage = { blocked: true; reason: "forbidden" | "rate_limited" | "challenge" };

const CHALLENGE = /challenge-platform|cf-chl-|cf-browser-verification|<title>\s*Just a moment\.\.\.|Attention Required! \| Cloudflare|captcha-delivery|px-captcha|_Incapsula_Resource/i;

/** Why a response is a refusal rather than a page, or null when it is not one. */
export function blockedReason(status: number, body: string): BlockedPage["reason"] | null {
  // A challenge can arrive as 403, 503 or even 200; its markup is what gives it away.
  if (CHALLENGE.test((body || "").slice(0, 20000))) return "challenge";
  if (status === 401 || status === 403) return "forbidden";
  if (status === 429) return "rate_limited";
  return null;
}

export const isBlocked = (r: unknown): r is BlockedPage => !!r && typeof r === "object" && (r as any).blocked === true;

const transient = (status: number) => status === 0 || status === 408 || status === 429 || status >= 500;

/**
 * The user agent of a crawler that says who it is. The onboarding v2 scan reads
 * as itself (2026-10-23); a site that refuses it is reported, not worked around.
 */
export const GOTCHA_CRAWLER_UA = "Mozilla/5.0 (compatible; GotchaOnboarding/1.0; +https://gotcha.co.il)";

/** fetchPageRaw, telling a gone page (null) from one that could not be read now. */
export async function fetchPageForCrawl(
  url: string,
  timeoutMs = 8000,
  opts: { identify?: boolean } = {},
): Promise<FetchedPage | UnreadablePage | BlockedPage | null> {
  try {
    // Present as a real browser. Many stores sit behind bot filters that 403 a
    // generic crawler UA - a partial/blocked fetch is a root cause of false
    // negatives, so we look like Chrome and send the browser header set.
    // SSRF-hardened: the crawl target is user-supplied, so safeFetch enforces
    // the scheme allowlist, blocks private/link-local/metadata addresses at
    // DNS resolution, and revalidates every redirect hop.
    const r = await safeFetch(url, {
      method: "GET",
      headers: opts.identify ? {
        "User-Agent": GOTCHA_CRAWLER_UA,
        Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
        "Accept-Language": "he,en-US;q=0.9,en;q=0.8",
      } : {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "he,en-US;q=0.9,en;q=0.8",
        "Accept-Encoding": "gzip, deflate, br",
        "Upgrade-Insecure-Requests": "1",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none",
      },
      timeoutMs,
    });
    // Reading as ourselves, a refusal is its own answer: the site is there and
    // will not be read automatically. Said honestly instead of retried as a
    // browser. (The browser-UA crawl keeps its old meaning.)
    if (opts.identify) {
      const blocked = blockedReason(r.status, r.text);
      if (blocked) return { blocked: true, reason: blocked };
    }
    if (!r.ok) return transient(r.status) ? { unreadable: true } : null;
    const ct = r.contentType || "";
    if (!ct.includes("text/html") && !ct.includes("xhtml")) return null;
    const html = decodeCfEmails(r.text);
    return { html: html.slice(0, 400000), text: htmlToText(html), title: pageTitle(html), canonical: canonicalOf(html, url), siteName: siteNameOf(html) };
  } catch {
    return { unreadable: true };
  }
}

// Same-origin internal links worth reading - the pages that carry a business's
// knowledge and policies. We only ever follow a handful.
// Link text / path keywords worth following - the pages where policies, contact
// details, and knowledge actually live. Bilingual (EN + HE) because Hebrew
// stores label these in Hebrew even when the slug is English.
export const LINK_KEYWORDS =
  /(about|faq|help|support|contact|size|sizing|guide|מידות|מדריך|shipping|deliver|return|refund|exchange|warranty|policy|policies|terms|privacy|legal|pricing|plans|q-?a|אודות|צור.?קשר|יצירת.?קשר|שאלות|עזרה|תמיכה|משלוח|החזר|החזרה|החזרות|ביטול|תקנון|מדיניות|פרטיות|אחריות|תנאי)/i;

// Well-known convention paths we always TRY even if not linked from the home
// page - most false negatives on Shopify/WordPress stores are policies that
// exist at a predictable URL but aren't in the top nav. fetchPageRaw returns
// null fast on a 404, so probing these is cheap.
export const CANDIDATE_PATHS = [
  "/policies/refund-policy", "/policies/shipping-policy", "/policies/terms-of-service",
  "/policies/privacy-policy", "/policies/legal-notice", "/policies/contact-information",
  "/pages/contact", "/pages/contact-us", "/pages/faq", "/pages/about", "/pages/about-us",
  "/pages/shipping", "/pages/returns", "/pages/warranty", "/pages/terms", "/pages/accessibility",
  "/contact", "/contact-us", "/faq", "/about", "/terms", "/privacy",
  "/shipping", "/returns", "/refund-policy", "/policies", "/help", "/support",
  // A size guide is the page a fashion store's customers ask about most (2026-12-14, test org: never read).
  "/size-guide", "/pages/size-guide", "/size-chart",
];

/**
 * decodeURIComponent that never throws. A link with a stray "%" (found on a
 * real site, 2026-10-23) threw URIError and took the whole scan down with it.
 */
export function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

export function extractInternalLinks(html: string, origin: string, cap = 10): string[] {
  const originHost = (() => { try { return new URL(origin).hostname; } catch { return ""; } })();
  const out = new Set<string>();
  const re = /<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && out.size < cap * 4) {
    const href = m[1];
    const label = (m[2] || "").replace(/<[^>]+>/g, " ");
    if (!href) continue;
    let abs: URL;
    try { abs = new URL(href, origin); } catch { continue; }
    if (abs.hostname !== originHost) continue;
    if (!/^https?:$/.test(abs.protocol)) continue;
    if (LINK_KEYWORDS.test(safeDecode(abs.pathname)) || LINK_KEYWORDS.test(label)) {
      abs.hash = "";
      out.add(abs.toString());
    }
  }
  return Array.from(out).slice(0, cap);
}

// ─── Structured signal extraction (deterministic, LLM-free) ──
//
// Platform detection is STRENGTH-SCORED so we can tell an ACTIVE platform
// (many strong signals - e.g. Shopify's CDN + theme + section markup) from a
// LEGACY ARTIFACT (a single stray "magento" string). The AI is handed the
// scores and told to trust the strongest, so an old tag never gets recommended
// as an equal.

interface PlatformDef { slug: string; name: string; patterns: RegExp[] }
const PLATFORM_DEFS: PlatformDef[] = [
  { slug: "shopify", name: "Shopify", patterns: [/cdn\.shopify\.com/i, /\/cdn\/shop\//i, /Shopify\.theme/i, /myshopify\.com/i, /x-shopify/i, /shopify-section/i, /window\.Shopify/i] },
  { slug: "woocommerce", name: "WooCommerce", patterns: [/wp-content\/plugins\/woocommerce/i, /woocommerce/i, /wc-block/i, /wc_add_to_cart/i] },
  { slug: "wix", name: "Wix", patterns: [/wixstatic\.com/i, /wix\.com/i, /X-Wix/i, /_wixCssStates/i, /wixapps/i] },
  { slug: "magento", name: "Magento", patterns: [/mage\/cookies/i, /Magento_/i, /\/static\/version\d+\/frontend/i, /mage-cache/i, /magento/i] },
  { slug: "bigcommerce", name: "BigCommerce", patterns: [/bigcommerce\.com/i, /stencil-utils/i] },
  { slug: "squarespace", name: "Squarespace", patterns: [/squarespace\.com/i, /static1\.squarespace/i, /SQUARESPACE_CONTEXT/i] },
  { slug: "webflow", name: "Webflow", patterns: [/webflow\.com/i, /w-webflow/i, /data-wf-/i] },
];
const TRACKING_DEFS: Array<{ slug: string; name: string; re: RegExp }> = [
  { slug: "google_analytics", name: "Google Analytics", re: /google-analytics\.com|googletagmanager\.com|gtag\(|_gaq/i },
  { slug: "meta_pixel", name: "Meta Pixel", re: /connect\.facebook\.net|fbq\(/i },
  { slug: "tiktok_pixel", name: "TikTok Pixel", re: /analytics\.tiktok\.com|ttq\./i },
  { slug: "hotjar", name: "Hotjar", re: /hotjar\.com|hjSiteSettings/i },
];
// Third-party tools / apps (incl. the Shopify ecosystem the recommender uses).
export const TOOL_DEFS: Array<{ slug: string; name: string; re: RegExp; chat?: boolean }> = [
  { slug: "hubspot", name: "HubSpot", re: /hs-scripts\.com|js\.hs-|hubspot\.com|hsforms/i },
  { slug: "salesforce", name: "Salesforce", re: /salesforce\.com|force\.com|pardot/i },
  { slug: "zendesk", name: "Zendesk", re: /zendesk\.com|zdassets\.com/i, chat: true },
  { slug: "intercom", name: "Intercom", re: /intercom\.io|widget\.intercom/i, chat: true },
  { slug: "crisp", name: "Crisp", re: /crisp\.chat/i, chat: true },
  { slug: "tawk", name: "Tawk.to", re: /tawk\.to/i, chat: true },
  { slug: "gorgias", name: "Gorgias", re: /gorgias\.(com|chat)/i, chat: true },
  { slug: "tidio", name: "Tidio", re: /tidio\.co/i, chat: true },
  { slug: "drift", name: "Drift", re: /drift\.com/i, chat: true },
  { slug: "zopim", name: "Zopim", re: /zopim/i, chat: true },
  { slug: "stripe", name: "Stripe", re: /js\.stripe\.com|stripe\.com\/v3/i },
  { slug: "paypal", name: "PayPal", re: /paypal\.com\/sdk|paypalobjects/i },
  { slug: "calendly", name: "Calendly", re: /calendly\.com/i },
  { slug: "klaviyo", name: "Klaviyo", re: /klaviyo\.com|static\.klaviyo/i },
  { slug: "yotpo", name: "Yotpo", re: /yotpo\.com|staticw2\.yotpo/i },
  { slug: "judgeme", name: "Judge.me", re: /judge\.me|judgeme/i },
  { slug: "loox", name: "Loox", re: /loox\.io/i },
  { slug: "returngo", name: "ReturnGO", re: /returngo\.ai|returngo/i },
];

function collectMatches(re: RegExp, hay: string, group = 1, cap = 12): string[] {
  const out = new Set<string>();
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  let m: RegExpExecArray | null;
  while ((m = g.exec(hay)) && out.size < cap) { if (m[group]) out.add(m[group].trim()); }
  return Array.from(out);
}

const EMAIL_JUNK = /(sentry|wix(press)?|example\.com|\.png|\.jpg|\.gif|@2x|@3x|godaddy|schema\.org|sentry\.io|w3\.org|core\.js)/i;

export interface DiscoverySignals {
  emails: string[];
  phones: string[];
  whatsapp: string[];
  instagram: string[];
  facebook: string[];
  messenger: string[];
  telegram: string[];
  tiktok: string[];
  contactForm: boolean;
  liveChat: string | null;
  platform: { slug: string; name: string; strength: number } | null;
  otherPlatforms: Array<{ slug: string; name: string; strength: number }>;
  tracking: string[];
  tools: string[];
  social: string[];
  coverage: string[]; // URLs actually read
  /** email → "gmail" | "outlook" from an MX lookup of the email's domain. */
  emailProviders?: Record<string, string>;
}

/**
 * Which mail platform serves the found addresses - a deterministic MX lookup
 * per unique domain (google → Gmail/Workspace, outlook/microsoft → Microsoft
 * 365). Lets the briefing show the real provider logo and offer the matching
 * one-click connect. Best-effort: DNS failures simply yield no provider.
 */
export async function detectEmailProviders(emails: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const domains = Array.from(new Set(emails.map((e) => e.split("@")[1]).filter((d): d is string => !!d))).slice(0, 4);
  await Promise.all(domains.map(async (domain) => {
    try {
      const mx = await dns.resolveMx(domain);
      const hosts = mx.map((m) => m.exchange.toLowerCase()).join(" ");
      const provider = /google|gmail/.test(hosts) ? "gmail" : /outlook|microsoft|office365/.test(hosts) ? "outlook" : null;
      if (provider) for (const e of emails) if (e.toLowerCase().endsWith("@" + domain)) out[e] = provider;
    } catch { /* unresolvable domain - no provider claim */ }
  }));
  return out;
}

/** Parse JSON-LD blocks for org contact info + social profiles (sameAs). */
export function parseJsonLd(html: string): { emails: string[]; phones: string[]; social: string[] } {
  const emails = new Set<string>(), phones = new Set<string>(), social = new Set<string>();
  for (const block of collectMatches(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi, html, 1, 8)) {
    let data: any;
    try { data = JSON.parse(block); } catch { continue; }
    const nodes: any[] = Array.isArray(data) ? data : data["@graph"] && Array.isArray(data["@graph"]) ? data["@graph"] : [data];
    for (const n of nodes) {
      if (!n || typeof n !== "object") continue;
      if (typeof n.email === "string") emails.add(n.email.replace(/^mailto:/i, "").trim());
      if (typeof n.telephone === "string") phones.add(n.telephone.trim());
      const sa = n.sameAs;
      if (Array.isArray(sa)) sa.forEach((u: any) => typeof u === "string" && social.add(u));
      else if (typeof sa === "string") social.add(sa);
      const cp = n.contactPoint;
      const cps = Array.isArray(cp) ? cp : cp ? [cp] : [];
      for (const c of cps) { if (c?.telephone) phones.add(String(c.telephone).trim()); if (c?.email) emails.add(String(c.email).replace(/^mailto:/i, "").trim()); }
    }
  }
  return { emails: [...emails], phones: [...phones], social: [...social] };
}

export function extractSignals(pages: Array<{ url: string; html: string }>): DiscoverySignals {
  const html = pages.map((p) => p.html).join("\n");

  const emails = new Set<string>();
  collectMatches(/mailto:([^"'>?\s]+)/gi, html).forEach((e) => emails.add(safeDecode(e).toLowerCase()));
  collectMatches(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, html, 0, 20).forEach((e) => emails.add(e.toLowerCase()));

  const phones = new Set<string>();
  collectMatches(/tel:(\+?[\d][\d\-\s().]{5,})/gi, html).forEach((p) => phones.add(p.replace(/[\s().]/g, "")));

  const whatsapp = new Set<string>();
  // Broadened so WhatsApp isn't silently dropped: classic wa.me / api links,
  // the whatsapp:// app scheme, and wa.link short links all count.
  [
    /wa\.me\/(\+?\d{6,15})/gi,
    /api\.whatsapp\.com\/send\?phone=(\d{6,15})/gi,
    /whatsapp[^"']*?phone=(\d{6,15})/gi,
    /whatsapp:\/\/send\?phone=(\+?\d{6,15})/gi,
    /wa\.link\/(\+?\d{6,15})/gi,
  ].forEach((re) => collectMatches(re, html).forEach((n) => whatsapp.add(n.replace(/^\+/, ""))));

  const handle = (re: RegExp, exclude: RegExp) =>
    collectMatches(re, html).filter((h) => !exclude.test(h));
  const instagram = handle(/instagram\.com\/([A-Za-z0-9_.]{2,40})/gi, /^(p|reel|reels|explore|accounts|stories|tv|about)$/i);
  const facebook = handle(/facebook\.com\/([A-Za-z0-9_.]{2,60})/gi, /^(sharer|tr|plugins|dialog|events|groups|profile\.php|permalink\.php|photo|login|help|policies|policy|terms|privacy|legal|about|business|ads|settings|watch|marketplace|gaming)$/i);
  const messenger = collectMatches(/m\.me\/([A-Za-z0-9_.]+)/gi, html);
  const telegram = handle(/t\.me\/([A-Za-z0-9_]{3,32})/gi, /^(share|joinchat)$/i);
  const tiktok = handle(/tiktok\.com\/@([A-Za-z0-9_.]{2,30})/gi, /^$/);

  const jsonld = parseJsonLd(html);
  jsonld.emails.forEach((e) => e && emails.add(e.toLowerCase()));
  jsonld.phones.forEach((p) => p && phones.add(p.replace(/[\s().]/g, "")));

  // Platform strength scoring.
  const scored = PLATFORM_DEFS
    .map((d) => ({ slug: d.slug, name: d.name, strength: d.patterns.reduce((s, re) => s + (re.test(html) ? 1 : 0), 0) }))
    .filter((p) => p.strength > 0)
    .sort((a, b) => b.strength - a.strength);
  const platform = scored[0] || null;
  const otherPlatforms = scored.slice(1);

  const tracking = TRACKING_DEFS.filter((t) => t.re.test(html)).map((t) => t.slug);
  const matchedTools = TOOL_DEFS.filter((t) => t.re.test(html));
  const tools = matchedTools.map((t) => t.slug);
  const liveChat = matchedTools.find((t) => t.chat)?.name || null;

  const contactForm = /<form[\s\S]{0,6000}(contact|message|inquir|נשמח|צור.?קשר|שליחה|get in touch)/i.test(html);

  const social = new Set<string>(jsonld.social);
  instagram.forEach((h) => social.add(`https://instagram.com/${h}`));
  facebook.forEach((h) => social.add(`https://facebook.com/${h}`));

  const clean = (arr: string[]) => arr.filter((e) => !EMAIL_JUNK.test(e));
  return {
    emails: clean([...emails]).slice(0, 8),
    phones: [...phones].slice(0, 6),
    whatsapp: [...whatsapp].slice(0, 4),
    instagram: instagram.slice(0, 4),
    facebook: facebook.slice(0, 4),
    messenger: messenger.slice(0, 3),
    telegram: telegram.slice(0, 3),
    tiktok: tiktok.slice(0, 3),
    contactForm,
    liveChat,
    platform,
    otherPlatforms,
    tracking,
    tools,
    social: [...social].slice(0, 10),
    coverage: pages.map((p) => p.url),
  };
}

/** Call the AI service to run the deep 5-domain LLM scan. Forwards the admin
 *  JWT exactly like callAIGenerateConfigs. Returns the report or null. */
const ECOM_PLATFORMS = new Set(["shopify", "woocommerce", "magento", "bigcommerce", "prestashop", "wix_stores", "squarespace_commerce", "ecwid", "shopware", "opencart"]);

export function classifyBusinessType(text: string, signals: DiscoverySignals): string {
  const t = (text || "").toLowerCase();
  const plat = (signals.platform?.slug || "").toLowerCase();
  const has = (...ws: string[]) => ws.some((w) => t.includes(w));
  if (ECOM_PLATFORMS.has(plat) || has("add to cart", "add to bag", "checkout", "free shipping", "in stock", "sold out", "my cart", "shopping cart", "עגלה", "הוסף לסל", "משלוח חינם", "לרכישה")) return "ecommerce";
  if (has("law firm", "attorney", "lawyer", "litigation", "practice areas", "legal services", "counsel", "עורך דין", "עורכי דין", "ייעוץ משפטי", "משרד עורכי")) return "legal";
  if (has("free trial", "start free", "start for free", "/pricing", "api documentation", "integrations", "sign up free", "our platform", "software platform", "for developers", "open source")) return "saas";
  if (has("event venue", "event space", "wedding venue", "banquet", "event hall", "host your event", "weddings", "corporate events", "our venue", "book the venue", "אולם אירועים", "גן אירועים", "אולמי אירועים", "חתונות", "בר מצווה", "בת מצווה", "הפקת אירועים", "קייטרינג לאירועים")) return "events";
  if (has("book now", "tours", "vacation", "itinerary", "destinations", "guided tour", "travel", "book your", "טיול", "חופשה", "יעדים", "הזמנת מקום")) return "tourism";
  if (has("view menu", "our menu", "reservation", "reserve a table", "order online", "delivery & pickup", "restaurant", "תפריט", "הזמנת שולחן", "משלוחים", "מסעדה")) return "restaurant";
  if (has("book an appointment", "clinic", "our patients", "treatment", "our doctors", "medical", "dental", "מרפאה", "לקביעת תור", "טיפול", "רופא")) return "health";
  if (has("properties", "listings", "for sale", "for rent", "real estate", "square feet", 'נדל"ן', "דירות", "להשכרה", "למכירה")) return "realestate";
  return "generic";
}

// [key, English, Hebrew] - each step is a genuine phase of the scan.
// ─── The crawl itself ────────────────────────────────────────

export interface CrawledPage { url: string; html: string; text: string; title?: string | null; canonical?: string | null }

export interface SiteCrawl {
  /** The home page, raw and stripped. */
  home: { html: string; text: string; title?: string | null; canonical?: string | null; siteName?: string | null };
  /** Same-origin pages that answered, with their HTML kept for signal regexes. */
  okPages: CrawledPage[];
  /** Exactly the shape `/api/ai-assist/discover-business` expects. */
  pages: Array<{ url: string; text: string }>;
  signals: DiscoverySignals;
  businessType: string;
  /** Every URL the crawl asked for, in order. Useful to a caller reporting progress. */
  requested: string[];
  /**
   * How many of `pages` carry DISTINCT text.
   *
   * ★ NOT cosmetic, and the reason it exists is a real site. A
   * password-protected Shopify store answers 200 to EVERY path - including
   * /policies/refund-policy and /pages/contact - with the same login page.
   * `fetchPageRaw` only rejects a non-200 or a non-HTML body, so all 17 fetches
   * "succeed" and the crawl reads one page seventeen times.
   *
   * Measured on the dev tenant's own store: 17 requested, 17 returned,
   * distinctTextPages = 1, 188 characters each, reading "This store is password
   * protected".
   *
   * So a caller must never say "we read 17 pages of your site" off
   * `pages.length`. When this is 1 the honest sentence is that the site could
   * not be read, and `businessType` will still say "ecommerce" because the
   * Shopify markers are in the login page's own markup - a confident answer
   * about a site nobody saw.
   *
   * Reported rather than acted on deliberately: deduplicating `pages` would
   * change what onboarding sends to the model for every new tenant, and that is
   * a behaviour change to decide on its own, not a side effect of a diagnostic.
   */
  distinctTextPages: number;
  /**
   * Pages that could not be read this time (no answer in time, 5xx, 429), even
   * after one retry: unknown, not gone. A rescan neither counts them as a
   * change nor removes their knowledge (2026-10-14).
   */
  unreadable: string[];
  /** Per page read, the text the rescan compares: product tiles left out (stableTextOf). */
  stableTexts: Record<string, string>;
}

/** Which beat of the crawl is running, for callers that narrate it to a user. */
export type CrawlPhase = "homepage" | "pages" | "signals";

/** A page, null when it is gone, or `{ unreadable: true }` when it could not be read now. */
export type PageFetcher = (url: string, timeoutMs?: number) => Promise<FetchedPage | UnreadablePage | null>;

/** Total page fetches after the home page. Politeness, not a page-count limit. */
export const CRAWL_FETCH_CAP = 16;

/**
 * Page fetches in flight at once (2026-10-14). Was all 16 together, which is a
 * burst a small WordPress host answers slowly: measured on the demo store, most
 * pages took 0.2-0.8s and one or two per crawl 5-6s, past the 6s timeout, so
 * the page set changed from run to run. Four keeps a crawl at about two seconds
 * on a healthy site (16 pages at ~0.5s, four at a time) while no longer
 * queueing a dozen PHP requests on a host that serves a few at a time.
 */
export const CRAWL_CONCURRENCY = 4;

/** The timeout of the one retry an unreadable page gets. */
const RETRY_TIMEOUT_MS = 10_000;

/** Run `fn` over `items`, at most `limit` at once, results in input order. */
async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export const isUnreadable = (r: unknown): r is UnreadablePage => !!r && typeof r === "object" && (r as any).unreadable === true;

/**
 * Crawl a site and extract what can be known without a model.
 *
 * Returns null when the home page cannot be read at all - the caller decides
 * what that means, because onboarding reports it as a failed scan while a
 * rescan may simply leave the previous answer standing.
 */
export async function crawlSite(
  origin: string,
  opts: { fetchPage?: PageFetcher; onPhase?: (phase: CrawlPhase) => void | Promise<void> } = {},
): Promise<SiteCrawl | null> {
  // Without `identify` the reader never answers "blocked", so it is a PageFetcher.
  const fetchPage: PageFetcher = opts.fetchPage ?? (fetchPageForCrawl as PageFetcher);
  const phase = async (p: CrawlPhase) => { try { await opts.onPhase?.(p); } catch { /* narration must never fail a crawl */ } };
  const requested: string[] = [];

  await phase("homepage");
  requested.push(origin);
  let homeRead = await fetchPage(origin);
  // One retry for the home page too: without it the whole rescan fails.
  if (isUnreadable(homeRead)) homeRead = await fetchPage(origin, RETRY_TIMEOUT_MS);
  if (!homeRead || isUnreadable(homeRead)) return null;
  const home = homeRead;

  await phase("pages");
  // Discovered links AND well-known convention paths: most "missing" policies
  // live in the footer or at a predictable URL, not on the home page, and a
  // miss returns null fast so probing is cheap.
  const discovered = extractInternalLinks(home.html, origin, 10);
  const candidates = CANDIDATE_PATHS
    .map((p) => { try { return new URL(p, origin).toString(); } catch { return null; } })
    .filter((u): u is string => !!u);
  const toFetch = Array.from(new Set([...discovered, ...candidates]))
    .filter((u) => u !== origin && u !== origin + "/")
    .slice(0, CRAWL_FETCH_CAP);

  const first = await mapLimited(toFetch, CRAWL_CONCURRENCY, (u) => fetchPage(u, 6000));
  // A page that could not be read gets one more try, one at a time and with
  // longer to answer, after the rest are in.
  const results = [...first];
  for (let i = 0; i < results.length; i++) {
    if (isUnreadable(results[i])) results[i] = await fetchPage(toFetch[i]!, RETRY_TIMEOUT_MS);
  }
  const fetched = results.map((r, i) => ({ url: toFetch[i]!, page: isUnreadable(r) ? null : r }));
  const unreadable = toFetch.filter((_, i) => isUnreadable(results[i]));
  requested.push(...toFetch);
  const okPages: CrawledPage[] = fetched
    .filter((e) => e.page)
    .map((e) => ({ url: e.url, html: e.page!.html, text: e.page!.text, title: e.page!.title ?? null, canonical: e.page!.canonical ?? null }));

  // Capped so the JSON body stays under the AI service's body-parser limit.
  // The AI trims further when it builds the LLM corpus.
  const pages = [
    { url: origin, text: home.text.slice(0, 9000) },
    ...okPages.map((e) => ({ url: e.url, text: e.text.slice(0, 2800) })),
  ];

  await phase("signals");
  const signals = extractSignals([{ url: origin, html: home.html }, ...okPages]);
  signals.emailProviders = await detectEmailProviders(signals.emails);

  // Classify deterministically from the business's own pages, so the LLM,
  // the health read and the gaps all reason about the RIGHT kind of business.
  const businessType = classifyBusinessType([home.text, ...okPages.map((p) => p.text)].join(" "), signals);

  return {
    home,
    okPages,
    pages,
    signals,
    businessType,
    requested,
    distinctTextPages: new Set(pages.map((p) => p.text)).size,
    unreadable,
    stableTexts: Object.fromEntries([[origin, stableTextOf(home.html)], ...okPages.map((p) => [p.url, stableTextOf(p.html)])]),
  };
}
