/**
 * A card's reads side by side (2026-11-29, prod NE'A: get_product, then the variations, then the page's price, one
 * after another; three of the turn's cards passed the 2.5 s wait and none was shown). The page's price is read on the
 * card's URL and "was" price, which come from the product alone, so it starts with the variations, not after them.
 * The decision is the same as before: a product on sale in the API reads no page; a rules store's unreadable page
 * still shows "the price on the site".
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => {
  const h: any = { order: [] as string[], page: { state: "none" } as any, product: null as any };
  h.reset = () => { h.pageStarted = new Promise<void>((r) => { h.startPage = r; }); };
  h.reset();
  return h;
});
vi.mock("../services/connectors/integration-framework", () => ({
  registerAdapter: vi.fn(),
  executeAdapterTool: vi.fn(async (o: any) => {
    if (o.toolFunctionName === "woocommerce.get_product") { H.order.push("product"); return { ok: true, result: H.product }; }
    if (o.toolFunctionName === "woocommerce.list_product_variations") {
      H.order.push("variations:start");
      // The variations answer only once the page read has started (read after them, it never would: 300 ms, then on).
      const started = await Promise.race([H.pageStarted.then(() => true), new Promise((r) => setTimeout(() => r(false), 300))]);
      H.order.push(started ? "variations:end" : "variations:end-before-page");
      return { ok: true, result: [{ id: 2, attributes: [{ name: "גוון", option: "קריסטל" }], price: "120", regular_price: "120", stock_status: "instock" }] };
    }
    return { ok: false };
  }),
}));
vi.mock("../services/connectors/woo-listed-products", () => ({ recentlyListedWooProduct: () => null }));
vi.mock("../services/woo-rendered-price.service", async (orig) => ({
  ...((await orig()) as any),
  pagePriceFor: vi.fn(async (_raw: any, url: string) => {
    H.order.push(`page:${url}`);
    H.startPage();
    return H.page;
  }),
}));

import { readCard } from "../services/woo-chat-turn.service";
import { pagePriceFor } from "../services/woo-rendered-price.service";

const STORE = "https://chanivainberger.co.il";
const variable = (over: any = {}) => ({ id: 1013, name: "צללית/הייליטר נוזלי קרמי - Kiss me highlight", type: "variable", status: "publish", price: "120", regular_price: "120", sale_price: "", stock_status: "instock", permalink: `${STORE}/product/kiss-me-highlight/`, images: [], variations: [2], ...over });

beforeEach(() => { H.order = []; H.reset(); H.page = { state: "none" }; H.product = variable(); (pagePriceFor as any).mockClear(); });

describe("★ a card's variations and page price are read side by side", () => {
  it("★ the page is read while the variations are still being read (not after them)", async () => {
    const card = await readCard("t1", STORE, "ILS", "1013", null);
    expect(H.order).toEqual(["product", `page:${STORE}/product/kiss-me-highlight/`, "variations:start", "variations:end"]);
    expect(card?.variants.map((v: any) => v.title ?? v.option ?? v.name).length).toBe(1);
  });
  it("a discount from the page still lands on the card", async () => {
    H.page = { state: "discount", discount: { was: 120, now: 96 } };
    const card = await readCard("t1", STORE, "ILS", "1013", null);
    expect(card).toMatchObject({ price: "96", compareAtPrice: "120" });
  });
  it("a rules store whose page is unreadable: the price on the site, as before", async () => {
    H.page = { state: "unknown" };
    const card = await readCard("t1", STORE, "ILS", "1013", null);
    expect(card).toMatchObject({ price: null, compareAtPrice: null, priceOnSite: true });
  });
  it("a product the API already marks on sale reads no page", async () => {
    H.product = variable({ type: "simple", variations: [], price: "90", sale_price: "90", regular_price: "120", on_sale: true });
    const card = await readCard("t1", STORE, "ILS", "1013", null);
    expect(pagePriceFor).not.toHaveBeenCalled();
    expect(card).toMatchObject({ compareAtPrice: "120" });
  });
  it("a simple product: one page read, no variations read", async () => {
    H.product = variable({ type: "simple", variations: [] });
    await readCard("t1", STORE, "ILS", "1013", null);
    expect(H.order).toEqual(["product", `page:${STORE}/product/kiss-me-highlight/`]);
  });
});

describe("the options the shopper named (2026-12-15)", () => {
  it("the one in-stock variation for them is selected, with its price; a value the store lacks selects nothing", async () => {
    H.product = variable({ attributes: [{ name: "גוון", variation: true, options: ["קריסטל"] }] });
    const card = await readCard("t1", STORE, "ILS", "1013", null, null, { "גוון": "קריסטל" });
    expect(card?.selectedVariantId).toBe("2");
    expect(card?.selectedOptions).toBeUndefined();
    const none = await readCard("t1", STORE, "ILS", "1013", null, null, { "גוון": "זהב" });
    expect(none?.selectedVariantId).toBeNull();
    expect(none?.selectedOptions).toBeUndefined();
  });
});
