/**
 * ★★ "Typing" for ever on a conversation no bot answers (02.12, GOTCHA's own
 * widget on prod: "מקליד/ה…" for 15 minutes with nobody writing).
 *
 * The widget drew the dots after every visitor message unless the conversation
 * was handed over: it assumed the bot answers. Backend (ai 72b121289) now says
 * per conversation, `aiReplies` (absent = true), on the open, every read and
 * the visitor socket. The widget draws no dots when it is false, re-reads once
 * after Backend's 15s routing grace, and caps the dots at 90s regardless.
 *
 * Harness: widget-visitor-images.test.ts's. ⚠ Every host call is a mock.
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

interface Opts { openAi?: unknown; readAi?: () => unknown; socket?: boolean }

async function boot(o: Opts = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: "open" });
  const storeData: Record<string, string> = { session: "conv1", conversation: "conv1", token: "secret" };
  const withAi = (d: Record<string, unknown>, v: unknown) => (v === undefined ? d : { ...d, aiReplies: v });
  const post = vi.fn(async (p: string) =>
    p.endsWith("/conversation")
      ? { data: withAi({ conversationId: "conv1", status: "OPEN", isHandedOver: false, messages: HELLO }, o.openAi) }
      : { data: {} },
  );
  const get = vi.fn(async () => ({ data: withAi({ conversationId: "conv1", isHandedOver: false, messages: [] }, o.readAi ? o.readAi() : undefined) }));
  const state: any = {
    api: "https://dev.gotcha.co.il", assets: "https://dev.gotcha.co.il", apiPath: "/api/embedded-chat",
    context: { pageType: "page", productHandle: null, locale: "en" }, availability: "online",
    store: { get: (k: string) => storeData[k] ?? null, set: (k: string, v: string) => { storeData[k] = v; }, del: (k: string) => { delete storeData[k]; } },
    post, get, shadow, setUnread: vi.fn(), onOpened: vi.fn(), onClosed: vi.fn(),
    whatsappHandoff: vi.fn(), whatsappPhoneHandoff: vi.fn(),
    ...(o.socket ? { socketAuth: () => ({ webchatToken: "secret", conversationId: "conv1" }), normalize: (list: any[]) => list } : {}),
    widget: {
      appearance: { primaryColor: "#111827", contrastColor: "#ffffff", logoUrl: null, avatarUrl: null, launcherIcon: "chat", launcherPosition: "right", cornerRadius: 20, language: "en", direction: "auto", showPoweredBy: true },
      welcome: { headline: "Hi there", subline: "", assistantName: "Store Assistant", suggestedQuestions: [] },
      offline: { active: false, message: "", behavior: "ai", formFields: [], consentRequired: false, consentText: "" },
      features: { humanHandoff: true, productMessaging: false, addToCart: false, whatsappHandoff: false, waHandoffMode: "off" },
      ux: { look: "gotcha" },
      brand: { name: "GOTCHA", initial: "G" },
    },
  };
  const app = (window as any).__gotchaShopifyChatApp(state);
  app.open();
  await flush();
  return { app, shadow, post, get };
}

const typing = (h: { shadow: ShadowRoot }) => !!h.shadow.querySelector(".typ");
const say = async (h: { shadow: ShadowRoot }, text: string) => {
  const ta = h.shadow.querySelector("textarea") as HTMLTextAreaElement;
  ta.value = text;
  ta.dispatchEvent(new Event("input"));
  (h.shadow.querySelector("form.cmp") as HTMLFormElement).dispatchEvent(new Event("submit", { cancelable: true }));
  await flush();
};

let handlers: Record<string, any> = {};
beforeEach(() => {
  document.body.innerHTML = "";
  handlers = {};
  (window as any).matchMedia = vi.fn().mockImplementation((q: string) => ({ matches: false, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }));
  delete (window as any).io;
  (0, eval)(WIDGET_SOURCE);
});
afterEach(() => { vi.useRealTimers(); });

describe("★★ no dots when no bot answers this conversation", () => {
  it("★ an older server (no aiReplies): the dots after a send, as before", async () => {
    const h = await boot();
    await say(h, "hello");
    expect(typing(h)).toBe(true);
  });

  it("★★ opened with aiReplies false: a send draws no dots", async () => {
    const h = await boot({ openAi: false });
    await say(h, "hello");
    expect(typing(h)).toBe(false);
  });

  it("★ opened with aiReplies true: the dots, as before", async () => {
    const h = await boot({ openAi: true });
    await say(h, "hello");
    expect(typing(h)).toBe(true);
  });

  it("★★ a read that says false stops dots already drawn", async () => {
    vi.useFakeTimers();
    let ai: unknown = undefined;
    const h = await boot({ readAi: () => ai });
    await say(h, "hello");
    expect(typing(h)).toBe(true);
    ai = false;
    await flush(1600); // the 1.5s re-read after a send
    expect(typing(h)).toBe(false);
  });

  it("★★ routed to nobody: false only after Backend's 15s grace, and the 17s re-read sees it", async () => {
    vi.useFakeTimers();
    let ai: unknown = true;
    const h = await boot({ readAi: () => ai });
    await say(h, "hello");
    await flush(6500); // the 1.5s and 6s reads still say true
    expect(typing(h)).toBe(true);
    ai = false; // the grace is over
    await flush(11000); // past 17s from the send
    expect(typing(h)).toBe(false);
  });

  it("★★ the socket's visitor:conversation { aiReplies: false } stops the dots at once", async () => {
    (window as any).io = vi.fn(() => ({ on: (ev: string, fn: any) => { handlers[ev] = fn; }, io: { on: vi.fn() }, connected: false, disconnect: vi.fn(), close: vi.fn() }));
    const h = await boot({ socket: true });
    await say(h, "hello");
    expect(typing(h)).toBe(true);
    handlers["visitor:conversation"]({ conversationId: "conv1", aiReplies: false });
    await flush();
    expect(typing(h)).toBe(false);
  });

  it("★ a frame for another conversation, or without aiReplies, changes nothing", async () => {
    (window as any).io = vi.fn(() => ({ on: (ev: string, fn: any) => { handlers[ev] = fn; }, io: { on: vi.fn() }, connected: false, disconnect: vi.fn(), close: vi.fn() }));
    const h = await boot({ socket: true });
    await say(h, "hello");
    handlers["visitor:conversation"]({ conversationId: "other", aiReplies: false });
    handlers["visitor:conversation"]({ conversationId: "conv1", status: "OPEN" });
    await flush();
    expect(typing(h)).toBe(true);
  });

  it("★★ the AI takes it back (aiReplies true again): the next send shows the dots", async () => {
    (window as any).io = vi.fn(() => ({ on: (ev: string, fn: any) => { handlers[ev] = fn; }, io: { on: vi.fn() }, connected: false, disconnect: vi.fn(), close: vi.fn() }));
    const h = await boot({ socket: true, openAi: false });
    await say(h, "one");
    expect(typing(h)).toBe(false);
    handlers["visitor:conversation"]({ conversationId: "conv1", aiReplies: true });
    await say(h, "two");
    expect(typing(h)).toBe(true);
  });
});

describe("★★ the dots have an end", () => {
  it("★★ no reply in 90s: the dots go, whatever the server said", async () => {
    vi.useFakeTimers();
    const h = await boot();
    await say(h, "hello");
    await flush(89000);
    expect(typing(h)).toBe(true);
    await flush(1500);
    expect(typing(h)).toBe(false);
  });

  it("★ a second send restarts the 90s", async () => {
    vi.useFakeTimers();
    const h = await boot();
    await say(h, "one");
    await flush(60000);
    await say(h, "two");
    await flush(60000); // 120s after the first, 60s after the second
    expect(typing(h)).toBe(true);
  });
});
