/**
 * The store's promotions, read live on a deal ask (2026-11-30, Omer: basket deals were missed in production, a "3+1",
 * a "37% vs 40%", a "no VAT", a "25%", and once a coupon field was invented). On a deal / sale / discount / coupon /
 * promotion ask the engine reads, in parallel and bounded: the products on sale, the site's stored banners, and the
 * store's own discounts (coupons, automatic discounts). This file holds the parts with no I/O: the cue, the shaping of
 * what was read into the model's sources, and the check of a reply against them.
 *
 * Never a private code: a store coupon's CODE is a source only when the business shows it (the website widget's chosen
 * promotions, or the code written on a site banner). Every other code stays out; a public-looking rule whose code the
 * site does not show is given as its rule only ("25% off from 200"), never with its code. A personal coupon (restricted
 * to emails, single-use) is never read into the turn at all.
 */
import { detectCouponIntent } from "../../product-intent.service";

const H = "(?<![\\u0590-\\u05FF\\w])";
const E = "(?![\\u0590-\\u05FF\\w])";

/**
 * A deal ask: the coupon words (product-intent's) and the rest of the deal family: a sale, a deal, a promotion, an
 * offer, a "1+1" / "3+1", a percentage off, a price without VAT, a holiday sale. Generic words only.
 */
const DEAL_WORDS = new RegExp(
  `${H}(?:[והבלמש]{0,2})(?:מבצע|מבצעים|המבצע|המבצעים|סייל|סיילים|הטבה|הטבות|ההטבה|ההטבות|דיל|דילים|הנחה|הנחות|קופון|קופונים|אחוזי\\s+הנחה|מחיר\\s+מבצע|בלאק\\s+פריי?דיי|סייבר\\s+מאנדיי|sale|sales|deal|deals|promo|promos|promotion|promotions|offer|offers|discount|discounts|coupon|coupons|voucher|black\\s+friday|cyber\\s+monday|clearance)${E}`,
  "iu",
);
const BUNDLE = /(?<![\d.])\d{1,2}\s*\+\s*\d{1,2}(?![\d.])/u;
const PERCENT_ASK = /\d{1,2}(?:[.,]\d)?\s*(?:%|אחוז|אחוזים|percent)/iu;
const VAT_FREE = /(?<![\u0590-\u05FF])(?:ללא|בלי|פטור\s+מ|פטורים\s+מ|לא\s+כולל|פטור\s+ממע)\s*(?:ה)?מע["״'׳]?מ|מע["״'׳]?מ\s+(?:חינם|עלינו|מתנה)|\b(?:no|without|free\s+of|excl(?:uding|\.)?)\s+VAT\b|\bVAT[-\s]free\b|\btax[-\s]free\b/iu;

export function promoAsk(text: string | null | undefined): boolean {
  const t = String(text ?? "");
  return detectCouponIntent(t) || DEAL_WORDS.test(t) || BUNDLE.test(t) || VAT_FREE.test(t) || (PERCENT_ASK.test(t) && /\?|האם|יש|is|are|do/iu.test(t));
}

/** She asks where or how a code is entered: the platform's fact may answer it (she may hold a code of her own). */
const REDEEM_ASK_RE = /(?<![\u0590-\u05FF])(?:איפה|איך|היכן|מאיפה)\s+(?:\S+\s+){0,3}?(?:מזינים|מזינה|מזין|להזין|שמים|לשים|מכניסים|להכניס|משתמשים|להשתמש|מממשים|לממש|מפעילים|להפעיל)|\b(?:where|how)\s+(?:do\s+i|can\s+i|to)\s+(?:enter|apply|use|redeem|put)\b/iu;
export const redeemAsk = (text: string | null | undefined) => REDEEM_ASK_RE.test(String(text ?? ""));

// ── What was read ──

/** One store discount, in the shape the shaping reads (Woo coupon or Shopify discount, mapped by the engine). */
export interface StoreRule {
  code: string | null;
  title?: string | null;
  /** "percent" | "fixed_cart" | "fixed_product" | "free_shipping" | "bxgy" | "other". */
  kind: string;
  amount: string | null;
  minimum: string | null;
  endsAt: string | null;
  /** Applied with no code (a Shopify automatic discount). */
  automatic: boolean;
  /** The platform's own one-line summary (Shopify), when there is one. */
  summary?: string | null;
  /** Belongs to someone (email-restricted, single-use, customer-targeted): never read into a turn. */
  personal?: boolean;
  /** Published, started, not expired, not used up. */
  live?: boolean;
}

export interface WidgetPromo { code: string; amount: string; discountType: string; expiresAt: string | null; minimumAmount: string | null }

/** A WooCommerce coupon (the REST shape) as a StoreRule; null when it is not a coupon. */
export function wooRule(c: any, now = Date.now()): StoreRule | null {
  if (!c || typeof c.code !== "string" || !c.code.trim()) return null;
  const expires = typeof c.date_expires_gmt === "string" && c.date_expires_gmt ? Date.parse(`${c.date_expires_gmt}Z`) : NaN;
  const usageLimit = c.usage_limit == null ? null : Number(c.usage_limit);
  const usedUp = usageLimit != null && Number(c.usage_count ?? 0) >= usageLimit;
  const restricted = Array.isArray(c.email_restrictions) ? c.email_restrictions.length > 0 : c.email_restricted === true;
  const kind = c.free_shipping === true && !(Number(c.amount) > 0) ? "free_shipping" : String(c.discount_type ?? "other");
  return {
    code: c.code, kind, amount: c.amount != null && String(c.amount) !== "" ? String(c.amount) : null,
    minimum: c.minimum_amount && Number(c.minimum_amount) > 0 ? String(c.minimum_amount) : null,
    endsAt: Number.isFinite(expires) ? new Date(expires).toISOString() : null, automatic: false,
    personal: restricted || usageLimit === 1,
    live: String(c.status ?? "publish") === "publish" && !(Number.isFinite(expires) && expires < now) && !usedUp,
  };
}

/** A Shopify discount (the adapter's DiscountSummary, or an automatic one) as a StoreRule. */
export function shopifyRule(d: any, automatic: boolean): StoreRule | null {
  if (!d) return null;
  const v = d.value != null ? Math.abs(Number(d.value)) : NaN;
  const status = String(d.status ?? "").toLowerCase();
  return {
    code: automatic ? null : (typeof d.code === "string" ? d.code : null), title: d.title ?? null,
    kind: d.value_type === "percentage" ? "percent" : d.value_type === "fixed_amount" ? "fixed_cart" : d.kind ?? "other",
    amount: Number.isFinite(v) ? String(v) : null, minimum: d.minimum ?? null, endsAt: d.ends_at ?? null, automatic,
    summary: typeof d.summary === "string" ? d.summary : null,
    personal: (Array.isArray(d.prerequisite_customer_ids) && d.prerequisite_customer_ids.length > 0) || d.usage_limit === 1,
    live: status === "active",
  };
}

const ruleText = (r: StoreRule) => {
  const what = r.summary && r.summary.trim() ? r.summary.trim()
    : r.kind === "percent" ? `${r.amount}% off`
    : r.kind === "fixed_product" ? `${r.amount} off each eligible product`
    : r.kind === "free_shipping" ? "free shipping"
    : r.kind === "fixed_cart" ? `${r.amount} off the cart`
    : r.title ? String(r.title) : "a discount";
  return `${what}${r.minimum ? `, on orders from ${r.minimum}` : ""}${r.endsAt ? `, until ${String(r.endsAt).slice(0, 10)}` : ""}`;
};

/** The banner lines of the stored banners document ("- <text>" lines), for counting and for codes shown on the site. */
export function bannerLines(doc: string): string[] {
  return String(doc ?? "").split("\n").map((l) => l.trim()).filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim()).filter(Boolean);
}

const codeOnSite = (code: string, site: string) => {
  const c = code.trim();
  if (c.length < 3) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu").test(site);
};

/**
 * The model's sources from what was read. Ids: B1 the banners, PR1 the store's discounts the business shows (the
 * widget's chosen codes are the engine's D1, never repeated here). A store code is written only when the site shows it;
 * a live rule whose percentage or amount a banner states is given as its rule with no code; an automatic discount as
 * applied with no code. Every other code (private, personal, not shown) is left out.
 */
export function promoBlocks(i: { banners: string; rules: StoreRule[]; widget: WidgetPromo[] }): { blocks: Array<{ id: string; title: string; text: string }>; banners: number; rules: number } {
  const blocks: Array<{ id: string; title: string; text: string }> = [];
  const site = bannerLines(i.banners).join("\n");
  if (String(i.banners ?? "").trim()) blocks.push({ id: "B1", title: "The site's banners and announcement bars (stored, read from the store's own home page)", text: String(i.banners).slice(0, 2000) });
  const shown = new Set(i.widget.map((w) => w.code.trim().toLowerCase()));
  const lines: string[] = [];
  for (const r of i.rules) {
    if (!r || r.personal || r.live === false) continue;
    if (r.code && shown.has(r.code.trim().toLowerCase())) continue;
    if (r.automatic) { lines.push(`Automatic (no code needed): ${ruleText(r)}`); continue; }
    if (r.code && site && codeOnSite(r.code, site)) { lines.push(`${r.code} (shown on the site): ${ruleText(r)}`); continue; }
    // Not shown with its code: its rule only when a banner states the same figure (the site advertises it).
    const fig = r.amount ? String(Number(r.amount)) : "";
    if (fig && fig !== "NaN" && site && new RegExp(`(?<![\\d.])${fig.replace(".", "\\.")}(?:\\.0+)?\\s*(?:%|₪|אחוז)`, "u").test(site)) lines.push(`A code discount whose code is not published (never give or guess a code for it): ${ruleText(r)}`);
  }
  const unique = [...new Set(lines)].slice(0, 8);
  if (unique.length) blocks.push({ id: "PR1", title: "The store's discounts the business shows (codes only as written here)", text: unique.join("\n") });
  return { blocks, banners: bannerLines(i.banners).length, rules: unique.length };
}

// ── The check ──

/** The reply tells how to redeem: a code field, entering or applying a code. */
const REDEEM = /(?<![\u0590-\u05FF])(?:ב?שדה\s+["״'׳]?(?:ה)?(?:קופון|קוד|הנחה)|(?:ה?זינו|ה?זיני|ה?זן|להזין|מזינים|מזינה|תזיני|תזינו|הקלידו|הקלידי|להקליד|מקלידים|הכניסו|הכניסי|להכניס|מכניסים|תכניסי)\s+(?:את\s+)?(?:ה)?(?:קוד|קופון)|(?:ה?קוד|ה?קופון)\s+(?:\S+\s+){0,3}?(?:מזינים|מכניסים|מקלידים|נכנס|מוזן|מזינה)|(?:ממשו|מממשים|לממש|ממשי)\s+(?:את\s+)?(?:ה)?(?:קוד|קופון|הנחה|הטבה))(?![\u0590-\u05FF])|\b(?:coupon|discount|promo)\s+(?:code\s+)?(?:field|box)|\b(?:enter|apply|type|use|redeem|paste)\s+(?:the\s+|your\s+|a\s+|this\s+)?(?:code|coupon)\b/iu;
/** A source that states where or how a code is entered (the platform's fact, the knowledge). */
const REDEEM_SOURCE = /field|entered|enter|apply|checkout|שדה|מזינים|להזין|הזינו|בקופה|בעגלה|בתשלום/iu;
/** A source that holds a coupon or code promotion. */
const CODE_SOURCE = /קופון|קוד|coupon|code|voucher/iu;
const PROMO_WORD = /(?<![\u0590-\u05FF])(?:[והבלמש]{0,2})(?:הנחה|הנחות|מבצע|מבצעים|הטבה|סייל|חיסכון|פחות|off|discount|sale|save|saving|deal|promo)(?![\u0590-\u05FF])|\b(?:off|discount|sale|save|deal)\b/iu;
const PERCENT = /(\d{1,3}(?:[.,]\d+)?)\s*(?:%|אחוז|אחוזים|percent)/giu;
const CODE_GIVEN = /(?:(?<![\u0590-\u05FF])[בלמוש]?(?:ה?קוד|ה?קופון|קוד\s+(?:ה)?(?:הנחה|קופון|הטבה))|\b(?:code|coupon)\b)\s*[:"״'׳]?\s*["״'׳]?([A-Z0-9][A-Z0-9_-]{2,24})(?![A-Za-z0-9_-])/gu;

/** The percentages a source supports: written ones, and each sale's off-percentage from its regular and sale prices. */
function percentsIn(text: string): Set<number> {
  const out = new Set<number>();
  for (const m of String(text ?? "").matchAll(PERCENT)) out.add(Math.round(Number(m[1].replace(",", "."))));
  for (const m of String(text ?? "").matchAll(/"regular_price":"?([\d.]+)"?[^{}]*?"sale_price":"?([\d.]+)/g)) {
    const reg = Number(m[1]), sale = Number(m[2]);
    if (reg > 0 && sale > 0 && sale < reg) { const p = ((reg - sale) / reg) * 100; out.add(Math.floor(p)); out.add(Math.round(p)); out.add(Math.ceil(p)); }
  }
  for (const m of String(text ?? "").matchAll(/"value":\s*"?-(\d+(?:\.\d+)?)"?\s*,\s*"value_type":\s*"percentage"/g)) out.add(Math.round(Number(m[1])));
  return out;
}

/**
 * What the reply says of a promotion that no source of this turn holds (the bot's own earlier replies are not a
 * source here: an invented deal said once is no evidence for saying it again). Null when everything it says is held.
 *  - how to redeem (a code field, entering a code) with no coupon or code promotion read this turn (unless she asked
 *    where a code goes), or with no source stating where it is entered;
 *  - a percentage beside a deal word that no source states (nor a sale's own prices give);
 *  - an "N+M" deal, or a price without VAT, no source states;
 *  - a code no source writes.
 */
export function promoNotInSources(reply: string, sources: Map<string, { id?: string; text: string }>, incoming = ""): string | null {
  const r = String(reply ?? "");
  const texts = [...sources.entries()].filter(([id]) => id !== "previous_reply").map(([id, s]) => ({ id, text: String(s?.text ?? "") }));
  const all = texts.map((x) => x.text).join("\n");
  const redeem = REDEEM.exec(r);
  if (redeem) {
    // A code read this turn: the widget's codes (D1), a code the site shows (PR1), or a source naming a code.
    const codeFound = texts.some((x) => x.id === "D1" || (x.id === "PR1" && /\(shown on the site\)|whose code is not published/.test(x.text))
      || (x.id !== "S1" && x.id !== "business" && x.id !== "business_rules" && CODE_SOURCE.test(x.text) && /\d|[A-Z]{3,}/.test(x.text)));
    const pathStated = texts.some((x) => REDEEM_SOURCE.test(x.text) && CODE_SOURCE.test(x.text));
    if (!pathStated || (!codeFound && !redeemAsk(incoming))) return redeem[0].trim().slice(0, 40);
  }
  // What the customer herself wrote (2026-12-01, replay: her own "7%" said back to her was handed over as an invented
  // promotion): her figures may be echoed. Never for the redemption path above, which only a source can state.
  const allSaid = `${all}\n${String(incoming ?? "")}`;
  const have = percentsIn(allSaid);
  for (const sentence of r.split(/(?<=[.!?\n])\s+/)) {
    if (!PROMO_WORD.test(sentence)) continue;
    for (const m of sentence.matchAll(PERCENT)) {
      const n = Math.round(Number(m[1].replace(",", ".")));
      if (n > 0 && n < 100 && !have.has(n)) return m[0].trim();
    }
  }
  const compact = allSaid.replace(/\s+/g, "");
  for (const m of r.matchAll(/(?<![\d.])(\d{1,2})\s*\+\s*(\d{1,2})(?![\d.])/gu)) if (!compact.includes(`${m[1]}+${m[2]}`)) return m[0];
  const vat = VAT_FREE.exec(r);
  if (vat && !VAT_FREE.test(allSaid)) return vat[0].trim();
  for (const m of r.matchAll(CODE_GIVEN)) {
    const code = m[1];
    if (!/[A-Z]/.test(code)) continue;
    if (!new RegExp(`(?<![A-Za-z0-9])${code.replace(/[-_]/g, "[-_]")}(?![A-Za-z0-9])`, "i").test(allSaid)) return code;
  }
  return null;
}
export const PROMO_REASON = /^the reply states a promotion no source of this turn gives \("(.+?)"\)/;
