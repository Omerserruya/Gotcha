/**
 * The code snippet's bubble and pop-up (gotcha-site.js) and the Shopify
 * bootstrap's - the two launchers a merchant's site can draw - with the
 * merchant's one logo (Omer, 2026-10-25).
 *
 * Drives the REAL files in jsdom. The chat bundle each one mounts is
 * stubbed: only the launcher is under test here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";

const WIDGET_DIR = path.resolve(__dirname, "../../../../public/widget");
const SITE_SOURCE = fs.readFileSync(path.join(WIDGET_DIR, "gotcha-site.js"), "utf8");

const LOGO = "https://dev.gotcha.co.il/api/uploads/widget/logo-ok.png";

/** jsdom loads no images: one whose URL says "ok" loads, any other fails. */
class FakeImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  set src(url: string) {
    setTimeout(() => (url.includes("ok") ? this.onload?.() : this.onerror?.()), 0);
  }
}

function widget(overrides: { appearance?: Record<string, unknown>; ux?: Record<string, unknown> } = {}) {
  return {
    appearance: { primaryColor: "#d9cfc2", logoUrl: null, language: "en", ...overrides.appearance },
    welcome: { headline: "Hi", subline: "", assistantName: "Noa", suggestedQuestions: [] },
    features: {},
    offline: { active: false },
    ux: {
      kind: "chat",
      look: "gotcha",
      launcher: { position: "right", iconUrl: null },
      welcome: { avatarUrl: null },
      proactive: { enabled: true, delaySeconds: 1, message: "Need a hand?", maxPerSession: 1 },
      ...overrides.ux,
    },
    brand: { name: "HALVØ", initial: "H" },
    promotions: [],
  };
}

const flush = () => new Promise((r) => setTimeout(r, 5));

function mountSite(w: ReturnType<typeof widget>) {
  (0, eval)(SITE_SOURCE);
  (window as any).__gotchaSiteMount({
    api: "https://dev.gotcha.co.il",
    widgetId: "widget_test",
    data: { availability: "online", widget: w },
  });
  const shadow = document.getElementById("gotcha-chat-root")!.shadowRoot!;
  return { shadow, launcher: () => shadow.querySelector(".ldr") as HTMLButtonElement };
}

beforeEach(() => {
  document.body.innerHTML = "";
  delete (window as any).__gotchaSiteMounted;
  localStorage.clear();
  sessionStorage.clear();
  (window as any).Image = FakeImage;
  (window as any).matchMedia = vi.fn().mockImplementation((q: string) => ({
    matches: false,
    media: q,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }));
  (window as any).__gotchaShopifyChatApp = vi.fn(() => ({ open: vi.fn(), close: vi.fn() }));
  (globalThis as any).fetch = vi.fn(async () => ({ ok: true, json: async () => ({ data: {} }) }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("★★ the code snippet's bubble (gotcha-site.js)", () => {
  it("no logo: the brand's initial on the main colour", async () => {
    const { launcher } = mountSite(widget());
    await flush();
    expect(launcher().querySelector(".mark")!.textContent).toBe("H");
    expect(launcher().querySelector("img")).toBeNull();
    expect(launcher().getAttribute("data-logo")).not.toBe("1");
  });

  it("★ the logo once it has loaded, on white; the dot and the badge stay", async () => {
    const { shadow, launcher } = mountSite(widget({ appearance: { logoUrl: LOGO } }));
    // Until the image is there, the initial: never an empty or broken bubble.
    expect(launcher().querySelector(".mark")!.textContent).toBe("H");
    await flush();
    expect(launcher().querySelector("img.mark-img")!.getAttribute("src")).toBe(LOGO);
    expect(launcher().getAttribute("data-logo")).toBe("1");
    expect(launcher().querySelector(".on")).toBeTruthy();
    expect(launcher().querySelector(".bdg")).toBeTruthy();
    expect(shadow.querySelector("style")!.textContent).toContain(".ldr[data-logo='1']{background:#fff;}");
  });

  it("a logo that does not load leaves the initial", async () => {
    const { launcher } = mountSite(widget({ appearance: { logoUrl: "https://dev.gotcha.co.il/dead.png" } }));
    await flush();
    expect(launcher().querySelector("img")).toBeNull();
    expect(launcher().querySelector(".mark")!.textContent).toBe("H");
  });

  it("a legacy launcher.iconUrl still wins over the logo", async () => {
    const { launcher } = mountSite(
      widget({
        appearance: { logoUrl: LOGO },
        ux: { launcher: { position: "right", iconUrl: "https://cdn.example.com/icon-ok.png" } },
      }),
    );
    await flush();
    expect(launcher().querySelector("img")!.getAttribute("src")).toBe("https://cdn.example.com/icon-ok.png");
  });

  it("an empty logo is no logo, never the page's own address", async () => {
    const { launcher } = mountSite(widget({ appearance: { logoUrl: "" } }));
    await flush();
    expect(launcher().querySelector("img")).toBeNull();
  });

  it("★ the pop-up's avatar is the same logo", async () => {
    vi.useFakeTimers();
    const { shadow } = mountSite(widget({ appearance: { logoUrl: LOGO } }));
    await vi.advanceTimersByTimeAsync(4000);
    const av = shadow.querySelector(".pav")!;
    expect(av.querySelector("img")!.getAttribute("src")).toBe(LOGO);
    expect(av.getAttribute("data-logo")).toBe("1");
    expect(av.querySelector(".pav-on")).toBeTruthy();
  });
});

describe("★★ Add to cart on the store's own page (gotcha-site.js, W9c)", () => {
  it("★ after a same-origin add, the chat offers the store's cart page: its home plus cart/", async () => {
    mountSite(widget());
    const opts = (window as any).__gotchaShopifyChatApp.mock.calls[0][0];
    const fetchMock = vi.fn(async () => ({ ok: true }));
    (globalThis as any).fetch = fetchMock;
    const home = window.location.origin + "/shop/";
    // Backend's wooCartLine: the store's home with ?add-to-cart=. Stubbed: nothing reaches a real cart.
    const done = await opts.addToCart({ cartUrl: home + "?add-to-cart=12&quantity=1" });
    expect(fetchMock).toHaveBeenCalledWith(home + "?add-to-cart=12&quantity=1", expect.objectContaining({ credentials: "same-origin" }));
    expect(done).toEqual({ cartPage: home + "cart/" });
  });

  it("a store at the root: /cart/", async () => {
    mountSite(widget());
    const opts = (window as any).__gotchaShopifyChatApp.mock.calls[0][0];
    (globalThis as any).fetch = vi.fn(async () => ({ ok: true }));
    const done = await opts.addToCart({ cartUrl: window.location.origin + "/?add-to-cart=7" });
    expect(done).toEqual({ cartPage: window.location.origin + "/cart/" });
  });
});

describe("★★ talk to a person reaches the server (gotcha-site.js, 2026-10-26)", () => {
  /*
   * The adapter answered /handoff locally with { data: {} }: the visitor was
   * told "connecting you" and nobody was. Now it is the server's
   * POST /api/embedded-chat/handoff, with the visitor's own session.
   */
  const KEY = "cc_widget_test_";
  const adapter = () => (window as any).__gotchaShopifyChatApp.mock.calls[0][0];
  const answer = (status: number, body: unknown) =>
    vi.fn(async (..._args: unknown[]) => ({ ok: status < 400, status, json: async () => body }));

  beforeEach(() => {
    localStorage.setItem(KEY + "conversation", "sess_1");
    localStorage.setItem(KEY + "token", "tok_1");
  });

  it("★★ posts the visitor's session and token, and resolves on a handover", async () => {
    mountSite(widget());
    const fetchMock = answer(200, { data: { handedOver: true } });
    (globalThis as any).fetch = fetchMock;
    const res = await adapter().post("/api/embedded-chat/handoff", {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://dev.gotcha.co.il/api/embedded-chat/handoff");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ sessionId: "sess_1", sessionToken: "tok_1" });
    expect(res).toEqual({ data: { handedOver: true } });
  });

  it.each([
    ["403: the merchant has not turned the button on", 403, { error: "handoff_disabled" }],
    ["404: not this visitor's session", 404, { error: "unavailable" }],
    ["500", 500, { error: "unavailable" }],
  ])("★★ %s rejects - never a quiet success", async (_name, status, body) => {
    mountSite(widget());
    (globalThis as any).fetch = answer(status, body);
    await expect(adapter().post("/api/embedded-chat/handoff", {})).rejects.toMatchObject({ status });
  });

  it("★ an ok answer that is not a handover rejects too", async () => {
    mountSite(widget());
    (globalThis as any).fetch = answer(200, { data: {} });
    await expect(adapter().post("/api/embedded-chat/handoff", {})).rejects.toThrow("not_handed_over");
  });

  it("/events and /lead still resolve here, without a request", async () => {
    mountSite(widget());
    const fetchMock = answer(200, {});
    (globalThis as any).fetch = fetchMock;
    await expect(adapter().post("/api/embedded-chat/events", {})).resolves.toEqual({ data: {} });
    await expect(adapter().post("/api/embedded-chat/lead", {})).resolves.toEqual({ data: {} });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("★★ a conversation with a person reads as one (gotcha-site.js, Omer 28.11)", () => {
  /*
   * The adapter said isHandedOver: false on every answer, so after the bot
   * handed over, the widget still drew the bot typing after each message.
   * It now passes on the server's word when the server gives it.
   */
  const KEY = "cc_widget_test_";
  const adapter = () => (window as any).__gotchaShopifyChatApp.mock.calls[0][0];
  const answer = (body: unknown) => vi.fn(async (..._args: unknown[]) => ({ ok: true, status: 200, json: async () => body }));

  beforeEach(() => {
    localStorage.setItem(KEY + "conversation", "sess_1");
    localStorage.setItem(KEY + "token", "tok_1");
  });

  it("★★ a poll whose conversation is with a person says so", async () => {
    mountSite(widget());
    (globalThis as any).fetch = answer({ data: [], conversation: { isHandedOver: true } });
    const res = await adapter().get("/api/embedded-chat/messages");
    expect(res.data.isHandedOver).toBe(true);
  });

  it.each([
    ["an older answer (no conversation)", { data: [] }],
    ["anything but an explicit true", { data: [], conversation: { isHandedOver: "yes" } }],
  ])("%s reads as with the bot, as before", async (_name, body) => {
    mountSite(widget());
    (globalThis as any).fetch = answer(body);
    const res = await adapter().get("/api/embedded-chat/messages");
    expect(res.data.isHandedOver).toBe(false);
  });

  it("★★ opening a conversation already with a person says so (from /init)", async () => {
    mountSite(widget());
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: { sessionId: "sess_1", sessionToken: "tok_1", isHandedOver: true } }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) });
    (globalThis as any).fetch = fetchMock;
    const res = await adapter().post("/api/embedded-chat/conversation", {});
    expect(res.data.isHandedOver).toBe(true);
  });

  it("★ opening one with the bot stays with the bot", async () => {
    mountSite(widget());
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: { sessionId: "sess_1", sessionToken: "tok_1" } }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) });
    (globalThis as any).fetch = fetchMock;
    const res = await adapter().post("/api/embedded-chat/conversation", {});
    expect(res.data.isHandedOver).toBe(false);
  });
});

describe("★★ whether a bot answers reaches the chat (gotcha-site.js, Backend ai 72b121289, 02.12)", () => {
  const KEY = "cc_widget_test_";
  const adapter = () => (window as any).__gotchaShopifyChatApp.mock.calls[0][0];
  const answer = (body: unknown) => vi.fn(async (..._args: unknown[]) => ({ ok: true, status: 200, json: async () => body }));
  const opened = (init: unknown, read: unknown) =>
    vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => init })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => read });

  beforeEach(() => {
    localStorage.setItem(KEY + "conversation", "sess_1");
    localStorage.setItem(KEY + "token", "tok_1");
  });

  it.each([false, true])("★★ a poll passes the server's aiReplies: %s", async (value) => {
    mountSite(widget());
    (globalThis as any).fetch = answer({ data: [], conversation: { isHandedOver: false, aiReplies: value } });
    const res = await adapter().get("/api/embedded-chat/messages");
    expect(res.data.aiReplies).toBe(value);
  });

  it.each([
    ["an older answer (no aiReplies)", { data: [], conversation: { isHandedOver: false } }],
    ["not a boolean", { data: [], conversation: { aiReplies: "no" } }],
  ])("★ %s passes nothing, so the chat keeps what it had", async (_name, body) => {
    mountSite(widget());
    (globalThis as any).fetch = answer(body);
    const res = await adapter().get("/api/embedded-chat/messages");
    expect(res.data.aiReplies).toBeUndefined();
  });

  it("★★ opening: the read's word wins over /init's (it is the newer)", async () => {
    mountSite(widget());
    (globalThis as any).fetch = opened(
      { data: { sessionId: "sess_1", sessionToken: "tok_1", aiReplies: true } },
      { data: [], conversation: { aiReplies: false } },
    );
    const res = await adapter().post("/api/embedded-chat/conversation", {});
    expect(res.data.aiReplies).toBe(false);
  });

  it("★ opening: /init's word when the read has none", async () => {
    mountSite(widget());
    (globalThis as any).fetch = opened({ data: { sessionId: "sess_1", sessionToken: "tok_1", aiReplies: false } }, { data: [] });
    const res = await adapter().post("/api/embedded-chat/conversation", {});
    expect(res.data.aiReplies).toBe(false);
  });

  it("★ opening against an older server: nothing passed", async () => {
    mountSite(widget());
    (globalThis as any).fetch = opened({ data: { sessionId: "sess_1", sessionToken: "tok_1" } }, { data: [] });
    const res = await adapter().post("/api/embedded-chat/conversation", {});
    expect(res.data.aiReplies).toBeUndefined();
  });
});

describe("★★ the launcher's place (gotcha-site.js, Omer 2026-11-24)", () => {
  const phone = (on: boolean) => {
    (window as any).matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: on && q.includes("max-width: 560px"),
      media: q,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));
  };
  const host = () => document.getElementById("gotcha-chat-root")!;
  const place = () => ({
    right: host().style.right,
    left: host().style.left,
    bottom: host().style.bottom,
    side: host().style.getPropertyValue("--gotcha-side"),
    up: host().style.getPropertyValue("--gotcha-bottom"),
  });
  const css = () =>
    Array.from(host().shadowRoot!.querySelectorAll("style")).map((s) => s.textContent).join("");

  it("unset: design 7's 22px from the side and the bottom, as before", () => {
    mountSite(widget());
    expect(place()).toEqual({ right: "22px", left: "auto", bottom: "22px", side: "22px", up: "22px" });
  });

  it("a computer: the merchant's distances, on the chosen side; the pop-up follows", () => {
    mountSite(widget({ ux: { launcher: { position: "left", offsetSide: 40, offsetBottom: 80, mobileOffsetSide: 5, mobileOffsetBottom: 160 } } }));
    expect(place()).toEqual({ right: "auto", left: "40px", bottom: "80px", side: "40px", up: "80px" });
    expect(css()).toContain(".pop{position:fixed;bottom:calc(var(--gotcha-bottom, 22px) + var(--gotcha-size, 56px) + 12px);left:var(--gotcha-side, 22px);");
  });

  it("a phone: the phone's distances", () => {
    phone(true);
    mountSite(widget({ ux: { launcher: { position: "right", mobilePosition: "right", offsetSide: 40, offsetBottom: 80, mobileOffsetSide: 5, mobileOffsetBottom: 160 } } }));
    expect(place()).toMatchObject({ right: "5px", bottom: "160px", side: "5px", up: "160px" });
  });

  it.each([
    [{ offsetBottom: 900 }, "200px"],
    [{ offsetBottom: -5 }, "0px"],
    [{ offsetBottom: "abc" }, "22px"],
    [{ offsetBottom: null }, "22px"],
    [{ offsetBottom: 0 }, "0px"],
  ])("%o: bottom %s", (launcher, bottom) => {
    mountSite(widget({ ux: { launcher: { position: "right", ...launcher } } }));
    expect(host().style.bottom).toBe(bottom);
  });

  it("the WhatsApp kind moves too, and keeps its own 18px side when unset", () => {
    (0, eval)(SITE_SOURCE);
    // The real WhatsApp widget, drawing into a host of our own.
    const h = document.createElement("div");
    document.body.appendChild(h);
    const shadow = h.attachShadow({ mode: "open" });
    const draw = (launcher: Record<string, unknown>) =>
      (window as any).__gotchaWhatsappWidget({
        host: h,
        shadow,
        widget: { ux: { kind: "whatsapp", launcher }, appearance: {}, welcome: {} },
        lang: "he",
        session: () => null,
        start: async () => "https://wa.me/1",
      });
    draw({ position: "right" });
    expect([h.style.right, h.style.bottom]).toEqual(["18px", "22px"]);
    draw({ position: "right", offsetSide: 30, offsetBottom: 70 });
    expect([h.style.right, h.style.bottom]).toEqual(["30px", "70px"]);
  });
});

describe("★★ the launcher's size (gotcha-site.js, Omer 08.12)", () => {
  const host = () => document.getElementById("gotcha-chat-root")!;
  const box = () => {
    const css = Array.from(host().shadowRoot!.querySelectorAll("style")).map((s) => s.textContent).join("");
    return (css.match(/\.ldr\{position:relative;width:(\d+)px;height:(\d+)px;/) ?? []).slice(1).join("x");
  };

  it.each([
    ["never chosen (absent)", undefined, "56"],
    ["never chosen (null)", null, "56"],
    // The old default every save wrote (16 rows on prod): no merchant chose it.
    ["the old default 48", 48, "56"],
    ["junk", "big", "56"],
    ["small", 50, "50"],
    ["medium", 56, "56"],
    ["large", 64, "64"],
    // Real choices from the old editor apply as stored.
    ["a stored 60", 60, "60"],
    ["a stored 67", 67, "67"],
    ["too small", 20, "44"],
    ["too big", 300, "96"],
  ])("★ %s: %s draws %spx, and the host carries it for the pop-up and the panel", (_, size, px) => {
    mountSite(widget({ ux: { launcher: { position: "right", ...(size === undefined ? {} : { size }) } } }));
    expect(box()).toBe(`${px}x${px}`);
    expect(host().style.getPropertyValue("--gotcha-size")).toBe(`${px}px`);
  });

  it("★ the WhatsApp look keeps the chosen size (it used to force 56)", () => {
    mountSite(widget({ ux: { look: "whatsapp", launcher: { position: "right", size: 64 } } }));
    expect(box()).toBe("64x64");
  });

  it("★ the WhatsApp kind: its own 58px unset, a chosen size applies", () => {
    (0, eval)(SITE_SOURCE);
    const h = document.createElement("div");
    document.body.appendChild(h);
    const shadow = h.attachShadow({ mode: "open" });
    const draw = (launcher: Record<string, unknown>) => {
      shadow.innerHTML = "";
      (window as any).__gotchaWhatsappWidget({
        host: h,
        shadow,
        widget: { ux: { kind: "whatsapp", launcher }, appearance: {}, welcome: {} },
        lang: "he",
        session: () => null,
        start: async () => "https://wa.me/1",
      });
      const css = Array.from(shadow.querySelectorAll("style")).map((s) => s.textContent).join("");
      return [(css.match(/\.fab\{width:(\d+)px/) ?? [])[1], h.style.getPropertyValue("--gotcha-size")];
    };
    expect(draw({ position: "right" })).toEqual(["58", "58px"]);
    expect(draw({ position: "right", size: 48 })).toEqual(["58", "58px"]);
    expect(draw({ position: "right", size: 50 })).toEqual(["50", "50px"]);
  });
});

describe("★★ a bot message's quick replies reach the bundle (gotcha-site.js, 03.12)", () => {
  /*
   * The adapter rebuilds every message from named fields, so a field it does
   * not name never reaches the chat: the chips would never draw on the web
   * chat. Backend stores them in metadata and surfaces them beside it.
   */
  const KEY = "cc_widget_test_";
  const adapter = () => (window as any).__gotchaShopifyChatApp.mock.calls[0][0];
  beforeEach(() => {
    localStorage.setItem(KEY + "conversation", "sess_1");
    localStorage.setItem(KEY + "token", "tok_1");
  });

  it("★★ beside the message or in its metadata; null when there are none", async () => {
    mountSite(widget());
    (globalThis as any).fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [
      { id: "a", direction: "OUTBOUND", body: "Which size?", quickReplies: ["S", "M"] },
      { id: "b", direction: "OUTBOUND", body: "Anything else?", metadata: { quickReplies: ["Yes", "No"] } },
      { id: "c", direction: "OUTBOUND", body: "Hi" },
      { id: "d", direction: "OUTBOUND", body: "Odd", quickReplies: "S,M" },
    ] }) }));
    const res = await adapter().get("/api/embedded-chat/messages");
    expect(res.data.messages.map((m: any) => m.quickReplies)).toEqual([["S", "M"], ["Yes", "No"], null, null]);
  });

  it("★ a pushed message goes through the same reader", () => {
    mountSite(widget());
    const [m] = adapter().normalize([{ id: "a", direction: "OUTBOUND", body: "x", metadata: { quickReplies: ["Show me"] } }]);
    expect(m.quickReplies).toEqual(["Show me"]);
  });
});

describe("★★ similar items reach the server (gotcha-site.js, 03.12)", () => {
  /*
   * The adapter answers any path it does not name with { data: {} }, which the
   * bundle would read as "nothing similar" and hide the button: it must ask
   * the server, with the visitor's own session, and read the message it gets.
   */
  const KEY = "cc_widget_test_";
  const adapter = () => (window as any).__gotchaShopifyChatApp.mock.calls[0][0];
  const answer = (status: number, body: unknown) =>
    vi.fn(async (..._args: unknown[]) => ({ ok: status < 400, status, json: async () => body }));
  beforeEach(() => {
    localStorage.setItem(KEY + "conversation", "sess_1");
    localStorage.setItem(KEY + "token", "tok_1");
  });

  it("★★ posts the session, the token and the product; the message comes back in the bundle's shape", async () => {
    mountSite(widget());
    const fetchMock = answer(200, { data: { message: {
      id: "s1", direction: "OUTBOUND", body: "", senderDisplayName: "Noa", timestamp: "2026-12-03T10:00:05Z",
      metadata: { commerce: { addToCartEnabled: false, products: [{ productId: "201" }] } },
    } } });
    (globalThis as any).fetch = fetchMock;
    const res = await adapter().post("/api/embedded-chat/products/similar", { productId: "111" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://dev.gotcha.co.il/api/embedded-chat/products/similar");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ sessionId: "sess_1", sessionToken: "tok_1", productId: "111" });
    expect(res.data.message).toMatchObject({
      id: "s1", author: "Noa", createdAt: "2026-12-03T10:00:05Z",
      commerce: { addToCartEnabled: false, products: [{ productId: "201" }] },
    });
  });

  it("★ nothing similar reads as null", async () => {
    mountSite(widget());
    (globalThis as any).fetch = answer(200, { data: { message: null, products: [] } });
    const res = await adapter().post("/api/embedded-chat/products/similar", { productId: "111" });
    expect(res).toEqual({ data: { message: null, products: [] } });
  });

  it("★ a refusal rejects with its status and body, never a quiet empty answer", async () => {
    mountSite(widget());
    (globalThis as any).fetch = answer(404, { error: "product_not_found" });
    await expect(adapter().post("/api/embedded-chat/products/similar", { productId: "x" })).rejects.toMatchObject({ status: 404, body: { error: "product_not_found" } });
  });
});
