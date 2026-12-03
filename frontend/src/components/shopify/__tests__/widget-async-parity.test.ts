/**
 * ★★ Async parity in the web chat widget (Omer, 03.12), in the REAL bundle:
 *
 *   1. A discount pill on a product card's picture: "{n}% הנחה", whole percent
 *      rounded down, none under 5%.
 *   2. Quick replies: a bot message's `quickReplies: string[]` (Backend's
 *      contract, 03.12) as chips under the LATEST message only, while the
 *      visitor has sent nothing after it; a tap sends the words and the chips go.
 *
 * The harness is widget-visitor-images.test.ts's, with product messages.
 * ⚠ Every host call is a mock: nothing is sent.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";

const WIDGET_SOURCE = fs.readFileSync(path.resolve(__dirname, "../../../../public/widget/gotcha-shopify-chat.js"), "utf8");

const flush = () => new Promise((r) => setTimeout(r, 20));

function product(overrides: Record<string, unknown> = {}) {
  return {
    productId: "111", handle: "cloud-pro", title: "Cloud Pro Runner",
    imageUrl: "https://cdn.shopify.com/s/files/1/x.jpg",
    productUrl: "https://demo.myshopify.com/products/cloud-pro",
    currency: "USD", price: "120.00", compareAtPrice: "150.00",
    available: true, published: true, selectedVariantId: null, optionNames: [],
    variants: [{ variantId: "9001", title: "Default", price: "120.00", compareAtPrice: "150.00", available: true, options: [], requiresSellingPlan: false }],
    ...overrides,
  };
}

/** One price pair on a product with one variant. */
const priced = (price: string | null, compareAtPrice: string | null, extra: Record<string, unknown> = {}) =>
  product({
    price, compareAtPrice,
    variants: [{ variantId: "9001", title: "Default", price, compareAtPrice, available: true, options: [], requiresSellingPlan: false }],
    ...extra,
  });

const productMessage = (products: unknown[], id = "p1") => ({
  id, direction: "OUTBOUND", body: "This one", messageType: "shopify_product",
  author: "Store Assistant", authorKind: "ai", createdAt: new Date().toISOString(),
  commerce: { addToCartEnabled: true, products },
});

interface Opts {
  language?: "en" | "he";
  messages?: unknown[];
  /** Pushed messages through a stubbed socket (handlers["visitor:message"]). */
  socket?: boolean;
  status?: string;
}

async function boot(o: Opts = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: "open" });
  const storeData: Record<string, string> = { session: "conv1", conversation: "conv1", token: "secret" };
  const post = vi.fn(async (p: string, _body?: unknown) =>
    p.endsWith("/conversation")
      ? { data: { conversationId: "conv1", status: o.status ?? "OPEN", isHandedOver: false, messages: o.messages ?? [] } }
      : { data: {} },
  );
  const get = vi.fn(async () => ({ data: { conversationId: "conv1", isHandedOver: false, messages: o.messages ?? [] } }));
  const lang = o.language ?? "en";
  const state: any = {
    api: "https://dev.gotcha.co.il", assets: "https://dev.gotcha.co.il", apiPath: "/api/embedded-chat",
    context: { pageType: "page", productHandle: null, locale: lang }, availability: "online",
    store: { get: (k: string) => storeData[k] ?? null, set: (k: string, v: string) => { storeData[k] = v; }, del: (k: string) => { delete storeData[k]; } },
    post, get, shadow, setUnread: vi.fn(), onOpened: vi.fn(), onClosed: vi.fn(),
    ...(o.socket ? { socketAuth: () => ({ webchatToken: "secret", conversationId: "conv1" }), normalize: (list: any[]) => list } : {}),
    widget: {
      appearance: { primaryColor: "#111827", contrastColor: "#ffffff", logoUrl: null, avatarUrl: null, launcherIcon: "chat", launcherPosition: "right", cornerRadius: 20, language: lang, direction: "auto", showPoweredBy: true },
      welcome: { headline: "Hi there", subline: "", assistantName: "Store Assistant", suggestedQuestions: [] },
      offline: { active: false, message: "", behavior: "ai", formFields: [], consentRequired: false, consentText: "" },
      features: { humanHandoff: true, productMessaging: true, addToCart: true },
      ux: { look: "gotcha" },
      brand: { name: "Amazonas", initial: "A" },
    },
  };
  const app = (window as any).__gotchaShopifyChatApp(state);
  app.open();
  await flush();
  return { app, shadow, post };
}

beforeEach(() => {
  document.body.innerHTML = "";
  (window as any).matchMedia = vi.fn().mockImplementation((q: string) => ({ matches: false, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }));
  delete (window as any).io;
  (0, eval)(WIDGET_SOURCE);
});

const all = (h: { shadow: ShadowRoot }, sel: string) => Array.from(h.shadow.querySelectorAll(sel)) as HTMLElement[];
const badges = (h: { shadow: ShadowRoot }) => all(h, ".disc").map((b) => b.textContent);

describe("★★ 1. the discount pill on the picture's corner", () => {
  it("★★ compareAtPrice over price: \"20% off\" ON the picture, beside the image, not in the price row", async () => {
    const h = await boot({ messages: [productMessage([priced("120.00", "150.00")])] });
    expect(badges(h)).toEqual(["20% off"]);
    const pill = h.shadow.querySelector(".disc")!;
    expect(pill.parentElement!.className).toBe("card-mw");
    expect(pill.parentElement!.querySelector("img.card-im")).toBeTruthy();
    expect(h.shadow.querySelector(".card-pr .disc")).toBeNull();
    // The struck-through price stays where it was.
    expect(h.shadow.querySelector(".card-pr .pr-was")!.textContent).toContain("150");
  });

  it("★★ Hebrew: \"{n}% הנחה\" (Omer's words)", async () => {
    const h = await boot({ language: "he", messages: [productMessage([priced("120.00", "150.00")])] });
    expect(badges(h)).toEqual(["20% הנחה"]);
  });

  it("★★ rounded DOWN: 24.8% reads 24, and 120 of 150 is 20, never the float's 19", async () => {
    const h = await boot({ messages: [productMessage([priced("100.00", "133.00"), priced("120", "150"), priced("70.00", "100.00")])] });
    expect(badges(h)).toEqual(["24% off", "20% off", "30% off"]);
  });

  it("★★ none under 5%: 4.9% has no pill, exactly 5% has one", async () => {
    const h = await boot({ messages: [productMessage([priced("95.10", "100.00"), priced("95.00", "100.00")])] });
    expect(badges(h)).toEqual(["5% off"]);
  });

  it("★ no sale, no pill: no compareAtPrice, an equal one, a lower one, or a price on the site", async () => {
    const h = await boot({
      messages: [productMessage([
        priced("120.00", null), priced("120.00", "120.00"), priced("150.00", "120.00"),
        priced(null, null, { priceOnSite: true }),
      ])],
    });
    expect(all(h, ".card")).toHaveLength(4);
    expect(badges(h)).toEqual([]);
  });

  it("★ the CHOSEN variant's prices decide, not the product's", async () => {
    const p = product({
      price: "120.00", compareAtPrice: "150.00",
      variants: [{ variantId: "9001", title: "Default", price: "90.00", compareAtPrice: "100.00", available: true, options: [], requiresSellingPlan: false }],
    });
    const h = await boot({ messages: [productMessage([p])] });
    expect(badges(h)).toEqual(["10% off"]);
  });

  it("★ a card with no picture keeps its tile and the pill sits on it", async () => {
    const h = await boot({ messages: [productMessage([priced("120.00", "150.00", { imageUrl: null })])] });
    expect(h.shadow.querySelector(".card-mw > div.card-im")).toBeTruthy();
    expect(badges(h)).toEqual(["20% off"]);
  });

  it("★ a broken picture leaves the tile, so the pill keeps its corner", async () => {
    const h = await boot({ messages: [productMessage([priced("120.00", "150.00")])] });
    const img = h.shadow.querySelector("img.card-im")!;
    img.dispatchEvent(new Event("error"));
    expect(h.shadow.querySelector("img.card-im")).toBeNull();
    expect(h.shadow.querySelector(".card-mw > div.card-im")).toBeTruthy();
    expect(badges(h)).toEqual(["20% off"]);
  });

  it("★ RTL and LTR: the pill holds the leading corner by a logical property, never left or right", () => {
    const css = WIDGET_SOURCE.match(/"\.disc\{[^"]*"\s*\+\s*"[^"]*"/)![0];
    expect(css).toContain("inset-inline-start:6px");
    expect(css).not.toMatch(/(^|[{;])(left|right):/);
  });

  it("★ the old \"-20%\" tag in the price row is gone (one statement of the discount)", async () => {
    const h = await boot({ messages: [productMessage([priced("120.00", "150.00")])] });
    expect(h.shadow.querySelector(".tag-sale")).toBeNull();
    expect(h.shadow.querySelector(".card-pr")!.textContent).not.toContain("%");
  });
});

describe("★★ 2. quick replies under the latest bot message", () => {
  let handlers: Record<string, any>;
  beforeEach(() => {
    handlers = {};
    (window as any).io = vi.fn(() => ({ on: (ev: string, fn: any) => { handlers[ev] = fn; }, io: { on: vi.fn() }, connected: false, disconnect: vi.fn(), close: vi.fn() }));
  });
  const bot = (id: string, at: string, extra: Record<string, unknown> = {}) => ({
    id, direction: "OUTBOUND", body: "Which size?", messageType: "text", author: "Store Assistant", authorKind: "ai", createdAt: at, ...extra,
  });
  const visitor = (id: string, at: string, body: string) => ({ id, direction: "INBOUND", body, messageType: "text", createdAt: at });
  const chips = (h: { shadow: ShadowRoot }) => all(h, ".qr button").map((b) => b.textContent);
  const push = async (m: unknown) => { handlers["visitor:message"]({ conversationId: "conv1", message: m }); await flush(); };
  const sent = (post: ReturnType<typeof vi.fn>) => post.mock.calls.filter((c) => String(c[0]).endsWith("/message")).map((c) => (c[1] as any).body);

  it("★★ chips under the latest bot message, in the server's order, with the welcome questions' look", async () => {
    const h = await boot({ messages: [bot("b1", "2026-12-03T10:00:00Z", { quickReplies: ["S", "M", "L"] })] });
    expect(chips(h)).toEqual(["S", "M", "L"]);
    for (const b of all(h, ".qr button")) {
      expect(b.classList.contains("sug-b")).toBe(true);
      expect(b.getAttribute("type")).toBe("button");
    }
    // Below the bubble it belongs to, in the same list.
    const list = h.shadow.querySelector(".msgs")!;
    expect(list.lastElementChild!.className).toBe("qr");
  });

  it("★★ a tap sends the chip's words as the visitor's message, and every chip is gone at once", async () => {
    const h = await boot({ socket: true, messages: [bot("b1", "2026-12-03T10:00:00Z", { quickReplies: ["Size M", "Size L"] })] });
    (all(h, ".qr button")[1]).click();
    await flush();
    expect(sent(h.post)).toEqual(["Size L"]);
    expect(chips(h)).toEqual([]);
    // Its echo comes back: still none; the bot's next options are its own.
    await push(visitor("v1", "2026-12-03T10:00:05Z", "Size L"));
    expect(chips(h)).toEqual([]);
    await push(bot("b2", "2026-12-03T10:00:09Z", { quickReplies: ["Yes", "No"] }));
    expect(chips(h)).toEqual(["Yes", "No"]);
  });

  it("★★ once the visitor has written after it, an older message's chips never come back", async () => {
    const h = await boot({ messages: [
      bot("b1", "2026-12-03T10:00:00Z", { quickReplies: ["S", "M"] }),
      visitor("v1", "2026-12-03T10:00:05Z", "Actually, do you ship to Eilat?"),
    ] });
    expect(chips(h)).toEqual([]);
  });

  it("★★ only the LATEST message: a later bot message without options hides the earlier one's", async () => {
    const h = await boot({ messages: [
      bot("b1", "2026-12-03T10:00:00Z", { quickReplies: ["S", "M"] }),
      bot("b2", "2026-12-03T10:00:02Z"),
    ] });
    expect(chips(h)).toEqual([]);
  });

  it("★★ typing your own answer hides them too (the visitor sent something after it)", async () => {
    const h = await boot({ socket: true, messages: [bot("b1", "2026-12-03T10:00:00Z", { quickReplies: ["S", "M"] })] });
    const ta = h.shadow.querySelector("textarea") as HTMLTextAreaElement;
    ta.value = "XL please";
    ta.dispatchEvent(new Event("input"));
    (h.shadow.querySelector("form.cmp") as HTMLFormElement).dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(chips(h)).toEqual([]);
  });

  it("★★ a pushed message (the proactive follow-up too) brings its chips live", async () => {
    const h = await boot({ socket: true, messages: [bot("b1", "2026-12-03T10:00:00Z")] });
    expect(chips(h)).toEqual([]);
    await push(bot("b2", "2026-12-03T10:05:00Z", { quickReplies: ["Show me", "No thanks"] }));
    expect(chips(h)).toEqual(["Show me", "No thanks"]);
  });

  it("★ the field from the message's metadata reads the same", async () => {
    const h = await boot({ messages: [bot("b1", "2026-12-03T10:00:00Z", { metadata: { quickReplies: ["Yes", "No"] } })] });
    expect(chips(h)).toEqual(["Yes", "No"]);
  });

  it("★ guarded: trimmed, empty and over-40 dropped, non-strings dropped, at most 6", async () => {
    const long = "x".repeat(41);
    const h = await boot({ messages: [bot("b1", "2026-12-03T10:00:00Z", {
      quickReplies: ["  a  ", "", "   ", long, 7, null, { label: "obj" }, "b", "c", "d", "e", "f", "g", "x".repeat(40)],
    })] });
    expect(chips(h)).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

  it.each([
    ["not an array", "S,M,L"],
    ["an object", { S: "S" }],
    ["absent", undefined],
  ])("★ %s: no chips, and nothing else changes", async (_n, quickReplies) => {
    const h = await boot({ messages: [bot("b1", "2026-12-03T10:00:00Z", { quickReplies })] });
    expect(h.shadow.querySelector(".qr")).toBeNull();
    expect(all(h, ".bub").map((b) => b.textContent)).toEqual(["Which size?"]);
  });

  it("★ a visitor's message never draws chips, whatever it carries", async () => {
    const h = await boot({ messages: [{ ...visitor("v1", "2026-12-03T10:00:00Z", "hi"), quickReplies: ["S"] }] });
    expect(chips(h)).toEqual([]);
  });

  it("★ an ended conversation: no chips", async () => {
    const h = await boot({ status: "CLOSED", messages: [bot("b1", "2026-12-03T10:00:00Z", { quickReplies: ["S", "M"] })] });
    expect(chips(h)).toEqual([]);
  });

  it("★ each chip reads in its own language: a Hebrew chip is rtl in an English widget", async () => {
    const h = await boot({ messages: [bot("b1", "2026-12-03T10:00:00Z", { quickReplies: ["מידה M", "Size L"] })] });
    const [he, en] = all(h, ".qr button");
    expect(he.getAttribute("dir")).toBe("rtl");
    expect(en.getAttribute("dir")).not.toBe("rtl");
  });

  it("★ the chip's words are text, never markup", async () => {
    const h = await boot({ messages: [bot("b1", "2026-12-03T10:00:00Z", { quickReplies: ["<img src=x onerror=alert(1)>"] })] });
    expect(h.shadow.querySelector(".qr img")).toBeNull();
    expect(chips(h)).toEqual(["<img src=x onerror=alert(1)>"]);
  });
});
