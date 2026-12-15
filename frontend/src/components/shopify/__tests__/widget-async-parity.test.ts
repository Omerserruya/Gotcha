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
  look?: "gotcha" | "whatsapp";
  primary?: string;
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
      appearance: { primaryColor: o.primary ?? "#111827", contrastColor: "#ffffff", logoUrl: null, avatarUrl: null, launcherIcon: "chat", launcherPosition: "right", cornerRadius: 20, language: lang, direction: "auto", showPoweredBy: true },
      welcome: { headline: "Hi there", subline: "", assistantName: "Store Assistant", suggestedQuestions: [] },
      offline: { active: false, message: "", behavior: "ai", formFields: [], consentRequired: false, consentText: "" },
      features: { humanHandoff: true, productMessaging: true, addToCart: true, ...(o.similar === undefined ? {} : { similarItems: o.similar }) },
      ux: { look: o.look ?? "gotcha" },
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
    expect(h.shadow.querySelector(".card-mw > .card-lk > div.card-im")).toBeTruthy();
    expect(badges(h)).toEqual(["20% off"]);
  });

  it("★ a broken picture leaves the tile, so the pill keeps its corner", async () => {
    const h = await boot({ messages: [productMessage([priced("120.00", "150.00")])] });
    const img = h.shadow.querySelector("img.card-im")!;
    img.dispatchEvent(new Event("error"));
    expect(h.shadow.querySelector("img.card-im")).toBeNull();
    expect(h.shadow.querySelector(".card-mw > .card-lk > div.card-im")).toBeTruthy();
    expect(badges(h)).toEqual(["20% off"]);
  });

  it("★ RTL and LTR: the pill holds the leading corner by a logical property, never left or right", async () => {
    const h = await boot({ messages: [productMessage([priced("120.00", "150.00")])] });
    const pill = rulesNaming(h, "card-off");
    expect(pill).toHaveLength(1);
    expect(pill[0]).toContain("inset-inline-start:4px");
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

  // Dev, 03.12: the server wrote the reply's text (with the chips) and then
  // its carousel as a second message; the carousel hid the chips.
  const cards = (id: string, at: string) => ({ ...productMessage([priced("120.00", "150.00")], id), createdAt: at });

  it("★★ a reply's text then its cards: the chips still show, under the cards", async () => {
    const h = await boot({ messages: [
      bot("b1", "2026-12-03T10:00:00Z", { quickReplies: ["Merino Crew Knit", "Chunky Cardigan"] }),
      cards("c1", "2026-12-03T10:00:01Z"),
    ] });
    expect(chips(h)).toEqual(["Merino Crew Knit", "Chunky Cardigan"]);
    expect(h.shadow.querySelector(".msgs")!.lastElementChild!.className).toBe("qr");
  });

  it("★★ the cards arrive after the text on the socket: the chips stay", async () => {
    const h = await boot({ socket: true, messages: [visitor("v0", "2026-12-03T09:59:00Z", "Warm sweater?")] });
    await push(bot("b1", "2026-12-03T10:00:00Z", { quickReplies: ["S", "M"] }));
    expect(chips(h)).toEqual(["S", "M"]);
    await push(cards("c1", "2026-12-03T10:00:01Z"));
    expect(chips(h)).toEqual(["S", "M"]);
  });

  it("★ a later bot TEXT without options does hide them; so does the visitor writing", async () => {
    const a = await boot({ messages: [
      bot("b1", "2026-12-03T10:00:00Z", { quickReplies: ["S", "M"] }),
      cards("c1", "2026-12-03T10:00:01Z"),
      bot("b2", "2026-12-03T10:00:02Z"),
    ] });
    expect(chips(a)).toEqual([]);
    document.body.innerHTML = "";
    const b = await boot({ messages: [
      bot("b1", "2026-12-03T10:00:00Z", { quickReplies: ["S", "M"] }),
      cards("c1", "2026-12-03T10:00:01Z"),
      visitor("v1", "2026-12-03T10:00:03Z", "M"),
    ] });
    expect(chips(b)).toEqual([]);
  });

  it("★ guard: only the BOT's cards are looked past; a visitor message is never skipped, whatever it carries", async () => {
    // No visitor message carries cards today; this holds the rule if one ever does.
    const h = await boot({ messages: [
      bot("b1", "2026-12-03T10:00:00Z", { quickReplies: ["S", "M"] }),
      { ...cards("v1", "2026-12-03T10:00:01Z"), direction: "INBOUND" },
    ] });
    expect(chips(h)).toEqual([]);
  });

  it("★ only cards, no text with options: no chips", async () => {
    const h = await boot({ messages: [cards("c1", "2026-12-03T10:00:01Z"), cards("c2", "2026-12-03T10:00:02Z")] });
    expect(chips(h)).toEqual([]);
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

  it("★★ on: a round button on the picture (Omer, 15.12), named \"Similar items\"", async () => {
    const h = await boot({ similar: true, messages: [first] });
    const [b] = btns(h);
    expect(b.className).toBe("card-sim");
    expect(b.getAttribute("type")).toBe("button");
    expect(b.getAttribute("aria-label")).toBe("Similar items");
    expect(b.getAttribute("title")).toBe("Similar items");
    // On the picture's box, beside the link, never inside it (a button in a link is neither).
    expect(b.parentElement!.className).toBe("card-mw");
    expect(b.closest("a")).toBeNull();
    expect(b.querySelector("svg")!.getAttribute("aria-hidden")).toBe("true");
    // Bottom-left in every direction: physical, not inline-start.
    const sheet = all(h, "style").map((n) => n.textContent).join("");
    expect(sheet).toMatch(/\.card-sim\{position:absolute;left:6px;bottom:6px;width:30px;height:30px;/);
  });

  it("★★ Hebrew: \"פריטים דומים\"", async () => {
    const h = await boot({ language: "he", similar: true, messages: [first] });
    expect(btns(h).map((b) => b.getAttribute("aria-label"))).toEqual(["פריטים דומים"]);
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
    expect(h.shadow.querySelector(".skb")).toBeTruthy();
    // A second tap while it looks asks nothing more.
    btns(h)[0].click();
    await flush();
    expect(calls(h.post)).toHaveLength(1);
    d.resolve({ data: { message: found } });
    await flush();
    expect(h.shadow.querySelector(".skb")).toBeNull();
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
    expect(h.shadow.querySelector(".skb")).toBeNull();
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

  const retry = (h: { shadow: ShadowRoot }) => all(h, "[data-act=similar-retry]") as HTMLButtonElement[];

  it("★★ any other failure: the line under the card says so, and the same button asks again", async () => {
    let n = 0;
    const d = deferred();
    const h = await boot({
      similar: true, messages: [first],
      similarAnswer: () => { if (++n === 1) return Promise.reject(Object.assign(new Error("x"), { status: 500, body: { error: "unavailable" } })); return d.p; },
    });
    btns(h)[0].click();
    await flush();
    const r = retry(h);
    expect(r).toHaveLength(1);
    expect(r[0].tagName).toBe("BUTTON");
    expect(r[0].getAttribute("type")).toBe("button");
    expect(r[0].disabled).toBe(false);
    expect(r[0].getAttribute("aria-label")).toBe("Couldn\u2019t load similar items. Try again.");
    expect(h.shadow.querySelector(".sim-err")!.textContent).toBe("Couldn\u2019t load similar items. Try again.");
    expect(r[0].closest(".card")).toBeTruthy();
    // The failure turns the button: never two buttons for one act, and no cart error.
    expect(btns(h)).toHaveLength(0);
    expect(h.shadow.querySelector(".cart-err")).toBeNull();
    expect(h.shadow.querySelector(".skb")).toBeNull();
    r[0].click();
    await flush();
    expect(n).toBe(2);
    expect(retry(h)).toHaveLength(0);
    expect(h.shadow.querySelector(".sim-err")).toBeNull();
    expect(btns(h)[0].disabled).toBe(true);
    d.resolve({ data: { message: found } });
    await flush();
    expect(retry(h)).toHaveLength(0);
    expect(all(h, ".car")).toHaveLength(1);
  });

  it("★ the retry button in Hebrew", async () => {
    const h = await boot({ language: "he", similar: true, messages: [first], similarAnswer: fail(500, {}) });
    btns(h)[0].click();
    await flush();
    expect(retry(h).map((b) => b.getAttribute("aria-label"))).toEqual(["לא הצלחנו לטעון פריטים דומים. נסו שוב."]);
    expect(h.shadow.querySelector(".sim-err")!.textContent).toBe("לא הצלחנו לטעון פריטים דומים. נסו שוב.");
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
    ["card-mw", [".card-mw{", ".card-mw .card-tag{"]],
    ["qr", [".qr{"]],
    ["qr-b", [".qr-b{"]],
    ["card-sim", [".card-sim{", ".card-sim{", ".card-sim:hover{", ".card-sim svg{", ".card-sim .spk{", ".card-sim:hover{", ".card-sim:disabled{", ".card-sim:focus-visible{"]],
    ["sim-err", [".sim-err{"]],
  ])("★ .%s: only its own rules", async (cls, own) => {
    const h = await boot({ messages: [productMessage([priced("120.00", "150.00")])] });
    const rules = rulesNaming(h, cls).map((r) => r.slice(0, r.indexOf("{") + 1).replace(/\s+/g, " "));
    expect(rules).toEqual(own);
  });
});

/** The stylesheet's rules, whole, by exact selector text. */
function rulesFor(h: { shadow: ShadowRoot }, selector: string): string[] {
  const css = Array.from(h.shadow.querySelectorAll("style")).map((n) => n.textContent ?? "").join("\n");
  return (css.match(/[^{}]+\{[^{}]*\}/g) ?? []).map((r) => r.trim().replace(/\s+/g, " ")).filter((r) => r.slice(0, r.indexOf("{")).trim() === selector);
}
const css = (h: { shadow: ShadowRoot }) => Array.from(h.shadow.querySelectorAll("style")).map((n) => n.textContent ?? "").join("\n");

describe("★ scrollbars (Omer, 15.12): the list's thumb only, in the main colour; none on the strips", () => {
  it.each(["gotcha", "whatsapp"] as const)("★ %s: a 6px rounded thumb at half strength, no track; Firefox's pair only where the pseudo-element is missing", async (look) => {
    const h = await boot({ look, primary: "#1D4ED8" });
    expect(rulesFor(h, ".bd::-webkit-scrollbar")).toEqual([".bd::-webkit-scrollbar{width:6px;height:6px;background:transparent;}"]);
    expect(rulesFor(h, ".bd::-webkit-scrollbar-track")).toEqual([".bd::-webkit-scrollbar-track{background:transparent;}"]);
    expect(rulesFor(h, ".bd::-webkit-scrollbar-thumb")).toEqual([".bd::-webkit-scrollbar-thumb{background:#1D4ED880;border-radius:99px;}"]);
    // Chrome lets scrollbar-width/-color override the 6px bar: they sit behind @supports not selector(...).
    expect(css(h)).toContain("@supports not selector(::-webkit-scrollbar){.bd{scrollbar-width:thin;scrollbar-color:#1D4ED880 transparent;}}");
  });

  it("★ a main colour that is not hex (\"teal\") gives a neutral thumb, never an invalid rule", async () => {
    const h = await boot({ primary: "teal" });
    expect(rulesFor(h, ".bd::-webkit-scrollbar-thumb")).toEqual([".bd::-webkit-scrollbar-thumb{background:rgba(100,116,139,0.5);border-radius:99px;}"]);
  });

  it("★ the carousel and the colour row draw no scrollbar at all", async () => {
    const h = await boot({ messages: [productMessage([priced("120.00", null)])] });
    expect(rulesFor(h, ".car-tr::-webkit-scrollbar")).toEqual([".car-tr::-webkit-scrollbar{display:none;}"]);
    expect(rulesFor(h, ".sws::-webkit-scrollbar")).toEqual([".sws::-webkit-scrollbar{display:none;}"]);
    expect(css(h)).toMatch(/\.car-tr\{[^}]*scrollbar-width:none;/);
    expect(css(h)).toMatch(/\.sws\{[^}]*scrollbar-width:none;/);
  });
});

describe("★★ 5. the glossy panel (Omer, 03.12)", () => {
  const CONV = ".panel[data-look]:not([data-view='welcome'])";

  it.each([
    ["gotcha", "253,252,250"],
    ["whatsapp", "248,246,242"],
  ] as const)("★★ %s: the panel colour, about 55%% toward white, held once in --pbg and drawn opaque", async (look, pbg) => {
    const h = await boot({ look });
    const own = rulesFor(h, `.panel[data-look='${look}']`).join(" ");
    expect(own).toContain(`--pbg:${pbg};`);
    expect(own).toContain("background:rgb(var(--pbg));");
    expect(h.shadow.querySelector(".panel")!.getAttribute("data-look")).toBe(look);
  });

  it("★★ the welcome is opaque, and the cover fades into the panel's own colour", async () => {
    const h = await boot();
    expect(h.shadow.querySelector(".panel")!.getAttribute("data-view")).toBe("welcome");
    expect(rulesFor(h, ".panel[data-look='gotcha'] .cv-fd").join(" ")).toContain(
      "background:linear-gradient(180deg,rgba(var(--pbg),0) 0%,rgba(var(--pbg),.85) 62%,rgb(var(--pbg)) 100%);",
    );
    // The glass names only the conversation: no rule makes the welcome see-through.
    expect(css(h)).not.toMatch(/(?<!:not\(\[)data-view='welcome'\][^{,]*\{[^}]*rgba\(var\(--pbg\),\.86\)/);
  });

  it("★★ a conversation: .86 of the panel colour, blur(28px) saturate(150%), the 1px light border", async () => {
    const h = await boot({ messages: [productMessage([priced("120.00", "150.00")])] });
    expect(h.shadow.querySelector(".panel")!.getAttribute("data-view")).not.toBe("welcome");
    const glass = rulesFor(h, CONV);
    expect(glass).toHaveLength(2); // the glass, and the solid fallback inside @supports
    expect(glass[0]).toContain("background:rgba(var(--pbg),.86);");
    expect(glass[0]).toContain("border:1px solid rgba(255,255,255,.6);");
    expect(glass[0]).toContain("-webkit-backdrop-filter:blur(28px) saturate(150%);");
    expect(glass[0]).toContain(";backdrop-filter:blur(28px) saturate(150%);");
  });

  it("★★ header and footer let the glass through; the field is white at .8", async () => {
    const h = await boot({ messages: [productMessage([priced("120.00", "150.00")])] });
    expect(rulesFor(h, ".panel[data-look='gotcha']:not([data-view='welcome']) .hd,.panel[data-look]:not([data-view='welcome']) .ft")).toEqual([
      ".panel[data-look='gotcha']:not([data-view='welcome']) .hd,.panel[data-look]:not([data-view='welcome']) .ft{background:transparent;}",
    ]);
    expect(rulesFor(h, ".panel[data-look='gotcha']:not([data-view='welcome']) .cmp")).toEqual([
      ".panel[data-look='gotcha']:not([data-view='welcome']) .cmp{background:rgba(255,255,255,.8);}",
    ]);
  });

  it("★★ no backdrop-filter: the conversation falls back to the solid panel colour", async () => {
    const h = await boot();
    const sheet = css(h);
    const at = sheet.indexOf("@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){");
    expect(at).toBeGreaterThan(-1);
    expect(sheet.slice(at).replace(/\s+/g, " ")).toMatch(/^@supports not \(\(backdrop-filter:blur\(1px\)\) or \(-webkit-backdrop-filter:blur\(1px\)\)\)\{ \.panel\[data-look\]:not\(\[data-view='welcome'\]\)\{background:rgb\(var\(--pbg\)\);\}\}/);
  });

  it("★ the glass comes after both looks' own grounds, so it wins on order", async () => {
    const h = await boot();
    const sheet = css(h);
    const glassAt = sheet.indexOf(CONV + "{background:rgba(var(--pbg),.86)");
    for (const ground of [".panel[data-look='gotcha'] .ft{", ".panel[data-look='gotcha'] .hd{", ".panel[data-look='whatsapp'] .ft{", ".panel[data-look='gotcha'] .cmp{"]) {
      expect(sheet.indexOf(ground)).toBeGreaterThan(-1);
      expect(sheet.indexOf(ground)).toBeLessThan(glassAt);
    }
  });

  it("★ no ground is still the old cream or wallpaper", async () => {
    const h = await boot();
    expect(css(h)).not.toMatch(/background:#FBF8F3|251,248,243|#EFEAE2/);
  });
});

describe("★★ 6. \"פריטים דומים\" reads on a pale brand (dev, 03.12)", () => {
  // Since 15.12 "similar" is an icon on the picture; the line holds for every text still drawn in the main colour.
  const simColour = (h: { shadow: ShadowRoot }) => (rulesFor(h, ".sug-more:hover")[0] ?? "").match(/color:([^;]+);/)![1];

  it("★★ the similar-items button is frosted glass with a dark icon, whatever the main colour (Omer, 15.12)", async () => {
    for (const c of ["#D9CFC1", "#111827"]) {
      document.body.innerHTML = "";
      const h = await boot({ primary: c, messages: [productMessage([priced("120.00", null)])] });
      const r = rulesFor(h, ".card-sim").join(" ");
      // Without backdrop-filter: 80% white. With it: 45% white, blurred and lifted behind.
      expect(r).toContain("background:rgba(255,255,255,.8);color:rgba(15,23,42,.8);");
      expect(r).toContain("box-shadow:inset 0 0 0 1px rgba(255,255,255,.6),");
      expect(r).toContain("background:rgba(255,255,255,.45);-webkit-backdrop-filter:blur(10px) saturate(160%);backdrop-filter:blur(10px) saturate(160%);");
      expect(r).not.toContain(c);
    }
  });

  it("★★ a pale main colour (Urban Supply's beige) is drawn in the ink instead", async () => {
    const h = await boot({ primary: "#D9CFC1" });
    expect(simColour(h)).toBe("#2B2622");
  });

  it("★★ a main colour that reads on the panel stays the main colour", async () => {
    for (const c of ["#111827", "#B91C1C", "#1D4ED8"]) {
      document.body.innerHTML = "";
      const h = await boot({ primary: c });
      expect(simColour(h)).toBe(c);
    }
  });

  it("★ the line sits at 4.5:1 on the panel: #747474 (4.56) reads, #757575 (4.49) does not", async () => {
    const a = await boot({ primary: "#747474" });
    expect(simColour(a)).toBe("#747474");
    document.body.innerHTML = "";
    const b = await boot({ primary: "#757575" });
    expect(simColour(b)).toBe("#2B2622");
  });

  it("★★ every text in the main colour follows the same line: the more-questions and link hovers", async () => {
    const h = await boot({ primary: "#D9CFC1" });
    expect(rulesFor(h, ".sug-more:hover")).toEqual([".sug-more:hover{color:#2B2622;}"]);
    expect(rulesFor(h, ".lnk:hover")).toEqual([".lnk:hover{color:#2B2622;border-bottom-color:#2B2622;}"]);
    document.body.innerHTML = "";
    const d = await boot({ primary: "#1D4ED8" });
    expect(rulesFor(d, ".sug-more:hover")).toEqual([".sug-more:hover{color:#1D4ED8;}"]);
  });

  it("★ no usable colour: the ink", async () => {
    const h = await boot({ primary: "teal" });
    expect(simColour(h)).toBe("#2B2622");
  });
});

describe("★★ 7. text ON the main colour takes the ink that reads there, never the stored white", () => {
  const rule = (h: { shadow: ShadowRoot }, selector: string) => rulesFor(h, selector).join(" ");

  it.each([
    ["pale (Urban Supply's beige)", "#D9CFC1", "#2B2622"],
    ["dark", "#111827", "#FBF8F3"],
  ])("★★ WhatsApp look, %s main colour: add to cart and the chosen size", async (_n, primary, ink) => {
    const h = await boot({ look: "whatsapp", primary });
    // The harness stores contrastColor #ffffff, as Settings leaves it.
    expect(rule(h, ".btn-p")).toContain(`background:${primary};color:${ink};`);
  });

  it("★ the gotcha look already did: unchanged", async () => {
    const h = await boot({ primary: "#D9CFC1" });
    expect(rule(h, ".panel[data-look='gotcha'] .btn-p")).toContain("background:#D9CFC1;color:#2B2622;");
  });
});
