/**
 * Night item 5 (Omer, 2026-12-09): when the merchant turned it on
 * (ux.cartNudge.enabled), the code snippet (gotcha-site.js) says a word when
 * the visitor adds a product to the cart: once per product, never over an
 * open chat, never breaking the store's own call.
 *
 * Drives the REAL file in jsdom; the chat bundle is stubbed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";

const WIDGET_DIR = path.resolve(__dirname, "../../../../public/widget");
const SITE_SOURCE = fs.readFileSync(path.join(WIDGET_DIR, "gotcha-site.js"), "utf8");

function widget(cartNudge: unknown, language = "en") {
  return {
    appearance: { primaryColor: "#d9cfc2", logoUrl: null, language },
    welcome: { headline: "Hi", subline: "", assistantName: "Noa", suggestedQuestions: [] },
    features: {},
    offline: { active: false },
    ux: {
      kind: "chat",
      look: "gotcha",
      launcher: { position: "right", iconUrl: null },
      welcome: { avatarUrl: null },
      proactive: { enabled: false, delaySeconds: 1, message: "", maxPerSession: 1 },
      cartNudge,
    },
    brand: { name: "HALVØ", initial: "H" },
    promotions: [],
  };
}

const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));

// jsdom would really send an XHR: the store's own send is a no-op here, set before the widget
// wraps it (it wraps once per page).
XMLHttpRequest.prototype.send = function () {};

let app: { open: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
let storeFetch: ReturnType<typeof vi.fn>;

function mount(w: ReturnType<typeof widget>) {
  (0, eval)(SITE_SOURCE);
  (window as any).__gotchaSiteMount({
    api: "https://dev.gotcha.co.il",
    widgetId: "widget_test",
    data: { availability: "online", widget: w },
  });
  return document.getElementById("gotcha-chat-root")!.shadowRoot!;
}

const said = (shadow: ShadowRoot) => shadow.querySelector(".pop-m")?.textContent ?? null;

/** The store's add-to-cart answer, as Shopify's /cart/add.js gives it. */
const added = (item: Record<string, unknown> | null, ok = true) => ({
  ok,
  clone() {
    return this;
  },
  json: async () => item,
});

beforeEach(() => {
  document.body.innerHTML = "";
  delete (window as any).__gotchaSiteMounted;
  delete (window as any).jQuery;
  // A new page: no listeners yet (the patches themselves stay on the jsdom window).
  (window as any).__gotchaCartListeners = [];
  localStorage.clear();
  sessionStorage.clear();
  (window as any).Image = class {
    set src(_: string) {}
  };
  // Reduced motion: the pop-up's message is drawn without the typing pause.
  (window as any).matchMedia = vi.fn().mockImplementation((q: string) => ({
    matches: q.includes("reduce"),
    media: q,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }));
  app = { open: vi.fn(), close: vi.fn() };
  (window as any).__gotchaShopifyChatApp = vi.fn(() => app);
  storeFetch = vi.fn(async (url: string) =>
    String(url).includes("/cart/add")
      ? added({ product_id: 7, product_title: "  Linen   shirt " })
      : { ok: true, clone() { return this; }, json: async () => ({ data: {} }) },
  );
  (globalThis as any).fetch = storeFetch;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("★★ the cart nudge (gotcha-site.js)", () => {
  it("★ off (the default): an add says nothing", async () => {
    const shadow = mount(widget(undefined));
    await window.fetch("/cart/add.js", { method: "POST" });
    await wait();
    expect(shadow.querySelector(".pop")).toBeNull();
  });

  it("★★ on: a fetch to /cart/add.js says the product's name, once per product", async () => {
    const shadow = mount(widget({ enabled: true }));
    const answer = await window.fetch("/cart/add.js", { method: "POST" });
    // The store's own call is untouched: its caller gets the answer it asked for.
    expect(await (answer as any).json()).toEqual({ product_id: 7, product_title: "  Linen   shirt " });
    await wait();
    expect(said(shadow)).toBe(
      "We saw you added Linen shirt to your cart. Any questions, or want to see what goes with it? I'm here.",
    );
    shadow.querySelector<HTMLButtonElement>(".pop-x")!.click();
    await window.fetch("/cart/add.js", { method: "POST" });
    await wait();
    expect(shadow.querySelector(".pop")).toBeNull();
    storeFetch.mockResolvedValueOnce(added({ items: [{ product_id: 9, product_title: "Wool hat" }] }));
    await window.fetch("/cart/add", { method: "POST" });
    await wait();
    expect(said(shadow)).toContain("Wool hat");
  });

  it("★ Hebrew, and a product with no name: the words without one", async () => {
    storeFetch.mockResolvedValueOnce(added({ product_id: 3 }));
    const shadow = mount(widget({ enabled: true }, "he"));
    await window.fetch("/cart/add.js", { method: "POST" });
    await wait();
    expect(said(shadow)).toBe("ראינו שהוספתם מוצר לסל. יש שאלות? אני כאן.");
  });

  it("★ a name is said as written, \"$&\" and all", async () => {
    storeFetch.mockResolvedValueOnce(added({ product_id: 4, product_title: "Tee $& co" }));
    const shadow = mount(widget({ enabled: true }));
    await window.fetch("/cart/add.js", { method: "POST" });
    await wait();
    expect(said(shadow)).toContain("added Tee $& co to your cart");
  });

  it("a refused add, or another address, says nothing", async () => {
    storeFetch.mockResolvedValueOnce(added({ product_id: 5 }, false));
    const shadow = mount(widget({ enabled: true }));
    await window.fetch("/cart/add.js", { method: "POST" });
    await window.fetch("/cart/change.js", { method: "POST" });
    await window.fetch("/cart/additional", { method: "POST" });
    await wait();
    expect(shadow.querySelector(".pop")).toBeNull();
  });

  it("★ never over an open chat", async () => {
    const shadow = mount(widget({ enabled: true }));
    // The panel says it opened (the bundle's onOpened); the stub opens nothing, so it is said here.
    const opts = (window as any).__gotchaShopifyChatApp.mock.calls[0]?.[0];
    expect(opts?.onOpened).toBeTypeOf("function");
    opts.onOpened();
    await window.fetch("/cart/add.js", { method: "POST" });
    await wait();
    expect(shadow.querySelector(".pop")).toBeNull();
  });

  it("★ an XHR to /cart/add.js is heard too", async () => {
    const shadow = mount(widget({ enabled: true }));
    const x = new XMLHttpRequest();
    x.open("POST", "/cart/add.js");
    Object.defineProperty(x, "status", { value: 200 });
    Object.defineProperty(x, "responseText", { value: JSON.stringify({ product_id: 11, title: "Mug" }) });
    // Nothing is sent (see the top): the load is played here.
    x.send();
    x.dispatchEvent(new Event("load"));
    await wait();
    expect(said(shadow)).toContain("Mug");
  });

  it("★★ WooCommerce's added_to_cart, through its jQuery", async () => {
    const handlers: Record<string, (...a: unknown[]) => void> = {};
    (window as any).jQuery = () => ({ on: (name: string, fn: (...a: unknown[]) => void) => (handlers[name] = fn) });
    const shadow = mount(widget({ enabled: true }));
    const button = {
      data: (k: string) => (k === "product_id" ? 21 : undefined),
      closest: () => ({ find: () => ({ first: () => ({ text: () => "Clay vase" }) }) }),
    };
    handlers.added_to_cart?.({}, {}, "", button);
    await wait();
    expect(said(shadow)).toContain("Clay vase");
  });

  it("★ a plain form that reloads: said on the next page, within a minute", async () => {
    sessionStorage.setItem(
      "gotcha_cart_pending",
      JSON.stringify({ id: "31", name: "Desk lamp", at: Date.now() - 5000 }),
    );
    const shadow = mount(widget({ enabled: true }));
    await wait();
    expect(said(shadow)).toContain("Desk lamp");
    expect(sessionStorage.getItem("gotcha_cart_pending")).toBeNull();
  });

  it("an old pending add is not said", async () => {
    sessionStorage.setItem("gotcha_cart_pending", JSON.stringify({ id: "32", name: "Old", at: Date.now() - 120000 }));
    const shadow = mount(widget({ enabled: true }));
    await wait();
    expect(shadow.querySelector(".pop")).toBeNull();
  });

  it("★ the form's submit is remembered: Woo's add-to-cart field, the page's title", async () => {
    mount(widget({ enabled: true }));
    document.body.insertAdjacentHTML(
      "beforeend",
      '<h1 class="product_title">Oak board</h1><form id="f"><button name="add-to-cart" value="44">Add</button></form>',
    );
    const form = document.getElementById("f") as HTMLFormElement;
    form.addEventListener("submit", (e) => e.preventDefault());
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(JSON.parse(sessionStorage.getItem("gotcha_cart_pending")!)).toMatchObject({ id: "44", name: "Oak board" });
  });

  it("★ a tap on the words opens the chat", async () => {
    const shadow = mount(widget({ enabled: true }));
    await window.fetch("/cart/add.js", { method: "POST" });
    await wait();
    shadow.querySelector<HTMLButtonElement>(".pop-m")!.click();
    expect(app.open).toHaveBeenCalled();
  });
});
