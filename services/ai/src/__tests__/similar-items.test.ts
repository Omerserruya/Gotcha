/**
 * Similar items from a product card (2026-12-03, Omer, async parity for the web chat): up to 6 products like the
 * card's, in stock, never itself, by meaning plus a shared category; a carousel in the conversation. Generic.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
vi.mock("../services/ai.service", async (orig) => ({ ...((await orig()) as any), generateEmbeddings: vi.fn(), generateResponse: vi.fn() }));
import { similarProductIds, _setProductIndexDeps } from "../services/product-index.service";
import { similarForWebchat, similarForShopify, similarResponse, validProductId, _setSimilarDeps } from "../services/similar-items.service";

const row = (productId: string, categories: string[], embedding: number[], stock = "instock") => ({ productId, title: `P${productId}`, categories, docText: "", docHash: "", embedding, priceSnapshot: "10", stockSnapshot: stock });
const ROWS = [
  row("1", ["נעליים", "סניקרס"], [1, 0, 0]),
  row("2", ["סניקרס"], [0.9, 0.1, 0]),
  row("3", ["סניקרס"], [0.2, 0.9, 0]),
  row("4", ["תיקים"], [0.95, 0.05, 0]),
  row("5", ["תיקים"], [0, 0, 1]),
  row("6", ["סניקרס"], [1, 0, 0], "outofstock"),
  ...Array.from({ length: 8 }, (_, i) => row(String(10 + i), ["סניקרס"], [0.5, 0.5, 0])),
];
const db = { list: vi.fn(async () => ROWS), hashes: vi.fn(), upsert: vi.fn(), updateSnapshots: vi.fn(), remove: vi.fn() } as any;

afterEach(() => { _setProductIndexDeps(); _setSimilarDeps(); });

describe("similarProductIds (the index)", () => {
  it("in stock, never itself, a shared category first by meaning, a close product of another category kept, at most 6", async () => {
    _setProductIndexDeps({ db });
    const r = await similarProductIds({ tenantId: "t", storeKey: "s", productId: "1" });
    expect(r.found).toBe(true);
    expect(r.ids).toHaveLength(6);
    expect(r.ids).not.toContain("1");
    expect(r.ids).not.toContain("6");
    expect(r.ids[0]).toBe("2");
    expect(r.ids).not.toContain("5");
  });
  it("a product not in the index: found false", async () => {
    _setProductIndexDeps({ db });
    expect(await similarProductIds({ tenantId: "t", storeKey: "s", productId: "999" })).toEqual({ found: false, ids: [] });
  });
});

describe("similarForWebchat / similarForShopify (the message)", () => {
  const record = { messageType: "woo_product_carousel", body: "2 products", metadata: { source: "ai_bot", commerce: { products: [{ productId: "2" }, { productId: "3" }] } } };
  it("a bad id is invalid; not in the index is not found; nothing left is none, and no message", async () => {
    const append = vi.fn();
    _setSimilarDeps({ wooStore: vi.fn(async () => ({ storeUrl: "https://s.example" })), similar: vi.fn(async () => ({ found: false, ids: [] })), append });
    const base = { tenantId: "t", conversationId: "c", channelAccountId: "ca", addToCartEnabled: true, lang: "he" };
    expect(await similarForWebchat({ ...base, productId: "abc" })).toEqual({ status: "invalid_product" });
    expect(await similarForWebchat({ ...base, productId: "1" })).toEqual({ status: "product_not_found" });
    _setSimilarDeps({ wooStore: vi.fn(async () => ({ storeUrl: "https://s.example" })), similar: vi.fn(async () => ({ found: true, ids: ["2"] })), wooCards: vi.fn(async () => null), append });
    expect(await similarForWebchat({ ...base, productId: "1" })).toEqual({ status: "none" });
    expect(append).not.toHaveBeenCalled();
  });
  it("found: the cards go into the conversation as the bot's WEBCHAT message; the language key falls back to none", async () => {
    const similar = vi.fn(async (o: any) => (o.storeKey.endsWith("|he") ? { found: false, ids: [] } : { found: true, ids: ["2", "3"] }));
    const wooCards = vi.fn(async () => record as any);
    const append = vi.fn(async () => ({ id: "m1" }));
    _setSimilarDeps({ wooStore: vi.fn(async () => ({ storeUrl: "https://s.example" })), similar, wooCards, append });
    const r = await similarForWebchat({ tenantId: "t", conversationId: "c", channelAccountId: "ca", productId: "1", addToCartEnabled: true, lang: "he" });
    expect(r).toEqual({ status: "sent", message: { id: "m1" } });
    expect(similar.mock.calls.map((c: any) => c[0].storeKey)).toEqual(["https://s.example|he", "https://s.example"]);
    expect((wooCards.mock.calls[0] as any)[2]).toBe("1");
    expect((append.mock.calls[0] as any)[2]).toBe("WEBCHAT");
  });
  it("Shopify: only active, available products, never the anchor; the message is SHOPIFY_LIVE_CHAT", async () => {
    const snap = (productId: string, o: any = {}) => ({ shopDomain: "s.myshopify.com", productId, title: `P${productId}`, available: true, status: "active", price: "10", currency: "ILS", productUrl: "https://s/p", ...o });
    const append = vi.fn(async (_t: string, _c: string, _ch: string, rec: any) => ({ id: "m2", rec }));
    _setSimilarDeps({
      similar: vi.fn(async () => ({ found: true, ids: ["1", "2", "3", "4"] })),
      shopifySnapshots: vi.fn(async () => ({ ok: true, data: [snap("2"), snap("3", { available: false }), snap("4", { status: "draft" })] })) as any,
      append,
    });
    const r: any = await similarForShopify({ tenantId: "t", conversationId: "c", channelAccountId: "ca", shopDomain: "s.myshopify.com", productId: "gid://shopify/Product/1", addToCartEnabled: false, allowUnpublished: false });
    expect(r.status).toBe("sent");
    expect((append.mock.calls[0] as any)[2]).toBe("SHOPIFY_LIVE_CHAT");
    expect(r.message.rec.metadata.shopify.products.map((p: any) => p.productId)).toEqual(["2"]);
    expect(r.message.rec.metadata.similarTo).toBe("1");
  });
  it("the HTTP shapes the widget reads", () => {
    expect(similarResponse({ status: "invalid_product" }, (m) => m)).toEqual({ status: 400, body: { error: "invalid_product" } });
    expect(similarResponse({ status: "product_not_found" }, (m) => m)).toEqual({ status: 404, body: { error: "product_not_found" } });
    expect(similarResponse({ status: "none" }, (m) => m)).toEqual({ status: 200, body: { data: { message: null, products: [] } } });
    expect(similarResponse({ status: "sent", message: { id: "m" } }, (m) => ({ seen: m.id }))).toEqual({ status: 200, body: { data: { message: { seen: "m" } } } });
    expect(validProductId("123")).toBe("123");
    expect(validProductId("gid://shopify/Product/9")).toBe("gid://shopify/Product/9");
    expect(validProductId("1; drop")).toBeNull();
  });
});
