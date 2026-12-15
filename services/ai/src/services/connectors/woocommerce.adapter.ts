/**
 * WooCommerce adapter - production-grade.
 *
 * Auth: REST API consumer key + consumer secret (no OAuth). The store
 * URL is stored in `config.storeUrl` (e.g. "https://shop.example.com").
 * Credentials hold `{ consumerKey, consumerSecret }`. The REST client
 * uses HTTP Basic auth with these values per Woo's standard auth flow.
 *
 * Tools (top support + sales use-cases on WooCommerce):
 *   - woocommerce.list_orders          - recent orders (filterable)
 *   - woocommerce.get_order            - single order detail
 *   - woocommerce.update_order_status  - change status (processing/completed/cancelled/refunded)
 *   - woocommerce.get_customer         - by id or email
 *   - woocommerce.search_customers     - by partial fields
 *   - woocommerce.list_products        - search by name
 *   - woocommerce.create_coupon        - issue a discount coupon (HIGH risk)
 *
 * API: WC REST v3 - /wp-json/wc/v3/
 */

import { withFold, soundFold } from "../sound-alike";
import { AsyncLocalStorage } from "async_hooks";
import { assertPublicUrl, getRedis } from "@chatcenter/shared";
import { orderPhoneSearchTerms } from "../../lib/order-phone-search";
import { rememberListed, setStoreAllowedProducts, wooProductAllowed, wooStoreHasAllowList } from "./woo-listed-products";
export { wooProductAllowed };
export { recentlyListedWooProduct } from "./woo-listed-products";
export { orderPhoneSearchTerms };
import { registerAdapter, type ProviderAdapter, type ToolDefinition } from "./integration-framework";
import { SHIPMENT_TRACKING_NAMESPACE, recordShipmentTracking } from "./woo-shipment-tracking";
import { semanticProductSearch } from "../catalog-semantic.service";
import { copyColumnsReady, copyAnswersFor, copyCompleteAndFresh, copiedProducts, copiedOnSale, upsertIndexedProduct, productIndexSearchOn, indexedCount, kickIndexBuild, isCategoryAsk, categoryCandidates, hybridProductSearch, prepareIndexSearch, productRewriteOn, rewrittenMatches, indexedFacts, categoryOverview, inStockSiblings } from "../product-index.service";

const TOOLS: ToolDefinition[] = [
  {
    name: "woocommerce.list_orders",
    description: "List recent WooCommerce orders, filterable by status or customer email.",
    whenToUse: "Customer asks about an order or you need order context.",
    category: "READ",
    riskLevel: "LOW",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["pending", "checkout-draft", "processing", "on-hold", "completed", "cancelled", "refunded", "failed", "any"] },
        email: { type: "string", description: "Filter by billing email." },
        per_page: { type: "number", description: "Default 10, max 100." },
      },
    },
  },
  {
    name: "woocommerce.get_order",
    description: "Get one WooCommerce order by id.",
    whenToUse: "You have an order id and need full detail (line items, totals, addresses, fulfillment).",
    category: "READ",
    riskLevel: "LOW",
    parameters: {
      type: "object",
      properties: {
        order_id: { type: "string" },
      },
      required: ["order_id"],
    },
  },
  {
    name: "woocommerce.update_order_status",
    description: "Change the status of an existing WooCommerce order.",
    whenToUse: "Order needs a status transition (cancel, mark complete, etc.) and the action is approved.",
    whenNotToUse: "You're guessing at status - confirm the customer's intent first.",
    category: "WRITE",
    riskLevel: "HIGH",
    sideEffects: "Updates the order status visible to merchant + customer; may trigger emails.",
    parameters: {
      type: "object",
      properties: {
        order_id: { type: "string" },
        status: { type: "string", enum: ["pending", "processing", "on-hold", "completed", "cancelled", "refunded", "failed"] },
        note: { type: "string", description: "Optional customer-visible note." },
      },
      required: ["order_id", "status"],
    },
  },
  {
    name: "woocommerce.get_customer",
    description: "Get a WooCommerce customer by id or email.",
    whenToUse: "You need standing context (lifetime spend, recent orders) for a known customer.",
    category: "READ",
    riskLevel: "LOW",
    parameters: {
      type: "object",
      properties: {
        customer_id: { type: "string" },
        email: { type: "string" },
      },
    },
  },
  {
    name: "woocommerce.search_customers",
    description: "Search REGISTERED WooCommerce customers by partial email/name. Guest checkouts are not customers and phone is not searched: to find someone's orders use woocommerce.list_customer_orders.",
    whenToUse: "Identifying a customer with partial info.",
    category: "READ",
    riskLevel: "LOW",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        per_page: { type: "number", description: "Default 10, max 100." },
      },
      required: ["query"],
    },
  },
  {
    name: "woocommerce.list_products",
    description: "Search the store's published WooCommerce products by name/SKU, optionally within a price range or in stock only.",
    whenToUse: "Customer asks about a product, or you need to surface options.",
    category: "READ",
    riskLevel: "LOW",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Product name or SKU fragment." },
        per_page: { type: "number", description: "Default 10, max 100." },
        price_min: { type: "number", description: "Lowest price, in the store's currency." },
        price_max: { type: "number", description: "Highest price (the customer's budget), in the store's currency." },
        in_stock: { type: "boolean", description: "true = only products in stock." },
        on_sale: { type: "boolean", description: "true = only products on sale (the customer asks what is on sale)." },
        audience: {
          type: "string",
          enum: ["men", "women"],
          description: "Who it is for, when the customer said (a man / a woman, for himself / for herself): only the store's products for them. Leave out otherwise.",
        },
      },
    },
  },
  {
    name: "woocommerce.create_coupon",
    description: "Create a discount coupon: a percentage off, or a fixed amount off the cart.",
    whenToUse: "Customer is being offered a documented discount. Approval is handled by the system: calling this tool is what RAISES the approval, so call it whenever the customer's request warrants it. Never wait for approval before calling, and never hand the conversation to a human merely because approval is needed.",
    whenNotToUse: "Speculative or unconfirmed discount offers.",
    category: "WRITE",
    riskLevel: "HIGH",
    sideEffects: "Creates a coupon code that can be used by anyone who knows the code.",
    parameters: {
      type: "object",
      properties: {
        order_id: { type: "string", description: "For a store credit (instead of a refund): the order it replaces. The coupon is then usable only by that order's customer. Required from a customer conversation." },
        code: { type: "string", description: "Coupon code customers will type." },
        amount: { type: "string", description: "Percentage ('10' = 10%), or a fixed amount in the store's currency when discount_type is fixed_cart." },
        discount_type: { type: "string", enum: ["percent", "fixed_cart"], description: "percent (default) or a fixed amount off the cart." },
        usage_limit: { type: "number", description: "Max redemptions. Default 1." },
        expires_iso: { type: "string", description: "ISO8601 expiry date." },
      },
      required: ["code", "amount"],
    },
  },
  // ── Added 2026-10-13 (Omer: "everything that's missing") ──────────────
  {
    name: "woocommerce.list_order_notes",
    description: "The notes on an order: what the store and the customer wrote, and system notes.",
    whenToUse: "The customer asks what happened with their order, or you need the store's notes on it.",
    category: "READ",
    riskLevel: "LOW",
    parameters: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
  },
  {
    name: "woocommerce.add_order_note",
    description: "Add a note to an order. A customer-visible note is emailed to the customer by WooCommerce.",
    whenToUse: "Something about the order should be recorded for the store, or told to the customer in writing.",
    category: "WRITE",
    riskLevel: "MEDIUM",
    sideEffects: "Adds a note to the order; a customer note is emailed to the customer.",
    parameters: {
      type: "object",
      properties: {
        order_id: { type: "string" },
        note: { type: "string" },
        customer_visible: { type: "boolean", description: "true = the customer sees it (and gets an email). Default false." },
      },
      required: ["order_id", "note"],
    },
  },
  {
    name: "woocommerce.list_refunds",
    description: "The refunds already made on an order, with amounts and reasons.",
    whenToUse: "The customer asks whether, or how much, they were refunded.",
    category: "READ",
    riskLevel: "LOW",
    parameters: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
  },
  {
    name: "woocommerce.create_refund",
    description: "Refund an order, fully or partly, through the store's payment gateway.",
    whenToUse: "A refund the store's policy allows has been agreed. Approval is handled by the system: calling this tool is what raises it.",
    whenNotToUse: "The amount or the order is not confirmed with the customer.",
    category: "WRITE",
    riskLevel: "HIGH",
    sideEffects: "Moves money back to the customer through the payment gateway and records a refund on the order.",
    parameters: {
      type: "object",
      properties: {
        order_id: { type: "string" },
        amount: { type: "string", description: "Amount to refund in the order's currency, e.g. '49.90'." },
        reason: { type: "string" },
      },
      required: ["order_id", "amount"],
    },
  },
  {
    name: "woocommerce.cancel_order",
    description: "Cancel an order that has not been fulfilled.",
    whenToUse: "The customer asks to cancel and the order can still be cancelled. Approval is handled by the system.",
    whenNotToUse: "The order already shipped or completed: offer a return or a refund instead.",
    category: "WRITE",
    riskLevel: "HIGH",
    sideEffects: "Sets the order to cancelled; stock is restored and the customer may be emailed.",
    parameters: {
      type: "object",
      properties: { order_id: { type: "string" }, note: { type: "string", description: "Optional customer-visible note." } },
      required: ["order_id"],
    },
  },
  {
    name: "woocommerce.update_shipping_address",
    description: "Change the shipping address of an order that has not shipped.",
    whenToUse: "The customer gives a corrected delivery address before the order ships.",
    category: "WRITE",
    riskLevel: "MEDIUM",
    sideEffects: "Changes where the order is delivered.",
    parameters: {
      type: "object",
      properties: {
        order_id: { type: "string" },
        address_1: { type: "string" }, address_2: { type: "string" }, city: { type: "string" },
        postcode: { type: "string" }, country: { type: "string" }, state: { type: "string" },
        first_name: { type: "string" }, last_name: { type: "string" }, phone: { type: "string" },
      },
      required: ["order_id", "address_1", "city"],
    },
  },
  {
    name: "woocommerce.update_customer",
    description: "Update a customer's name, email or phone.",
    whenToUse: "The customer asks to correct their details.",
    category: "WRITE",
    riskLevel: "MEDIUM",
    sideEffects: "Changes the customer's record in the store.",
    parameters: {
      type: "object",
      properties: {
        customer_id: { type: "string" },
        first_name: { type: "string" }, last_name: { type: "string" }, email: { type: "string" }, phone: { type: "string" },
      },
      required: ["customer_id"],
    },
  },
  {
    name: "woocommerce.create_customer",
    description: "Create a customer account in the store.",
    whenToUse: "A new customer asks to be registered and gave at least an email.",
    category: "WRITE",
    riskLevel: "MEDIUM",
    sideEffects: "Creates a customer account (WooCommerce may email them).",
    parameters: {
      type: "object",
      properties: { email: { type: "string" }, first_name: { type: "string" }, last_name: { type: "string" }, phone: { type: "string" } },
      required: ["email"],
    },
  },
  {
    name: "woocommerce.get_product",
    description: "One product with its price and stock (quantity and in-stock status).",
    whenToUse: "The customer asks about a specific product, its price or whether it is in stock.",
    category: "READ",
    riskLevel: "LOW",
    parameters: { type: "object", properties: { product_id: { type: "string" } }, required: ["product_id"] },
  },
  {
    // Internal callers only (the web chat's add-ons read the category tree).
    // Declared so the framework will run it; no catalog row exists, so the
    // governance gate never offers it to the model (dev 2026-10-27: undeclared,
    // it was refused as unknown_tool and the Wool Blend Overcoat got no add-ons).
    name: "woocommerce.list_product_categories",
    description: "The store's product categories (id, name, parent).",
    whenToUse: "Internal: the add-ons read the category tree.",
    category: "READ",
    riskLevel: "LOW",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "woocommerce.list_product_variations",
    description: "The variations of a product (size, color...) with price and stock for each.",
    whenToUse: "The customer asks which sizes or colors are available, or in stock.",
    category: "READ",
    riskLevel: "LOW",
    parameters: { type: "object", properties: { product_id: { type: "string" }, per_page: { type: "number" } }, required: ["product_id"] },
  },
  {
    name: "woocommerce.list_coupons",
    description: "The store's coupons.",
    whenToUse: "You need to see which coupons exist.",
    category: "READ",
    riskLevel: "LOW",
    parameters: {
      type: "object",
      properties: {
        per_page: { type: "number" },
        page: { type: "number", description: "Page of results, from 1." },
        ids: { type: "array", items: { type: "string" }, description: "Only these coupon ids." },
      },
    },
  },
  {
    name: "woocommerce.get_coupon",
    description: "Check a coupon code: whether it exists and is still valid (expiry, usage left), and what it gives.",
    whenToUse: "The customer asks whether a coupon code works.",
    category: "READ",
    riskLevel: "LOW",
    parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
  },
  {
    name: "woocommerce.disable_coupon",
    description: "Stop a coupon from being used.",
    whenToUse: "The store asks to withdraw a coupon.",
    category: "WRITE",
    riskLevel: "MEDIUM",
    sideEffects: "The coupon can no longer be applied.",
    parameters: { type: "object", properties: { coupon_id: { type: "string" }, code: { type: "string" } } },
  },
  {
    name: "woocommerce.list_customer_orders",
    description: "The customer's orders, newest first, found by their phone and/or email on the order itself: this finds guest-checkout orders too.",
    whenToUse: "The customer asks about their orders without an order number. Call it with no arguments to search by the customer's own phone and email; never by a phone or email given for someone else.",
    category: "READ",
    riskLevel: "LOW",
    parameters: {
      type: "object",
      properties: {
        phone: { type: "string", description: "The customer's phone, any format (05x, +972, with dashes)." },
        email: { type: "string" },
        customer_id: { type: "string", description: "A registered customer's id. Guest orders have none." },
        per_page: { type: "number" },
      },
    },
  },
  {
    name: "woocommerce.get_shipment_tracking",
    description: "Tracking numbers and links for an order (needs the WooCommerce Shipment Tracking extension).",
    whenToUse: "The customer asks where their package is.",
    category: "READ",
    riskLevel: "LOW",
    parameters: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
  },
];


// ── Store read caches (prod replay 7, Tehila timing: the first search of a
// process took 13.98s, categories 4.8s then two catalogue pages 5.4s and 3.4s
// in series; warm runs 1.0-1.5s). Stale-while-revalidate: a fresh entry is
// served; a stale one is served AND refreshed in the background (one refresh
// per key at a time); only a missing or too-old one makes the caller wait.
// readerFreshMs: how long the entry is fresh for a customer's read, when the caller refreshes earlier than that
// (the warm pass). An entry refreshed while still fresh for readers is counted "warmReload", never "stale".
const inflight = new Map<string, Promise<unknown>>();
export async function swrCached<T>(
  cache: Map<string, { at: number; value: T }>,
  key: string,
  freshMs: number,
  staleMs: number,
  load: () => Promise<T>,
  keep: (v: T) => boolean = () => true,
  readerFreshMs = freshMs,
): Promise<T> {
  const hit = cache.get(key);
  const age = hit ? Date.now() - hit.at : Infinity;
  const refresh = (): Promise<T> => {
    let p = inflight.get(key) as Promise<T> | undefined;
    if (!p) {
      p = load().then((v) => { if (keep(v)) cache.set(key, { at: Date.now(), value: v }); return v; }).finally(() => inflight.delete(key));
      inflight.set(key, p);
    }
    return p;
  };
  const kind = key.split("|")[0];
  if (hit && age < freshMs) { countCache(kind, "hit"); return hit.value; }
  if (hit && age < staleMs) { countCache(kind, age < readerFreshMs ? "warmReload" : "stale"); inBackgroundLane(refresh).catch(() => {}); return hit.value; }
  countCache(kind, "miss");
  return refresh();
}
/**
 * Cache hits, stale serves, misses and warm reloads by kind (cats, catalog), for the replay's summary. "stale" is
 * only an entry past its fresh window served while it refreshes; "warmReload" is a warm pass reloading an entry
 * that is still fresh for a customer's read.
 */
export const cacheCounts: Record<string, { hit: number; stale: number; miss: number; warmReload: number }> = {};
function countCache(kind: string, what: "hit" | "stale" | "miss" | "warmReload") {
  (cacheCounts[kind] ??= { hit: 0, stale: 0, miss: 0, warmReload: 0 })[what]++;
}
/** Categories change rarely: fresh 6h, served stale up to 24h. */
const CATEGORY_FRESH_MS = 6 * 60 * 60_000;
const CATEGORY_STALE_MS = 24 * 60 * 60_000;
/** The catalogue: fresh 10 min (prices and stock), served stale up to 6h while it refreshes. */
const CATALOG_FRESH_MS = 10 * 60_000;
const CATALOG_STALE_MS = 6 * 60 * 60_000;

const AUDIENCE_NAME: Record<"men" | "women", RegExp> = {
  men: /^(?:men|mens|men'?s|man|male|גברים|גבר)$/i,
  women: /^(?:women|womens|women'?s|woman|female|נשים|אישה)$/i,
};
const audienceCache = new Map<string, { at: number; ids: Record<string, string | null> }>();

/** The store's top-level category for men or women (its id), or null; cached ten minutes per store. */
async function audienceCategory(auth: string, base: string, audience: "men" | "women"): Promise<string | null> {
  const hit = audienceCache.get(base);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.ids[audience] ?? null;
  // The same cached category list as every other category read.
  const list: any = (await storeCategories(auth, base))?.list ?? null;
  if (!Array.isArray(list)) return null;
  const name = (c: any) => String(c?.name ?? "").replace(/&amp;/g, "&").trim();
  const find = (a: "men" | "women") => {
    const c = list.find((x: any) => String(x?.parent ?? "0") === "0" && AUDIENCE_NAME[a].test(name(x)));
    return c ? String(c.id) : null;
  };
  const ids = { men: find("men"), women: find("women") };
  audienceCache.set(base, { at: Date.now(), ids });
  return ids[audience];
}

const categoryCache = new Map<string, { at: number; value: any[] | null }>();

/** A word's stem for matching a category name: "accessory" and "Accessories" are one, "dresses" and "Dress". */
function categoryStem(word: string): string {
  const w = word.toLowerCase();
  if (/ies$/.test(w)) return w.slice(0, -3) + "i";
  if (/y$/.test(w) && w.length > 3) return w.slice(0, -1) + "i";
  if (/(ss|sh|ch|x)es$/.test(w)) return w.slice(0, -2);
  return w.replace(/(?<!s)s$/, "");
}

/**
 * A Hebrew word's stem for matching (Tehila 2026-11-04: her titles are names,
 * "אנה", "פרינט- קרואלה", so her 83 scarves are found only by her Hebrew
 * categories, and "מטפחה" / "מטפחת" / "מטפחות" must all reach "מטפחות").
 * Drops a leading ו/ה (only on a long word), a plural ות/ים, then a final ה/ת:
 * מטפחה = מטפחת = מטפחות -> מטפח, חגיגית = חגיגיות -> חגיגי, החדשה -> חדש.
 */
export function hebrewStem(word: string): string {
  let w = word.replace(/[֑-ׇ"'׳״]/g, "");
  if (w.length > 4 && w.startsWith("וה")) w = w.slice(2);
  else if (w.length > 4 && /^[הו]/.test(w)) w = w.slice(1);
  if (w.length > 4 && /(ות|ים)$/.test(w)) w = w.slice(0, -2).replace(/א$/, "");
  if (w.length > 3 && /[הת]$/.test(w)) w = w.slice(0, -1);
  return w;
}

/**
 * Words that name the same thing across the two languages, or a store's own
 * name for it ("הקולקציה החדשה" is the "new in" category). Stems on both sides.
 */
const STEM_SYNONYMS: Record<string, string[]> = {
  "חדש": ["new"], "קולקצי": ["new"], "new": ["חדש"],
  scarf: ["מטפח"], scarv: ["מטפח"], hijab: ["מטפח"], headscarf: ["מטפח"], "מטפח": ["scarf"],
  earring: ["עגיל"], "עגיל": ["earring"], necklace: ["שרשר"], "שרשר": ["necklace"],
  bracelet: ["צמיד"], "צמיד": ["bracelet"], jewelri: ["תכשיט"], jewelleri: ["תכשיט"], "תכשיט": ["jewelri"],
};

/** Hebrew words that name nothing in a catalogue ("יש לכם", "עד 99 ש"ח"). */
const HEBREW_STOP = new Set(["דגם", "דגמ", "עד", "של", "יש", "לי", "את", "עם", "על", "אני", "לכם", "אתם", "מה", "זה", "גם", "או", "כל", "אם", "רק", "בלי", "יותר", "פחות", "אפשר", "רוצ", "מחפש", "שח", "ש\"ח", "בשביל", "משהו", "איז", "איזה"]);

/** A text's Hebrew stems, catalogue words only. */
function hebrewStems(t: string): string[] {
  return (t.match(/[א-ת"'׳״]{2,}/g) ?? []).map(hebrewStem).filter((w) => w.length >= 2 && !HEBREW_STOP.has(w));
}

/** The stems a text's words stand for, Latin and Hebrew, with their synonyms. */
export function queryStems(text: unknown): string[] {
  const t = String(text ?? "").toLowerCase()
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#8211;|&#8212;/g, "-").replace(/&#\d+;/g, " ");
  const latin = (t.match(/[a-z]{3,}/g) ?? []).map(categoryStem);
  const hebrew = hebrewStems(t);
  const own = Array.from(new Set([...latin, ...hebrew]));
  return Array.from(new Set([...own, ...own.flatMap((s) => STEM_SYNONYMS[s] ?? [])]));
}

/**
 * The store's category a search names (urban replay 2026-10-28: "accessory"
 * found no title, and the store's own search of category names misses
 * "Accessories" too, so the customer was told there were none). Matched by
 * stem, Latin or Hebrew, against the store's non-empty categories; the most
 * query words wins, then the narrowest name ("מטפחה חגיגית" is "מטפחות
 * חגיגיות", not all "מטפחות"). Never a Men / Women one, which is the audience
 * param's. Ten minutes' cache.
 */
/** The store's non-empty categories, per store and language: fresh 6h, stale-while-revalidate up to 24h. */
async function storeCategories(auth: string, base: string, lang?: string | null): Promise<{ list: any[] } | null> {
  const key = `cats|${lang ? `${base}|${lang}` : base}`;
  const read = () => swrCached(categoryCache, key, CATEGORY_FRESH_MS, CATEGORY_STALE_MS, async () => {
    const l: any = await wooRequest(auth, "GET", `${base}/products/categories?per_page=100&hide_empty=true${lang ? `&lang=${lang}` : ""}`).catch(() => null);
    return Array.isArray(l) ? l : null;
  }, (v) => Array.isArray(v));
  // A turn never waits on the live categories read (2026-12-09, Smoovee: 1.3 s plus 2.3 s for a slot, inside a turn
  // that ran over its 8 s wait): with nothing cached it goes on without a category, and the read fills the cache in the
  // background lane for the next one. The warm pass and other background reads still read it live.
  if (!backgroundLane.getStore() && !turnCategoriesLive() && !categoriesCached(key)) {
    inBackgroundLane(read).catch(() => undefined);
    return null;
  }
  const list = await read();
  return Array.isArray(list) ? { list } : null;
}

/** WOO_TURN_CATEGORIES=live: a turn waits on the live categories read again (the behaviour before 2026-12-09). */
export function turnCategoriesLive(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.WOO_TURN_CATEGORIES ?? "").trim().toLowerCase() === "live";
}

/** Is there a categories entry still servable (fresh, or stale while it refreshes)? */
function categoriesCached(key: string, now = Date.now()): boolean {
  const hit = categoryCache.get(key);
  return !!hit && Array.isArray(hit.value) && now - hit.at < CATEGORY_STALE_MS;
}

/**
 * Is this store's catalogue in Hebrew? Read in Hebrew (a WPML store with
 * storeLanguage he), or most of its named categories are Hebrew (Tehila's
 * "מטפחות חגיגיות"; urban's "Jackets & Coats" is not).
 */
async function storeCatalogIsHebrew(auth: string, base: string, lang: string | null): Promise<boolean> {
  if (lang === "he") return true;
  const hit = await storeCategories(auth, base, lang);
  const names = (hit?.list ?? []).map((c: any) => String(c?.name ?? "")).filter((n: string) => n && !/^uncategori[sz]ed$/i.test(n));
  return names.length > 0 && names.filter((n: string) => /[א-ת]/.test(n)).length * 2 > names.length;
}

async function categoryForQuery(auth: string, base: string, query: unknown, lang?: string | null): Promise<{ id: string; name: string } | null> {
  const wanted = new Set(queryStems(query));
  if (!wanted.size) return null;
  const hit = await storeCategories(auth, base, lang);
  if (!hit) return null;
  let best: { id: string; name: string; score: number; size: number; count: number } | null = null;
  for (const c of hit.list) {
    const name = String(c?.name ?? "").replace(/&amp;/g, "&").trim();
    if (!(Number(c?.count) > 0) || AUDIENCE_NAME.men.test(name) || AUDIENCE_NAME.women.test(name)) continue;
    // The name's own stems, without synonyms: a match is the query's word in the name.
    const t = name.toLowerCase().replace(/&quot;/g, '"').replace(/&#\d+;/g, " ");
    const stems = Array.from(new Set([...(t.match(/[a-z]{3,}/g) ?? []).map(categoryStem), ...hebrewStems(t)]));
    const score = stems.filter((x) => wanted.has(x)).length;
    const count = Number(c.count);
    if (score && (!best || score > best.score || (score === best.score && stems.length < best.size))) {
      best = { id: String(c.id), name, score, size: stems.length, count };
    }
  }
  return best ? { id: best.id, name: best.name } : null;
}

/** Does a product's name hold this word, in any of its forms (Hebrew stem, or the word itself)? */
function nameHolds(p: any, word: string): boolean {
  const name = String(p?.name ?? "").toLowerCase();
  const w = word.toLowerCase();
  if (name.includes(w)) return true;
  const stem = /[א-ת]/.test(w) ? hebrewStem(w) : categoryStem(w);
  return stem.length >= 2 && (hebrewStems(name).includes(stem) || name.includes(stem));
}

/** "מטפחה" -> ["מטפחת", "מטפחות", "מטפח"]: the other forms of a Hebrew word, to retry an empty title search. */
export function hebrewVariants(word: string): string[] {
  const s = hebrewStem(word);
  if (s.length < 2) return [];
  return Array.from(new Set([s + "ת", s + "ה", s + "ות", s + "ים", s])).filter((v) => v !== word);
}

/** Words of a general stock ask, stemmed ("מה יש כרגע במלאי", "אילו מוצרים זמינים"). */
const STOCK_ASK = new Set(["במלאי", "מלאי", "כרגע", "עכשיו", "זמינ", "זמין", "מוצר", "הכל", "אצלכ", "אצלכם", "אילו", "חדש"].map((w) => hebrewStem(w)));

/**
 * What a store of stands calls the product itself (Smoovee 2026-11-14: "מה
 * הגובה של המעמד?" searched "מעמד" and found nothing). Alone they browse the
 * range; beside other words they name nothing.
 */
const STAND_WORDS = new Set(["מעמד", "מעמדים", "סטנד", "בסיס", "משטח", "משטחים", "משטחי"].map((w) => hebrewStem(w)));

/**
 * A Hebrew query that names nothing in particular on a store of stands ("משטח",
 * "מעמד", "מוצרים"): the customer's own words go beside it (Smoovee prod
 * 2026-11-14 19:18: "סמובי אלכסה שחור" was searched as "משטח" and Ariel came back).
 */
export function genericStoreQuery(query: unknown): boolean {
  const words = searchWords(query).filter((w) => /[א-ת]/.test(w));
  return words.length > 0 && words.every((w) => STAND_WORDS.has(hebrewStem(w)) || STOCK_ASK.has(hebrewStem(w)) || HEBREW_STOP.has(hebrewStem(w)));
}

/** A product's text without its usage notes ("הערות שימוש: ..."), which say nothing of what it fits. */
function withoutUsageNotes(t: unknown): string {
  return String(t ?? "").split(/הערות\s*שימוש|הערות:|usage notes/i)[0];
}

/**
 * A product's own "מתאים ל: ..." list (Smoovee: "מתאים ל: מיקרוגל ארגז חול
 * לחתולים נינג'ה גריל XL"), short description first, without the notes after
 * it. Empty when it has none.
 */
export function fitListOf(p: any): string {
  for (const src of [p?.short_description, p?.description]) {
    const t = decodeEntities(String(src ?? "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ");
    const m = /(?:מתאים|מתאימה|מתאימים)\s*ל\s*[:\-]?\s*(.+)/u.exec(t) ?? /\b(?:suitable for|fits)\s*:?\s*(.+)/i.exec(t);
    if (m) return m[1].split(/הערות|מידע נוסף|יתרונות המוצר|מפרט|\bnotes?:/u)[0].trim();
  }
  return "";
}

/** A fit-list word's forms: its description forms, and a Hebrew construct plural without its yod ("ברי מים", "מעבדי מזון"). */
function fitForms(text: unknown): Set<string> {
  const out = new Set<string>();
  for (const forms of descriptionTokens(text)) for (const f of forms) {
    out.add(f);
    if (/[א-ת]י$/.test(f) && f.length >= 3) out.add(f.slice(0, -1));
  }
  // Each form's sound-alike fold too (2026-12-01, Smoovee by voice: "טמי 4" for the list's "תמי 4").
  return new Set(withFold(out));
}

/** The customer's word against a list word: the same, or the start of it ("מיקרו" is "מיקרוגל"). */
function fitWordMatches(q: string, doc: Set<string>): boolean {
  if (doc.has(q)) return true;
  if (/^[0-9]+$/.test(q) || q.length < 4) return false;
  for (const t of doc) if (t.length > q.length && t.startsWith(q)) return true;
  return false;
}

/**
 * The products whose own "מתאים ל" list names what the customer named
 * (Smoovee 2026-11-15: "בר מים" found only a sold-out title, while Ariel, Adam
 * and Alexa list "ברי מים"; "מיקרו" found nothing, Asaf lists "מיקרוגל"). The
 * most words matched wins, a number never counts alone, a word most lists
 * hold counts for nothing; in stock first.
 */
export function fitListMatches(list: any[], query: string, per: number): any[] {
  // A three-letter word keeps its one-letter prefix in descriptionTokens ("לבר");
  // here it also stands without it ("בר", the list's "ברי מים").
  const words = descriptionTokens(query)
    .filter((forms) => !forms.some((f) => STAND_WORDS.has(f) || STOCK_ASK.has(f)))
    .map((forms) => (forms.length === 1 && /^[לבמשכוה][א-ת]{2}$/.test(forms[0]) ? [forms[0], forms[0].slice(1)] : forms))
    .map((forms) => withFold(forms));
  if (!words.length) return [];
  const docs = list.map((p) => ({ p, d: fitForms(fitListOf(p)) })).filter((x) => x.d.size);
  if (!docs.length) return [];
  const hit = (d: Set<string>, forms: string[]) => forms.some((f) => fitWordMatches(f, d));
  const generic = words.map((forms) => /^[0-9]+$/.test(forms[0]) || docs.filter((x) => hit(x.d, forms)).length > docs.length / 2);
  if (generic.every(Boolean)) return [];
  const scored = docs.map((x) => {
    const m = words.map((forms) => hit(x.d, forms));
    return { p: x.p, n: m.filter(Boolean).length, specific: m.some((v, i) => v && !generic[i]) };
  }).filter((x) => x.specific);
  if (!scored.length) return [];
  const top = Math.max(...scored.map((x) => x.n));
  return inStockFirst(scored.filter((x) => x.n === top).map((x) => {
    const fam = fitsFamily(fitListOf(x.p), query);
    return { ...x.p, matched_in: "fits_list", ...(fam ? { fits_family: fam.family, fits_variants: fam.variants, fits_note: fitsFamilyNote(fam) } : {}) };
  })).slice(0, per);
}

/**
 * The model family the customer named, when the product's list names that family with its models after it (2026-12-01,
 * Omer's Smoovee test: the list says "תמי 4 Bubbles, Edge, Edge+, Primo, Family, Shabbat"; "תמי 4" and "תמי 4 רגיל" were
 * answered as an unknown model, and the measurements asked four times). The family as the list writes it and the
 * models listed under it. Matched by the family's word (any sound-alike spelling) and its number; null when the list
 * names it with no models after it, or not at all.
 */
/** The family fact as the model reads it beside the product (v3 keeps it: prefetch KEEP). */
export function fitsFamilyNote(f: { family: string; variants: string }): string {
  return `The store's list says this product fits the "${f.family}" family (its listed models: ${f.variants}). The customer named that family, so this product fits it; a word like "regular" or "the usual one" beside the family is that family, never an unknown model.`;
}

export function fitsFamily(fitText: string, query: string): { family: string; variants: string } | null {
  const text = String(fitText ?? "");
  const pairRe = /([\p{L}][\p{L}'׳"״]+)\s+(\d{1,4}[a-z]?)(?![\p{L}\p{N}])/giu;
  const bare = (w: string) => { const x = w.toLowerCase().replace(/['׳"״]/g, ""); return soundFold(/^[א-ת]{4,}$/.test(x) && /^[לבמשהוכ]/.test(x) ? x.slice(1) : x); };
  const wanted = [...String(query ?? "").matchAll(pairRe)].map((m) => ({ head: bare(m[1]), num: m[2].toLowerCase() }));
  if (!wanted.length) return null;
  for (const m of text.matchAll(pairRe)) {
    const head = bare(m[1]), num = m[2].toLowerCase();
    if (!wanted.some((w) => w.head === head && w.num === num)) continue;
    const after = text.slice((m.index ?? 0) + m[0].length).replace(/^[\s:,\-–]+/, "");
    // The models under the family: up to the next family name (another word + number) or the list's end.
    const stop = after.search(/[\p{L}][\p{L}'׳"״]+\s+\d{1,4}[a-z]?(?![\p{L}\p{N}])|[.;\n]/u);
    const variants = (stop >= 0 ? after.slice(0, stop) : after).replace(/[,\s]+$/, "").trim().slice(0, 160);
    if (variants && /[\p{L}]/u.test(variants)) return { family: `${m[1].replace(/^[ל](?=[א-ת]{3,})/u, "")} ${m[2]}`, variants };
  }
  return null;
}

/** In stock first, keeping each group's order. */
function inStockFirst(list: any[]): any[] {
  const out = (p: any) => p?.stock_status === "outofstock";
  return [...list.filter((p) => !out(p)), ...list.filter(out)];
}

/**
 * The categories a connection limits customers to: config.productCategoryIds,
 * numeric ids (a WPML store's languages have their own, so both). Null: all.
 */
export function categoryAllowList(config: any): Set<string> | null {
  const ids = (Array.isArray(config?.productCategoryIds) ? config.productCategoryIds : []).map((v: unknown) => String(v ?? "").trim()).filter((v: string) => /^\d{1,12}$/.test(v));
  return ids.length ? new Set(ids) : null;
}

const allowedIdsCache = new Map<string, { at: number; ids: Set<string>; failed: boolean }>();

/**
 * The ids of the products in the allowed categories, as the store answers
 * ?category=<id>, in its default language, in Hebrew and in English (on a
 * WPML store each language has its own ids).
 * Ten minutes per store; a read that failed is retried after one, and until
 * then nothing is allowed (closed, never every product).
 */
async function allowedProductIds(auth: string, base: string, cats: Set<string>): Promise<Set<string>> {
  // Every language a read may use (a Hebrew ask reads lang=he); one answer on a store without WPML.
  const langs: Array<string | null> = [null, "he", "en"];
  const key = `${base}|${[...cats].sort().join(",")}|${langs.join(",")}`;
  const hit = allowedIdsCache.get(key);
  if (hit && Date.now() - hit.at < (hit.failed ? 60_000 : 10 * 60_000)) { countCache("allowed", "hit"); return hit.ids; }
  countCache("allowed", hit && !hit.failed && Date.now() - hit.at < CATALOG_STALE_MS ? "stale" : "miss");
  // A good list past its ten minutes is served while it refreshes (up to 6h); a failed one is retried now.
  if (hit && !hit.failed && Date.now() - hit.at < CATALOG_STALE_MS) {
    if (!inflight.has(`allowed|${key}`)) {
      const p = loadAllowedIds(auth, base, cats, langs, key).finally(() => inflight.delete(`allowed|${key}`));
      inflight.set(`allowed|${key}`, p);
      p.catch(() => {});
    }
    return hit.ids;
  }
  return loadAllowedIds(auth, base, cats, langs, key);
}

async function loadAllowedIds(auth: string, base: string, cats: Set<string>, langs: Array<string | null>, key: string): Promise<Set<string>> {
  const ids = new Set<string>();
  let failed = false;
  await Promise.all([...cats].flatMap((cat) => langs.map(async (lang) => {
    for (let page = 1; page <= 3; page++) {
      const p = new URLSearchParams({ category: cat, status: "publish", per_page: "100", page: String(page), _fields: "id" });
      if (lang) p.set("lang", lang);
      const l: any = await searchScope.exit(() => wooRequest(auth, "GET", `${base}/products?${p}`)).catch(() => { failed = true; return []; });
      for (const x of Array.isArray(l) ? l : []) if (/^\d{1,12}$/.test(String(x?.id ?? ""))) ids.add(String(x.id));
      if (!Array.isArray(l) || l.length < 100) break;
    }
  })));
  allowedIdsCache.set(key, { at: Date.now(), ids, failed });
  return ids;
}

/**
 * The language to read products in, only for a connection that declares one
 * (config.storeLanguage, a WPML / Polylang store): the conversation's
 * (args.lang, which the bot sets), else that one. Any other store: null, its
 * requests exactly as before. "he" or "en" only.
 */
export function productLanguage(args: any, config: any): "he" | "en" | null {
  const ok = (v: unknown) => { const x = String(v ?? "").trim().toLowerCase(); return x === "he" || x === "en" ? x : null; };
  const store = ok(config?.storeLanguage);
  if (!store) return null;
  return ok(args?.lang) ?? store;
}

/**
 * Brand and kind words that a Hebrew ask spells in Hebrew and a store writes in
 * Latin ("ורטואו" vs "vertuo plus", Smoovee 2026-11-08), stems on both sides.
 */
const DESCRIPTION_SYNONYMS: Record<string, string[]> = {
  "תמי": ["tami"], tami: ["תמי"], "רטואו": ["vertuo"], vertuo: ["רטואו"],
  "נספרסו": ["nespresso"], nespresso: ["נספרסו"], "נינג": ["ninja"], ninja: ["נינג"],
  "לוואצ": ["lavazza"], lavazza: ["לוואצ"], "קנווד": ["kenwood"], kenwood: ["קנווד"],
  "דלונגי": ["delonghi", "longhi"], delonghi: ["דלונגי"], "משטח": ["surface"], surface: ["משטח"],
  "מכונ": ["machine"], machine: ["מכונ"], "קפה": ["coffee"], coffee: ["קפה"],
};
const DESCRIPTION_STOP = new Set(["the", "and", "for", "with", "a", "an", "in", "of", "to", "model", "fits", "suitable", "דגמ", "דגם", "מתאימ", "מתאים", "תואמ", "תואם"]);

function decodeEntities(t: string): string {
  return t.replace(/&#(\d+);/g, (_, n) => { const c = Number(n); return c === 8217 || c === 8216 || c === 8221 || c === 8220 || c === 8243 ? "" : String.fromCharCode(c); })
    .replace(/&amp;/g, "&").replace(/&quot;/g, "").replace(/&nbsp;/g, " ").replace(/&[a-z]+;/g, " ");
}

/**
 * A text's words for a description match, each with the forms it can stand
 * for: Hebrew stems, also without a one-letter prefix ("לתמי" is "תמי",
 * "למכונת" is "מכונ"); Latin stems; digits kept as words ("4" in "תמי 4").
 */
export function descriptionTokens(text: unknown): string[][] {
  const t = decodeEntities(String(text ?? "").replace(/<[^>]*>/g, " ")).toLowerCase().replace(/['"׳״]/g, "");
  const out: string[][] = [];
  for (const w of t.split(/[^a-z0-9א-ת]+/).filter(Boolean)) {
    if (DESCRIPTION_STOP.has(w)) continue;
    let forms: string[];
    if (/^[0-9]+$/.test(w)) forms = [w];
    else if (/[א-ת]/.test(w)) {
      if (w.length < 2 || HEBREW_STOP.has(hebrewStem(w))) continue;
      forms = [hebrewStem(w)];
      if (w.length > 3 && /^[לבמשכ]/.test(w)) forms.push(hebrewStem(w.slice(1)));
    } else {
      if (w.length < 2) continue;
      forms = [w.length >= 3 ? categoryStem(w) : w];
    }
    forms = forms.filter((f) => !DESCRIPTION_STOP.has(f));
    if (!forms.length) continue;
    out.push(Array.from(new Set([...forms, ...forms.flatMap((f) => DESCRIPTION_SYNONYMS[f] ?? [])])));
  }
  return out;
}

const catalogCache = new Map<string, { at: number; value: any[] | null }>();
/**
 * The store's catalogue as this process holds it (the warm pass and searches keep it), never a store read: id, name,
 * page and slug of each published product, in the language asked, else the store's default list. Null when it is
 * not held (a cold process, a store over the local limit). For the reply's product cards (reply-engine v3 cards.ts).
 */
export function heldCatalogue(storeUrl: string, lang: string | null): Array<{ id: string; name: string; permalink: string | null; slug: string | null }> | null {
  const base = `${String(storeUrl ?? "").replace(/\/+$/, "")}/wp-json/wc/v3`;
  for (const l of lang ? [lang, ""] : [""]) {
    const hit = catalogCache.get(`catalog|${base}|${l}`);
    if (hit && Array.isArray(hit.value) && Date.now() - hit.at < CATALOG_STALE_MS) {
      return hit.value
        .filter((p: any) => p && p.id != null && typeof p.name === "string")
        .map((p: any) => ({ id: String(p.id), name: String(p.name), permalink: typeof p.permalink === "string" ? p.permalink : null, slug: typeof p.slug === "string" ? p.slug : null }));
    }
  }
  return null;
}

/**
 * A product search on a small store answered from its cached catalogue (2026-11-17,
 * prod replay latency: one list_products call made up to 12 live ?search= requests to
 * slow shared hosting, 10-14s, while the whole catalogue was already cached and fresh).
 * Inside one list_products call, a GET /products?... is answered LOCALLY when that
 * language's catalogue is fresh and has at most MAX_LOCAL_CATALOGUE products, applying
 * the same filters the store's REST API applies (search words in the title, excerpt or
 * content; include, exclude, stock, price, status, paging). A category read stays live.
 * Every search layer above keeps its own logic and normalisation; only the
 * network is gone. Otherwise the store is asked, at most LIVE_SEARCH_CAP times per call,
 * in the layers' own order (the base search first). get_product stays live, so a price or
 * stock the bot quotes for one item is current. WOO_LOCAL_SEARCH=off restores the old path.
 */
export const MAX_LOCAL_CATALOGUE = 500;
export const LIVE_SEARCH_CAP = 4;
export interface SearchScope { local: number; live: number; capped: number; kinds: Record<string, number>; timeouts: number; slotWaitMs?: number; storeMs?: number[] }

/**
 * Live search timing per tenant per hour (2026-11-17: timeouts still drove most of Tehila's and NE'A's
 * misses in the replay; is live slow too after warm-up, and what still goes to the network?). One
 * "[woo-perf]" line per tenant and hour: calls, ms p50/p95, timeouts, local/live/capped requests, and
 * the live requests by kind (search, category, list, include). Numbers only.
 * Store or us (2026-11-24, Smoovee: list_products past the engine's 3 s window in both engines): wait_p95 is the
 * call's time waiting for a store slot (our queue), store_p95 one live request's own time at the store.
 */
interface PerfBucket { hour: string; ms: number[]; timeouts: number; local: number; live: number; capped: number; kinds: Record<string, number>; waits?: number[]; store?: number[] }
const perf = new Map<string, PerfBucket>();
const hourOf = (t: number) => new Date(t).toISOString().slice(0, 13);
const pct = (a: number[], q: number) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((q / 100) * s.length))]; };
export function wooPerfLine(tenant: string, b: PerfBucket): string {
  const kinds = Object.entries(b.kinds).map(([k, n]) => `${k}=${n}`).join(",") || "-";
  return `[woo-perf] tenant=${tenant} hour=${b.hour} calls=${b.ms.length} p50=${pct(b.ms, 50)} p95=${pct(b.ms, 95)} timeouts=${b.timeouts} local=${b.local} live=${b.live} capped=${b.capped} live_by_kind=${kinds} wait_p95=${pct(b.waits ?? [], 95)} store_p95=${pct(b.store ?? [], 95)}`;
}
/** One slow list_products call: how long, how many reads, the store's own time and our queue's, no customer words. */
export function wooCallLine(ms: number, scope: SearchScope, args: Record<string, any>, tenantId: string | null): string {
  const store = scope.storeMs ?? [];
  const sum = store.reduce((a, b) => a + b, 0);
  const shape = [args?.per_page != null ? `per_page=${Number(args.per_page)}` : null, args?.query ? "query" : null, args?.category ? "category" : null, args?.in_stock ? "in_stock" : null].filter(Boolean).join(" ");
  return `[woo-request] slow call list_products ${ms}ms ${shape} live=${scope.live} local=${scope.local} capped=${scope.capped} timeouts=${scope.timeouts} store=${sum}ms store_max=${store.length ? Math.max(...store) : 0}ms wait=${scope.slotWaitMs ?? 0}ms tenant=${tenantId ?? "-"}`;
}
export function recordWooPerf(tenant: string, ms: number, scope: SearchScope, now = Date.now()): void {
  const hour = hourOf(now);
  let b = perf.get(tenant);
  if (b && b.hour !== hour) { console.log(wooPerfLine(tenant, b)); b = undefined; }
  if (!b) { b = { hour, ms: [], timeouts: 0, local: 0, live: 0, capped: 0, kinds: {} }; perf.set(tenant, b); }
  b.ms.push(ms); b.timeouts += scope.timeouts; b.local += scope.local; b.live += scope.live; b.capped += scope.capped;
  for (const [k, n] of Object.entries(scope.kinds)) b.kinds[k] = (b.kinds[k] ?? 0) + n;
  (b.waits ??= []).push(scope.slotWaitMs ?? 0);
  (b.store ??= []).push(...(scope.storeMs ?? []));
}
/** Every tenant's bucket for a past hour, logged and dropped (called hourly; tests call it directly). */
export function flushWooPerf(now = Date.now()): string[] {
  const out: string[] = [];
  for (const [t, b] of perf) if (b.hour !== hourOf(now)) { const l = wooPerfLine(t, b); console.log(l); out.push(l); perf.delete(t); }
  return out;
}
const perfTimer = setInterval(() => flushWooPerf(), 10 * 60_000);
perfTimer.unref?.();
const searchScope = new AsyncLocalStorage<SearchScope>();
/** One list_products call's scope: its local answers, live requests, slot wait and store times. */
export function runInSearchScope<T>(scope: SearchScope, fn: () => Promise<T>): Promise<T> {
  return searchScope.run(scope, fn);
}
/** Local answers, live requests and capped ones, for the timing script. */
export const searchRequestCounts = { local: 0, live: 0, capped: 0 };

const strip = (h: unknown) => String(h ?? "").replace(/<[^>]*>/g, " ").toLowerCase();
/** Tests only: a store's catalogue as if read at `at`. */
export function primeCatalogCache(base: string, lang: string, list: any[] | null, at = Date.now()): void {
  catalogCache.set(`catalog|${base}|${lang}`, { at, value: list });
}
/**
 * A category's members as the store's OWN ?category= answer lists them (prod 2026-11-17:
 * Smoovee answers ?category= in about 5s, and its products' own category lists carry
 * other ids under WPML, so membership can only come from that answer). Ids only, per
 * category and language; fresh an hour, served stale up to a day while it refreshes
 * (membership changes rarely; price and stock come from the 10-minute catalogue it is
 * joined to). Filled by the warmer, and after any live category read.
 */
// Six hours (was one, 2026-11-27): membership changes rarely, and each re-read is a heavy tax query on the store.
const CATEGORY_IDS_FRESH_MS = 6 * 60 * 60_000;
const categoryIdsCache = new Map<string, { at: number; value: string[] | null }>();
const catIdsKey = (base: string, lang: string, cat: string) => `catids|${base}|${lang}|${cat}`;
/**
 * The member lists outlive a restart (2026-11-27, prod after 30e59072: ~100 slow warm reads an hour, since every
 * deploy emptied the in-memory cache and the first passes re-read every category of six stores). Kept in Redis as
 * { at, value } for as long as they may be served (CATEGORY_STALE_MS); read only when this process has no copy, bounded.
 */
const catIdsRedisKey = (key: string) => `woo:${key}`;
export async function hydrateCategoryIds(base: string, lang: string, cat: string, redis: any = getRedis()): Promise<boolean> {
  const key = catIdsKey(base, lang, cat);
  if (categoryIdsCache.has(key)) return true;
  try {
    const raw = await Promise.race([redis.get(catIdsRedisKey(key)), new Promise<null>((r) => setTimeout(() => r(null), 300))]);
    const v = raw ? JSON.parse(String(raw)) : null;
    if (v && typeof v.at === "number" && (v.value === null || Array.isArray(v.value))) { categoryIdsCache.set(key, { at: v.at, value: v.value }); return true; }
  } catch { /* none kept: read from the store as before */ }
  return false;
}
function keepCategoryIds(key: string, value: string[] | null, redis: any = getRedis()): void {
  void Promise.resolve().then(() => redis.set(catIdsRedisKey(key), JSON.stringify({ at: Date.now(), value }), "PX", CATEGORY_STALE_MS)).catch(() => undefined);
}
async function categoryMemberIds(auth: string, base: string, cat: string, lang: string | null): Promise<string[] | null> {
  await hydrateCategoryIds(base, lang ?? "", cat);
  return swrCached(categoryIdsCache, catIdsKey(base, lang ?? "", cat), CATEGORY_IDS_FRESH_MS, CATEGORY_STALE_MS, () => searchScope.exit(async () => {
    const ids: string[] = [];
    for (let page = 1; page <= 5; page++) {
      const p = new URLSearchParams({ category: cat, status: "publish", per_page: "100", page: String(page), _fields: "id" });
      if (lang) p.set("lang", lang);
      const l: any = await wooRequest(auth, "GET", `${base}/products?${p}`);
      if (!Array.isArray(l)) return null;
      for (const x of l) if (/^\d{1,12}$/.test(String(x?.id ?? ""))) ids.push(String(x.id));
      if (l.length < 100) { keepCategoryIds(catIdsKey(base, lang ?? "", cat), ids); return ids; }
    }
    keepCategoryIds(catIdsKey(base, lang ?? "", cat), null);
    return null; // more than 500: the store's own query stays the answer (kept, so it is not re-read every pass)
  }));
}
// A category read in the warm pass slower than this (3 s) rests the store (was 5 s, 2026-11-27).
export const WARM_SLOW_READ_MS = 3_000;
/** At most this many category reads per store per pass: a cold or expired set is spread over passes, never a burst. */
export const WARM_CATS_PER_PASS = 8;
export const WARM_REST_MS = 30 * 60_000;
const restingUntil = new Map<string, number>();
const originOf = (base: string) => { try { return new URL(base).origin; } catch { return base; } };
/** The store answered a background read slowly: no background category reads for WARM_REST_MS. */
export function restStore(base: string, now = Date.now()): void { restingUntil.set(originOf(base), now + WARM_REST_MS); console.warn(`[woo-warm] ${originOf(base)} answers slowly: category warming rests ${WARM_REST_MS / 60_000} min`); }
export function storeResting(base: string, now = Date.now()): boolean { return (restingUntil.get(originOf(base)) ?? 0) > now; }
/** Whether a category's member list is missing or past its six hours (the warm pass reads only those). */
export function categoryIdsStale(base: string, lang: string, cat: string, now = Date.now()): boolean {
  const hit = categoryIdsCache.get(catIdsKey(base, lang, cat));
  return !hit || now - hit.at >= CATEGORY_IDS_FRESH_MS;
}
/** Tests only. */
export function __resetWarmRest(): void { restingUntil.clear(); }
/** Tests only: this process forgets its category lists, as a restart does. */
export function __forgetCategoryIdsInMemory(): void { categoryIdsCache.clear(); }

/** Tests only: a category's members as if read at `at`. */
export function primeCategoryIds(base: string, lang: string, cat: string, ids: string[] | null, at = Date.now()): void {
  categoryIdsCache.set(catIdsKey(base, lang, cat), { at, value: ids });
}

/** A GET /products?... answered from the fresh cached catalogue, or null when it cannot be. */
export function localProductList(url: string, now = Date.now()): any[] | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (!/\/products$/.test(u.pathname)) return null;
  const q = u.searchParams;
  // Only the parameters this emulates; anything else goes to the store.
  // "category" only through the store's own membership list (categoryMemberIds): a WPML
  // store's products list other category ids than its ?category= query returns (Smoovee).
  const known = new Set(["per_page", "page", "search", "status", "lang", "min_price", "max_price", "stock_status", "include", "exclude", "_fields", "category"]);
  if ([...q.keys()].some((k) => !known.has(k))) return null;
  const base = `${u.origin}${u.pathname.replace(/\/products$/, "")}`;
  const lang = q.get("lang") ?? "";
  const hit = catalogCache.get(`catalog|${base}|${lang}`);
  if (!hit || !Array.isArray(hit.value) || now - hit.at >= CATALOG_FRESH_MS || hit.value.length > MAX_LOCAL_CATALOGUE) return null;
  let list = hit.value.filter((p: any) => (p?.status ?? "publish") === (q.get("status") ?? "publish") || !q.get("status"));
  const search = String(q.get("search") ?? "").trim().toLowerCase();
  if (search) {
    // WordPress: every word, each in the title, the excerpt or the content.
    const terms = search.split(/\s+/).filter(Boolean);
    list = list.filter((p: any) => {
      const hay = `${String(p?.name ?? "").toLowerCase()} ${strip(p?.short_description)} ${strip(p?.description)}`;
      return terms.every((t) => hay.includes(t));
    });
  }
  const ids = (v: string | null) => new Set(String(v ?? "").split(",").map((x) => x.trim()).filter(Boolean));
  if (q.get("category")) {
    const cat = String(q.get("category"));
    if (!/^\d{1,12}$/.test(cat)) return null;
    const members = categoryIdsCache.get(catIdsKey(base, lang, cat));
    if (!members || !Array.isArray(members.value) || now - members.at >= CATEGORY_STALE_MS) return null;
    const inCat = new Set(members.value);
    list = list.filter((p: any) => inCat.has(String(p?.id)));
  }
  if (q.get("include")) { const inc = ids(q.get("include")); list = list.filter((p: any) => inc.has(String(p?.id))); }
  if (q.get("exclude")) { const exc = ids(q.get("exclude")); list = list.filter((p: any) => !exc.has(String(p?.id))); }
  if (q.get("stock_status")) list = list.filter((p: any) => String(p?.stock_status ?? "") === q.get("stock_status"));
  const minP = Number(q.get("min_price") ?? NaN), maxP = Number(q.get("max_price") ?? NaN);
  if (Number.isFinite(minP)) list = list.filter((p: any) => Number(p?.price) >= minP);
  if (Number.isFinite(maxP)) list = list.filter((p: any) => Number(p?.price) <= maxP);
  const per = Math.max(1, Math.min(100, Number(q.get("per_page") ?? 10) || 10));
  const page = Math.max(1, Number(q.get("page") ?? 1) || 1);
  return list.slice((page - 1) * per, page * per);
}

/**
 * Stores whose products are sold by size (most of them name a footprint:
 * Smoovee's "משטח הזזה 34*38 ס\"מ"). For such a store a device the search
 * does not know is a question of its base size, not "not found".
 */
const sizedStores = new Map<string, boolean>();
const storeKey = (u: string) => { try { return new URL(u).origin.toLowerCase(); } catch { return u.toLowerCase(); } };
function rememberSizedStore(base: string, list: any[]): void {
  const products = list.filter((p: any) => (p?.status ?? "publish") === "publish");
  if (!products.length) return;
  sizedStores.set(storeKey(base), products.filter((p: any) => footprintOf(p)).length > products.length / 2);
}
export function storeSellsBySize(storeUrl: string): boolean {
  return sizedStores.get(storeKey(storeUrl)) === true;
}

/**
 * A store over the local limit (five full pages) keeps that verdict for CATALOG_OVER_LIMIT_MS (2026-11-19).
 * Nothing of such a catalogue is kept, and every warm pass read its five pages per language again for no cached
 * answer (one store on prod: about 1,800 full pages a day). Inside the window neither a warm pass nor a search
 * reads the catalogue; a search is answered by the store's own query, as before. After the window the next
 * caller starts the read again in the background and never waits for it: a store that shrank under the limit is
 * held from then on, and one still over it gets a new window. Late by the window at most, and only in speed: the
 * store's own query answered meanwhile.
 */
export const CATALOG_OVER_LIMIT_MS = 6 * 60 * 60_000;
const overLimit = new Map<string, number>();
/**
 * The store's whole published catalogue, at most two pages of 100, ten
 * minutes per store and language; null when it is bigger (a full second page).
 * A Hebrew ask reads lang=he: on a WPML / Polylang store that is the Hebrew
 * catalogue (its own ids, which the cards then use); a store without them
 * ignores the parameter and answers its one catalogue.
 */
async function wholeCatalog(auth: string, base: string, lang: string | null, freshMs = CATALOG_FRESH_MS): Promise<any[] | null> {
  const key = `catalog|${base}|${lang ?? ""}`;
  // Known to be over the limit: inside the window nothing reads it, and after it the pages are read again off
  // the caller's wait.
  const over = overLimit.get(key);
  if (over !== undefined) {
    if (Date.now() - over >= CATALOG_OVER_LIMIT_MS) void inBackgroundLane(() => loadCatalog(auth, base, lang, key, freshMs)).catch(() => {});
    return null;
  }
  return loadCatalog(auth, base, lang, key, freshMs);
}
function loadCatalog(auth: string, base: string, lang: string | null, key: string, freshMs: number): Promise<any[] | null> {
  return swrCached(catalogCache, key, freshMs, CATALOG_STALE_MS, async () => {
    // The loader always reads the store itself, never the local answers below (a
    // background refresh started inside a search must reach the store).
    const page = (n: number) => searchScope.exit(async () => {
      const p = new URLSearchParams({ per_page: "100", page: String(n), status: "publish" });
      if (lang) p.set("lang", lang);
      const l: any = await wooRequest(auth, "GET", `${base}/products?${p}`);
      return Array.isArray(l) ? l : [];
    });
    // Two pages at once (a small store answers page 2 empty); up to MAX_LOCAL_CATALOGUE.
    const [first, second] = await Promise.all([page(1), page(2).catch(() => [] as any[])]);
    let list: any[] | null = first.length < 100 ? first : second.length < 100 ? [...first, ...second] : null;
    if (!list) {
      const more = await Promise.all([3, 4, 5].map((n) => page(n).catch(() => [] as any[])));
      const pages = [first, second, ...more];
      const end = pages.findIndex((l) => l.length < 100);
      list = end < 0 ? null : pages.slice(0, end + 1).flat();
    }
    if (list) { overLimit.delete(key); rememberSizedStore(base, list); } else overLimit.set(key, Date.now());
    return list;
  }, undefined, CATALOG_FRESH_MS);
}

/**
 * Fill the store caches a search needs (categories and the whole catalogue, in
 * every language a turn may read), off any customer's turn: at boot and on a
 * timer (woo-cache-warmer.service). Read-only GETs; never throws.
 *
 * nextPassMs: how long until the next warm pass. A catalogue that would go stale before then (its age is above
 * the fresh window less that interval) is reloaded now, in the background, by the same loader and through the
 * same store request slots as any stale refresh. Without it a pass that found the catalogue fresh at 8 minutes
 * left it, and searches read the store live from minute 10 until the pass at 16.
 */
/**
 * The store's catalogue in one language, read now if this process does not hold it (the same loader and cache as the
 * warm pass: one or two pages of 100 on a small store). For a product card whose product the turn's search did not
 * return (reply-engine v3 cards.ts). Null when it cannot be read or the store is over the local limit.
 */
export async function loadWooCatalogue(credentials: Record<string, any>, config: Record<string, any>, lang: string | null): Promise<Array<{ id: string; name: string; permalink: string | null; slug: string | null }> | null> {
  const consumerKey = credentials?.consumerKey || credentials?.consumer_key;
  const consumerSecret = credentials?.consumerSecret || credentials?.consumer_secret;
  const storeUrl = String(config?.storeUrl || credentials?.storeUrl || credentials?.store_url || "").replace(/\/$/, "");
  if (!consumerKey || !consumerSecret || !storeUrl) return null;
  const base = `${storeUrl}/wp-json/wc/v3`;
  const auth = `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64")}`;
  const l = productLanguage({}, config) ? lang : null;
  const list = await wholeCatalog(auth, base, l).catch(() => null);
  if (!Array.isArray(list)) return null;
  return list
    .filter((p: any) => p && p.id != null && typeof p.name === "string")
    .map((p: any) => ({ id: String(p.id), name: String(p.name), permalink: typeof p.permalink === "string" ? p.permalink : null, slug: typeof p.slug === "string" ? p.slug : null }));
}

/** A connection's store base, auth and catalogue language, or null (the read-only helpers below). */
function storeOf(credentials: Record<string, any>, config: Record<string, any>, lang: string | null): { auth: string; base: string; storeUrl: string; lang: string | null } | null {
  const consumerKey = credentials?.consumerKey || credentials?.consumer_key;
  const consumerSecret = credentials?.consumerSecret || credentials?.consumer_secret;
  const storeUrl = String(config?.storeUrl || credentials?.storeUrl || credentials?.store_url || "").replace(/\/$/, "");
  if (!consumerKey || !consumerSecret || !storeUrl) return null;
  return { auth: `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64")}`, base: `${storeUrl}/wp-json/wc/v3`, storeUrl, lang: productLanguage({}, config) ? lang : null };
}
/** The ids read live within `ms`, or null when the store is late (the caller then says what the index holds). */
async function liveByIds(st: { auth: string; base: string; storeUrl: string; lang: string | null }, ids: string[], ms: number): Promise<Map<string, any> | null> {
  if (!ids.length) return new Map();
  const LATE = Symbol("late");
  const got = await Promise.race([wooProductsByIds(st.auth, st.base, st.storeUrl, ids, st.lang).catch(() => null), new Promise<typeof LATE>((r) => setTimeout(() => r(LATE), ms).unref?.())]);
  if (got === LATE || !Array.isArray(got)) return null;
  return new Map(got.map((p: any) => [String(p?.id), p]));
}
const stockWord = (s: unknown) => (s === "instock" || s === "onbackorder" ? "in stock" : "out of stock");
const priceText = (v: unknown) => (v != null && String(v) !== "" && Number(v) > 0 ? ` - ${String(v)}` : "");

/**
 * "Which X are in stock" (2026-12-02, Amazonas): every product of the category the ask names, from the store's index,
 * grouped by its sub-category, as one context block; price and stock read live by id within `liveMs` (Omer: a stock
 * statement comes only from the catalogue), else the index's last sync, said so. Null when there is no index or the
 * ask names no category. Read-only.
 */
export async function wooCategoryOverview(tenantId: string, credentials: Record<string, any>, config: Record<string, any>, query: string, lang: string | null, liveMs: number): Promise<{ title: string; text: string; ids: string[]; live: boolean } | null> {
  const st = storeOf(credentials, config, lang);
  if (!st) return null;
  const storeKey = wooIndexStoreKey(st.storeUrl, st.lang);
  const ov = await categoryOverview({ tenantId, storeKey, query, perGroup: 12 }).catch(() => null);
  if (!ov || !ov.groups.length) return null;
  const ids = [...new Set(ov.groups.flatMap((g) => g.items.map((i) => i.productId)))].slice(0, 100);
  const live = await liveByIds(st, ids, liveMs);
  const lines = ov.groups.map((g) => {
    const items = g.items
      .map((i) => { const p = live?.get(i.productId); return { title: String(p?.name ?? i.title), price: p ? p.price : i.price, stock: p ? p.stock_status : i.stock }; })
      .filter((i) => stockWord(i.stock) === "in stock");
    return `- ${g.path.join(" > ")} (${items.length} in stock of ${g.total}): ${items.length ? items.map((i) => `${i.title}${priceText(i.price)}`).join("; ") : "none in stock"}`;
  });
  const title = `In stock now, the store's category "${ov.anchors.join(" / ")}" by its sub-categories (${live ? "read from the store now" : "the catalogue as last synced"})`;
  return { title, text: lines.join("\n"), ids, live: !!live };
}

/**
 * What is in stock on the same shelf as products the turn found out of stock (2026-12-02, Amazonas: the snake bedding
 * was sold out and three reptile substrates in stock beside it were never offered). Read live within `liveMs`; null
 * when nothing is found or the store is late.
 */
export async function wooInStockSiblings(tenantId: string, credentials: Record<string, any>, config: Record<string, any>, productIds: string[], lang: string | null, liveMs: number): Promise<{ title: string; text: string; ids: string[] } | null> {
  const st = storeOf(credentials, config, lang);
  if (!st || !productIds.length) return null;
  const storeKey = wooIndexStoreKey(st.storeUrl, st.lang);
  const found = (await Promise.all(productIds.slice(0, 2).map((id) => inStockSiblings({ tenantId, storeKey, productId: id, limit: 6 }).catch(() => [])))).flat();
  const seen = new Set<string>(productIds.map(String));
  const sib = found.filter((x) => !seen.has(x.productId) && seen.add(x.productId));
  if (!sib.length) return null;
  const live = await liveByIds(st, sib.map((x) => x.productId), liveMs);
  if (!live) return null;
  const rows = sib.map((x) => ({ x, p: live.get(x.productId) })).filter((r) => r.p && stockWord(r.p.stock_status) === "in stock");
  if (!rows.length) return null;
  return {
    title: `In stock now on the same shelf ("${rows[0].x.category}") as the out-of-stock product`,
    text: rows.map((r) => `- ${String(r.p.name)}${priceText(r.p.price)} (in stock)`).join("\n"),
    ids: rows.map((r) => r.x.productId),
  };
}

/**
 * The store's own category names in one language, from the same cache the category search reads (fresh 6h, stale up
 * to 24h): what a customer's word is matched against when no fixed product word is in the message (reply-engine v3,
 * 2026-11-25, Tehila: "מה לגבי סוליקה בנדנה גינס?" had no product cue; "בנדנה" is her category). Null when unreadable.
 */
export async function wooCategoryNames(credentials: Record<string, any>, config: Record<string, any>, lang: string | null): Promise<string[] | null> {
  const consumerKey = credentials?.consumerKey || credentials?.consumer_key;
  const consumerSecret = credentials?.consumerSecret || credentials?.consumer_secret;
  const storeUrl = String(config?.storeUrl || credentials?.storeUrl || credentials?.store_url || "").replace(/\/$/, "");
  if (!consumerKey || !consumerSecret || !storeUrl) return null;
  const base = `${storeUrl}/wp-json/wc/v3`;
  const auth = `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64")}`;
  const hit = await storeCategories(auth, base, productLanguage({}, config) ? lang : null).catch(() => null);
  if (!hit) return null;
  return hit.list
    .filter((c: any) => Number(c?.count) > 0)
    .map((c: any) => String(c?.name ?? "").replace(/&amp;/g, "&").trim())
    .filter((n: string) => n && !/^uncategori[sz]ed$/i.test(n));
}

const colourTermsCache = new Map<string, { at: number; value: Record<string, string> }>();
const COLOUR_TERMS_TTL_MS = 6 * 60 * 60_000;
/**
 * A global colour attribute's terms whose description is a hex ("#1B2541"), term name -> hex (card task c,
 * 2026-12-09). Swatch plugins keep their colour in term meta the REST API does not show; a description is the one
 * place a store can put it that we can read. {} when none, or unreadable. Cached 6h per store and attribute.
 */
export async function wooColourTermHexes(credentials: Record<string, any>, config: Record<string, any>, attributeId: number): Promise<Record<string, string>> {
  const consumerKey = credentials?.consumerKey || credentials?.consumer_key;
  const consumerSecret = credentials?.consumerSecret || credentials?.consumer_secret;
  const storeUrl = String(config?.storeUrl || credentials?.storeUrl || credentials?.store_url || "").replace(/\/$/, "");
  if (!consumerKey || !consumerSecret || !storeUrl || !Number.isInteger(attributeId) || attributeId <= 0) return {};
  const key = `${storeUrl}#${attributeId}`;
  const hit = colourTermsCache.get(key);
  if (hit && Date.now() - hit.at < COLOUR_TERMS_TTL_MS) return hit.value;
  const auth = `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64")}`;
  const value: Record<string, string> = {};
  try {
    const list: any = await wooRequest(auth, "GET", `${storeUrl}/wp-json/wc/v3/products/attributes/${attributeId}/terms?per_page=100&_fields=name,description`);
    for (const t of Array.isArray(list) ? list : []) {
      const text = String(t?.description ?? "").replace(/<[^>]*>/g, " ").trim();
      const m = text.match(/^#?([0-9a-f]{6}|[0-9a-f]{3})$/i);
      const name = String(t?.name ?? "").replace(/&amp;/g, "&").trim();
      if (m && name) value[name] = `#${m[1]}`;
    }
  } catch { /* {} below, cached like a store with none */ }
  colourTermsCache.set(key, { at: Date.now(), value });
  return value;
}

/** One shipping method of a zone, as the store's settings hold it (the numbers exactly as set, in the store's currency). */
export interface WooShippingMethod { title: string; type: string; cost: string | null; minAmount: string | null; requires: string | null }
export interface WooShippingZone { name: string; regions: string[]; methods: WooShippingMethod[] }

const shippingCache = new Map<string, { at: number; value: WooShippingZone[] | null }>();
/** Shipping settings change rarely: fresh 1h, served stale up to 6h. */
const SHIPPING_FRESH_MS = 60 * 60_000;
const SHIPPING_STALE_MS = 6 * 60 * 60_000;
const settingValue = (m: any, k: string): string | null => {
  const v = m?.settings?.[k]?.value;
  return v === undefined || v === null || String(v).trim() === "" ? null : String(v).trim();
};

/**
 * The store's shipping rates (2026-11-29, prod NE'A: "how much is shipping on an order under ₪399" was handed over; the
 * knowledge said only "free above ₪399", the price below it lives in the store's shipping settings). Its zones, their
 * regions and their ENABLED methods, each with its cost, its minimum order and what it requires, as the store holds
 * them. A read of the store's settings only, never an order. Null when the store cannot be read (keys without
 * settings access, a timeout): the caller says what is known instead.
 */
export async function wooShippingRates(credentials: Record<string, any>, config: Record<string, any>): Promise<WooShippingZone[] | null> {
  const consumerKey = credentials?.consumerKey || credentials?.consumer_key;
  const consumerSecret = credentials?.consumerSecret || credentials?.consumer_secret;
  const storeUrl = String(config?.storeUrl || credentials?.storeUrl || credentials?.store_url || "").replace(/\/$/, "");
  if (!consumerKey || !consumerSecret || !storeUrl) return null;
  const base = `${storeUrl}/wp-json/wc/v3`;
  const auth = `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64")}`;
  return swrCached(shippingCache, `shipping|${base}`, SHIPPING_FRESH_MS, SHIPPING_STALE_MS, async () => {
    const zones: any = await wooRequest(auth, "GET", `${base}/shipping/zones`).catch(() => null);
    if (!Array.isArray(zones)) return null;
    const out = await Promise.all(zones.slice(0, 12).map(async (z: any): Promise<WooShippingZone | null> => {
      const id = Number(z?.id);
      if (!Number.isFinite(id)) return null;
      const [methods, locations]: any[] = await Promise.all([
        wooRequest(auth, "GET", `${base}/shipping/zones/${id}/methods`).catch(() => null),
        id === 0 ? Promise.resolve([]) : wooRequest(auth, "GET", `${base}/shipping/zones/${id}/locations`).catch(() => []),
      ]);
      const enabled = (Array.isArray(methods) ? methods : []).filter((m: any) => m?.enabled !== false);
      if (!enabled.length) return null;
      return {
        name: String(z?.name ?? "").trim() || (id === 0 ? "Everywhere else" : `Zone ${id}`),
        regions: (Array.isArray(locations) ? locations : []).map((l: any) => String(l?.code ?? "")).filter(Boolean).slice(0, 12),
        methods: enabled.slice(0, 8).map((m: any) => ({
          title: String(m?.title ?? m?.method_title ?? m?.method_id ?? "").replace(/&amp;/g, "&").trim(),
          type: String(m?.method_id ?? ""),
          cost: settingValue(m, "cost"),
          minAmount: settingValue(m, "min_amount"),
          requires: settingValue(m, "requires"),
        })),
      };
    }));
    const list = out.filter((z): z is WooShippingZone => !!z);
    return list.length ? list : null;
  }, (v) => Array.isArray(v));
}

/** The rates as a source the reply cites: one line per method, its numbers exactly as the store holds them. */
export function shippingRatesText(zones: WooShippingZone[]): string {
  return zones.map((z) => {
    const head = `Zone: ${z.name}${z.regions.length ? ` (${z.regions.join(", ")})` : ""}`;
    const lines = z.methods.map((m) => {
      const parts = [
        m.type === "free_shipping" ? "free" : m.cost !== null ? `cost ${m.cost}` : m.type === "local_pickup" ? "pickup" : "cost not set",
        m.minAmount !== null ? `for orders from ${m.minAmount}` : null,
        m.requires && m.requires !== "min_amount" ? `requires ${m.requires}` : null,
      ].filter(Boolean);
      return `- ${m.title || m.type}: ${parts.join(", ")}`;
    });
    return [head, ...lines].join("\n");
  }).join("\n\n");
}

/**
 * Does the text name something by one of these store names (categories, titles)? By the category search's own stems,
 * Hebrew or Latin, three letters or more, without synonyms: a word of the customer's that is a word of the store's.
 */
export function namesStoreWord(text: unknown, names: string[]): boolean {
  const own = (t: string) => {
    const x = t.toLowerCase().replace(/&quot;/g, '"').replace(/&#\d+;/g, " ");
    return withFold([...(x.match(/[a-z]{3,}/g) ?? []).map(categoryStem), ...hebrewStems(x)].filter((w) => w.length >= 3));
  };
  const wanted = new Set(own(String(text ?? "")));
  if (!wanted.size) return false;
  return names.some((n) => own(String(n ?? "")).some((w) => wanted.has(w)));
}

// ── Product index (product-index.service, PRODUCT_INDEX_SEARCH) ─────────────

/** The index's key for a store: its URL, and its catalogue language on a WPML / Polylang store (other ids). */
export function wooIndexStoreKey(storeUrl: string, lang: string | null): string {
  const url = String(storeUrl ?? "").replace(/\/$/, "");
  return lang ? `${url}|${lang}` : url;
}

/** Most pages a catalogue read for the index takes (100 products each). A longer catalogue is read in part and never deletes. */
export const INDEX_MAX_PAGES = Number(process.env.PRODUCT_INDEX_MAX_PAGES || 50);

/** The store's whole published, visible catalogue, page by page, for the index. Off any customer's turn. */
async function readAllWooProducts(auth: string, base: string, lang: string | null, storeUrl: string): Promise<{ products: any[]; complete: boolean }> {
  const out: any[] = [];
  for (let n = 1; n <= INDEX_MAX_PAGES; n++) {
    const p = new URLSearchParams({ per_page: "100", page: String(n), status: "publish" });
    if (lang) p.set("lang", lang);
    const l: any = await searchScope.exit(() => wooRequestLive(auth, "GET", `${base}/products?${p}`));
    const list = Array.isArray(l) ? l : [];
    out.push(...list.filter((x: any) => x?.catalog_visibility !== "hidden" && (x?.status ?? "publish") === "publish" && wooProductAllowed(storeUrl, x)));
    if (list.length < 100) return { products: out, complete: true };
  }
  return { products: out, complete: false };
}

/**
 * A connected store's catalogue for the index sync (product-index-sync.service): its key and its products.
 * Null without credentials or a store URL.
 */
export async function readWooCatalogueForIndex(credentials: Record<string, any>, config: Record<string, any>): Promise<{ storeKey: string; products: any[]; complete: boolean; currency?: string | null } | null> {
  const consumerKey = credentials?.consumerKey || credentials?.consumer_key;
  const consumerSecret = credentials?.consumerSecret || credentials?.consumer_secret;
  const storeUrl = String(config?.storeUrl || credentials?.storeUrl || credentials?.store_url || "").replace(/\/$/, "");
  if (!consumerKey || !consumerSecret || !storeUrl) return null;
  // Every read of the sync in the background lane (2026-12-08, prod on 0c85a804: only the variations were; the
  // catalogue pages, the category list and the currency ran as a customer's reads, at a customer's priority, while
  // aleadesign's 1401 products took 47 minutes and its customers' reads queued beside them).
  return inBackgroundLane(() => readWooCatalogueInBackground(storeUrl, consumerKey, consumerSecret, config));
}

async function readWooCatalogueInBackground(storeUrl: string, consumerKey: string, consumerSecret: string, config: Record<string, any>): Promise<{ storeKey: string; products: any[]; complete: boolean; currency?: string | null }> {
  const base = `${storeUrl}/wp-json/wc/v3`;
  const auth = `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64")}`;
  const lang = productLanguage({}, config);
  const allowedCats = categoryAllowList(config);
  setStoreAllowedProducts(storeUrl, allowedCats ? await allowedProductIds(auth, base, allowedCats) : null);
  const got = await readAllWooProducts(auth, base, lang, storeUrl);
  // The copy (2026-12-07): each variable product's variations (its prices, sales and stock live there), and the
  // store's currency. Only where the copy columns exist; in the background lane, a few at a time.
  let currency: string | null = null;
  if (await copyColumnsReady()) {
    await withWooVariations(auth, base, lang, got.products);
    currency = await wooCurrency(auth, base);
  }
  return { storeKey: wooIndexStoreKey(storeUrl, lang), ...got, currency };
}

const VARIATION_READS_AT_ONCE = 3;
/** Each variable product's variations into `_variations` (one request per product, 100 a page). A failed read leaves it without. */
export async function withWooVariations(auth: string, base: string, lang: string | null, products: any[]): Promise<void> {
  const todo = products.filter((p) => p?.type === "variable" && Array.isArray(p?.variations) && p.variations.length);
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const p = todo[next++];
      const q = new URLSearchParams({ per_page: "100" });
      if (lang) q.set("lang", lang);
      try {
        const v: any = await searchScope.exit(() => inBackgroundLane(() => wooRequestLive(auth, "GET", `${base}/products/${encodeURIComponent(String(p.id))}/variations?${q}`)));
        if (Array.isArray(v)) p._variations = v;
      } catch (err: any) {
        console.warn(`[woo-index] variations of product ${p.id} not read: ${String(err?.message ?? err).slice(0, 120)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(VARIATION_READS_AT_ONCE, todo.length) }, worker));
}

/**
 * The store's own address and currency (Woo settings, general group), for the website scan's store-details document
 * (2026-12-15). Read with the connection's keys; shipping zones are NOT read here (the live shipping tool answers
 * those). Null when the store or the key cannot answer.
 */
export async function wooStoreDetails(credentials: Record<string, any>, config: Record<string, any>): Promise<{
  address: string | null; address2: string | null; city: string | null; postcode: string | null; country: string | null; currency: string | null;
} | null> {
  const st = storeOf(credentials, config, null);
  if (!st) return null;
  let rows: any;
  try {
    rows = await searchScope.exit(() => wooRequestLive(st.auth, "GET", `${st.base}/settings/general`));
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  const v = (id: string) => {
    const x = rows.find((r: any) => r?.id === id)?.value;
    const t = typeof x === "string" ? x.trim() : "";
    return t ? t.slice(0, 200) : null;
  };
  const currency = (v("woocommerce_currency") ?? "").toUpperCase();
  return {
    address: v("woocommerce_store_address"),
    address2: v("woocommerce_store_address_2"),
    city: v("woocommerce_store_city"),
    postcode: v("woocommerce_store_postcode"),
    // "IL" or "IL:TA" (country:state); the country part.
    country: (v("woocommerce_default_country") ?? "").split(":")[0] || null,
    currency: /^[A-Z]{3}$/.test(currency) ? currency : null,
  };
}

/** The store's currency (Woo settings, general group). Null when the key may not read settings. */
export async function wooCurrency(auth: string, base: string): Promise<string | null> {
  try {
    const r: any = await searchScope.exit(() => wooRequestLive(auth, "GET", `${base}/settings/general/woocommerce_currency`));
    const v = String(r?.value ?? "").trim().toUpperCase();
    return /^[A-Z]{3}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

/** These products read from the store now (ids from the index), in the given order, visible and allowed only. One request. */
async function wooProductsByIds(auth: string, base: string, storeUrl: string, ids: string[], lang: string | null): Promise<any[]> {
  const clean = [...new Set(ids.map(String).filter((x) => /^\d{1,12}$/.test(x)))].slice(0, 50);
  if (!clean.length) return [];
  const p = new URLSearchParams({ include: clean.join(","), per_page: String(clean.length), status: "publish" });
  if (lang) p.set("lang", lang);
  // Outside the search's live-read cap: the shown products' live price and stock are not optional (the search
  // itself may have spent the cap). Answered from the fresh held catalogue when it holds them; one read otherwise.
  const url = `${base}/products?${p}`;
  const local = localProductList(url);
  if (local) rememberListed(url, local);
  const l: any = local ?? await searchScope.exit(() => wooRequest(auth, "GET", url));
  const byId = new Map((Array.isArray(l) ? l : []).filter((x: any) => x?.catalog_visibility !== "hidden" && wooProductAllowed(storeUrl, x)).map((x: any) => [String(x?.id), x]));
  return clean.map((id) => byId.get(id)).filter(Boolean);
}

const wooInStock = (p: any) => p?.stock_status === "instock" || p?.stock_status === "onbackorder";

/**
 * The index path's shown-products read, inside the turn's budget (2026-12-01, prod replay, Tehila: each of these reads
 * went to her slow store, 3-5 s, v3's product prefetch was late on every turn and the replies named no product). From
 * the fresh held catalogue at once when it holds them (wooProductsByIds); a store read only until `deadline`
 * (PRODUCT_INDEX_LIVE_BUDGET_MS from the search's start, 1800 by default). Late: the products from the index's own
 * facts, title, categories and text, and never a price or a stock (marked from_index: what was not read now is not
 * said), while the store read finishes in the background.
 */
async function productsWithin(deadline: number, o: { auth: string; base: string; storeUrl: string; lang: string | null; tenantId: string; storeKey: string; copy?: boolean }, ids: string[]): Promise<any[]> {
  if (!ids.length) return [];
  // From the copy (PRODUCT_COPY_ANSWERS, 2026-12-07, Omer): price, stock and promotions as the copy holds them, no
  // store read; only products the copy cannot answer for (no row, or not confirmed within PRODUCT_COPY_FRESH_MS) are
  // read live, and that read refreshes their rows in the background.
  if (o.copy) {
    const { products, stale } = await copiedProducts({ tenantId: o.tenantId, storeKey: o.storeKey, ids, platform: "woo" });
    if (!stale.length) return ids.map(String).map((id) => products.get(id)).filter(Boolean);
    const live = await liveWithin(deadline, o, stale);
    void refreshCopyFromLive(o, live.filter((p: any) => !p?.from_index));
    const byId = new Map(live.map((p: any) => [String(p?.id), p]));
    console.log(`[woo-search] copy answered ${products.size}, live ${stale.length}`);
    return ids.map(String).map((id) => products.get(id) ?? byId.get(id)).filter(Boolean);
  }
  return liveWithin(deadline, o, ids);
}

/** Live products just read: their rows in the copy brought up to date (variations included), off the turn. */
async function refreshCopyFromLive(o: { auth: string; base: string; lang: string | null; tenantId: string; storeKey: string }, products: any[]): Promise<void> {
  if (!products.length) return;
  try {
    await withWooVariations(o.auth, o.base, o.lang, products);
    for (const product of products) await upsertIndexedProduct({ tenantId: o.tenantId, storeKey: o.storeKey, product });
  } catch (err: any) {
    console.warn(`[woo-search] copy refresh failed: ${String(err?.message ?? err).slice(0, 120)}`);
  }
}

async function liveWithin(deadline: number, o: { auth: string; base: string; storeUrl: string; lang: string | null; tenantId: string; storeKey: string }, ids: string[]): Promise<any[]> {
  const read = wooProductsByIds(o.auth, o.base, o.storeUrl, ids, o.lang).catch(() => [] as any[]);
  const left = Math.max(0, deadline - Date.now());
  const LATE = Symbol("late");
  const got = await Promise.race([read, new Promise<typeof LATE>((r) => setTimeout(() => r(LATE), left).unref?.())]);
  if (got !== LATE) return got;
  const facts = await indexedFacts(o.tenantId, o.storeKey, ids);
  console.log(`[woo-search] index live read late (over ${left} ms): ${facts.length} product(s) from the index, no price or stock`);
  return facts.map((f) => ({ id: /^\d+$/.test(f.productId) ? Number(f.productId) : f.productId, name: f.title, categories: f.categories.map((name) => ({ name })), short_description: f.docText.slice(0, 600), from_index: true }));
}
// 6 s (2026-12-02, Omer: the bot waits for the catalogue; at 1.8 s Amazonas' slow store answered late and the products
// went out with no price or stock).
const indexLiveBudgetMs = (): number => { const n = Number(process.env.PRODUCT_INDEX_LIVE_BUDGET_MS); return Number.isFinite(n) && n >= 0 ? n : 6000; };

/**
 * list_products with the store's index (PRODUCT_INDEX_SEARCH on): keyword and meaning every time, fused; a category
 * ask from the index, read live and kept in stock. Null = the store has no index yet (its first build is started in
 * the background) or the ask is not one for it: the caller keeps the old path.
 */
async function wooIndexedSearch(o: { args: any; credentials: any; config: any; ctx: any; toolName: string; auth: string; base: string; storeUrl: string; lang: string | null }): Promise<any[] | null> {
  const { args, ctx, auth, base, storeUrl, lang } = o;
  const tenantId = String(ctx.tenantId);
  const storeKey = wooIndexStoreKey(storeUrl, lang);
  const deadline = Date.now() + indexLiveBudgetMs();
  const copy = copyAnswersFor(ctx);
  const within = (ids: string[]) => productsWithin(deadline, { auth, base, storeUrl, lang, tenantId, storeKey, copy }, ids);
  const q = String(args.customer_query || args.query || "").trim();
  const kind = typeof args.kind === "string" && args.kind.trim() ? args.kind.trim() : null;
  if (!q && !kind) return null;
  if (!(await indexedCount(tenantId, storeKey))) {
    kickIndexBuild(tenantId, storeKey, () => inBackgroundLane(() => readAllWooProducts(auth, base, lang, storeUrl)));
    return null;
  }
  // The query's embedding starts now, alongside the store's own search (2026-12-07, prod: index read, embedding,
  // store search and the live read ran one after another).
  prepareIndexSearch(tenantId, storeKey, q || String(kind));
  const per = Math.min(100, Number(args.per_page ?? 10));
  const minP = Number(args.price_min), maxP = Number(args.price_max);
  const inPrice = (p: any) => (!(minP > 0) || Number(p?.price) >= minP) && (!(maxP > 0) || Number(p?.price) <= maxP);
  // A category ask: the index's products of that category and of that meaning, read live, those in stock.
  const categoryQuery = kind ?? (await isCategoryAsk(tenantId, storeKey, q) ? q : null);
  if (categoryQuery) {
    const cands = await categoryCandidates({ tenantId, storeKey, query: categoryQuery, limit: Math.min(50, Math.max(per * 2, 20)) });
    if (cands.length) {
      const live = (await within(cands.map((c) => c.productId))).filter(inPrice);
      const stocked = live.filter(wooInStock);
      const out = (stocked.length ? stocked : live).slice(0, per);
      console.log(`[woo-search] index category query=${JSON.stringify(categoryQuery.slice(0, 60))} candidates=${cands.length} live=${live.length} in_stock=${stocked.length} results=${out.length}`);
      if (out.length) return out;
    }
    if (kind) return null;
  }
  // From the copy (PRODUCT_COPY_ANSWERS): the index's own keyword and meaning ranking, no store search. Who it is for,
  // or a base size, are facts the index does not hold: those keep the store's search. Nothing found: the store's search.
  if (copy && q && !args.audience && !args.fits_cm) {
    const ranked = await hybridProductSearch({ tenantId, storeKey, query: q, keywordIds: [], limit: per });
    if (ranked?.length) {
      const have = new Map((await within(ranked.map((r) => r.productId))).map((p: any) => [String(p?.id), p]));
      let hits = ranked.filter((r) => have.has(r.productId) && inPrice(have.get(r.productId)));
      if (args.in_stock === true) hits = hits.filter((r) => wooInStock(have.get(r.productId)));
      const out = hits.map((r) => (r.via === "meaning" ? { ...have.get(r.productId), matched_in: "related" } : have.get(r.productId)));
      console.log(`[woo-search] index copy query=${JSON.stringify(q.slice(0, 60))} ranked=${ranked.length} results=${out.length} exact=${ranked.filter((r) => r.exact).length}`);
      if (out.length) return out;
    }
    // A turn's prefetch, on a copy that holds the whole store and is fresh (2026-12-09): not in the copy is not in the
    // store, so the live search chain is not run inside the turn's wait. The model's own search still reads the store.
    if (ctx?.purpose === "prefetch" && (await copyCompleteAndFresh(tenantId, storeKey).catch(() => false))) {
      console.log(`[woo-search] index copy miss, complete copy: no live search in the prefetch query=${JSON.stringify(q.slice(0, 60))}`);
      return [];
    }
  }
  const plain: any = await WooCommerceAdapter.execute({ toolName: o.toolName, args: { ...args, _semantic: true }, credentials: o.credentials, config: o.config, ctx } as any);
  if (!Array.isArray(plain)) return plain;
  // Who it is for, or a base size: the plain search already narrowed by facts the index does not hold.
  if (plain.length && (args.audience || args.fits_cm)) return plain;
  const keywordTitles: Record<string, string> = {};
  for (const p of plain) keywordTitles[String(p?.id)] = String(p?.name ?? "");
  // The store's words for her words, only when its own search found 0 or 1 product BY NAME (PRODUCT_QUERY_REWRITE,
  // default off). A hit in a product's copy only does not count (2026-12-01, dev: "כיסוי לכתפיים" found three dresses
  // whose text says "כתפיות", and the tulle top and the cape were never offered).
  const byName = plain.filter((p: any) => !COPY_ONLY_MATCH.has(String(p?.matched_in ?? "")));
  const rewritten = productRewriteOn() && q && byName.length <= 1 ? withRewrite(await rewriteProducts({ tenantId, storeKey, q, args, inPrice, within }), byName, per) : null;
  const ranked = await hybridProductSearch({ tenantId, storeKey, query: q || String(kind), keywordIds: plain.map((p: any) => String(p?.id)), keywordTitles, limit: per });
  if (!ranked?.length) return rewritten ? rewritten(plain) : plain;
  const have = new Map(plain.map((p: any) => [String(p?.id), p]));
  const missing = ranked.map((r) => r.productId).filter((id) => !have.has(id));
  if (missing.length) for (const p of await within(missing)) have.set(String(p.id), p);
  // The store's own results stay as it gave them; an added one passes the ask's price and stock, and one found by
  // meaning alone is marked related (offered as a close option, never as the item asked for).
  const plainIds = new Set(plain.map((p: any) => String(p?.id)));
  let added = ranked.filter((r) => !plainIds.has(r.productId) && have.has(r.productId) && inPrice(have.get(r.productId)));
  if (args.in_stock === true) added = added.filter((r) => wooInStock(have.get(r.productId)));
  const keep = new Set([...plainIds, ...added.map((r) => r.productId)]);
  const out = ranked
    .filter((r) => keep.has(r.productId) && have.has(r.productId))
    .map((r) => (r.via === "meaning" && !plainIds.has(r.productId) ? { ...have.get(r.productId), matched_in: "related" } : have.get(r.productId)));
  console.log(`[woo-search] index hybrid query=${JSON.stringify(q.slice(0, 60))} keyword=${plain.length} fused=${ranked.length} added=${missing.length} results=${out.length} exact=${ranked.filter((r) => r.exact).length}`);
  const result = out.length ? out : plain;
  return rewritten ? rewritten(result) : result;
}

/** The products the rewritten terms find, read live, passing the ask's price and stock; each carries its term. */
async function rewriteProducts(o: { tenantId: string; storeKey: string; q: string; args: any; inPrice: (p: any) => boolean; within: (ids: string[]) => Promise<any[]> }): Promise<any[]> {
  const { terms, hits } = await rewrittenMatches({ tenantId: o.tenantId, storeKey: o.storeKey, query: o.q });
  if (!hits.length) { if (terms.length) console.log(`[woo-search] index rewrite query=${JSON.stringify(o.q.slice(0, 60))} terms=${JSON.stringify(terms)} results=0`); return []; }
  const live = await o.within(hits.map((h) => h.productId));
  const byId = new Map(live.map((p: any) => [String(p?.id), p]));
  const out = hits
    .map((h) => ({ p: byId.get(h.productId), term: h.term }))
    .filter((x) => x.p && o.inPrice(x.p) && (o.args.in_stock !== true || wooInStock(x.p)))
    .map((x) => ({ ...x.p, matched_in: "rewrite", matched_term: x.term }));
  console.log(`[woo-search] index rewrite query=${JSON.stringify(o.q.slice(0, 60))} terms=${JSON.stringify(terms)} results=${out.length}`);
  return out;
}

/** The store search's marks for a hit in a product's copy or by meaning, not by its name. */
const COPY_ONLY_MATCH = new Set(["description", "related", "dimensions"]);

/** A result with the rewrite's products right after the store's own hits BY NAME, before copy and meaning hits. */
function withRewrite(found: any[], byName: any[], per: number): ((result: any[]) => any[]) | null {
  if (!found.length) return null;
  return (result: any[]) => {
    const plainIds = new Set(byName.map((p: any) => String(p?.id)));
    const foundIds = new Set(found.map((p: any) => String(p?.id)));
    const head = result.filter((p: any) => plainIds.has(String(p?.id)));
    const extra = found.filter((p: any) => !plainIds.has(String(p?.id)));
    const rest = result.filter((p: any) => !plainIds.has(String(p?.id)) && !foundIds.has(String(p?.id)));
    return [...head, ...extra, ...rest].slice(0, per);
  };
}

export async function warmWooCatalog(credentials: Record<string, any>, config: Record<string, any>, nextPassMs = 0): Promise<{ ms: number; ok: boolean }> {
  const t0 = Date.now();
  try {
    const consumerKey = credentials.consumerKey || credentials.consumer_key;
    const consumerSecret = credentials.consumerSecret || credentials.consumer_secret;
    const storeUrl = String(config?.storeUrl || credentials.storeUrl || credentials.store_url || "").replace(/\/$/, "");
    if (!consumerKey || !consumerSecret || !storeUrl) return { ms: 0, ok: false };
    const base = `${storeUrl}/wp-json/wc/v3`;
    const auth = `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64")}`;
    // The languages a turn reads in: none on a single-language store; he and en on a WPML one.
    const langs: Array<string | null> = productLanguage({}, config) ? [null, "he", "en"] : [null, "he"];
    const allowed = categoryAllowList(config);
    await Promise.all([
      ...langs.flatMap((l) => [storeCategories(auth, base, l), wholeCatalog(auth, base, l, Math.max(0, CATALOG_FRESH_MS - nextPassMs)).catch(() => null)]),
      ...(allowed ? [allowedProductIds(auth, base, allowed).catch(() => null)] : []),
    ]);
    // Each category's members as the store lists them, ONE AT A TIME (only those past their six hours are read
    // again). A read slower than WARM_SLOW_READ_MS stops this pass's category reads and rests the store for
    // WARM_REST_MS (2026-11-27: 633 slow category reads in 2 h, p95 117 s, hammering merchants' stores).
    if (!storeResting(base)) {
      let reads = 0;
      for (const l of langs) {
        const cats = (await storeCategories(auth, base, l).catch(() => null))?.list ?? [];
        for (const c of cats.filter((c: any) => /^\d{1,12}$/.test(String(c?.id ?? "")) && Number(c?.count ?? 1) > 0).slice(0, 60)) {
          await hydrateCategoryIds(base, l ?? "", String(c.id));
          if (!categoryIdsStale(base, l ?? "", String(c.id))) continue;
          if (reads++ >= WARM_CATS_PER_PASS) break;
          const r0 = Date.now();
          await categoryMemberIds(auth, base, String(c.id), l).catch(() => null);
          if (Date.now() - r0 > WARM_SLOW_READ_MS) { restStore(base); break; }
        }
        if (storeResting(base) || reads > WARM_CATS_PER_PASS) break;
      }
    }
    return { ms: Date.now() - t0, ok: true };
  } catch {
    return { ms: Date.now() - t0, ok: false };
  }
}

/**
 * Smoovee (2026-11-08, cmw7p00cq): "דגם לתמי 4" found nothing, because what a
 * product fits is only in its short description ("מתאים ל: תמי 4 באבלס"), and
 * the store's own search reads neither. When every other route found nothing:
 * the query's words against each product's name, short description and
 * description. The most words matched wins; a word most of the catalogue holds
 * ("משטח" on a store of surfaces) never counts alone, nor does a number; name
 * or short description over description; in stock first. Only the top score:
 * a product that fits "תמי 3" is not offered for "תמי 4".
 */
async function descriptionSearch(
  auth: string, base: string, params: URLSearchParams, query: string, per: number, visible: (l: any) => any,
): Promise<any[]> {
  const words = descriptionTokens(query);
  if (!words.length) return [];
  // The store's language when the connection names one (lang in params), else the ask's.
  const lang = params.get("lang") || (/[א-ת]/.test(query) ? "he" : null);
  const all = await wholeCatalog(auth, base, lang).catch(() => null);
  if (!all) return [];
  const minP = Number(params.get("min_price") ?? NaN), maxP = Number(params.get("max_price") ?? NaN);
  const pool: any[] = (visible(all) as any[]).filter((p: any) =>
    (p?.status ?? "publish") === "publish"
    && (params.get("stock_status") !== "instock" || p?.stock_status !== "outofstock")
    && (!Number.isFinite(minP) || Number(p?.price) >= minP)
    && (!Number.isFinite(maxP) || Number(p?.price) <= maxP));
  if (!pool.length) return [];
  const flat = (t: unknown) => new Set(descriptionTokens(t).flat());
  // The usage notes are not what a product fits (Smoovee: "במידה וסמובי זה
  // נרכש עבור מיקסר מכל דגם, יש לרכוש מעצור" made ten surfaces "fit" a mixer).
  const docs = pool.map((p) => ({ p, strong: flat(`${p?.name ?? ""} ${withoutUsageNotes(p?.short_description)}`), weak: flat(withoutUsageNotes(p?.description)) }));
  const has = (d: { strong: Set<string>; weak: Set<string> }, w: string[]) => w.some((f) => d.strong.has(f)) ? 2 : w.some((f) => d.weak.has(f)) ? 1 : 0;
  // A word most of the catalogue holds names nothing in particular.
  const generic = words.map((w) => /^[0-9]+$/.test(w[0]) || docs.filter((d) => has(d, w)).length > docs.length / 2);
  if (generic.every(Boolean)) return [];
  const scored = docs.map((d) => {
    const m = words.map((w) => has(d, w));
    return { p: d.p, n: m.filter(Boolean).length, strong: m.filter((x) => x === 2).length, specific: m.some((x, i) => x && !generic[i]) };
  }).filter((x) => x.specific);
  if (!scored.length) return [];
  const top = Math.max(...scored.map((x) => x.n));
  // Marked: a match in the copy, not the title ("plate" is the spec label
  // "Plate: Perspex"), which the bot's turn may retry in the customer's words.
  const out = scored.filter((x) => x.n === top).sort((a, b) => b.strong - a.strong).map((x) => ({ ...x.p, matched_in: "description" }));
  return inStockFirst(out).slice(0, per);
}

/**
 * A product's footprint in cm, from its title ("35*28 ס\"מ", "35x28cm",
 * "14×40.5") or its copy ("אורך: 28 ס\"מ ... רוחב: 35 ס\"מ", "Length: 28 cm
 * Width: 35 cm"). Null when it names none (a round one, "בקוטר 21", is not a
 * rectangle and is left out).
 */
export function footprintOf(p: any): [number, number] | null {
  const num = (v: string) => Number(v.replace(",", "."));
  const name = decodeEntities(String(p?.name ?? ""));
  const m = /(\d+(?:[.,]\d+)?)\s*[x×*]\s*(\d+(?:[.,]\d+)?)/i.exec(name);
  if (m) return [num(m[1]), num(m[2])];
  const t = decodeEntities(String(p?.short_description ?? "").replace(/<[^>]*>/g, " "));
  const len = /(?:אורך|length)\s*:?\s*(\d+(?:[.,]\d+)?)/i.exec(t), wid = /(?:רוחב|width)\s*:?\s*(\d+(?:[.,]\d+)?)/i.exec(t);
  return len && wid ? [num(len[1]), num(wid[1])] : null;
}

/**
 * What fits under a base of a x b cm (Smoovee prod 2026-11-08: a KitchenAid
 * mixer, base 40 x 20, was offered Alice 31 x 41 while Christina 23 x 40 fits
 * and is smaller): the products at least that size both ways, turned either
 * way, smallest first. Null when no product names a footprint (not such a
 * store: the search goes on as usual).
 */
export function fitsBase(list: any[], a: number, b: number): any[] | null {
  const sized = list.map((p) => ({ p, f: footprintOf(p) })).filter((x) => x.f);
  if (!sized.length) return null;
  const fits = sized.filter(({ f }) => (f![0] >= a && f![1] >= b) || (f![0] >= b && f![1] >= a));
  return fits.sort((x, y) => x.f![0] * x.f![1] - y.f![0] * y.f![1]).map((x) => x.p);
}

/** A product may be this much smaller than the base, per side: it stands on feet (the owner's picks, 11-15). */
export const FIT_TOLERANCE_CM = 2;

/**
 * The closest fit for each base size the customer gave (Smoovee owner,
 * 2026-11-15: a 21 x 24 base takes Monica 20 x 25, a 22 x 35 base takes
 * Christina 23 x 40, a 49 x 32 microwave has none: "our largest is Asaf 33 x 46").
 * A product fits when it is no more than FIT_TOLERANCE_CM smaller than the base
 * on each side, turned either way; the closest is the one whose area is
 * nearest the base's, in stock first. One size: the closest and one other
 * size as a second choice. Several sizes: the closest for each, marked with
 * the size it is for. A size nothing fits: the store's largest, marked
 * too_small, so the bot can say so honestly. Null when no product names a
 * footprint (not such a store).
 */
export function closestFits(list: any[], sizes: Array<[number, number]>): any[] | null {
  const sized = list.map((p) => ({ p, f: footprintOf(p) })).filter((x) => x.f) as Array<{ p: any; f: [number, number] }>;
  if (!sized.length) return null;
  const T = FIT_TOLERANCE_CM;
  const out: any[] = [];
  const seen = new Set<string>();
  const add = (x: { p: any; f: [number, number] }, size: [number, number], extra: Record<string, unknown> = {}) => {
    const id = String(x.p?.id);
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ ...x.p, matched_in: "dimensions", footprint_cm: x.f, fit_for: size, ...extra });
  };
  const outOfStock = (p: any) => p?.stock_status === "outofstock";
  for (const size of sizes) {
    const [a, b] = size, area = a * b;
    const fits = sized
      .filter(({ f }) => (f[0] >= a - T && f[1] >= b - T) || (f[0] >= b - T && f[1] >= a - T))
      .sort((x, y) => Number(outOfStock(x.p)) - Number(outOfStock(y.p)) || Math.abs(x.f[0] * x.f[1] - area) - Math.abs(y.f[0] * y.f[1] - area));
    if (!fits.length) {
      const largest = [...sized].sort((x, y) => Number(outOfStock(x.p)) - Number(outOfStock(y.p)) || y.f[0] * y.f[1] - x.f[0] * x.f[1])[0];
      add(largest, size, { too_small: true });
      continue;
    }
    add(fits[0], size);
    if (sizes.length === 1) {
      // A second choice of another size (not the same footprint in another finish).
      const area0 = fits[0].f[0] * fits[0].f[1];
      const next = fits.slice(1).find((x) => x.f[0] * x.f[1] !== area0);
      if (next) add(next, size, { second_choice: true });
    }
  }
  return out;
}

/**
 * The products whose NAME holds one of these words, read from the store's
 * cached catalogue rather than its search (Smoovee prod 2026-11-13: the
 * store's own lang=he search answers nothing for "אלכסה" although product
 * 1433 is "סמובי אלכסה", so "אליס ואלכסה" found only Alice). A name is a
 * product's own word for itself, so this holds for any store; a catalogue too
 * big to cache (over two pages) gives nothing here and the search is as before.
 */
async function catalogNamed(
  auth: string, base: string, params: URLSearchParams, words: string[], visible: (l: any) => any,
): Promise<any[]> {
  if (!words.length) return [];
  const all = await wholeCatalog(auth, base, params.get("lang") || "he").catch(() => null);
  if (!all) return [];
  const minP = Number(params.get("min_price") ?? NaN), maxP = Number(params.get("max_price") ?? NaN);
  const pool = (visible(all) as any[]).filter((p: any) =>
    (p?.status ?? "publish") === "publish"
    && (params.get("stock_status") !== "instock" || p?.stock_status !== "outofstock")
    && (!Number.isFinite(minP) || Number(p?.price) >= minP)
    && (!Number.isFinite(maxP) || Number(p?.price) <= maxP));
  // A word most of the catalogue's names hold names nothing in particular
  // ("משטח" is in 27 of Smoovee's 30 names), the same rule as descriptionSearch.
  const specific = words.filter((w) => {
    const n = pool.filter((p) => nameHolds(p, w)).length;
    return n > 0 && n <= pool.length / 2;
  });
  return specific.length ? pool.filter((p) => specific.some((w) => nameHolds(p, w))) : [];
}

/**
 * A Hebrew product ask, deterministic (see list_products). Logs which route
 * found it: [woo-search] hit=category:<id> | title | variant:<word> | none.
 */
/**
 * The customer's Hebrew words the model's query dropped (rating d7782dd2, Tehila: "בובון לקשירה נמוכה" searched
 * as "מטפחת לקשירה נמוכה", and her bobbons were never searched). Their own route then runs too.
 */
export function droppedCustomerWords(own: string, modelQuery: string): string[] {
  const theirs = new Set(searchWords(modelQuery).map((w) => hebrewStem(w)));
  return searchWords(own).filter((w) => /[א-ת]/.test(w) && w.length >= 3 && !HEBREW_STOP.has(hebrewStem(w)) && !theirs.has(hebrewStem(w)));
}

async function hebrewProductSearch(
  auth: string, base: string, params: URLSearchParams, query: string, per: number, visible: (l: any) => any,
): Promise<any[]> {
  const get = async (p: URLSearchParams) => { const l = visible(await wooRequest(auth, "GET", `${base}/products?${p}`)); return Array.isArray(l) ? l : []; };
  const words = searchWords(query).filter((w) => !HEBREW_STOP.has(hebrewStem(w)));
  const log = (hit: string, n: number) => console.log(`[woo-search] query=${JSON.stringify(query.slice(0, 60))} hit=${hit} results=${n}`);
  // "מה יש כרגע במלאי" names no product (Tehila, cmw11vyau / cmw1s1vit): the
  // title search for "במלאי" found one sold-out scarf by its description. A
  // general stock ask is a browse of what is in stock, newest first, one from
  // each kind in turn so it is not ten of the same.
  if (words.every((w) => STOCK_ASK.has(hebrewStem(w)) || STAND_WORDS.has(hebrewStem(w)))) {
    const browse = new URLSearchParams(params);
    browse.delete("search");
    browse.set("stock_status", "instock");
    browse.set("orderby", "date");
    // An allow-list of categories filters what comes back: read a whole page.
    browse.set("per_page", String(wooStoreHasAllowList(base) ? 100 : Math.max(per * 3, 30)));
    const all = await get(browse);
    const kindOf = (p: any) => String((p?.categories ?? []).map((c: any) => c?.name).find((n: any) => n && !/uncategori[sz]ed|new in|NEW|ש"ח|ש&quot;ח|\d/.test(String(n))) ?? "");
    const groups = new Map<string, any[]>();
    for (const p of all) { const k = kindOf(p); if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(p); }
    const out: any[] = [];
    for (let i = 0; out.length < all.length; i++) for (const g of groups.values()) if (g[i]) out.push(g[i]);
    log("browse:instock", out.length);
    return out.slice(0, per);
  }
  const cat = await categoryForQuery(auth, base, query, params.get("lang"));
  const catStems = new Set(cat ? queryStems(cat.name) : []);
  // Words the category does not account for: a name, a colour, a print.
  // A stock word ("אילו מטפחות יש במלאי") is a filter, never a word to search.
  const wantsStock = words.some((w) => STOCK_ASK.has(hebrewStem(w)));
  const rest = words.filter((w) => !STOCK_ASK.has(hebrewStem(w)) && !queryStems(w).some((s) => catStems.has(s)));
  const byCat = new URLSearchParams(params);
  byCat.delete("search");
  if (cat) { byCat.set("category", cat.id); byCat.set("per_page", String(Math.max(per, 30))); }
  if (wantsStock) byCat.set("stock_status", "instock");
  // The store's search also reads copy (Smoovee, lang=he: "דגם" is in a juicer's
  // "בראון דגם SJ3100BK"): a title hit is one whose name holds the word.
  const named_ = (w: string) => (p: any) => nameHolds(p, w);
  const restSearch = async (w: string) => { const p = new URLSearchParams(params); p.set("search", w); return (await get(p)).filter(named_(w)); };
  // The words' other forms, only after an empty first round, all at once (prod replay 11:
  // searching them with the first round made a small store slower for every request).
  const variants = words.filter((w) => /[א-ת]/.test(w)).flatMap(hebrewVariants).filter((v, i, a) => a.indexOf(v) === i).slice(0, 4);
  const [inCat, whole, local, ...perWord] = await Promise.all([
    cat ? get(byCat) : Promise.resolve([] as any[]),
    get(params).then((l) => l.filter((p: any) => words.some((w) => nameHolds(p, w)))),
    // The same words the store's search is asked for, by name, from the cached
    // catalogue: the store's index can miss a name it holds.
    // Every word of hers, the ones a category name accounts for too (rating ed780586: a category whose name
    // holds "בובון" took the word, and the bobbon titles were never looked up).
    catalogNamed(auth, base, params, words.length > 1 ? rest.slice(0, 2) : rest, visible),
    ...(words.length > 1 ? rest.slice(0, 2).map(restSearch) : []),
  ]);
  const named = [...perWord.flat(), ...local, ...(wantsStock && !rest.length ? [] : whole)].filter((p: any) => !wantsStock || p?.stock_status !== "outofstock");
  // The name that holds the most of the words first: "סמובי" is in every one of
  // Smoovee's names, so "סמובי אלכסה" listed the catalogue in its own order
  // and Alexa came tenth (11-14 19:18, Ariel shown). Stable for equal counts.
  const heldBy = (p: any) => words.filter((w) => nameHolds(p, w)).length;
  named.sort((a: any, b: any) => heldBy(b) - heldBy(a));
  // What the customer named is in a product's own "מתאים ל" list: those first,
  // unless an in-stock product's NAME holds the words (the customer named it).
  if (!named.some((p: any) => p?.stock_status !== "outofstock")) {
    const all = await wholeCatalog(auth, base, params.get("lang") || "he").catch(() => null);
    const fitted = all ? fitListMatches((visible(all) as any[]).filter((p: any) => (p?.status ?? "publish") === "publish" && (!wantsStock || p?.stock_status !== "outofstock")), query, per) : [];
    if (fitted.length) {
      const seen = new Set<string>();
      const out = [...fitted, ...named].filter((p: any) => !seen.has(String(p?.id)) && seen.add(String(p?.id)));
      log("fits_list", fitted.length);
      return out.slice(0, per);
    }
  }
  if (inCat.length) {
    const catIds = new Set(inCat.map((p: any) => String(p?.id)));
    // A product the words name AND in the category first ("מטפחת אנה"), then the category, then other title hits.
    const both = named.filter((p: any) => catIds.has(String(p?.id)));
    // A title that holds a word of the customer's own the category does not account for wins over the
    // category's other products (prod rating 2026-11-18, Tehila: "בובון לקשירה נמוכה" routed to scarves by
    // "קשירה", and "בובון שטוח" sat after ten scarves).
    const titled = named.filter((p: any) => !catIds.has(String(p?.id)) && rest.some((w) => nameHolds(p, w)));
    const seen = new Set<string>();
    const out = [...both, ...inStockFirst(titled), ...inStockFirst(inCat), ...named].filter((p: any) => !seen.has(String(p?.id)) && seen.add(String(p?.id)));
    log(`category:${cat!.id}`, out.length);
    return out.slice(0, per);
  }
  if (named.length) {
    const seen = new Set<string>();
    const out = named.filter((p: any) => !seen.has(String(p?.id)) && seen.add(String(p?.id)));
    log("title", out.length);
    return inStockFirst(out).slice(0, per);
  }
  // The other forms of each Hebrew word, in parallel; the first that finds anything.
  const found = await Promise.all(variants.map((v) => restSearch(v).catch(() => [] as any[])));
  const i = found.findIndex((l) => l.length);
  if (i >= 0) { log(`variant:${variants[i]}`, found[i].length); return inStockFirst(found[i]).slice(0, per); }
  // What a product fits is in its description (Smoovee: "מתאים ל: תמי 4").
  const described = await descriptionSearch(auth, base, params, query, per, visible);
  if (described.length) { log("description", described.length); return described; }
  log("none", 0);
  return [];
}

const VALIDATE_TIMEOUT_MS = 10_000;

/** The words worth searching alone, longest first ("black tank top" -> tank, black, top). */
export function searchWords(query: unknown): string[] {
  const STOP = new Set(["the", "and", "for", "with", "a", "an", "in", "of", "size", "color", "colour"]);
  const words = String(query ?? "").toLowerCase().split(/[^a-z0-9\u0590-\u05ff]+/).filter((w) => w.length >= 3 && !STOP.has(w));
  return Array.from(new Set(words)).sort((a, b) => b.length - a.length);
}

/** "hoodies" -> "hoodie", "dresses" -> "dress", "chinos" -> "chino"; anything else unchanged. */
export function singular(word: string): string {
  if (/(ss|sh|ch|x)es$/i.test(word)) return word.slice(0, -2);
  if (/[^s]s$/i.test(word) && word.length > 3) return word.slice(0, -1);
  return word;
}

/**
 * The colour and size words of a product query, apart from what to search for
 * (2026-10-26: "white" found nothing though the Oxford shirt comes in white).
 * Woo's search reads titles and copy, never a variation's attributes, and our
 * title filter then drops whatever the copy matched. So these words are not
 * searched: they are matched against each product's own options instead.
 */
const COLOUR_WORDS = new Set([
  "white", "black", "grey", "gray", "charcoal", "navy", "blue", "sky", "beige", "sand", "oat",
  "brown", "camel", "chocolate", "green", "olive", "sage", "red", "burgundy", "pink", "rose",
  "cream", "ecru", "ivory", "natural", "khaki", "yellow", "orange", "purple", "lilac", "denim",
]);
const SIZE_WORD = /^(xxs|xs|s|m|l|xl|xxl|xxxl|2xl|3xl)$/;

export function attributeWords(query: unknown): { rest: string; colours: string[]; sizes: string[] } {
  const tokens = String(query ?? "").toLowerCase().split(/[^a-z0-9\u0590-\u05ff-]+/).filter(Boolean);
  const colours: string[] = [];
  const sizes: string[] = [];
  const rest: string[] = [];
  for (const t of tokens) {
    // "off-white" is its own option; a bare "off" is not a word to search.
    if (t === "off-white" || t === "offwhite") colours.push("off-white");
    else if (COLOUR_WORDS.has(t)) colours.push(t);
    else if (SIZE_WORD.test(t)) sizes.push(t);
    else if (t !== "off" && t !== "size" && t !== "color" && t !== "colour" && t !== "in") rest.push(t);
  }
  return { rest: rest.join(" "), colours, sizes };
}

/**
 * Does a product come in these? A colour is in its options (any attribute) or
 * its title ("White Linen Shirt"); a size is an exact option. A product that
 * names no options at all cannot be ruled in by an option it does not list.
 */
export function offersAttributes(product: any, colours: string[], sizes: string[]): boolean {
  const options: string[] = (Array.isArray(product?.attributes) ? product.attributes : [])
    .flatMap((a: any) => (Array.isArray(a?.options) ? a.options : a?.option != null ? [a.option] : []))
    .map((o: any) => String(o).toLowerCase().trim());
  const title = String(product?.name ?? "").toLowerCase();
  // A hyphen joins a word: "white" is not "Off-White", which is its own colour.
  const word = (hay: string, w: string) => new RegExp(`(^|[^a-z-])${w.replace(/[^a-z-]/g, "")}($|[^a-z-])`).test(hay);
  const colourOk = colours.every((c) => options.some((o) => word(o, c)) || word(title, c));
  const sizeOk = sizes.every((z) => options.some((o) => o === z));
  return colourOk && sizeOk;
}

/** Products whose TITLE carries a query word, most words first; the rest are noise from a body match. */
export function rankByTitleWords(products: any[], words: string[]): any[] {
  // A substring: "Overshirt" is a shirt. Longer words weigh more, so "oversized
  // tee" ranks Oversized Cotton T-Shirt over Boxy Tee (eval e10 X7).
  // But a Sweatshirt is not a shirt (urban-e32 U5: "Shirts" came back as hoodies).
  const nameFor = (p: any, w: string) => {
    const name = String(p?.name ?? "").toLowerCase();
    return /^shirts?$/i.test(w) ? name.replace(/sweatshirts?/g, "") : name;
  };
  const hits = (p: any) => words.filter((w) => nameFor(p, w).includes(w.toLowerCase())).reduce((n, w) => n + w.length, 0);
  return products.map((p) => ({ p, n: hits(p) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n).map((x) => x.p);
}

/**
 * The store address, normalised: scheme + host (+ port) + a sub-directory
 * install path, no query, no fragment, no credentials. https only, except
 * http outside production (a local dev store). Returns null when unusable.
 */
export function normalizeStoreUrl(raw: unknown, env: NodeJS.ProcessEnv = process.env): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  const allowHttp = env.NODE_ENV !== "production";
  if (u.protocol !== "https:" && !(allowHttp && u.protocol === "http:")) return null;
  if (u.username || u.password) return null;
  const path = u.pathname.replace(/\/+$/, "");
  return `${u.protocol}//${u.host}${path}`;
}

/**
 * A firewall answered instead of WooCommerce (prod 2026-11-11 alphamom.co.il,
 * 2026-11-15 chanivainberger.co.il): Cloudflare's bot challenge returns 403
 * "Just a moment..." to any server, whatever the keys. Cloudflare marks it
 * with cf-mitigated: challenge; the page itself carries cf-chl / challenge-
 * platform. Its block page (1020, "Attention Required! | Cloudflare") and the
 * other common WordPress firewalls' block pages say the same thing: the keys
 * were never checked. Read from at most the first 64 KB of the body.
 */
export const STORE_FIREWALL_CHALLENGE = "store_firewall_challenge";
const FIREWALL_BODY = /Just a moment\.\.\.|cf-chl|challenge-platform|cf_chl_opt|Attention Required! \| Cloudflare|cf-error-details|Sucuri WebSite Firewall|imunify360|bot-protection/i;
export function isFirewallChallenge(status: number, headers: { get(name: string): string | null }, body: string): boolean {
  if (![403, 429, 503].includes(status)) return false;
  if (String(headers.get("cf-mitigated") ?? "").toLowerCase() === "challenge") return true;
  return FIREWALL_BODY.test(body.slice(0, 64 * 1024));
}

/** Which firewall answered, so the merchant is told the right fix: Cloudflare's rule, or their host or security plugin. */
export type StoreFirewall = "cloudflare" | "sucuri" | "imunify360" | "other";
export function firewallOf(headers: { get(name: string): string | null }, body: string): StoreFirewall {
  const b = body.slice(0, 64 * 1024);
  if (headers.get("cf-mitigated") || headers.get("cf-ray") || /cf-chl|challenge-platform|cf_chl_opt|Cloudflare/i.test(b)) return "cloudflare";
  if (/Sucuri WebSite Firewall/i.test(b) || headers.get("x-sucuri-id")) return "sucuri";
  if (/imunify360/i.test(b)) return "imunify360";
  return "other";
}

/**
 * Prove the keys work against THIS store before calling the connection
 * CONNECTED. system_status needs the manage_woocommerce capability the
 * read_write key of an administrator carries; orders is the fallback for a
 * shop manager. Either one answering 200 with JSON is proof.
 */
export async function validateWooKeys(
  storeUrl: string,
  consumerKey: string,
  consumerSecret: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const auth = `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64")}`;
  let lastReason = "no_response";
  for (const path of ["/wp-json/wc/v3/system_status", "/wp-json/wc/v3/orders?per_page=1"]) {
    const url = `${storeUrl}${path}`;
    try {
      await assertPublicUrl(url);
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), VALIDATE_TIMEOUT_MS);
      const res = await fetchImpl(url, { headers: { Authorization: auth, Accept: "application/json" }, signal: ctrl.signal });
      clearTimeout(t);
      if (res.ok) {
        await res.json();
        return { ok: true };
      }
      // Read defensively: a missing or failing body is just "no markers".
      const body = typeof (res as any).text === "function" ? await (res as any).text().catch(() => "") : "";
      // A firewall, not the store: the keys were never checked, and the other
      // path would meet the same wall. Its own reason, so the merchant is told
      // to allow us, not to make new keys.
      if (isFirewallChallenge(res.status, res.headers, body)) return { ok: false, reason: STORE_FIREWALL_CHALLENGE };
      lastReason = `http_${res.status}`;
    } catch (err: any) {
      lastReason = err?.name === "AbortError" ? "timeout" : String(err?.message || "fetch_failed").slice(0, 80);
    }
  }
  return { ok: false, reason: lastReason };
}


const WooCommerceAdapter: ProviderAdapter & { executeInner(opts: any): Promise<unknown> } = {
  slug: "woocommerce",
  tools: () => TOOLS,

  /**
   * Prove a key pair works against THIS store before anything calls the
   * connection CONNECTED - the generic connect route and /test both run it.
   * A pasted key that is wrong, read-only for orders, or for another store
   * used to be stored as CONNECTED and fail on the first customer question.
   */
  async validate({ ctx, credentials, config }) {
    const consumerKey = credentials.consumerKey || credentials.consumer_key;
    const consumerSecret = credentials.consumerSecret || credentials.consumer_secret;
    if (!consumerKey || !consumerSecret) return { ok: false, error: "Enter both the consumer key and the consumer secret." };
    const storeUrl = normalizeStoreUrl(config.storeUrl || credentials.storeUrl || credentials.store_url);
    if (!storeUrl) return { ok: false, error: "Enter the store's https:// address." };
    const v = await validateWooKeys(storeUrl, String(consumerKey), String(consumerSecret));
    if (!v.ok && v.reason === STORE_FIREWALL_CHALLENGE) {
      // The store being connected may be probed ("Test GOTCHA access") for an hour.
      if (ctx?.tenantId) {
        const { rememberPendingStore } = await import("../woo-store-probe.service");
        await rememberPendingStore(ctx.tenantId, storeUrl);
      }
      // The address to let through goes with it (config: lib/egress); the IP rule first.
      const { egressConfig, firewallFixMessage } = await import("../../lib/egress");
      const egress = egressConfig();
      return { ok: false, code: STORE_FIREWALL_CHALLENGE, egress, error: firewallFixMessage(egress) } as any;
    }
    return v.ok
      ? { ok: true }
      : { ok: false, error: v.reason === "http_401" || v.reason === "http_403"
          ? "The store rejected these keys. Check that they are Read/Write keys for this store."
          : `The store could not be reached to check the keys (${v.reason}).` };
  },

  async execute(opts: any) {
    if (!wooCaller.getStore()) return asWooCaller({ tenantId: opts?.ctx?.tenantId ?? null, caller: "turn" }, () => WooCommerceAdapter.executeInner(opts));
    return WooCommerceAdapter.executeInner(opts);
  },
  async executeInner({ toolName, args, credentials, config, ctx }: any) {
    const consumerKey = credentials.consumerKey || credentials.consumer_key;
    const consumerSecret = credentials.consumerSecret || credentials.consumer_secret;
    const storeUrl = String(config.storeUrl || credentials.storeUrl || credentials.store_url || "").replace(/\/$/, "");
    if (!consumerKey || !consumerSecret) throw new Error("no_woo_credentials");
    if (!storeUrl) throw new Error("no_store_url");
    const base = `${storeUrl}/wp-json/wc/v3`;
    const auth = `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64")}`;
    // The connection's allowed categories (Smoovee: only "Shop Smoovee" can be
    // ordered) and the store's language (a WPML store answers its default
    // language otherwise: English names and prices for a Hebrew customer).
    const lang = productLanguage(args, config);
    const allowedCats = categoryAllowList(config);
    setStoreAllowedProducts(storeUrl, allowedCats ? await allowedProductIds(auth, base, allowedCats) : null);

    switch (toolName) {
      case "list_orders": {
        const params = new URLSearchParams();
        params.set("per_page", String(Math.min(100, Number(args.per_page ?? 10))));
        if (args.status && args.status !== "any") params.set("status", String(args.status));
        if (args.email) params.set("search", String(args.email));
        // A period (WC REST takes ISO8601 after/before) and a page, for the
        // assistant's "orders this week".
        const iso = (v: unknown) => (typeof v === "string" && !isNaN(Date.parse(v)) ? new Date(v).toISOString().slice(0, 19) : null);
        const after = iso(args.after), before = iso(args.before);
        if (after) params.set("after", after);
        if (before) params.set("before", before);
        // The values are UTC; without this WooCommerce reads them in the site's zone.
        if (after || before) params.set("dates_are_gmt", "true");
        if (Number(args.page) > 1) params.set("page", String(Math.floor(Number(args.page))));
        return await wooRequest(auth, "GET", `${base}/orders?${params}`);
      }
      case "get_order":
        return await getOrderByIdOrNumber(auth, base, String(args.order_id ?? "").trim());
      case "update_order_status": {
        const id = encodeURIComponent(String(args.order_id));
        const order = await wooRequest(auth, "PUT", `${base}/orders/${id}`, { status: String(args.status) });
        // The note is an order note the customer sees (POST /orders/:id/notes).
        // It was written into customer_note, which OVERWROTE the note the
        // customer left on their own order (2026-10-13).
        if (args.note) {
          const note = await wooRequest(auth, "POST", `${base}/orders/${id}/notes`, { note: String(args.note), customer_note: true });
          return { ...(order as Record<string, unknown>), added_note: note };
        }
        return order;
      }
      case "get_customer": {
        if (args.customer_id) {
          return await wooRequest(auth, "GET", `${base}/customers/${encodeURIComponent(String(args.customer_id))}`);
        }
        if (args.email) {
          const list: any = await wooRequest(auth, "GET", `${base}/customers?email=${encodeURIComponent(String(args.email))}`);
          return Array.isArray(list) ? (list[0] ?? null) : list;
        }
        throw new Error("customer_id_or_email_required");
      }
      case "search_customers": {
        const params = new URLSearchParams();
        params.set("per_page", String(Math.min(100, Number(args.per_page ?? 10))));
        params.set("search", String(args.query));
        return await wooRequest(auth, "GET", `${base}/customers?${params}`);
      }
      case "list_products": {
        // One scope per tool call: local answers on a small fresh catalogue, a live cap otherwise.
        if (!searchScope.getStore() && process.env.WOO_LOCAL_SEARCH !== "off") {
          const scope: SearchScope = { local: 0, live: 0, capped: 0, kinds: {}, timeouts: 0 };
          const t0 = Date.now();
          try {
            const out = await runInSearchScope(scope, () => WooCommerceAdapter.execute({ toolName, args, credentials, config, ctx } as any));
            console.log(`[woo-search] requests local=${scope.local} live=${scope.live} capped=${scope.capped}`);
            // Which reads went to the store (category / search / include / list), on a line of its own: the replay
            // reads the line above exactly.
            if (scope.live) console.log(`[woo-search] live reads ${JSON.stringify(scope.kinds)}`);
            return out;
          } finally {
            const ms = Date.now() - t0;
            if (ctx?.tenantId) recordWooPerf(String(ctx.tenantId), ms, scope);
            // The whole call, when it passed a turn's slow mark (2026-11-28, prod, Amazonas: two list_products cut by the
            // engine's 3 s bound left no slow line; each of its reads was under the mark, their sum was not). Logged when
            // the call ends, also after the turn gave up on it. Its reads' store time and its wait for a slot apart.
            if (ms > slowReadMs("turn")) console.warn(wooCallLine(ms, scope, args, ctx?.tenantId ?? null));
          }
        }
        // By meaning, when the store's own search found nothing (2026-11-16,
        // catalog-semantic.service): the whole search below runs first, with
        // every retry it has; only an empty answer reaches the catalogue's
        // embeddings. Internal callers (ids, a category, a kind) are left as
        // they are. The flag stops the inner call from wrapping again.
        // PRODUCT_INDEX_SEARCH on (2026-11-30, product-index.service): keyword and meaning on EVERY search, from
        // the store's persistent index, and a category ask from the index; null = no index yet, the path below.
        // The products on sale (the reply engine's promotions source), from the copy when it answers for this tenant
        // (2026-12-08): no store read. A search, a category or ids keep the paths below; no fresh copy, the store.
        if (args.on_sale === true && copyAnswersFor(ctx) && !String(args.customer_query ?? args.query ?? args.search ?? "").trim() && !args.category && !args.include) {
          const onSale = await copiedOnSale({ tenantId: String(ctx.tenantId), storeKey: wooIndexStoreKey(storeUrl, lang), limit: Math.min(100, Number(args.per_page ?? 10) || 10), platform: "woo" });
          if (onSale) { console.log(`[woo-search] copy on_sale results=${onSale.length}`); return onSale; }
        }
        if (productIndexSearchOn() && !args._semantic && ctx?.tenantId && !args.include && !args.category) {
          const indexed = await wooIndexedSearch({ toolName, args, credentials, config, ctx, auth, base, storeUrl, lang });
          if (indexed) return indexed;
        }
        if (!args._semantic && ctx?.tenantId && !args.include && !args.category && !args.kind && String(args.customer_query ?? args.query ?? "").trim()) {
          const plain: any = await WooCommerceAdapter.execute({ toolName, args: { ...args, _semantic: true }, credentials, config, ctx } as any);
          if (!Array.isArray(plain) || plain.length) return plain;
          const all = await wholeCatalog(auth, base, lang).catch(() => null);
          if (!all?.length) return plain;
          const minP = Number(args.price_min), maxP = Number(args.price_max);
          const shown = all.filter((p: any) =>
            p?.catalog_visibility !== "hidden" && (p?.status ?? "publish") === "publish" && wooProductAllowed(storeUrl, p) &&
            (!(minP > 0) || Number(p?.price) >= minP) && (!(maxP > 0) || Number(p?.price) <= maxP));
          const per = Math.min(10, Number(args.per_page ?? 10));
          const q = String(args.customer_query || args.query);
          const hits = await semanticProductSearch({ tenantId: ctx.tenantId, storeKey: storeUrl, products: shown, query: q, limit: Math.min(per, 5) });
          const inStock = (p: any) => p?.stock_status === "instock" || p?.stock_status === "onbackorder";
          const out = (args.in_stock === true && hits.some((h) => inStock(h.product)) ? hits.filter((h) => inStock(h.product)) : hits)
            .map((h) => ({ ...h.product, matched_in: "related" }));
          console.log(`[woo-search] semantic fallback query=${JSON.stringify(q.slice(0, 60))} catalogue=${shown.length} results=${out.length} top=${hits[0]?.score?.toFixed(3) ?? "-"}`);
          return out.length ? out : plain;
        }
        // "In stock only" is often the model's own addition: an empty in-stock
        // search is searched again without it, so a sold-out product is said to
        // be sold out (each product carries stock_status), never "not found".
        if (args.in_stock === true && !args._stockRetried) {
          const strict: any = await WooCommerceAdapter.execute({ toolName, args: { ...args, _stockRetried: true }, credentials, config, ctx } as any);
          if (!Array.isArray(strict) || strict.length) return strict;
          const any: any = await WooCommerceAdapter.execute({ toolName, args: { ...args, in_stock: undefined, _stockRetried: true }, credentials, config, ctx } as any);
          console.log(`[woo-search] in_stock empty, searched without it: results=${Array.isArray(any) ? any.length : "n/a"}`);
          return Array.isArray(any) && any.length ? any : strict;
        }
        // Who it is for (dev 2026-10-27: "בשבילי לגבר" got the women's trench):
        // the store's own top-level Men / Women category, applied to what the
        // search finds. A store with no such category: the search as it is.
        const audience = args.audience === "men" || args.audience === "women" ? args.audience : null;
        if (audience) {
          const cat = await audienceCategory(auth, base, audience);
          const per = Math.min(100, Number(args.per_page ?? 10));
          const found: any = await WooCommerceAdapter.execute({
            toolName,
            args: { ...args, audience: undefined, per_page: Math.max(per, 50) },
            credentials,
            config,
            ctx,
          } as any);
          if (!cat || !Array.isArray(found)) return Array.isArray(found) ? found.slice(0, per) : found;
          const forThem = found.filter((p: any) => (p?.categories ?? []).some((c: any) => String(c?.id) === cat));
          // A product she named is hers whatever category it sits in (rating ed780586, Tehila: "מחפשת" made the
          // model pass audience=women, and the bobbons, outside the Women category, were dropped for scarves).
          const herWords = searchWords(String(args.customer_query ?? args.query ?? "")).filter((w) => w.length >= 3 && !HEBREW_STOP.has(hebrewStem(w)) && !STOCK_ASK.has(hebrewStem(w)));
          const holds = (p: any) => herWords.some((w) => nameHolds(p, w));
          if (forThem.length && !forThem.some(holds)) {
            const other = await audienceCategory(auth, base, audience === "men" ? "women" : "men").catch(() => null);
            const extra = found.filter((p: any) => !forThem.includes(p) && holds(p) && !(other && (p?.categories ?? []).some((c: any) => String(c?.id) === other)));
            if (extra.length) {
              console.log(`[woo-search] audience=${audience} named_outside=${extra.length} for_audience=${forThem.length}`);
              return [...extra.map((p: any) => ({ ...p, outside_audience: audience })), ...forThem].slice(0, per);
            }
          }
          if (forThem.length || !found.length) return forThem.slice(0, per);
          // None in the store's Men / Women category (unisex socks): what the
          // search found, each marked, so the bot never says the store lacks it.
          console.log(`[woo-search] audience=${audience} empty, the search's own results=${found.length}`);
          return found.slice(0, per).map((p: any) => ({ ...p, outside_audience: audience }));
        }
        // The customer wrote Hebrew and the model searched in Latin (Tehila:
        // "מטפחה חגיגית" sent as "scarf", every scarf instead of the festive
        // ones). On a store whose catalogue is Hebrew, the customer's own words
        // run the Hebrew route alongside the model's query, and what they find
        // comes first, unless they found only copy and the model found more.
        // An English-title store (urban) keeps the model's translation as it is.
        // A base size the customer gave (fits_cm, set by the bot from their own
        // words): the catalogue's products that fit it, smallest first, in stock
        // first; the model only phrases them. A store whose products name no size
        // searches as usual.
        // Every size the customer gave (two devices, two sizes: 11-14 21:25).
        const pair = (v: unknown): [number, number] | null =>
          Array.isArray(v) && v.length === 2 && v.every((n: unknown) => Number(n) > 0 && Number(n) < 1000) ? [Number(v[0]), Number(v[1])] : null;
        const sizes = (Array.isArray(args.fits_cm_all) ? (args.fits_cm_all as unknown[]).map(pair) : [pair(args.fits_cm)])
          .filter((x): x is [number, number] => !!x).slice(0, 4);
        if (sizes.length && !args.include && !args.category) {
          const visibleNow = (l: any[]) => l.filter((p: any) => p?.catalog_visibility !== "hidden" && (p?.status ?? "publish") === "publish" && wooProductAllowed(storeUrl, p));
          const all = await wholeCatalog(auth, base, lang ?? (/[א-ת]/.test(String(args.customer_query ?? args.query ?? "")) ? "he" : null)).catch(() => null);
          const picks = all ? closestFits(visibleNow(all), sizes) : null;
          if (picks) {
            const per = Math.min(10, Number(args.per_page ?? 10));
            const out = picks.slice(0, per);
            console.log(`[woo-search] fits=${sizes.map((x) => x.join("x")).join(",")} results=${out.length} picks=${out.map((p: any) => `${p.id}:${(p.footprint_cm ?? []).join("x")}${p.too_small ? "(too-small)" : ""}`).join(",") || "none"}`);
            return out;
          }
        }
        const own = typeof args.customer_query === "string" ? args.customer_query.trim() : "";
        if (own && /[א-ת]/.test(own) && (!/[א-ת]/.test(String(args.query ?? "")) || (genericStoreQuery(args.query) && !genericStoreQuery(own)) || droppedCustomerWords(own, String(args.query ?? "")).length > 0) && !args.include && !args.category) {
          const rest = { ...args, customer_query: undefined };
          if (await storeCatalogIsHebrew(auth, base, lang).catch(() => false)) {
            const per = Math.min(100, Number(args.per_page ?? 10));
            const [mine, theirs]: any[] = await Promise.all([
              WooCommerceAdapter.execute({ toolName, args: { ...rest, query: own, kind: undefined, rank: undefined }, credentials, config, ctx } as any).catch(() => []),
              WooCommerceAdapter.execute({ toolName, args: rest, credentials, config, ctx } as any),
            ]);
            const a = Array.isArray(mine) ? mine : [], b = Array.isArray(theirs) ? theirs : [];
            const copyOnly = (l: any[]) => l.length > 0 && l.every((p) => p?.matched_in === "description");
            const first = copyOnly(a) && b.length && !copyOnly(b) ? [b, a] : [a, b];
            const seen = new Set<string>();
            const merged = first.flat().filter((p: any) => !seen.has(String(p?.id)) && seen.add(String(p?.id)));
            console.log(`[woo-search] customer-words query=${JSON.stringify(own.slice(0, 60))} model=${JSON.stringify(String(args.query ?? "").slice(0, 40))} own=${a.length} model_results=${b.length} first=${first[0] === a ? "customer" : "model"}`);
            return Array.isArray(theirs) || a.length ? merged.slice(0, per) : theirs;
          }
          args = rest;
        }
        // A colour or a size: search the noun, then keep what comes in it.
        const wanted = attributeWords(args.query);
        // The inner call's query has no colour or size left, so it cannot recurse.
        if (wanted.colours.length || wanted.sizes.length) {
          const per = Math.min(100, Number(args.per_page ?? 10));
          const found: any = await WooCommerceAdapter.execute({
            toolName,
            // No noun ("white"): the catalogue's first 50, matched on options.
            args: { ...args, query: wanted.rest || undefined, per_page: wanted.rest ? Math.max(per, 20) : 50 },
            credentials,
            config,
            ctx,
          } as any);
          if (!Array.isArray(found)) return found;
          return found.filter((p: any) => offersAttributes(p, wanted.colours, wanted.sizes)).slice(0, per);
        }
        const params = new URLSearchParams();
        params.set("per_page", String(Math.min(100, Number(args.per_page ?? 10))));
        if (args.query) params.set("search", String(args.query));
        // Only what the store itself shows: published, not hidden (W9).
        params.set("status", "publish");
        if (lang) params.set("lang", lang);
        const price = (v: unknown) => (typeof v === "number" || typeof v === "string") && Number.isFinite(Number(v)) && Number(v) >= 0 ? String(Number(v)) : null;
        if (price(args.price_min)) params.set("min_price", price(args.price_min)!);
        // A budget of 0 is no budget (gpt-6-luna fills every field: price_max 0).
        if (price(args.price_max) && Number(args.price_max) > 0) params.set("max_price", price(args.price_max)!);
        if (args.in_stock === true) params.set("stock_status", "instock");
        if (args.on_sale === true) params.set("on_sale", "true");
        // Internal callers only (the web chat's complementary products): not in
        // the model's schema. Numeric ids and a numeric category, nothing else.
        const ids = (v: unknown) => (Array.isArray(v) ? v : []).map((x) => String(x ?? "").trim()).filter((x) => /^\d{1,12}$/.test(x)).slice(0, 100);
        if (ids(args.include).length) params.set("include", ids(args.include).join(","));
        if (ids(args.exclude).length) params.set("exclude", ids(args.exclude).join(","));
        if (/^\d{1,12}$/.test(String(args.category ?? ""))) params.set("category", String(args.category));
        // ...and only the connection's allowed categories, when it names some.
        const visible = (l: any) => (Array.isArray(l) ? l.filter((p: any) => p?.catalog_visibility !== "hidden" && wooProductAllowed(storeUrl, p)) : l);
        // Internal (the web chat, not in the model's schema): a broad kind the
        // customer named is the store's whole category, ranked by the kind's
        // own title word (urban replay 2026-10-28: "מעיל לגברים" searched
        // "Jacket", and the overcoat was ranked out). No such category: the
        // search as asked.
        if (typeof args.kind === "string" && args.kind.trim() && !params.has("category")) {
          const cat = await categoryForQuery(auth, base, args.kind, params.get("lang"));
          if (cat?.id) {
            const byKind = new URLSearchParams(params);
            byKind.delete("search");
            byKind.set("category", cat.id);
            byKind.set("per_page", "50");
            const all: any = visible(await wooRequest(auth, "GET", `${base}/products?${byKind}`));
            if (Array.isArray(all) && all.length) {
              const first = rankByTitleWords(all, Array.from(new Set(searchWords(args.rank ?? args.kind).map(singular))));
              return [...first, ...all.filter((p: any) => !first.includes(p))].slice(0, Math.min(100, Number(args.per_page ?? 10)));
            }
          }
        }
        // A Hebrew ask (Tehila 2026-11-04): her titles are names ("אנה",
        // "פרינט- קרואלה"), so "מטפחה חגיגית" or "הקולקציה החדשה" is found
        // only by her category. The category the words name, its products in
        // stock first; a word the category does not account for ("מטפחת אנה")
        // is searched in titles too, in parallel, and those come first. An
        // empty result retries the words' other forms (מטפחה -> מטפחת, מטפחות).
        if (/[֐-׿]/.test(String(args.query ?? "")) && !params.has("category") && !params.has("include")) {
          const heHits = await hebrewProductSearch(auth, base, params, String(args.query), Math.min(100, Number(args.per_page ?? 10)), visible);
          if (heHits.length || !ctx?.tenantId || args._translated) return heHits;
          // Eval A05 (dev 2026-11-15): "גרביים" on an English-title store found
          // nothing and the model said "לא מצאנו" rather than retry in English.
          // On a store whose catalogue is not Hebrew, the words in English, once.
          if (await storeCatalogIsHebrew(auth, base, lang).catch(() => true)) return heHits;
          const { productQueryInEnglish } = await import("../query-translation.service");
          const en = await productQueryInEnglish(ctx.tenantId, String(args.query)).catch(() => null);
          if (!en) return heHits;
          const found: any = await WooCommerceAdapter.execute({ toolName, args: { ...args, query: en, _translated: true }, credentials, config, ctx } as any);
          console.log(`[woo-search] hebrew empty on a non-Hebrew catalogue: ${JSON.stringify(String(args.query).slice(0, 40))} -> ${JSON.stringify(en)} results=${Array.isArray(found) ? found.length : "n/a"}`);
          return Array.isArray(found) && found.length ? found : heHits;
        }
        // An allow-list filters after the read: read a whole page, then cut (the
        // store's newest ten may all be outside it, Smoovee's Woody line).
        const perAsked = Number(params.get("per_page") ?? 10);
        const read = new URLSearchParams(params);
        if (wooStoreHasAllowList(storeUrl)) read.set("per_page", "100");
        // The category the words name is read ALONGSIDE the title search, not after it
        // (prod 2026-11-17: a cold ?category= takes ~5s on a slow store). Used only when
        // the title search finds nothing by title; local when its members are cached.
        // The title search is sent first; the category lookup (cached categories) follows it.
        const listedP: Promise<any> = wooRequest(auth, "GET", `${base}/products?${read}`);
        listedP.catch(() => {});
        const catFor = args.query && !params.has("category") && !params.has("include")
          ? Promise.resolve().then(() => categoryForQuery(auth, base, args.query, params.get("lang"))).catch(() => null)
          : Promise.resolve(null);
        const byCatEarly: Promise<any[] | null> = catFor.then(async (cat) => {
          if (!cat?.id) return null;
          const byCat = new URLSearchParams(params);
          byCat.delete("search");
          byCat.set("category", String(cat.id));
          const l: any = visible(await wooRequest(auth, "GET", `${base}/products?${byCat}`));
          return Array.isArray(l) ? l : [];
        }).catch(() => null);
        const listed: any = visible(await listedP);
        const list: any = Array.isArray(listed) ? listed.slice(0, perAsked) : listed;
        // Woo matches the whole phrase as a substring of the title: "black tank
        // top" misses "Organic Rib Tank" (eval H02), and a plural or a category
        // name misses everything: "hoodies" vs "Cropped Hoodie", "chinos" vs
        // "Chino Pants", "Jackets & Coats" (eval e5 S1). An empty search is
        // retried: the store's category of that name, then each word in its
        // singular form. At most 4 more requests.
        const words = searchWords(args.query);
        // Title words decide only for a query in the store's language (English
        // titles): a Hebrew word is never in a title (eval e8 U2).
        const latin = /[a-z]/i.test(String(args.query ?? "")) && !/[\u0590-\u05FF]/.test(String(args.query ?? ""));
        // Woo also matches descriptions: "Shirts" returned only Cropped Hoodie
        // (its copy says "sweatshirt"). A result with no title carrying a query
        // word is treated as empty, so the retries below run.
        const titleHits = Array.isArray(list) && list.length && words.length && latin
          ? rankByTitleWords(list, Array.from(new Set(words.map(singular))))
          : null;
        if (titleHits && titleHits.length) return titleHits;
        if (Array.isArray(list) && (list.length === 0 || (titleHits && !titleHits.length)) && words.length) {
          const seen = new Map<string, any>();
          const add = (l: any) => { if (Array.isArray(l)) for (const p of l) if (!seen.has(String(p?.id))) seen.set(String(p?.id), p); };
          const inCat = await byCatEarly;
          if (inCat) {
            add(inCat);
            // The category's products, those whose title holds a query word first ("cotton shirts").
            if (seen.size) {
              const all = Array.from(seen.values());
              const first = rankByTitleWords(all, Array.from(new Set(words.map(singular))));
              return [...first, ...all.filter((p) => !first.includes(p))];
            }
          }
          const stems = Array.from(new Set(words.map(singular))).slice(0, 3);
          for (const w of stems) {
            params.set("search", w);
            add(visible(await wooRequest(auth, "GET", `${base}/products?${params}`)));
          }
          const ranked = rankByTitleWords(Array.from(seen.values()), stems);
          if (ranked.length) return ranked;
          // "Tami 4": what a product fits is in its description only (Smoovee 2026-11-08).
          params.delete("search");
          const described = await descriptionSearch(auth, base, params, String(args.query), Math.min(100, Number(args.per_page ?? 10)), visible);
          console.log(`[woo-search] query=${JSON.stringify(String(args.query).slice(0, 60))} hit=${described.length ? "description" : "none"} results=${described.length}`);
          return described;
        }
        return list;
      }
      case "create_coupon": {
        const body: any = {
          code: String(args.code),
          discount_type: args.discount_type === "fixed_cart" ? "fixed_cart" : "percent",
          amount: String(args.amount),
          usage_limit: Number(args.usage_limit ?? 1),
          individual_use: true,
        };
        if (args.expires_iso) body.date_expires = String(args.expires_iso);
        // A store credit for an order (2026-10-14: "credit575" was a ₪549
        // code anyone could redeem): usable only by that order's customer.
        // The address is the order's own billing email, read here, never one
        // the model passes; no billing email, no credit.
        if (args.order_id != null && String(args.order_id).trim()) {
          const order: any = await wooRequest(auth, "GET", `${base}/orders/${encodeURIComponent(String(args.order_id).trim())}`);
          const email = typeof order?.billing?.email === "string" ? order.billing.email.trim().toLowerCase() : "";
          if (!email.includes("@")) {
            throw new Error("credit_needs_billing_email: this order has no billing email, so a store credit could not be limited to its customer. Offer a refund instead, or hand over to a person.");
          }
          body.email_restrictions = [email];
          body.description = `store credit for order #${order.number ?? order.id}`;
        }
        return await wooRequest(auth, "POST", `${base}/coupons`, body);
      }
      case "list_order_notes":
        return await wooRequest(auth, "GET", `${base}/orders/${encodeURIComponent(String(args.order_id))}/notes`);
      case "add_order_note":
        return await wooRequest(auth, "POST", `${base}/orders/${encodeURIComponent(String(args.order_id))}/notes`, {
          note: String(args.note),
          customer_note: args.customer_visible === true,
        });
      case "list_refunds":
        return await wooRequest(auth, "GET", `${base}/orders/${encodeURIComponent(String(args.order_id))}/refunds`);
      case "create_refund": {
        const amount = String(args.amount ?? "").trim();
        if (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) throw new Error("invalid_refund_amount");
        // api_refund: through the payment gateway, so money actually moves
        // (false would only record a manual refund in WooCommerce).
        return await wooRequest(auth, "POST", `${base}/orders/${encodeURIComponent(String(args.order_id))}/refunds`, {
          amount,
          reason: args.reason ? String(args.reason) : undefined,
          api_refund: true,
        });
      }
      case "cancel_order": {
        const id = encodeURIComponent(String(args.order_id));
        const current: any = await wooRequest(auth, "GET", `${base}/orders/${id}`);
        if (current && ["completed", "cancelled", "refunded"].includes(String(current.status))) {
          throw new Error(`order_not_cancellable:${current.status}`);
        }
        const order = await wooRequest(auth, "PUT", `${base}/orders/${id}`, { status: "cancelled" });
        if (args.note) {
          await wooRequest(auth, "POST", `${base}/orders/${id}/notes`, { note: String(args.note), customer_note: true });
        }
        return order;
      }
      case "update_shipping_address": {
        const id = encodeURIComponent(String(args.order_id));
        const current: any = await wooRequest(auth, "GET", `${base}/orders/${id}`);
        if (current && ["completed", "cancelled", "refunded"].includes(String(current.status))) {
          throw new Error(`order_already_${current.status}`);
        }
        const shipping: Record<string, string> = {};
        for (const k of ["first_name", "last_name", "address_1", "address_2", "city", "postcode", "country", "state", "phone"]) {
          if (args[k] != null && String(args[k]).trim()) shipping[k] = String(args[k]).trim();
        }
        return await wooRequest(auth, "PUT", `${base}/orders/${id}`, { shipping });
      }
      case "update_customer": {
        const body: any = {};
        if (args.first_name) body.first_name = String(args.first_name);
        if (args.last_name) body.last_name = String(args.last_name);
        if (args.email) body.email = String(args.email);
        if (args.phone) body.billing = { phone: String(args.phone) };
        if (!Object.keys(body).length) throw new Error("nothing_to_update");
        return await wooRequest(auth, "PUT", `${base}/customers/${encodeURIComponent(String(args.customer_id))}`, body);
      }
      case "create_customer": {
        const body: any = { email: String(args.email) };
        if (args.first_name) body.first_name = String(args.first_name);
        if (args.last_name) body.last_name = String(args.last_name);
        if (args.phone) body.billing = { phone: String(args.phone), email: String(args.email) };
        return await wooRequest(auth, "POST", `${base}/customers`, body);
      }
      case "get_product": {
        // Internal callers may look a product up by its slug (a page's URL
        // names it, often in Hebrew); the model's schema still takes the id.
        if (!args.product_id && typeof args.slug === "string" && args.slug.trim()) {
          const params = new URLSearchParams({ slug: args.slug.trim(), status: "publish", per_page: "1" });
          if (lang) params.set("lang", lang);
          const list: any = await wooRequest(auth, "GET", `${base}/products?${params}`);
          if (!Array.isArray(list) || !list[0] || !wooProductAllowed(storeUrl, list[0])) throw new Error("woocommerce_404: product_not_found");
          return list[0];
        }
        // From the copy (PRODUCT_COPY_ANSWERS) when it can answer for this product; else the store, as before.
        if (copyAnswersFor(ctx) && /^\d{1,12}$/.test(String(args.product_id ?? ""))) {
          const { products } = await copiedProducts({ tenantId: String(ctx.tenantId), storeKey: wooIndexStoreKey(storeUrl, lang), ids: [String(args.product_id)], platform: "woo" });
          const fromCopy = products.get(String(args.product_id));
          if (fromCopy) return fromCopy;
        }
        const one: any = await wooRequest(auth, "GET", `${base}/products/${encodeURIComponent(String(args.product_id))}${lang ? `?lang=${lang}` : ""}`);
        // Outside the allowed categories is not a product this store offers.
        if (!wooProductAllowed(storeUrl, one)) throw new Error("woocommerce_404: product_not_found");
        return one;
      }
      case "list_product_categories": {
        // Internal callers only (the web chat's add-ons): not in the model's tools.
        const list: any = await wooRequest(auth, "GET", `${base}/products/categories?per_page=100&hide_empty=true`);
        return Array.isArray(list) ? list.map((c: any) => ({ id: c?.id, name: c?.name, parent: c?.parent, count: c?.count })) : [];
      }
      case "list_product_variations": {
        const per = Math.min(100, Number(args.per_page ?? 50));
        // In the product's language (WPML: a Hebrew product's variations are not
        // in the default language's answer, Smoovee 4057 carded with none).
        return await wooRequest(auth, "GET", `${base}/products/${encodeURIComponent(String(args.product_id))}/variations?per_page=${per}${lang ? `&lang=${lang}` : ""}`);
      }
      case "list_coupons": {
        const params = new URLSearchParams();
        params.set("per_page", String(Math.min(100, Math.max(1, Number(args.per_page ?? 20) || 20))));
        if (Number(args.page) > 1) params.set("page", String(Math.floor(Number(args.page))));
        // Only these ids (the widget's chosen promotions, W9): numeric only.
        const ids = Array.isArray(args.ids) ? (args.ids as unknown[]).map((v) => String(v ?? "").trim()).filter((v) => /^\d{1,12}$/.test(v)) : [];
        if (Array.isArray(args.ids)) {
          if (!ids.length) return [];
          params.set("include", ids.join(","));
        }
        return await wooRequest(auth, "GET", `${base}/coupons?${params}`);
      }
      case "get_coupon": {
        const list: any = await wooRequest(auth, "GET", `${base}/coupons?code=${encodeURIComponent(String(args.code))}`);
        const c = Array.isArray(list) ? list[0] : null;
        if (!c) return { code: String(args.code), exists: false, valid: false, reason: "not_found" };
        const expired = !!c.date_expires_gmt && Date.parse(`${c.date_expires_gmt}Z`) < Date.now();
        const usedUp = c.usage_limit != null && Number(c.usage_count ?? 0) >= Number(c.usage_limit);
        const active = (c.status ?? "publish") === "publish";
        return {
          code: c.code, exists: true,
          valid: active && !expired && !usedUp,
          reason: !active ? "disabled" : expired ? "expired" : usedUp ? "used_up" : null,
          discount_type: c.discount_type, amount: c.amount,
          expires: c.date_expires ?? null, usage_count: c.usage_count ?? 0, usage_limit: c.usage_limit ?? null,
          minimum_amount: c.minimum_amount ?? null,
        };
      }
      case "disable_coupon": {
        let id = args.coupon_id ? String(args.coupon_id) : null;
        if (!id && args.code) {
          const list: any = await wooRequest(auth, "GET", `${base}/coupons?code=${encodeURIComponent(String(args.code))}`);
          id = Array.isArray(list) && list[0] ? String(list[0].id) : null;
        }
        if (!id) throw new Error("coupon_not_found");
        // Draft = cannot be applied, and can be published again (not deleted).
        return await wooRequest(auth, "PUT", `${base}/coupons/${encodeURIComponent(id)}`, { status: "draft" });
      }
      case "list_customer_orders": {
        const per = Math.min(100, Math.max(1, Number(args.per_page ?? 10) || 10));
        const query = (extra: Record<string, string>) => {
          const params = new URLSearchParams({ per_page: String(per), orderby: "date", order: "desc", ...extra });
          return wooRequest(auth, "GET", `${base}/orders?${params}`) as Promise<any>;
        };
        if (args.customer_id) return await query({ customer: String(args.customer_id) });
        // A guest checkout has no customer: its phone and email live only on
        // the order. Woo's order search reads billing/shipping, so search
        // those, in every way a phone is commonly stored, and merge.
        const phoneTerms = orderPhoneSearchTerms(args.phone);
        const emailTerm = args.email ? [String(args.email).trim()] : [];
        if (!phoneTerms.length && !emailTerm.length) throw new Error("phone_email_or_customer_id_required");
        // The same customer's orders within a few minutes come from memory (Smoovee 2026-11-24: v3's prefetch and the
        // model's own call each searched the store, and the second timed out). Per store, phone, email and page size.
        const key = `${storeUrl}|${phoneTerms[0] ?? ""}|${emailTerm[0] ?? ""}|${per}`;
        const hit = customerOrdersCache.get(key);
        if (hit && hit.until > Date.now()) return hit.rows;
        const found = new Map<string, any>();
        const add = (rows: any) => { for (const o of Array.isArray(rows) ? rows : []) if (o?.id != null) found.set(String(o.id), o); };
        // Woo's order search is a LIKE over the order's fields, slow on a big store, and every term is one more scan.
        // The last 9 digits match the usual ways a phone is stored ("0501234567", "+972501234567"); the dashed and
        // spaced forms only when that finds nothing (Smoovee 2026-11-24: three parallel scans, over 2.5 s).
        const [first, ...rest] = phoneTerms;
        const firstRows = await Promise.all([...(first ? [query({ search: first }).catch(() => [])] : []), ...emailTerm.map((t) => query({ search: t }).catch(() => []))]);
        firstRows.forEach(add);
        if (!found.size && rest.length) (await Promise.all(rest.map((term) => query({ search: term }).catch(() => [])))).forEach(add);
        const rows = [...found.values()]
          .sort((a, b) => String(b?.date_created_gmt ?? "").localeCompare(String(a?.date_created_gmt ?? "")))
          .slice(0, per);
        rememberCustomerOrders(key, rows);
        return rows;
      }
      case "get_shipment_tracking": {
        // The extension serves its own namespace, not wc/v3: the wc/v3 path
        // answered 404 on a store that HAS the extension, so the tool said
        // "no tracking" everywhere.
        try {
          const out = await wooRequest(auth, "GET", `${storeUrl}/wp-json/${SHIPMENT_TRACKING_NAMESPACE}/orders/${encodeURIComponent(String(args.order_id))}/shipment-trackings`);
          void recordShipmentTracking(storeUrl, true);
          return out;
        } catch (err: any) {
          // No such route = no Shipment Tracking extension on the store: say so,
          // do not fail, and stop offering the tool. A 404 for an unknown order
          // is a different answer and is thrown as it is.
          if (/woocommerce_404/.test(String(err?.message)) && /rest_no_route/.test(String(err?.message))) {
            void recordShipmentTracking(storeUrl, false);
            return { supported: false, reason: "The store does not have the WooCommerce Shipment Tracking extension, so no tracking is available." };
          }
          throw err;
        }
      }
      default:
        throw new Error(`unknown_woocommerce_tool:${toolName}`);
    }
  },
};

/**
 * The store's currency (ISO code), for pricing product cards and comparing a
 * budget. Internal only (not a tool the model can call): read once, cached on
 * the connection by the caller. Null when the store does not answer.
 */
export async function fetchWooStoreCurrency(credentials: Record<string, any>, config: Record<string, any>): Promise<string | null> {
  const consumerKey = credentials.consumerKey || credentials.consumer_key;
  const consumerSecret = credentials.consumerSecret || credentials.consumer_secret;
  const storeUrl = String(config.storeUrl || credentials.storeUrl || credentials.store_url || "").replace(/\/$/, "");
  if (!consumerKey || !consumerSecret || !storeUrl) return null;
  const auth = `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64")}`;
  try {
    const cur: any = await wooRequest(auth, "GET", `${storeUrl}/wp-json/wc/v3/data/currencies/current`);
    const code = typeof cur?.code === "string" ? cur.code.toUpperCase() : "";
    return /^[A-Z]{3}$/.test(code) ? code : null;
  } catch {
    return null;
  }
}

/**
 * A customer's order list, for a few minutes, in this process only (never Redis: it is one customer's orders). A
 * conversation's next lookup, or v3's prefetch and the model's own call, read it instead of searching the store again.
 */
export const CUSTOMER_ORDERS_TTL_MS = 5 * 60_000;
const CUSTOMER_ORDERS_MAX = 500;
export const customerOrdersCache = new Map<string, { until: number; rows: any[] }>();
function rememberCustomerOrders(key: string, rows: any[]): void {
  if (customerOrdersCache.size >= CUSTOMER_ORDERS_MAX) {
    const now = Date.now();
    for (const [k, v] of customerOrdersCache) if (v.until <= now) customerOrdersCache.delete(k);
    if (customerOrdersCache.size >= CUSTOMER_ORDERS_MAX) customerOrdersCache.delete(customerOrdersCache.keys().next().value as string);
  }
  customerOrdersCache.set(key, { until: Date.now() + CUSTOMER_ORDERS_TTL_MS, rows });
}

/** WOO_REQUEST_TIMEOUT_MS, default 20s. */
export function wooRequestTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.WOO_REQUEST_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 20_000;
}

/**
 * DEV ONLY: an artificial delay before every store request, to reproduce a slow
 * store end to end (2026-11-02). Read from the Redis key "debug:woo-delay-ms"
 * (set with an expiry, so it switches itself off); only on the dev stack.
 */
export async function debugStoreDelay(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  // The dev stack only (NODE_ENV=development): never production, never tests.
  if (env.NODE_ENV !== "development") return 0;
  // Never a reason for a store request to fail or wait: no Redis, no delay.
  let ms = 0;
  try {
    ms = Number(await Promise.race([getRedis().get("debug:woo-delay-ms"), new Promise<null>((r) => setTimeout(() => r(null), 250))]));
  } catch { return 0; }
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  const wait = Math.min(ms, 60_000);
  await new Promise((r) => setTimeout(r, wait));
  return wait;
}

/**
 * A replay seam for dev walk harnesses (2026-11-08): answers store requests
 * in-process from a recorded catalogue, so a real bot turn can run against a
 * store whose keys we do not hold. Set only by code in the same process (no
 * env, no route); unset in every service. No network call is made while set.
 */
let requestSeam: ((method: string, url: string, body?: unknown) => Promise<unknown>) | null = null;
export function setWooRequestSeam(fn: typeof requestSeam) { requestSeam = fn; }

/**
 * Store reads nobody is waiting on (the warm pass, a stale entry's refresh, learning a category's members): they
 * yield the store's slots to a customer's read (2026-11-24, Smoovee: every 8 minutes the warm pass queued its
 * catalogue pages and up to 60 categories per language, three languages, in front of a customer's search, which
 * then ran past the engine's 3 s window before the store was even asked).
 */
const backgroundLane = new AsyncLocalStorage<true>();
export type WooLane = "turn" | "warm" | "bg";
/**
 * When the slow-read line calls a store read slow, by lane (2026-11-27). A customer's turn waits on its reads: over
 * 3 s. A warm or background read waits for no one: over 8 s. On prod after 138cd52a the warm lane still logged ~110
 * reads an hour at 3-6 s, every one the planned refresh of a whole catalogue (two pages of 100 per language, one read
 * at a time per store, every 8 min, so a search answers prices and stock locally): normal for those stores and off any
 * turn. The line now counts what a customer waited on, and a background read only when it is out of the ordinary.
 * The warm pass's own rest (WARM_SLOW_READ_MS, category reads) is timed apart and does not depend on this line.
 */
export function slowReadMs(lane: WooLane): number {
  return lane === "turn" ? 3_000 : 8_000;
}
/** Who reads the store, for the slow-read line (2026-11-27: 633 slow reads in 2 h with no tenant or caller). */
const wooCaller = new AsyncLocalStorage<{ tenantId: string | null; caller: "turn" | "warm" }>();
export function asWooCaller<T>(c: { tenantId: string | null; caller: "turn" | "warm" }, fn: () => Promise<T>): Promise<T> {
  return wooCaller.run(c, fn);
}
export function inBackgroundLane<T>(fn: () => Promise<T>): Promise<T> {
  return backgroundLane.run(true, fn);
}

interface StoreSlot { active: number; bg: number; fg: Array<() => void>; bgq: Array<() => void> }
const storeSlots = new Map<string, StoreSlot>();
const storeConcurrency = () => { const n = Number(process.env.WOO_STORE_CONCURRENCY); return Number.isFinite(n) && n >= 1 && n <= 20 ? Math.floor(n) : 3; };
/** Hand freed slots on: a waiting customer read first; a background one only below its share. */
function pumpSlot(s: StoreSlot, n: number, bgMax: number): void {
  for (;;) {
    if (s.active >= n) return;
    const fg = s.fg.shift();
    if (fg) { s.active++; fg(); continue; }
    if (s.bgq.length && s.bg < bgMax) { s.active++; s.bg++; s.bgq.shift()!(); continue; }
    return;
  }
}
/**
 * Run fn with one of the store's slots: at most storeConcurrency() at a time per store origin. A customer's read
 * waits only for other customer reads in flight: background reads never take the last free slot (at most n - 1 of
 * them, at least one) and never pass a waiting customer read. Its wait is counted in the search scope.
 */
export async function withStoreSlot<T>(url: string, fn: () => Promise<T>): Promise<T> {
  let key: string;
  try { key = new URL(url).origin; } catch { key = url; }
  let slot = storeSlots.get(key);
  if (!slot) { slot = { active: 0, bg: 0, fg: [], bgq: [] }; storeSlots.set(key, slot); }
  const s = slot;
  const n = storeConcurrency();
  // One background read per store at a time (2026-11-27: the warm pass's category reads, 2 at once beside the
  // customers', made merchants' stores answer in 14 s at the median). WOO_BG_CONCURRENCY raises it.
  const bgMax = Math.max(1, Math.min(n - 1, Number(process.env.WOO_BG_CONCURRENCY) >= 1 ? Math.floor(Number(process.env.WOO_BG_CONCURRENCY)) : 1));
  const bg = backgroundLane.getStore() === true;
  const t0 = Date.now();
  if (s.active < n && (!bg || (s.bg < bgMax && s.fg.length === 0))) { s.active++; if (bg) s.bg++; }
  else await new Promise<void>((resolve) => (bg ? s.bgq : s.fg).push(resolve));
  const scope = searchScope.getStore();
  if (scope && !bg) scope.slotWaitMs = (scope.slotWaitMs ?? 0) + (Date.now() - t0);
  const r0 = Date.now();
  try {
    return await fn();
  } finally {
    if (scope && !bg) (scope.storeMs ??= []).push(Date.now() - r0);
    s.active--;
    if (bg) s.bg--;
    pumpSlot(s, n, bgMax);
  }
}
/** Tests only: a store's slot counts. */
export function storeSlotState(url: string): { active: number; bg: number; waiting: number; waitingBg: number } {
  let key: string;
  try { key = new URL(url).origin; } catch { key = url; }
  const s = storeSlots.get(key);
  return { active: s?.active ?? 0, bg: s?.bg ?? 0, waiting: s?.fg.length ?? 0, waitingBg: s?.bgq.length ?? 0 };
}

/**
 * One order by the number the customer has (2026-11-30, prod, Teva: "מס הזמנה <7+ digits>" 404'd twice and the turn
 * handed over). A store with a sequential or custom order-number plugin shows customers a number that is not the
 * order's id. The id is read first, as before; on a 404 the store's search is asked for the number, and only an order
 * whose own `number` is exactly that is taken. Never a near match: no exact number, the 404 stands. The ownership
 * check runs on the result as on any read (customer-access-guard).
 */
export async function getOrderByIdOrNumber(auth: string, base: string, orderNumber: string): Promise<unknown> {
  try {
    return await wooRequest(auth, "GET", `${base}/orders/${encodeURIComponent(orderNumber)}`);
  } catch (err: any) {
    if (!/^woocommerce_404\b/.test(String(err?.message ?? "")) || !/^[\w-]{2,40}$/.test(orderNumber)) throw err;
    const hits: any = await wooRequest(auth, "GET", `${base}/orders?search=${encodeURIComponent(orderNumber)}&per_page=10`).catch(() => []);
    const exact = (Array.isArray(hits) ? hits : []).filter((o: any) => String(o?.number ?? "").trim() === orderNumber);
    if (exact.length === 1) return exact[0];
    throw err;
  }
}

async function wooRequest(authHeader: string, method: string, url: string, body?: unknown): Promise<unknown> {
  const scope = method === "GET" ? searchScope.getStore() : undefined;
  if (scope && /\/products\?/.test(url)) {
    const local = localProductList(url);
    if (local) { scope.local++; searchRequestCounts.local++; rememberListed(url, local); return local; }
    if (scope.live >= LIVE_SEARCH_CAP) { scope.capped++; searchRequestCounts.capped++; return []; }
    scope.live++; searchRequestCounts.live++;
    const kind = /[?&]category=/.test(url) ? "category" : /[?&]search=/.test(url) ? "search" : /[?&]include=/.test(url) ? "include" : "list";
    scope.kinds[kind] = (scope.kinds[kind] ?? 0) + 1;
    // A category read the catalogue could not answer: learn its members for the next one,
    // AFTER this read (the customer's request goes to the store first).
    const out = await wooRequestLive(authHeader, method, url, body).catch((err: any) => {
      if (/woocommerce_timeout/.test(String(err?.message ?? ""))) scope.timeouts++;
      throw err;
    });
    try {
      const u = new URL(url);
      const cat = u.searchParams.get("category");
      if (cat && /^\d{1,12}$/.test(cat) && !storeResting(u.origin)) void inBackgroundLane(() => categoryMemberIds(authHeader, `${u.origin}${u.pathname.replace(/\/products$/, "")}`, cat, u.searchParams.get("lang"))).catch(() => null);
    } catch { /* not a URL */ }
    return out;
  }
  return wooRequestLive(authHeader, method, url, body);
}

/**
 * One live store request outside any search's scope, for the product webhooks' registration and events (2026-12-07).
 * No customer waits on it: the background lane, behind any customer's read (2026-12-08).
 */
export function wooStoreRequest(authHeader: string, method: string, url: string, body?: unknown): Promise<unknown> {
  return searchScope.exit(() => inBackgroundLane(() => wooRequestLive(authHeader, method, url, body)));
}

async function wooRequestLive(authHeader: string, method: string, url: string, body?: unknown): Promise<unknown> {
  if (requestSeam) {
    const out = await requestSeam(method, url, body);
    if (method === "GET") rememberListed(url, out);
    return out;
  }
  // SSRF guard: storeUrl is free-form tenant config. Block private/metadata
  // targets at DNS resolution before dispatching.
  await assertPublicUrl(url);
  await debugStoreDelay();
  const startedAt = Date.now();
  const init: RequestInit = {
    method,
    headers: {
      Authorization: authHeader,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  };
  // A store that does not answer must not hold a customer's turn (Tehila,
  // 2026-11-02: 12-24s per call, no cap). Sized above a slow-but-working store.
  // At most WOO_STORE_CONCURRENCY requests at once per store (prod replay 11: more
  // parallel GETs made a small shared-hosting store slower for every one of them).
  // When the store slot let this request go: before it, the request only queued behind this process's own reads.
  let sentAt = startedAt;
  const res = await withStoreSlot(url, () => { sentAt = Date.now(); return fetch(url, { ...init, signal: AbortSignal.timeout(wooRequestTimeoutMs()) }); }).catch((err: any) => {
    if (err?.name === "TimeoutError" || err?.name === "AbortError") throw new Error("woocommerce_timeout: the store did not answer in time");
    throw err;
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    // A firewall, not the store (a connected store that later meets Cloudflare's
    // challenge): its own error, which the framework records on the connection.
    if (isFirewallChallenge(res.status, res.headers, text)) {
      throw new Error(`${STORE_FIREWALL_CHALLENGE}: the store's firewall (${firewallOf(res.headers, text)}) answered instead of WooCommerce`);
    }
    throw new Error(`woocommerce_${res.status}: ${text.slice(0, 240)}`);
  }
  if (res.status === 204) return null;
  const out = await res.json();
  // The store's own time (sent to body read), apart from the wait for a slot (2026-11-28, prod on d1ea42f2: warm
  // catalogue pages "took" 8-21 s; every language's pages queue on the one background slot, so the line summed them).
  const ms = Date.now() - sentAt;
  const waitedMs = sentAt - startedAt;
  // One line per store request: which kind, how long (her host is slow only at moments).
  // The query's shape too (2026-11-26: 9-15 s /products reads on four stores; which reads are they?): the page size,
  // a search or a category, the fields asked for, the item count. No values that could be a customer's words.
  const who = wooCaller.getStore();
  const lane: WooLane = backgroundLane.getStore() === true ? (who?.caller === "warm" ? "warm" : "bg") : "turn";
  // A turn's customer waited for the slot too: its whole time counts. A background read is judged by the store's own.
  if ((lane === "turn" ? ms + waitedMs : ms) > slowReadMs(lane)) {
    const u = new URL(url);
    const q = u.searchParams;
    const shape = [
      q.get("per_page") ? `per_page=${q.get("per_page")}` : null, q.get("page") ? `page=${q.get("page")}` : null,
      q.has("search") ? "search" : null, q.has("category") ? "category" : null, q.has("include") ? "include" : null,
      q.get("_fields") ? `_fields=${q.get("_fields")!.split(",").length}` : "all_fields", q.has("lang") ? `lang=${q.get("lang")}` : null,
    ].filter(Boolean).join(" ");
    console.warn(`[woo-request] slow ${method} ${u.pathname.replace(/^.*\/wc\/v3/, "")} ${ms}ms ${shape} items=${Array.isArray(out) ? out.length : "-"} wait=${waitedMs}ms store=${u.host} tenant=${who?.tenantId ?? "-"} lane=${lane}`);
  }
  // Step-by-step timing for the timing script (WOO_REQUEST_TRACE=1): the path and the
  // parameter NAMES only, never their values (a search value is the customer's words).
  if (process.env.WOO_REQUEST_TRACE === "1") {
    const u = new URL(url);
    console.log(`[woo-trace] ${method} ${u.pathname.replace(/^.*\/wc\/v3/, "")}?${[...u.searchParams.keys()].join(",")} ${ms}ms`);
  }
  if (method === "GET") rememberListed(url, out);
  return out;
}

registerAdapter(WooCommerceAdapter);
export default WooCommerceAdapter;
