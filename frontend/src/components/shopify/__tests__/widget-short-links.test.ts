// @vitest-environment-options {"url":"https://binyaminamarket.co.il/"}
/**
 * Links in a reply are said in a few words (Omer, 2026-11-24): the REAL
 * bundle in jsdom. A Hebrew product URL, percent-encoded, plus the commerce
 * tags runs to about 200 characters; the visitor reads "לצפייה במוצר" or the
 * site's host, and the click still carries every tag.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";

const WIDGET_SOURCE = fs.readFileSync(
  path.resolve(__dirname, "../../../../public/widget/gotcha-shopify-chat.js"),
  "utf8",
);

// jsdom's page is the store: the URL the widget runs on.
const STORE = "https://binyaminamarket.co.il";
const SLUG = encodeURIComponent("ביצים-אורגניות-12-יחידות");
const TAGS = "utm_source=gotcha&utm_medium=webchat&utm_campaign=ai_chat&gc=gc_7Hq2mX9pLw";
const PRODUCT = `https://www.binyaminamarket.co.il/product/${SLUG}/?${TAGS}`;

function reply(body: string) {
  return {
    id: `m${Math.random().toString(36).slice(2, 8)}`,
    direction: "OUTBOUND",
    body,
    messageType: "text",
    author: null,
    authorKind: "ai",
    createdAt: new Date().toISOString(),
    commerce: null,
  };
}

async function boot(messages: any[], language = "he") {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: "open" });
  const data: Record<string, string> = { session: "s", conversation: "conv1" };
  const post = vi.fn(async (p: string) =>
    p.endsWith("/conversation")
      ? { data: { conversationId: "conv1", status: "OPEN", isHandedOver: false, messages } }
      : { data: {} },
  );
  (globalThis as any).fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
  const app = (window as any).__gotchaShopifyChatApp({
    api: "https://api.gotcha.co.il",
    assets: "https://app.gotcha.co.il",
    context: { pageType: "home", locale: language },
    availability: "online",
    store: {
      get: (k: string) => data[k] ?? null,
      set: (k: string, v: string) => { data[k] = v; },
      del: (k: string) => { delete data[k]; },
    },
    post,
    shadow,
    setUnread: vi.fn(),
    onOpened: vi.fn(),
    onClosed: vi.fn(),
    widget: {
      appearance: {
        primaryColor: "#111827", contrastColor: "#ffffff", logoUrl: null, avatarUrl: null,
        launcherIcon: "chat", launcherPosition: "right", cornerRadius: 20,
        language, direction: "auto", showPoweredBy: true,
      },
      welcome: { headline: "שלום", subline: "", assistantName: "עוזר", suggestedQuestions: [] },
      offline: { active: false, message: "", behavior: "ai", formFields: [], consentRequired: false, consentText: "" },
      features: { humanHandoff: true, productMessaging: true, addToCart: true },
      ux: undefined,
    },
  });
  app.open();
  await new Promise((r) => setTimeout(r, 20));
  return shadow;
}

const bubble = (shadow: ShadowRoot, i = 0) =>
  Array.from(shadow.querySelectorAll(".row[data-me='0'] .bub"))[i] as HTMLElement;
const links = (node: HTMLElement) => Array.from(node.querySelectorAll("a")) as HTMLAnchorElement[];

/** What the visitor can read: no query string, no scheme, no percent-encoding. */
function expectNoRawUrl(text: string) {
  expect(text).not.toMatch(/https?:\/\//);
  expect(text).not.toContain("?");
  expect(text).not.toContain("utm_");
  expect(text).not.toContain("gc=");
  expect(text).not.toMatch(/%[0-9A-F]{2}/i);
}

beforeEach(() => {
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
  (window as any).matchMedia = vi.fn().mockImplementation((q: string) => ({
    matches: false, media: q,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
  }));
  // eslint-disable-next-line no-eval
  (0, eval)(WIDGET_SOURCE);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a reply's links, said in a few words", () => {
  it("a Hebrew-encoded product page with utm and gc: 'לצפייה במוצר', the href exactly as sent", async () => {
    const shadow = await boot([reply(`מצאתי לכם את זה: ${PRODUCT}`)]);
    const b = bubble(shadow);
    const [a, ...more] = links(b);
    expect(more).toHaveLength(0);
    expect(a.textContent).toBe("לצפייה במוצר");
    expect(a.getAttribute("href")).toBe(PRODUCT);
    expect(a.getAttribute("target")).toBe("_top");
    expect(b.textContent).toBe("מצאתי לכם את זה: לצפייה במוצר");
    expect(b.getAttribute("dir")).toBe("rtl");
    expectNoRawUrl(b.textContent!);
    // Its own isolate, so it cannot reorder the Hebrew around it.
    expect(a.parentElement!.tagName).toBe("BDI");
  });

  it("a plain URL on another site: its host, opened beside the chat", async () => {
    const shadow = await boot([reply("את המזרן אפשר לראות כאן https://www.smoovee-ltd.com/mattress/king?ref=x.")]);
    const b = bubble(shadow);
    const [a] = links(b);
    expect(a.textContent).toBe("smoovee-ltd.com");
    expect(a.getAttribute("dir")).toBe("ltr");
    expect(a.getAttribute("href")).toBe("https://www.smoovee-ltd.com/mattress/king?ref=x");
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    // The sentence's full stop stays the sentence's.
    expect(b.textContent).toBe("את המזרן אפשר לראות כאן smoovee-ltd.com.");
    expect(b.getAttribute("dir")).toBe("rtl");
  });

  it("a markdown link reads as its label; one whose label is a URL reads as the short label", async () => {
    const shadow = await boot([
      reply(`יש לנו [ביצים אורגניות](${PRODUCT}) וגם [${PRODUCT}](${PRODUCT})`),
    ]);
    const b = bubble(shadow);
    const as = links(b);
    expect(as.map((a) => a.textContent)).toEqual(["ביצים אורגניות", "לצפייה במוצר"]);
    expect(as.map((a) => a.getAttribute("href"))).toEqual([PRODUCT, PRODUCT]);
    expect(b.textContent).toBe("יש לנו ביצים אורגניות וגם לצפייה במוצר");
    expect(b.textContent).not.toContain("](");
  });

  it("two links in one message: each its own anchor, in order, the words between kept", async () => {
    const other = "https://smoovee-ltd.com/";
    const shadow = await boot([reply(`הנה ${PRODUCT} ועוד אחד ${other} בהצלחה`)]);
    const b = bubble(shadow);
    const as = links(b);
    expect(as.map((a) => a.textContent)).toEqual(["לצפייה במוצר", "smoovee-ltd.com"]);
    expect(as.map((a) => a.getAttribute("href"))).toEqual([PRODUCT, other]);
    expect(b.textContent).toBe("הנה לצפייה במוצר ועוד אחד smoovee-ltd.com בהצלחה");
  });

  it("the store's home page is not a product: it reads as the host", async () => {
    const shadow = await boot([reply(`${STORE}/?${TAGS}`)]);
    expect(links(bubble(shadow))[0].textContent).toBe("binyaminamarket.co.il");
  });

  it("English: 'View product', and the URL's bracketed sentence keeps its bracket", async () => {
    const shadow = await boot([reply(`Here it is (${STORE}/products/eggs?${TAGS}).`)], "en");
    const b = bubble(shadow);
    expect(links(b)[0].textContent).toBe("View product");
    expect(links(b)[0].getAttribute("href")).toBe(`${STORE}/products/eggs?${TAGS}`);
    expect(b.textContent).toBe("Here it is (View product).");
  });

  it("not a link: javascript:, a markdown link to one, and text with no URL", async () => {
    const shadow = await boot([
      reply("[לחצו כאן](javascript:alert(1)) או ftp://x.co.il"),
      reply("שלום, איך אפשר לעזור?"),
    ]);
    expect(links(bubble(shadow, 0))).toHaveLength(0);
    expect(bubble(shadow, 0).textContent).toBe("לחצו כאן או ftp://x.co.il");
    expect(links(bubble(shadow, 1))).toHaveLength(0);
    expect(bubble(shadow, 1).textContent).toBe("שלום, איך אפשר לעזור?");
  });

  it("the visitor's own text is drawn as typed", async () => {
    const shadow = await boot([{ ...reply(`מה עם ${PRODUCT}`), direction: "INBOUND", authorKind: "visitor" }]);
    const mine = shadow.querySelector(".row[data-me='1'] .bub") as HTMLElement;
    expect(links(mine)).toHaveLength(0);
    expect(mine.textContent).toBe(`מה עם ${PRODUCT}`);
  });

  it("a link's label never wraps: nowrap, cut short with an ellipsis inside the bubble", async () => {
    const shadow = await boot([]);
    const css = (shadow.querySelector("style") as HTMLStyleElement).textContent ?? "";
    expect(css).toMatch(/\.bub a\.ulk\{[^}]*white-space:nowrap;/);
    expect(css).toContain("text-overflow:ellipsis");
  });
});

describe("window.__gotchaLinks", () => {
  it("plain(): the pop-up's line, links said by their labels", () => {
    const L = (window as any).__gotchaLinks;
    expect(L.plain(`מצאתי: ${PRODUCT}`, `${STORE}/`, "he")).toBe("מצאתי: לצפייה במוצר");
    expect(L.plain("[here](https://smoovee-ltd.com/a?b=1)", `${STORE}/`, "en")).toBe("here");
  });

  it.each([
    ["https://binyaminamarket.co.il", "binyaminamarket.co.il"],
    ["https://www.binyaminamarket.co.il", "binyaminamarket.co.il"],
    ["www.binyaminamarket.co.il", "binyaminamarket.co.il"],
    ["https://shop.example.com:443", "shop.example.com"],
    ["https://shop.example.com:8443", "shop.example.com:8443"],
    ["https://www.com", "www.com"],
    ["https://www.", "www."],
    ["ftp://www.example.com", ""],
  ])("storeHostKey(%s) = %s, the Woo connect page's rule", (url, key) => {
    expect((window as any).__gotchaLinks.storeHostKey(url)).toBe(key);
  });
});
