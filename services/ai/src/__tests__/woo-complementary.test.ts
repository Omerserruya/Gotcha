/**
 * The web chat's "suggest complementary products" from the WooCommerce store
 * (2026-10-24). Pinned:
 *   - the setting is off by default and needs product cards on;
 *   - the tool has no CatalogTool row, so the gate has its own branch: allowed
 *     with no approval, never routed to the catalog lookup, and denied for an
 *     employee kept off WooCommerce;
 *   - the add-ons are the store's own cross-sells and upsells first, in the
 *     merchant's order, then in-stock products of OTHER kinds (accessories
 *     first, then the same audience); never the anchor's own kind, never a
 *     product already shown, never the anchor itself, nothing hidden, out of
 *     stock or unpublished; nothing that qualifies is nothing (2026-10-26);
 *   - the result is grounded like a search (cards), Shopify's cross-sell is
 *     hidden on a Woo turn, and a Woo catalogue read counts as "shown".
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
// The AI's cross-sell pick (cross-sell-pick.service), never a real model call here: a stub per test (default: no pick,
// which is the fallback's path).
const PICK = vi.hoisted(() => ({ fn: (async () => null) as (...a: any[]) => Promise<any> }));
vi.mock("../services/cross-sell-pick.service", async (orig) => ({ ...((await orig()) as any), aiRelatedPick: (...a: any[]) => PICK.fn(...a) }));
import { readFileSync } from "fs";
import { join } from "path";

const H = vi.hoisted(() => ({
  access: ["woocommerce"] as string[],
  products: {} as Record<string, any>,
  cats: null as any[] | null,
  reads: [] as Array<{ tool: string; args: any }>,
}));

vi.mock("../../../../packages/shared/src/lib/prisma", () => ({
  prisma: {
    tenantTool: { findFirst: vi.fn(async () => null), findUnique: vi.fn(async () => null) },
    tenantToolPermission: { findUnique: vi.fn(async () => null) },
    agentToolPermission: { findFirst: vi.fn(async () => null) },
    aIAgent: { findFirst: vi.fn(async () => ({ integrationAccess: H.access })) },
  },
}));
vi.mock("../services/connectors/integration-framework", () => ({
  loadConnection: vi.fn(),
  executeAdapterTool: async ({ toolFunctionName, args }: any) => {
    H.reads.push({ tool: toolFunctionName, args });
    if (toolFunctionName === "woocommerce.get_product") {
      const p = H.products[String(args.product_id)];
      return p ? { ok: true, result: p } : { ok: false, reason: "woocommerce_404" };
    }
    if (toolFunctionName === "woocommerce.list_products") {
      let list = Object.values(H.products);
      if (args.include) list = list.filter((p: any) => args.include.includes(String(p.id)));
      if (args.category) list = list.filter((p: any) => p.categories.some((c: any) => String(c.id) === String(args.category)));
      if (args.exclude) list = list.filter((p: any) => !args.exclude.includes(String(p.id)));
      if (args.in_stock) list = list.filter((p: any) => p.stock_status === "instock");
      return { ok: true, result: list.slice(0, args.per_page ?? 10) };
    }
    if (toolFunctionName === "woocommerce.list_product_categories") return H.cats ? { ok: true, result: H.cats } : { ok: false, reason: "unknown" };
    return { ok: false, reason: "unknown" };
  },
}));
vi.mock("../services/website-widget.service", () => ({ connectedWooStore: vi.fn() }));
vi.mock("../services/widget-promotions.service", () => ({ listActivePromotions: vi.fn() }));
vi.mock("../services/discovery-integration.service", () => ({ resolveWooCurrency: vi.fn() }));

import { evaluatePolicies, normalizeWebchatCommerce, WOO_COMPLEMENTARY_TOOL_NAME, prisma } from "@chatcenter/shared";
import { wooComplementaryProducts, WOO_COMPLEMENTARY_TOOL, WOO_TURN_HIDDEN_TOOLS } from "../services/woo-chat-turn.service";

const product = (id: number, o: any = {}) => ({
  id, name: `P${id}`, status: "publish", catalog_visibility: "visible", stock_status: "instock", purchasable: true,
  categories: [{ id: 7 }], cross_sell_ids: [], upsell_ids: [], ...o,
});

beforeEach(() => { H.access = ["woocommerce"]; H.reads = []; H.products = {}; H.cats = null; });

describe("the setting", () => {
  it("off by default; on only with product cards on", () => {
    expect(normalizeWebchatCommerce({}).suggestComplementary).toBe(false);
    expect(normalizeWebchatCommerce({ productMessagingEnabled: true, suggestComplementary: true }).suggestComplementary).toBe(true);
    expect(normalizeWebchatCommerce({ productMessagingEnabled: false, suggestComplementary: true }).suggestComplementary).toBe(false);
    expect(normalizeWebchatCommerce({ productMessagingEnabled: true, suggestComplementary: "yes" }).suggestComplementary).toBe(false);
  });
});

describe("★ the gate (no CatalogTool row by design)", () => {
  it("allowed with no approval, never routed to the catalog lookup", async () => {
    const r = await evaluatePolicies({ tenantId: "T", toolName: WOO_COMPLEMENTARY_TOOL_NAME, aiAgentId: "emp1" });
    expect(r.decision).toBe("ALLOW");
    expect((prisma as any).tenantTool.findFirst).not.toHaveBeenCalled();
  });

  it("denied for an employee kept off WooCommerce", async () => {
    H.access = ["hubspot"];
    const r = await evaluatePolicies({ tenantId: "T", toolName: WOO_COMPLEMENTARY_TOOL_NAME, aiAgentId: "emp1" });
    expect(r.decision).toBe("DENY");
  });

  it("the tool name is the gate's constant", () => {
    expect(WOO_COMPLEMENTARY_TOOL.function.name).toBe(WOO_COMPLEMENTARY_TOOL_NAME);
    expect(WOO_COMPLEMENTARY_TOOL_NAME).toBe("woocommerce.complementary_products");
  });
});

describe("★ what goes with the chosen product", () => {
  it("cross-sells then upsells, in the merchant's order, and only those (2026-11-24: no fill)", async () => {
    H.products = {
      1: product(1, { cross_sell_ids: [5, 3], upsell_ids: [4] }),
      3: product(3), 4: product(4), 5: product(5),
      6: product(6), 9: product(9, { categories: [{ id: 8 }] }),
    };
    const r = await wooComplementaryProducts("T", "1");
    expect(r.ok && r.result.map((p: any) => p.id)).toEqual([5, 3, 4]);
    expect(r.ok && r.sources).toEqual({ linked: 3, otherKinds: 0, picked: null });
  });

  it("never the anchor, nothing hidden, out of stock or unpublished", async () => {
    H.products = {
      1: product(1, { cross_sell_ids: [1, 2, 3, 4] }),
      2: product(2, { stock_status: "outofstock" }),
      3: product(3, { catalog_visibility: "hidden" }),
      4: product(4, { status: "draft" }),
      5: product(5, { stock_status: "outofstock" }),
    };
    const r = await wooComplementaryProducts("T", "1");
    expect(r.ok && r.result).toEqual([]);
  });

  it("★ no same-category substitutes in the fallback (urban, 2026-10-26: nothing linked, and the old fallback gave the trench other coats)", async () => {
    // urban's tree: Clothing > Jackets & Coats / Shirts; Accessories; Women and Men across them.
    H.cats = [
      { id: 48, name: "Clothing", parent: 0 }, { id: 54, name: "Jackets &amp; Coats", parent: 48 }, { id: 50, name: "Shirts", parent: 48 },
      { id: 56, name: "Accessories", parent: 0 }, { id: 57, name: "Women", parent: 0 }, { id: 58, name: "Men", parent: 0 },
    ];
    const c = (...ids: number[]) => ({ categories: ids.map((id) => ({ id })) });
    H.products = {
      364: product(364, c(54, 57)), // Cotton Trench Coat: the anchor
      329: product(329, c(54, 57, 58)), 343: product(343, c(54, 57, 58)), // other coats
      140: product(140, c(50, 57, 58)), 117: product(117, c(50, 58)), // shirts: another kind
      425: product(425, c(56, 57)), 429: product(429, c(56, 57, 58)), 443: product(443, c(56, 58)), // accessories
      440: product(440, { ...c(56, 57, 58), stock_status: "outofstock" }),
    };
    // No AI pick (the stub fails): the accessories only, never the general fill (2026-11-24).
    const r: any = await wooComplementaryProducts("T", "364");
    const ids = r.result.map((p: any) => p.id);
    expect(ids.some((id: number) => [329, 343].includes(id))).toBe(false);
    // The trench is Women's: never the Men-only belt (Omer 2026-10-28, a bag for her got men's trousers).
    expect(ids).toEqual([425, 429]);
    expect(r.sources.picked).toBe("fallback");
    // The AI's pick: only candidates count (a coat it names is no candidate, so it is dropped), in its order.
    PICK.fn = async () => ({ ids: ["140", "329", "425"], source: "ai" });
    const ai: any = await wooComplementaryProducts("T", "364");
    expect(ai.result.map((p: any) => p.id)).toEqual([140, 425]);
    expect(ai.sources.picked).toBe("ai");
    PICK.fn = async () => null;
    // Already shown as an alternative: never an add-on.
    expect((await wooComplementaryProducts("T", "364", 4, { exclude: ["425"] }) as any).result.map((p: any) => p.id)).not.toContain(425);
  });

  it("only the anchor's kind in the store: nothing, not substitutes; no tree: none of the anchor's categories", async () => {
    H.cats = [{ id: 48, name: "Clothing", parent: 0 }, { id: 54, name: "Coats", parent: 48 }];
    H.products = { 1: product(1, { categories: [{ id: 54 }] }), 2: product(2, { categories: [{ id: 54 }] }) };
    expect((await wooComplementaryProducts("T", "1") as any).result).toEqual([]);
    H.cats = null;
    H.products = { 1: product(1), 2: product(2), 9: product(9, { categories: [{ id: 8 }] }), 3: product(3, { categories: [] }) };
    // Another kind, not an accessory: no fill without the AI's pick; the AI may take it.
    expect((await wooComplementaryProducts("T", "1") as any).result).toEqual([]);
    PICK.fn = async () => ({ ids: ["9"], source: "ai" });
    expect((await wooComplementaryProducts("T", "1") as any).result.map((p: any) => p.id)).toEqual([9]);
    PICK.fn = async () => null;
    expect((await wooComplementaryProducts("T", "3") as any).result).toEqual([]);
  });

  it("a non-numeric id or a product not in the store is refused, without a list read", async () => {
    expect((await wooComplementaryProducts("T", "abc")).ok).toBe(false);
    expect((await wooComplementaryProducts("T", "404")).ok).toBe(false);
    expect(H.reads.some((x) => x.tool === "woocommerce.list_products")).toBe(false);
  });
});

describe("the surface around it", () => {
  it("Shopify's catalogue, cross-sell included, is not the Woo store's", () => {
    expect(WOO_TURN_HIDDEN_TOOLS.has("shopify.complementary_products")).toBe(true);
  });

  it("its result is grounded like a search, and Woo reads count as shown", () => {
    // Source checks: the module pulls in every adapter at import.
    const src = readFileSync(join(__dirname, "../services/discovery-integration.service.ts"), "utf-8");
    const provider = src.slice(src.indexOf("export function productSearchProviderOf"), src.indexOf("export function isProductSearchTool"));
    expect(provider).toMatch(/case "woocommerce\.complementary_products":\s*return "woocommerce";/);
    const recorder = src.slice(src.indexOf("export async function recordDiscoverySearchOutcome"));
    expect(recorder).toContain('t.tool === "woocommerce.list_products" || t.tool === "woocommerce.get_product"');
    expect(src).toMatch(/\/\(\^\|\\\.\)complementary_products\$\//);
  });
});

describe("★ bought together (Instagram plan item 1)", () => {
  const KEY = "https://shop.example|he";
  const pair = (partnerId: string, confidence: number, storeKey = KEY) => ({ storeKey, productId: "1", partnerId, together: 5, anchorOrders: 10, confidence, lift: 2 });
  const lookup = (rows: any[]) => vi.fn(async (_t: string, storeKey: string | null) => rows.filter((r) => r.storeKey === storeKey));
  const store = async () => KEY;
  it("after the merchant's links and before the inferred kinds: in stock, the most frequent first, marked with its share", async () => {
    H.products = { "1": product(1), "2": product(2, { categories: [{ id: 9 }] }), "3": product(3, { stock_status: "outofstock" }), "4": product(4, { categories: [{ id: 9 }] }) };
    const together = lookup([pair("4", 0.6), pair("3", 0.5), pair("2", 0.3)]);
    const got: any = await wooComplementaryProducts("T", "1", 3, { together, wooStoreKey: store });
    expect(got.result.map((p: any) => [p.id, p.recommendation_source, p.bought_together_share])).toEqual([[4, "bought_together", 60], [2, "bought_together", 30]]);
    expect(got.sources).toMatchObject({ linked: 0, boughtTogether: 2 });
    expect(together.mock.calls[0]).toEqual(["T", KEY, "1", 6]); // 3 wanted, the anchor skipped, 2 spare
  });
  it("★ only the store connected now: a pair counted for an earlier store is never offered; no Woo store, no lookup", async () => {
    H.products = { "1": product(1), "4": product(4, { categories: [{ id: 9 }] }) };
    const old = lookup([pair("4", 0.9, "https://old-shop.example")]);
    const got: any = await wooComplementaryProducts("T", "1", 3, { together: old, wooStoreKey: store });
    expect(got.result?.some?.((p: any) => p.recommendation_source === "bought_together") ?? false).toBe(false);
    const never = vi.fn(async () => [pair("4", 0.9)]);
    await wooComplementaryProducts("T", "1", 3, { together: never, wooStoreKey: async () => null });
    expect(never).not.toHaveBeenCalled();
  });
  it("★ the anchor's audience: a men's product never gets a women's partner, one for no one in particular is fine", async () => {
    H.cats = [{ id: 20, name: "Men", parent: 0 }, { id: 21, name: "Women", parent: 0 }, { id: 7, name: "Hoodies", parent: 30 }, { id: 9, name: "Hats", parent: 30 }];
    H.products = { "1": product(1, { categories: [{ id: 7 }, { id: 20 }] }), "4": product(4, { categories: [{ id: 9 }, { id: 21 }] }), "2": product(2, { categories: [{ id: 9 }, { id: 20 }] }), "5": product(5, { categories: [{ id: 9 }] }) };
    const got: any = await wooComplementaryProducts("T", "1", 3, { together: lookup([pair("4", 0.7), pair("2", 0.5), pair("5", 0.3)]), wooStoreKey: store });
    expect(got.result.map((p: any) => p.id)).toEqual([2, 5]);
  });
  it("★ a new product with no pairs of its own: products of the kinds bought with its kind, marked as such, no share", async () => {
    H.products = { "1": product(1), "8": product(8, { categories: [{ id: 9 }] }) };
    const kinds = vi.fn(async () => ["8"]);
    const got: any = await wooComplementaryProducts("T", "1", 3, { together: lookup([]), kinds, wooStoreKey: store });
    expect(got.result.map((p: any) => [p.id, p.recommendation_source, "bought_together_share" in p])).toEqual([[8, "bought_together_kind", false]]);
    expect(kinds.mock.calls[0].slice(0, 3)).toEqual(["T", KEY, "1"]);
    expect(got.sources).toMatchObject({ boughtTogetherKind: 1 });
    expect(got.sources.boughtTogether).toBeUndefined();
    const notCalled = vi.fn(async () => ["8"]);
    await wooComplementaryProducts("T", "1", 3, { together: lookup([pair("8", 0.5)]), kinds: notCalled, wooStoreKey: store });
    expect(notCalled).not.toHaveBeenCalled();
  });
  it("a share under 1 % is not stated at all (never 0 %)", async () => {
    H.products = { "1": product(1), "4": product(4, { categories: [{ id: 9 }] }) };
    const got: any = await wooComplementaryProducts("T", "1", 3, { together: lookup([pair("4", 0.004)]), wooStoreKey: store });
    expect(got.result[0].recommendation_source).toBe("bought_together");
    expect("bought_together_share" in got.result[0]).toBe(false);
  });
  it("the merchant's own links win; no pairs, or none in stock: the inferred kinds as before", async () => {
    H.products = { "1": product(1, { cross_sell_ids: [5] }), "5": product(5), "4": product(4) };
    const together = lookup([pair("4", 0.9)]);
    expect(((await wooComplementaryProducts("T", "1", 3, { together, wooStoreKey: store })) as any).result.map((p: any) => p.id)).toEqual([5]);
    expect(together).not.toHaveBeenCalled();
    H.products = { "1": product(1), "4": product(4, { stock_status: "outofstock" }) };
    const none: any = await wooComplementaryProducts("T", "1", 3, { together: lookup([pair("4", 0.9)]), wooStoreKey: store });
    expect(none.result?.some?.((p: any) => p.recommendation_source === "bought_together") ?? false).toBe(false);
  });
});
