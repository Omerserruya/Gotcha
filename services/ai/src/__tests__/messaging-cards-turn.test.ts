/**
 * ★ Product cards on Instagram and Messenger (2026-12-14): the widget's Woo cards, with the channel's carousel beside.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
const H = vi.hoisted(() => ({ conv: null as any, store: { storeUrl: "https://shop.example" } as any, built: null as any }));
vi.mock("@chatcenter/shared", async (orig) => ({
  ...(await orig<any>()),
  prisma: { conversation: { findFirst: vi.fn(async () => H.conv) } },
}));
vi.mock("../services/website-widget.service", () => ({ connectedWooStore: vi.fn(async () => H.store) }));
vi.mock("../services/woo-chat-turn.service", () => ({
  shownProducts: vi.fn(async () => []),
  buildWooCards: vi.fn(async () => H.built),
}));
vi.mock("../services/card-button-line.service", () => ({ cardButtonLines: vi.fn(async () => new Map([["11", "נטה נייבי 💙"]])) }));
import { cardSubtitle, channelCardsFor, prepareMessagingCardsTurn, messagingCardsEnabled, messagingCardsOn } from "../services/messaging-cards-turn.service";
import { connectedWooStore } from "../services/website-widget.service";
import { MAX_CAROUSEL_ITEMS } from "@chatcenter/shared";

const woo = (x: Record<string, unknown> = {}) => ({ productId: "11", title: "מכנסי נטה נייבי", price: "120.00", currency: "ILS", available: true, imageUrl: "https://shop.example/11.jpg", productUrl: "https://shop.example/product/nata/", ...x }) as any;

beforeEach(() => {
  H.conv = { channel: "INSTAGRAM", channelAccountId: "ca1" };
  H.store = { storeUrl: "https://shop.example" };
  H.built = { cards: [woo()], record: { messageType: "woo_product", body: "מכנסי נטה נייבי", metadata: { source: "ai_bot", commerce: { kind: "woo_commerce" } } } };
  process.env.MESSAGING_CARDS = "on";
  delete process.env.MESSAGING_CARDS_TENANTS;
});

describe("★ cardSubtitle: price and stock from the store only", () => {
  it("Hebrew and English, the currency's sign, a whole price without decimals", () => {
    expect(cardSubtitle(woo())).toBe("₪120 · במלאי");
    expect(cardSubtitle(woo({ title: "Nata pants", price: "99.5", currency: "USD", available: false }))).toBe("$99.50 · Out of stock");
  });
  it("price on the site, a 'from' price, no price at all; never a dash", () => {
    expect(cardSubtitle(woo({ priceOnSite: true }))).toBe("המחיר באתר · במלאי");
    expect(cardSubtitle(woo({ priceFrom: true }))).toBe("החל מ₪120 · במלאי");
    expect(cardSubtitle(woo({ price: null, available: false }))).toBe("אזל מהמלאי");
    for (const s of [cardSubtitle(woo({ priceFrom: true })), cardSubtitle(woo({ title: "Nata", priceFrom: true }))]) expect(s).not.toMatch(/[־‐-―-]/);
  });
});

describe("★ channelCardsFor", () => {
  it("the brand line on the button, the page as the link", async () => {
    expect(await channelCardsFor("t1", [woo()])).toEqual([{ title: "מכנסי נטה נייבי", subtitle: "₪120 · במלאי", imageUrl: "https://shop.example/11.jpg", url: "https://shop.example/product/nata/", button: "נטה נייבי 💙" }]);
  });
  it("lines too slow: the cards go now with no line (the template then uses the title cut to 20)", async () => {
    const slow = vi.fn(() => new Promise<Map<string, string>>((r) => setTimeout(() => r(new Map([["11", "late"]])), 200)));
    const t0 = Date.now();
    const out = await channelCardsFor("t1", [woo()], slow as any, 20);
    expect(Date.now() - t0).toBeLessThan(150);
    expect(out[0].button).toBeNull();
  });
});

describe("★ prepareMessagingCardsTurn", () => {
  it("an Instagram DM with a Woo store: staging adds the channel's cards beside the widget's payload", async () => {
    const turn = await prepareMessagingCardsTurn({ tenantId: "t1", conversationId: "c1" });
    expect(turn?.channelAccountId).toBe("ca1");
    const r = await turn!.sendShopifyProducts({ products: [{ productId: "11" }] } as any);
    expect(r).toEqual({ ok: true, products: [{ title: "מכנסי נטה נייבי", price: "120.00", currency: "ILS", available: true }] });
    expect(turn!.staged[0].messageType).toBe("woo_product");
    expect((turn!.staged[0].metadata as any).commerce).toEqual({ kind: "woo_commerce" });
    expect((turn!.staged[0].metadata as any).channelCards[0]).toMatchObject({ subtitle: "₪120 · במלאי", button: "נטה נייבי 💙" });
  });
  it("★ WhatsApp too (2026-12-14), at most 2 cards (Omer 12-15); Instagram keeps the carousel's size", async () => {
    H.conv = { channel: "WHATSAPP", channelAccountId: "ca4" };
    const wa = await prepareMessagingCardsTurn({ tenantId: "t1", conversationId: "c1" });
    expect(wa?.channelAccountId).toBe("ca4");
    expect(wa?.carouselSize).toBe(2);
    H.conv = { channel: "INSTAGRAM", channelAccountId: "ca1" };
    expect((await prepareMessagingCardsTurn({ tenantId: "t1", conversationId: "c1" }))?.carouselSize).toBe(MAX_CAROUSEL_ITEMS);
  });
  it("Messenger too; the widget, no store or the switch off: null", async () => {
    H.conv = { channel: "MESSENGER", channelAccountId: "ca2" };
    expect(await prepareMessagingCardsTurn({ tenantId: "t1", conversationId: "c1" })).not.toBeNull();
    vi.mocked(connectedWooStore).mockClear();
    for (const ch of ["WEBCHAT", "VOICE"]) {
      H.conv = { channel: ch, channelAccountId: "ca3" };
      expect(await prepareMessagingCardsTurn({ tenantId: "t1", conversationId: "c1" })).toBeNull();
    }
    // The channel decides first: the widget and a call never reach the store read.
    expect(connectedWooStore).not.toHaveBeenCalled();
    H.conv = { channel: "INSTAGRAM", channelAccountId: "ca1" };
    H.store = null;
    expect(await prepareMessagingCardsTurn({ tenantId: "t1", conversationId: "c1" })).toBeNull();
    H.store = { storeUrl: "https://shop.example" };
    process.env.MESSAGING_CARDS = "off";
    expect(await prepareMessagingCardsTurn({ tenantId: "t1", conversationId: "c1" })).toBeNull();
  });
  it("no product the store knows: the engine is told why, nothing staged", async () => {
    H.built = { reason: "no_products: pass the product_id from a search result" };
    const turn = await prepareMessagingCardsTurn({ tenantId: "t1", conversationId: "c1" });
    expect(await turn!.sendShopifyProducts({ products: [{ productId: "x" }] } as any)).toEqual({ ok: false, reason: "no_products: pass the product_id from a search result" });
    expect(turn!.staged).toEqual([]);
  });
});

describe("★ cards are opt-in (Supervisor 2026-12-14)", () => {
  it("unset or anything but on: off for every tenant, and the turn never reads the conversation", async () => {
    for (const v of [undefined, "", "off", "true", "yes"]) {
      const env = { ...(v === undefined ? {} : { MESSAGING_CARDS: v }) } as NodeJS.ProcessEnv;
      expect(messagingCardsOn(env)).toBe(false);
      expect(messagingCardsEnabled("t1", env)).toBe(false);
    }
    delete process.env.MESSAGING_CARDS;
    expect(await prepareMessagingCardsTurn({ tenantId: "t1", conversationId: "c1" })).toBeNull();
    vi.mocked(connectedWooStore).mockClear();
    expect(connectedWooStore).not.toHaveBeenCalled();
  });
  it("on with a tenant list: only the listed tenants; on with no list: every tenant", async () => {
    const env = { MESSAGING_CARDS: "on", MESSAGING_CARDS_TENANTS: "t1, t2" } as NodeJS.ProcessEnv;
    expect(messagingCardsEnabled("t1", env)).toBe(true);
    expect(messagingCardsEnabled("t3", env)).toBe(false);
    expect(messagingCardsEnabled("t3", { MESSAGING_CARDS: " ON " } as NodeJS.ProcessEnv)).toBe(true);
    expect(messagingCardsEnabled("", { MESSAGING_CARDS: "on" } as NodeJS.ProcessEnv)).toBe(false);
    process.env.MESSAGING_CARDS_TENANTS = "other";
    expect(await prepareMessagingCardsTurn({ tenantId: "t1", conversationId: "c1" })).toBeNull();
    process.env.MESSAGING_CARDS_TENANTS = "t1";
    expect(await prepareMessagingCardsTurn({ tenantId: "t1", conversationId: "c1" })).not.toBeNull();
  });
});
