/**
 * ★★ What the bot is doing, in the row where the dots were (Omer, 15.12;
 * Backend feat/visitor-phase-1215). A running turn sends
 * { conversationId, turnId, phase, seq, at } on the visitor socket
 * ("visitor:phase") and the same frame on every read (data.phase, or beside a
 * bare-list data); "done", or a read's null, ends it.
 *
 * While a reply is on its way: a text skeleton in the flow, two card shapes
 * once the turn looked for products (never for an order question), and the
 * line, last, saying the step. Harness: widget-ai-replies.test.ts's.
 * ⚠ Every host call is a mock.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";

const WIDGET_SOURCE = fs.readFileSync(path.resolve(__dirname, "../../../../public/widget/gotcha-shopify-chat.js"), "utf8");
const flush = async (ms = 20) => {
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(ms);
  else await new Promise((r) => setTimeout(r, ms));
};
const HELLO = [{ id: "m1", direction: "OUTBOUND", body: "Hi! How can I help?", messageType: "text", createdAt: "2026-12-02T10:00:00Z" }];

interface Opts { read?: () => Record<string, unknown>; socket?: boolean; language?: string; look?: string }

let handlers: Record<string, any> = {};
async function boot(o: Opts = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: "open" });
  const storeData: Record<string, string> = { session: "conv1", conversation: "conv1", token: "secret" };
  const post = vi.fn(async (p: string) =>
    p.endsWith("/conversation")
      ? { data: { conversationId: "conv1", status: "OPEN", isHandedOver: false, messages: HELLO } }
      : { data: {} },
  );
  const get = vi.fn(async () => (o.read ? o.read() : { data: { conversationId: "conv1", isHandedOver: false, messages: [] } }));
  const state: any = {
    api: "https://dev.gotcha.co.il", assets: "https://dev.gotcha.co.il", apiPath: "/api/embedded-chat",
    context: { pageType: "page", productHandle: null, locale: "en" }, availability: "online",
    store: { get: (k: string) => storeData[k] ?? null, set: (k: string, v: string) => { storeData[k] = v; }, del: (k: string) => { delete storeData[k]; } },
    post, get, shadow, setUnread: vi.fn(), onOpened: vi.fn(), onClosed: vi.fn(),
    whatsappHandoff: vi.fn(), whatsappPhoneHandoff: vi.fn(),
    ...(o.socket ? { socketAuth: () => ({ webchatToken: "secret", conversationId: "conv1" }), normalize: (list: any[]) => list } : {}),
    widget: {
      appearance: { primaryColor: "#111827", contrastColor: "#ffffff", logoUrl: null, avatarUrl: null, launcherIcon: "chat", launcherPosition: "right", cornerRadius: 20, language: o.language ?? "en", direction: "auto", showPoweredBy: true },
      welcome: { headline: "Hi there", subline: "", assistantName: "Store Assistant", suggestedQuestions: [] },
      offline: { active: false, message: "", behavior: "ai", formFields: [], consentRequired: false, consentText: "" },
      features: { humanHandoff: true, productMessaging: false, addToCart: false, whatsappHandoff: false, waHandoffMode: "off" },
      ux: { look: o.look ?? "gotcha" },
      brand: { name: "GOTCHA", initial: "G" },
    },
  };
  const app = (window as any).__gotchaShopifyChatApp(state);
  app.open();
  await flush();
  return { app, shadow, post, get };
}

const say = async (h: { shadow: ShadowRoot }, text: string) => {
  const ta = h.shadow.querySelector("textarea") as HTMLTextAreaElement;
  ta.value = text;
  ta.dispatchEvent(new Event("input"));
  (h.shadow.querySelector("form.cmp") as HTMLFormElement).dispatchEvent(new Event("submit", { cancelable: true }));
  await flush();
};
const withSocket = () => {
  (window as any).io = vi.fn(() => ({ on: (ev: string, fn: any) => { handlers[ev] = fn; }, io: { on: vi.fn() }, connected: false, disconnect: vi.fn(), close: vi.fn() }));
};
const phase = async (turnId: string, name: string, seq: number, conversationId = "conv1") => {
  handlers["visitor:phase"]({ conversationId, turnId, phase: name, seq, at: new Date().toISOString() });
  await flush();
};
const reply = async (id: string, body: string) => {
  handlers["visitor:message"]({ conversationId: "conv1", message: { id, direction: "OUTBOUND", body, messageType: "text", author: "Store Assistant", authorKind: "ai", createdAt: new Date().toISOString() } });
  await flush();
};
const rows = (h: { shadow: ShadowRoot }) => Array.from(h.shadow.querySelectorAll(".row")) as HTMLElement[];
const line = (h: { shadow: ShadowRoot }) => h.shadow.querySelector(".onit") as HTMLElement | null;
const words = (h: { shadow: ShadowRoot }) => line(h)?.textContent ?? null;
const cardShapes = (h: { shadow: ShadowRoot }) => h.shadow.querySelectorAll(".skc").length;
const sheet = (h: { shadow: ShadowRoot }) => Array.from(h.shadow.querySelectorAll("style")).map((n) => n.textContent).join("");

beforeEach(() => {
  document.body.innerHTML = "";
  handlers = {};
  (window as any).matchMedia = vi.fn().mockImplementation((q: string) => ({ matches: false, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }));
  delete (window as any).io;
  (0, eval)(WIDGET_SOURCE);
});
afterEach(() => { vi.useRealTimers(); delete (window as any).io; });

describe("★★ while a reply is on its way", () => {
  it("★ a send: the text skeleton, then the line LAST, where the dots were; no card shapes", async () => {
    withSocket();
    const h = await boot({ socket: true });
    await say(h, "hello");
    const all = rows(h);
    expect(all[all.length - 1]).toBe(line(h));
    expect(all[all.length - 2].querySelector(".skb")).not.toBeNull();
    // Nothing from the server yet: the line says only that it is on it.
    expect(words(h)).toBe("On it…");
    expect(line(h)!.getAttribute("role")).toBe("status");
    expect(line(h)!.getAttribute("aria-live")).toBe("polite");
    // The line speaks; the skeleton is shape only.
    expect(h.shadow.querySelector(".skb")!.getAttribute("aria-hidden")).toBe("true");
    expect(cardShapes(h)).toBe(0);
  });

  it("★★ each step in its own words; looking for products adds two card shapes, which stay through writing", async () => {
    withSocket();
    const h = await boot({ socket: true });
    await say(h, "a silver bracelet");
    await phase("t1", "thinking", 1);
    expect(words(h)).toBe("Thinking it over…");
    expect(cardShapes(h)).toBe(0);
    await phase("t1", "searching_products", 2);
    expect(words(h)).toBe("Looking for products…");
    expect(cardShapes(h)).toBe(2);
    await phase("t1", "writing", 3);
    expect(words(h)).toBe("Writing a reply…");
    expect(cardShapes(h)).toBe(2);
    const all = rows(h);
    expect(all[all.length - 1]).toBe(line(h));
  });

  it("★ the card shapes are the carousel they stand for: a row of 200px, a square picture, a title line, the button (demo2 15.12)", async () => {
    withSocket();
    const h = await boot({ socket: true });
    await say(h, "a silver bracelet");
    await phase("t1", "searching_products", 1);
    const shape = h.shadow.querySelector(".skc") as HTMLElement;
    expect(Array.from(shape.children).map((c) => c.className)).toEqual(["skl skc-im", "skl skc-ti", "skl skc-bt"]);
    const css = sheet(h);
    // Side by side, not stacked (they inherited .row's column), at the real card's width and picture.
    expect(css).toContain(".row.skc-row{flex-direction:row;");
    expect(css).toContain(".skc{flex:0 0 200px;width:200px;");
    expect(css).toContain(".car-tr>*{box-sizing:border-box;flex:0 0 200px;");
    expect(css).toContain(".skc .skc-im{aspect-ratio:1/1;");
    expect(css).toMatch(/\.card-im\{[^}]*aspect-ratio:1\/1/);
  });

  it("★★ an order question never shows card shapes", async () => {
    withSocket();
    const h = await boot({ socket: true });
    await say(h, "where is my order");
    await phase("t1", "checking_order", 1);
    expect(words(h)).toBe("Checking your order…");
    await phase("t1", "writing", 2);
    expect(cardShapes(h)).toBe(0);
  });

  it("★★ the reply lands: skeletons and line go, the reply fades in once", async () => {
    withSocket();
    const h = await boot({ socket: true });
    await say(h, "hello");
    await phase("t1", "searching_products", 1);
    await reply("r1", "Here are two");
    expect(line(h)).toBeNull();
    expect(h.shadow.querySelector(".skb")).toBeNull();
    expect(cardShapes(h)).toBe(0);
    const landed = rows(h).find((r) => r.textContent!.includes("Here are two"))!;
    expect(landed.getAttribute("data-in")).toBe("1");
    // The next render draws it plainly: the fade is once.
    await say(h, "thanks");
    expect(rows(h).find((r) => r.textContent!.includes("Here are two"))!.hasAttribute("data-in")).toBe(false);
  });

  it("★★ a late frame of a turn whose reply landed changes nothing; done after the reply, nothing", async () => {
    withSocket();
    const h = await boot({ socket: true });
    await say(h, "hello");
    await phase("t1", "thinking", 1);
    await reply("r1", "Hi");
    await phase("t1", "writing", 2);
    expect(line(h)).toBeNull();
    await phase("t1", "done", 3);
    expect(line(h)).toBeNull();
  });

  it("★ an older or repeated seq of the same turn is dropped", async () => {
    withSocket();
    const h = await boot({ socket: true });
    await say(h, "hello");
    await phase("t1", "writing", 5);
    await phase("t1", "thinking", 4);
    await phase("t1", "searching_products", 5);
    expect(words(h)).toBe("Writing a reply…");
    expect(cardShapes(h)).toBe(0);
  });

  it("★ done before the reply: the line still waits, in its plainest words", async () => {
    withSocket();
    const h = await boot({ socket: true });
    await say(h, "hello");
    await phase("t1", "writing", 1);
    await phase("t1", "done", 2);
    expect(words(h)).toBe("On it…");
  });

  it("★ a frame for another conversation changes nothing; an unknown step reads 'On it…'", async () => {
    withSocket();
    const h = await boot({ socket: true });
    await say(h, "hello");
    await phase("t1", "searching_products", 1, "other");
    expect(words(h)).toBe("On it…");
    expect(cardShapes(h)).toBe(0);
    await phase("t1", "consulting_the_stars", 2);
    expect(words(h)).toBe("On it…");
    expect(line(h)!.getAttribute("data-phase")).toBe("working");
  });

  it("★ a turn already running when the widget opens (a reload): the line, without a send", async () => {
    withSocket();
    const h = await boot({ socket: true });
    expect(line(h)).toBeNull();
    await phase("t9", "looking_at_picture", 1);
    expect(words(h)).toBe("Looking at your picture…");
  });

  it("★ handing over says so", async () => {
    withSocket();
    const h = await boot({ socket: true });
    await say(h, "a person please");
    await phase("t1", "handing_over", 1);
    expect(words(h)).toBe("Passing you to the team…");
  });

  it("★ with no frame for 25s the step goes; the line says only that it is on it", async () => {
    vi.useFakeTimers();
    withSocket();
    const h = await boot({ socket: true });
    await say(h, "hello");
    await phase("t1", "reading_knowledge", 1);
    await flush(24000);
    expect(words(h)).toBe("Checking the store's info…");
    await flush(1500);
    expect(words(h)).toBe("On it…");
  });

  it("★ in Hebrew, every step in the approved words", async () => {
    withSocket();
    const h = await boot({ socket: true, language: "he" });
    await say(h, "שלום");
    const he: Array<[string, string]> = [
      ["thinking", "חושבים על זה…"], ["searching_products", "מחפשים מוצרים…"], ["checking_order", "בודקים את ההזמנה…"],
      ["looking_at_picture", "מסתכלים על התמונה…"], ["watching_video", "צופים בסרטון…"], ["reading_knowledge", "בודקים במידע של החנות…"],
      ["writing", "כותבים תשובה…"], ["handing_over", "מעבירים לצוות…"],
    ];
    let seq = 0;
    for (const [key, text] of he) {
      await phase("t1", key, ++seq);
      expect(words(h)).toBe(text);
    }
    await phase("t1", "something_new", ++seq);
    expect(words(h)).toBe("עובדים על זה…");
    expect(line(h)!.getAttribute("dir")).toBe("rtl");
  });
});

describe("★★ the same frame on a read, for a visitor the socket cannot reach", () => {
  it("★★ data.phase draws the step; a read's null ends it", async () => {
    vi.useFakeTimers();
    let frame: unknown = { turnId: "t1", phase: "searching_products", seq: 1, at: "2026-12-15T10:00:00Z" };
    const h = await boot({ read: () => ({ data: { conversationId: "conv1", isHandedOver: false, messages: [], phase: frame } }) });
    await say(h, "hello");
    await flush(1600); // the re-read after a send
    expect(words(h)).toBe("Looking for products…");
    expect(cardShapes(h)).toBe(2);
    frame = null;
    await flush(10000);
    expect(words(h)).toBe("On it…");
    expect(cardShapes(h)).toBe(0);
  });

  it("★ a response whose data is not where the frame is: the frame beside it", async () => {
    vi.useFakeTimers();
    const h = await boot({ read: () => ({ data: { conversationId: "conv1", isHandedOver: false, messages: [] }, phase: { turnId: "t1", phase: "checking_order", seq: 1 } }) });
    await say(h, "hello");
    await flush(1600);
    expect(words(h)).toBe("Checking your order…");
  });

  it("★ a person has the conversation: frames change nothing", async () => {
    vi.useFakeTimers();
    const h = await boot({ read: () => ({ data: { conversationId: "conv1", isHandedOver: true, messages: [], phase: { turnId: "t1", phase: "writing", seq: 1 } } }) });
    await flush(10000);
    expect(line(h)).toBeNull();
  });
});

describe("★ motion", () => {
  it("★ reduced motion stops the wave, the shimmer and the fade; the wave runs the way the words read", async () => {
    const h = await boot();
    const css = sheet(h);
    const reduce = css.split("@media (prefers-reduced-motion: reduce)").slice(1).join(" ");
    expect(reduce).toMatch(/\.onit-t\{animation:none/);
    expect(reduce).toMatch(/\.skl\{animation:none\}/);
    expect(reduce).toMatch(/\.row\[data-in='1'\]\{animation:none\}/);
    expect(css).toContain(".onit[dir='rtl'] .onit-t{animation-direction:reverse;}");
  });
});
