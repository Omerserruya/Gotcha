/**
 * ★★ Async parity in the web chat widget (Omer, 03.12), in the REAL bundle:
 *
 *   1. A discount pill on a product card's picture: "{n}% הנחה", whole percent
 *      rounded down, none under 5%.
 *   2. Quick replies: a bot message's `quickReplies: string[]` (Backend's
 *      contract, 03.12) as chips under the LATEST message only, while the
 *      visitor has sent nothing after it; a tap sends the words and the chips go.
 *   3. "Similar items" on every product card: POST {base}/products/similar,
 *      whose answer is a product message folded into the thread as a carousel.
 *   4. Backend's proactive follow-up: an ordinary OUTBOUND bot message, drawn
 *      as one. No special UI; nothing here reads a field of its own.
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
  /** features.similarItems as the server sends it. */
  similar?: unknown;
  /** The /products/similar answer: a value resolves, a function decides. */
  similarAnswer?: (body: any) => Promise<unknown>;
}

async function boot(o: Opts = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: "open" });
  const storeData: Record<string, string> = { session: "conv1", conversation: "conv1", token: "secret" };
  const post = vi.fn(async (p: string, body?: unknown) => {
    if (p.endsWith("/conversation")) return { data: { conversationId: "conv1", status: o.status ?? "OPEN", isHandedOver: false, messages: o.messages ?? [] } };
    if (p.endsWith("/products/similar") && o.similarAnswer) return o.similarAnswer(body);
    return { data: {} };
  });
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
      features: { humanHandoff: true, productMessaging: true, addToCart: true, ...(o.similar === undefined ? {} : { similarItems: o.similar }) },
      ux: { look: "gotcha" },
      brand: { name: "Amazonas", initial: "A" },
    },
  };
  const app = (window as any).__gotchaShopifyChatApp(state);
  app.open();
  await flush();
  return { app, shadow, post, setUnread: state.setUnread as ReturnType<typeof vi.fn> };
}

beforeEach(() => {
  document.body.innerHTML = "";
  (window as any).matchMedia = vi.fn().mockImplementation((q: string) => ({ matches: false, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }));
  delete (window as any).io;
  (0, eval)(WIDGET_SOURCE);
});

const all = (h: { shadow: ShadowRoot }, sel: string) => Array.from(h.shadow.querySelectorAll(sel)) as HTMLElement[];
/** The stylesheet's rules whose selector names a class, whole. */
function rulesNaming(h: { shadow: ShadowRoot }, cls: string): string[] {
  const css = Array.from(h.shadow.querySelectorAll("style")).map((n) => n.textContent ?? "").join("\n");
  const named = new RegExp("\\." + cls + "(?![\\w-])");
  return (css.match(/[^{}]+\{[^{}]*\}/g) ?? []).map((r) => r.trim()).filter((r) => named.test(r.slice(0, r.indexOf("{"))));
}

const badges = (h: { shadow: ShadowRoot }) => all(h, ".card-off").map((b) => b.textContent);

describe("★★ 1. the discount pill on the picture's corner", () => {
  it("★★ compareAtPrice over price: \"20% off\" ON the picture, beside the image, not in the price row", async () => {
    const h = await boot({ messages: [productMessage([priced("120.00", "150.00")])] });
    expect(badges(h)).toEqual(["20% off"]);
    const pill = h.shadow.querySelector(".card-off")!;
    expect(pill.parentElement!.className).toBe("card-mw");
    expect(pill.parentElement!.querySelector("img.card-im")).toBeTruthy();
    expect(h.shadow.querySelector(".card-pr .card-off")).toBeNull();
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

  it("★ RTL and LTR: the pill holds the leading corner by a logical property, never left or right", async () => {
    const h = await boot({ messages: [productMessage([priced("120.00", "150.00")])] });
    const pill = rulesNaming(h, "card-off");
    expect(pill).toHaveLength(1);
    expect(pill[0]).toContain("inset-inline-start:6px");
    expect(pill[0]).not.toMatch(/[{;](left|right):/);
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

describe("★★ 3. similar items, from every product card", () => {
  let handlers: Record<string, any>;
  beforeEach(() => {
    handlers = {};
    (window as any).io = vi.fn(() => ({ on: (ev: string, fn: any) => { handlers[ev] = fn; }, io: { on: vi.fn() }, connected: false, disconnect: vi.fn(), close: vi.fn() }));
  });
  const first = { ...productMessage([priced("120.00", "150.00")]), createdAt: "2026-12-03T10:00:00Z" };
  const found = {
    id: "s1", direction: "OUTBOUND", body: "", messageType: "shopify_product", author: "Store Assistant", authorKind: "ai",
    createdAt: "2026-12-03T10:00:05Z",
    commerce: { addToCartEnabled: true, products: [priced("80.00", null, { productId: "201", title: "Trail" }), priced("90.00", null, { productId: "202", title: "Road" })] },
  };
  const btns = (h: { shadow: ShadowRoot }) => all(h, "[data-act=similar]") as HTMLButtonElement[];
  const calls = (post: ReturnType<typeof vi.fn>) => post.mock.calls.filter((c) => String(c[0]).endsWith("/products/similar"));
  const fail = (status: number, body: unknown) => async () => { throw Object.assign(new Error("request_failed"), { status, body }); };
  const deferred = () => { let resolve!: (v: unknown) => void; const p = new Promise((r) => (resolve = r)); return { p, resolve }; };

  it.each([
    ["absent (an older server)", undefined],
    ["false", false],
    ["a truthy non-true", "true"],
  ])("★★ features.similarItems %s: no button anywhere", async (_n, similar) => {
    const h = await boot({ similar, messages: [first] });
    expect(all(h, ".card")).toHaveLength(1);
    expect(btns(h)).toHaveLength(0);
  });

  it("★★ on: \"Similar items\" on the card, in its own row under the card's buttons", async () => {
    const h = await boot({ similar: true, messages: [first] });
    const [b] = btns(h);
    expect(b.textContent).toBe("Similar items");
    expect(b.getAttribute("type")).toBe("button");
    const row = b.parentElement!;
    expect(row.className).toBe("acts acts-sim");
    expect(row.previousElementSibling!.className).toBe("acts");
  });

  it("★★ Hebrew: \"פריטים דומים\"", async () => {
    const h = await boot({ language: "he", similar: true, messages: [first] });
    expect(btns(h).map((b) => b.textContent)).toEqual(["פריטים דומים"]);
  });

  it("★ every card of a carousel has one, and each asks for its own product", async () => {
    const h = await boot({ similar: true, messages: [found], similarAnswer: async () => ({ data: { message: null } }) });
    expect(all(h, ".car .card")).toHaveLength(2);
    expect(btns(h)).toHaveLength(2);
    btns(h)[1].click();
    await flush();
    expect(calls(h.post).map((c) => c[1])).toEqual([{ productId: "202" }]);
  });

  it("★★ a tap asks for THIS product; the dots while it looks; the answer lands as a carousel message", async () => {
    const d = deferred();
    const h = await boot({ similar: true, messages: [first], similarAnswer: () => d.p });
    btns(h)[0].click();
    await flush();
    expect(calls(h.post).map((c) => c[1])).toEqual([{ productId: "111" }]);
    expect(btns(h)[0].disabled).toBe(true);
    expect(btns(h)[0].getAttribute("aria-busy")).toBe("true");
    expect(h.shadow.querySelector(".typ")).toBeTruthy();
    // A second tap while it looks asks nothing more.
    btns(h)[0].click();
    await flush();
    expect(calls(h.post)).toHaveLength(1);
    d.resolve({ data: { message: found } });
    await flush();
    expect(h.shadow.querySelector(".typ")).toBeNull();
    expect(all(h, ".car .card .card-ti").map((t) => t.textContent)).toEqual(["Trail", "Road"]);
    expect(btns(h)[0].disabled).toBe(false);
  });

  it("★★ the socket brings the same message first: it is drawn once", async () => {
    const d = deferred();
    const h = await boot({ socket: true, similar: true, messages: [first], similarAnswer: () => d.p });
    btns(h)[0].click();
    await flush();
    handlers["visitor:message"]({ conversationId: "conv1", message: found });
    await flush();
    d.resolve({ data: { message: found } });
    await flush();
    expect(all(h, ".car")).toHaveLength(1);
  });

  it("★★ nothing similar: the button goes for THAT product, and stays on the others", async () => {
    const h = await boot({
      similar: true,
      messages: [first, { ...found, id: "s0", createdAt: "2026-12-03T10:00:01Z" }],
      similarAnswer: async () => ({ data: { message: null, products: [] } }),
    });
    expect(btns(h)).toHaveLength(3);
    btns(h)[0].click();
    await flush();
    expect(btns(h)).toHaveLength(2);
    expect(h.shadow.querySelector(".cart-err")).toBeNull();
    expect(h.shadow.querySelector(".typ")).toBeNull();
  });

  it.each([
    ["404 product_not_found", 404, { error: "product_not_found" }],
    ["400 invalid_product, as {code}", 400, { error: { code: "invalid_product" } }],
  ])("★ %s: no second try offered", async (_n, status, body) => {
    const h = await boot({ similar: true, messages: [first], similarAnswer: fail(status, body) });
    btns(h)[0].click();
    await flush();
    expect(btns(h)).toHaveLength(0);
    expect(h.shadow.querySelector(".cart-err")).toBeNull();
  });

  it("★ 403 product_messaging_disabled (switched off since the page opened): no card offers it again", async () => {
    const h = await boot({
      similar: true,
      messages: [first, { ...found, id: "s0", createdAt: "2026-12-03T10:00:01Z" }],
      similarAnswer: fail(403, { error: "product_messaging_disabled" }),
    });
    expect(btns(h)).toHaveLength(3);
    btns(h)[0].click();
    await flush();
    expect(btns(h)).toHaveLength(0);
    expect(h.shadow.querySelector(".cart-err")).toBeNull();
  });

  it("★ 429: the \"too quickly\" banner; the button is back for later", async () => {
    const h = await boot({ similar: true, messages: [first], similarAnswer: fail(429, { error: "rate_limited" }) });
    btns(h)[0].click();
    await flush();
    const banner = h.shadow.querySelector(".ban, [data-kind]") as HTMLElement;
    expect(banner.getAttribute("data-kind")).toBe("warn");
    expect(banner.textContent).toBe("You are sending messages very quickly. Please wait a moment.");
    expect(btns(h)[0].disabled).toBe(false);
  });

  it("★★ any other failure: a line under the card, the button again, and a retry clears the line", async () => {
    let n = 0;
    const h = await boot({
      similar: true, messages: [first],
      similarAnswer: async () => { if (++n === 1) throw Object.assign(new Error("x"), { status: 500, body: { error: "unavailable" } }); return { data: { message: found } }; },
    });
    btns(h)[0].click();
    await flush();
    expect(h.shadow.querySelector(".card .cart-err")!.textContent).toBe("Couldn\u2019t load similar items. Try again.");
    expect(h.shadow.querySelector(".typ")).toBeNull();
    btns(h)[0].click();
    await flush();
    expect(h.shadow.querySelector(".cart-err")).toBeNull();
    expect(all(h, ".car")).toHaveLength(1);
  });

  it("★ the failure line in Hebrew", async () => {
    const h = await boot({ language: "he", similar: true, messages: [first], similarAnswer: fail(500, {}) });
    btns(h)[0].click();
    await flush();
    expect(h.shadow.querySelector(".cart-err")!.textContent).toBe("לא הצלחנו לטעון פריטים דומים. נסו שוב.");
  });
});

describe("★★ 4. the proactive follow-up is a bot message like any other", () => {
  let handlers: Record<string, any>;
  beforeEach(() => {
    handlers = {};
    (window as any).io = vi.fn(() => ({ on: (ev: string, fn: any) => { handlers[ev] = fn; }, io: { on: vi.fn() }, connected: false, disconnect: vi.fn(), close: vi.fn() }));
  });
  const earlier = [
    { id: "b1", direction: "OUTBOUND", body: "Hi! How can I help?", messageType: "text", author: "Store Assistant", authorKind: "ai", createdAt: "2026-12-03T10:00:00Z" },
    { id: "v1", direction: "INBOUND", body: "Do you have it in blue?", messageType: "text", createdAt: "2026-12-03T10:00:05Z" },
  ];
  // Backend's follow-up, with metadata it may carry and the widget never reads.
  const followUp = (extra: Record<string, unknown> = {}) => ({
    id: "f1", direction: "OUTBOUND", body: "Still looking for the blue one? It is back in stock.", messageType: "text",
    author: "Store Assistant", authorKind: "ai", createdAt: "2026-12-03T10:20:00Z",
    metadata: { proactive: true, kind: "follow_up" }, ...extra,
  });
  const push = async (m: unknown) => { handlers["visitor:message"]({ conversationId: "conv1", message: m }); await flush(); };
  const rows = (h: { shadow: ShadowRoot }) => all(h, ".msgs > .row");

  it("★★ pushed live: a bubble on the bot's side, the same markup as the bot's other replies", async () => {
    const h = await boot({ socket: true, messages: earlier });
    await push(followUp());
    const last = rows(h).at(-1)!;
    expect(last.getAttribute("data-me")).toBe("0");
    expect(last.querySelector(".bub")!.textContent).toBe("Still looking for the blue one? It is back in stock.");
    // Nothing of its own: the same classes and children a bot reply gets.
    const first = rows(h)[0];
    expect(last.className).toBe(first.className);
    expect(Array.from(last.children).map((c) => c.className)).toEqual(Array.from(first.children).map((c) => c.className));
  });

  it("★ it lands at its time, after the conversation it follows", async () => {
    const h = await boot({ socket: true, messages: earlier });
    await push(followUp());
    expect(all(h, ".bub").map((b) => b.textContent)).toEqual([
      "Hi! How can I help?", "Do you have it in blue?", "Still looking for the blue one? It is back in stock.",
    ]);
  });

  it("★★ with the panel closed, it counts as unread, like any reply", async () => {
    const h = await boot({ socket: true, messages: earlier });
    h.app.close();
    await flush();
    h.setUnread.mockClear();
    await push(followUp());
    expect(h.setUnread).toHaveBeenLastCalledWith(1);
  });

  it("★ from history (a visitor who comes back) it reads the same", async () => {
    const h = await boot({ messages: [...earlier, followUp()] });
    expect(all(h, ".bub").at(-1)!.textContent).toBe("Still looking for the blue one? It is back in stock.");
  });

  it("★ when it has real options, its chips (item 2)", async () => {
    const h = await boot({ socket: true, messages: earlier });
    await push(followUp({ quickReplies: ["Show me", "No thanks"] }));
    expect(all(h, ".qr button").map((b) => b.textContent)).toEqual(["Show me", "No thanks"]);
  });
});

describe("★★ the new class names are this work's alone", () => {
  /*
   * ".disc" was the first name for the pill, and the gotcha look already
   * styles ".disc" as the brand's 100px welcome circle: in Chromium the pill
   * drew as a white disc over the card (03.12). jsdom applies no CSS, so it
   * passed every test. Every rule that names a new class is one of ours.
   */
  it.each([
    ["card-off", [".card-off{"]],
    ["card-mw", [".card-mw{", ".car-tr .card-mw{"]],
    ["qr", [".qr{"]],
    ["qr-b", [".qr-b{"]],
    ["btn-t", [".btn-t{", ".btn-t:hover{", ".btn-t:disabled{"]],
    ["acts-sim", [".acts-sim{"]],
  ])("★ .%s: only its own rules", async (cls, own) => {
    const h = await boot({ messages: [productMessage([priced("120.00", "150.00")])] });
    const rules = rulesNaming(h, cls).map((r) => r.slice(0, r.indexOf("{") + 1).replace(/\s+/g, " "));
    expect(rules).toEqual(own);
  });
});
