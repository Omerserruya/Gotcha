/**
 * ★★ Two widget items from Omer (02.12, The Amazonas), in the REAL bundle:
 *
 *   1. Visitor images. There was no attach button at all. Now: only when the
 *      server says it takes images (`features.visitorImages`, its size and
 *      types) AND the host page can upload; checked before sending with the
 *      server's own numbers; uploaded, then sent as { mediaUrl, messageType:
 *      "image" }; every refusal said; and images drawn in the thread, https or
 *      the server's own origin only.
 *   2. WhatsApp: on a hand-over, a card in the chat ("להמשך עם נציג בוואטסאפ")
 *      that asks for the link with reason "handover"; and the server's
 *      optional nudge after N visitor turns, once, until answered.
 *
 * The harness is widget-whatsapp-phone.test.ts's. ⚠ Every host call is a mock:
 * nothing is uploaded or sent.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";

const WIDGET_SOURCE = fs.readFileSync(path.resolve(__dirname, "../../../../public/widget/gotcha-shopify-chat.js"), "utf8");

const flush = () => new Promise((r) => setTimeout(r, 20));
const MB = 1024 * 1024;
const IMAGES = { maxBytes: 5 * MB, types: ["image/jpeg", "image/png", "image/webp", "image/gif"] };

interface Opts {
  images?: unknown;
  withUpload?: boolean;
  uploadFails?: unknown;
  look?: "gotcha" | "whatsapp";
  mode?: string;
  handedOver?: boolean;
  nudge?: unknown;
  language?: "en" | "he";
  messages?: unknown[];
  socket?: boolean;
}

async function boot(o: Opts = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: "open" });
  const storeData: Record<string, string> = { session: "conv1", conversation: "conv1", token: "secret" };
  const post = vi.fn(async (p: string) =>
    p.endsWith("/conversation")
      ? { data: { conversationId: "conv1", status: "OPEN", isHandedOver: !!o.handedOver, messages: o.messages ?? [] } }
      : { data: {} },
  );
  const get = vi.fn(async () => ({ data: { conversationId: "conv1", isHandedOver: !!o.handedOver, messages: o.messages ?? [] } }));
  const upload = vi.fn(async (_file: File, _token: string) => {
    if (o.uploadFails) throw o.uploadFails;
    return { data: { url: "https://dev.gotcha.co.il/api/uploads/abc.png", mediaId: "md1", mimeType: "image/png", byteSize: 1200 } };
  });
  const whatsappHandoff = vi.fn(async () => ({ url: "https://wa.me/972525551234?text=Hi%20(K7Q2MX)", ref: "K7Q2MX" }));
  const state: any = {
    api: "https://dev.gotcha.co.il", assets: "https://dev.gotcha.co.il", apiPath: "/api/embedded-chat",
    context: { pageType: "page", productHandle: null, locale: o.language ?? "en" }, availability: "online",
    store: { get: (k: string) => storeData[k] ?? null, set: (k: string, v: string) => { storeData[k] = v; }, del: (k: string) => { delete storeData[k]; } },
    post, get, shadow, setUnread: vi.fn(), onOpened: vi.fn(), onClosed: vi.fn(),
    whatsappHandoff,
    whatsappPhoneHandoff: vi.fn(async () => ({})),
    ...(o.socket ? { socketAuth: () => ({ webchatToken: "secret", conversationId: "conv1" }), normalize: (list: any[]) => list } : {}),
    ...(o.withUpload === false ? {} : { upload }),
    widget: {
      appearance: { primaryColor: "#111827", contrastColor: "#ffffff", logoUrl: null, avatarUrl: null, launcherIcon: "chat", launcherPosition: "right", cornerRadius: 20, language: o.language ?? "en", direction: "auto", showPoweredBy: true },
      welcome: { headline: "Hi there", subline: "", assistantName: "Store Assistant", suggestedQuestions: [] },
      offline: { active: false, message: "", behavior: "ai", formFields: [], consentRequired: false, consentText: "" },
      features: {
        humanHandoff: true, productMessaging: false, addToCart: false,
        whatsappHandoff: o.mode !== "off", waHandoffMode: o.mode ?? "code",
        ...(o.images === undefined ? {} : { visitorImages: o.images }),
        ...(o.nudge === undefined ? {} : { waNudge: o.nudge }),
      },
      ux: { look: o.look ?? "gotcha" },
      brand: { name: "Amazonas", initial: "A" },
    },
  };
  const app = (window as any).__gotchaShopifyChatApp(state);
  app.open();
  await flush();
  return { app, shadow, post, upload, whatsappHandoff, storeData };
}

let opened: any[] = [];
beforeEach(() => {
  document.body.innerHTML = "";
  opened = [];
  (window as any).open = vi.fn(() => { const w = { location: { href: "" }, opener: {}, close: vi.fn() }; opened.push(w); return w; });
  (window as any).matchMedia = vi.fn().mockImplementation((q: string) => ({ matches: false, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }));
  delete (window as any).io;
  (0, eval)(WIDGET_SOURCE);
});

const $ = (h: { shadow: ShadowRoot }, sel: string) => h.shadow.querySelector(sel) as HTMLElement | null;
const file = (name: string, type: string, bytes = 1200) => new File([new Uint8Array(bytes)], name, { type });
const choose = async (h: { shadow: ShadowRoot }, f: File) => {
  const input = h.shadow.querySelector("input[type=file]") as HTMLInputElement;
  Object.defineProperty(input, "files", { configurable: true, value: [f] });
  input.dispatchEvent(new Event("change"));
  await flush();
};
const typeText = (h: { shadow: ShadowRoot }, text: string) => {
  const ta = h.shadow.querySelector("textarea") as HTMLTextAreaElement;
  ta.value = text;
  ta.dispatchEvent(new Event("input"));
};
const send = async (h: { shadow: ShadowRoot }) => {
  (h.shadow.querySelector("form.cmp") as HTMLFormElement).dispatchEvent(new Event("submit", { cancelable: true }));
  await flush();
};

describe("★★ the attach button is the server's and the host's, together", () => {
  it("★★ no visitorImages from the server: no button (an older server never shows one)", async () => {
    const h = await boot();
    expect($(h, "[data-act=attach]")).toBeNull();
    expect($(h, "input[type=file]")).toBeNull();
  });

  it("★★ the server takes images but the host page cannot upload: no button", async () => {
    const h = await boot({ images: IMAGES, withUpload: false });
    expect($(h, "[data-act=attach]")).toBeNull();
  });

  it("★ the WhatsApp look sends everything to WhatsApp: no button", async () => {
    const h = await boot({ images: IMAGES, look: "whatsapp" });
    expect($(h, "[data-act=attach]")).toBeNull();
  });

  it("★ a malformed flag (no size, or no image types) is no button", async () => {
    expect($(await boot({ images: { types: IMAGES.types } }), "[data-act=attach]")).toBeNull();
    document.body.innerHTML = "";
    expect($(await boot({ images: { maxBytes: 5 * MB, types: ["text/html"] } }), "[data-act=attach]")).toBeNull();
  });

  it("★★ both: a visible photo icon (a \"+\" was 02.12; mockup 9, 15.12), named, and a picker that offers the camera or the photos (Omer, 02.12)", async () => {
    const h = await boot({ images: IMAGES });
    const btn = $(h, "[data-act=attach]")!;
    expect(btn.getAttribute("aria-label")).toBe("Attach an image");
    // A picture frame (the GOTCHA look, the default); WhatsApp keeps its "+".
    expect(btn.querySelector("rect")).not.toBeNull();
    expect(btn.querySelector("path")?.getAttribute("d")).toBe("M21 16l-5-5-8 8");
    // Inside the field, at its start: before the words.
    expect(btn.nextElementSibling?.className).toBe("ta");
    const input = $(h, "input[type=file]")!;
    // image/* and NO capture: a forced capture would take the gallery away.
    expect(input.getAttribute("accept")).toBe("image/*");
    expect(input.hasAttribute("capture")).toBe(false);
  });

  it("★ the \"+\" opens the picker", async () => {
    const h = await boot({ images: IMAGES });
    const input = $(h, "input[type=file]") as HTMLInputElement;
    const click = vi.spyOn(input, "click").mockImplementation(() => {});
    ($(h, "[data-act=attach]") as HTMLButtonElement).click();
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("★ in Hebrew: \"צירוף תמונה\"", async () => {
    const h = await boot({ images: IMAGES, language: "he" });
    expect($(h, "[data-act=attach]")?.getAttribute("aria-label")).toBe("צירוף תמונה");
  });
});

describe("★★ choosing, checked with the server's own numbers", () => {
  it("★★ not an image type the server takes: said, nothing to send", async () => {
    const h = await boot({ images: IMAGES });
    await choose(h, file("notes.pdf", "application/pdf"));
    expect($(h, ".img-err")?.textContent).toBe("Hmm… we only take images here (JPG, PNG, WEBP or GIF)");
    expect($(h, ".drf")?.hidden).toBe(true);
    expect(($(h, ".snd") as HTMLButtonElement).disabled).toBe(true);
  });

  it("★★ larger than the server's limit: said with ITS number, never a constant of ours", async () => {
    const h = await boot({ images: { ...IMAGES, maxBytes: 3 * MB } });
    await choose(h, file("big.jpg", "image/jpeg", 3 * MB + 1));
    expect($(h, ".img-err")?.textContent).toBe("The image is too large. You can send up to 3 MB.");
  });

  it("★★ a good one: shown to send, the caption box says so, Send works with no words", async () => {
    const h = await boot({ images: IMAGES });
    await choose(h, file("shoe.png", "image/png"));
    expect($(h, ".drf")?.hidden).toBe(false);
    expect($(h, "[data-act=remove-image]")?.textContent).toBe("Remove the image");
    expect($(h, "textarea")?.getAttribute("placeholder")).toBe("Add a caption (optional)");
    expect(($(h, ".snd") as HTMLButtonElement).disabled).toBe(false);
    expect($(h, ".img-err")?.hidden).toBe(true);
  });

  it("★ removed: back to the ordinary composer", async () => {
    const h = await boot({ images: IMAGES });
    await choose(h, file("shoe.png", "image/png"));
    ($(h, "[data-act=remove-image]") as HTMLButtonElement).click();
    expect($(h, ".drf")?.hidden).toBe(true);
    expect($(h, "textarea")?.getAttribute("placeholder")).toBe("Write a message…");
    expect(($(h, ".snd") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("★★ sending: upload, then the message carries the image", () => {
  it("★★ uploaded with the visitor's token, then /message with mediaUrl, messageType and the caption", async () => {
    const h = await boot({ images: IMAGES });
    const f = file("shoe.png", "image/png");
    await choose(h, f);
    typeText(h, "Do you have this in 42?");
    await send(h);
    expect(h.upload).toHaveBeenCalledWith(f, "conv1");
    const sent = h.post.mock.calls.find((c) => String(c[0]).endsWith("/message"));
    expect(sent?.[1]).toMatchObject({
      body: "Do you have this in 42?",
      mediaUrl: "https://dev.gotcha.co.il/api/uploads/abc.png",
      messageType: "image",
    });
    expect($(h, ".drf")?.hidden).toBe(true);
  });

  it("★★ no caption: an image alone is sent, with an empty body", async () => {
    const h = await boot({ images: IMAGES });
    await choose(h, file("shoe.png", "image/png"));
    await send(h);
    const sent = h.post.mock.calls.find((c) => String(c[0]).endsWith("/message"));
    expect(sent?.[1]).toMatchObject({ body: "", messageType: "image" });
  });

  it("★ a text with no image is sent as before: no mediaUrl, no messageType", async () => {
    const h = await boot({ images: IMAGES });
    typeText(h, "hello");
    await send(h);
    const sent = h.post.mock.calls.find((c) => String(c[0]).endsWith("/message"));
    expect(sent?.[1]).not.toHaveProperty("mediaUrl");
    expect(sent?.[1]).not.toHaveProperty("messageType");
  });

  it.each([
    // The hosts' real error shape: the body as `body` (gotcha-site and the Shopify bootstrap).
    [{ status: 413, body: { error: "too_large", max: 2 * MB } }, "The image is too large. You can send up to 2 MB."],
    [{ status: 415, body: { error: "unsupported_type" } }, "Hmm… we only take images here (JPG, PNG, WEBP or GIF)"],
  ])("⚠ a refusal the server would repeat (%o): said on the image, nothing sent, no retry", async (failure, words) => {
    const h = await boot({ images: IMAGES, uploadFails: Object.assign(new Error("x"), failure) });
    await choose(h, file("shoe.png", "image/png"));
    await send(h);
    const rows = h.shadow.querySelectorAll(".row[data-me='1']");
    const last = rows[rows.length - 1]!;
    expect(last.querySelector(".mst")?.textContent).toBe(words);
    expect(h.post.mock.calls.some((c) => String(c[0]).endsWith("/message"))).toBe(false);
    expect(last.querySelector("button")).toBeNull();
  });

  it("★★ any other failure: no words, one retry icon named \"Send again\"; the retry sends it (Omer, 02.12)", async () => {
    const h = await boot({ images: IMAGES, uploadFails: Object.assign(new Error("x"), { status: 500 }) });
    await choose(h, file("shoe.png", "image/png"));
    await send(h);
    const rows = h.shadow.querySelectorAll(".row[data-me='1']");
    const last = rows[rows.length - 1]!;
    expect(last.querySelector(".mst")).toBeNull();
    const retry = last.querySelector("[data-act=retry-image]") as HTMLButtonElement;
    expect(retry.getAttribute("aria-label")).toBe("Send again");
    expect(retry.textContent).toBe("");
    h.upload.mockResolvedValueOnce({ data: { url: "https://dev.gotcha.co.il/api/uploads/abc.png", mediaId: "md1", mimeType: "image/png", byteSize: 1200 } } as never);
    retry.click();
    await flush();
    expect(h.upload).toHaveBeenCalledTimes(2);
    expect(h.post.mock.calls.some((c) => String(c[0]).endsWith("/message"))).toBe(true);
  });

  it("★ in Hebrew the retry is named \"שליחה מחדש\" and the type refusal has Omer's tone", async () => {
    const h = await boot({ images: IMAGES, language: "he", uploadFails: Object.assign(new Error("x"), { status: 500 }) });
    await choose(h, file("notes.pdf", "application/pdf"));
    expect($(h, ".img-err")?.textContent).toBe("אממ… אנחנו מקבלים כאן רק תמונות (JPG, PNG, WEBP או GIF)");
    await choose(h, file("shoe.png", "image/png"));
    await send(h);
    expect($(h, "[data-act=retry-image]")?.getAttribute("aria-label")).toBe("שליחה מחדש");
  });

  it("★★ the site's expired session (404 { error: \"session\" }) on the upload: dropped too, so the retry can work", async () => {
    const h = await boot({ images: IMAGES, uploadFails: Object.assign(new Error("session"), { status: 404, body: { error: "session" } }) });
    await choose(h, file("shoe.png", "image/png"));
    await send(h);
    expect($(h, "[data-act=retry-image]")).toBeTruthy();
    expect(h.storeData.session).toBeUndefined();
  });

  it("★ any other 404 is not a session: the session stays", async () => {
    const h = await boot({ images: IMAGES, uploadFails: Object.assign(new Error("not_found"), { status: 404, body: { error: "not_found" } }) });
    await choose(h, file("shoe.png", "image/png"));
    await send(h);
    expect(h.storeData.session).toBe("conv1");
  });

  it("★ Shopify's expired session (401) on the upload: the retry icon, and the session is dropped to start again", async () => {
    const h = await boot({ images: IMAGES, uploadFails: Object.assign(new Error("session_expired"), { status: 401 }) });
    await choose(h, file("shoe.png", "image/png"));
    await send(h);
    expect($(h, "[data-act=retry-image]")).toBeTruthy();
    expect(h.storeData.session).toBeUndefined();
  });

  it("★ the Shopify host's body shape (`body`, not `data`) reads the same", async () => {
    const h = await boot({ images: IMAGES, uploadFails: Object.assign(new Error("too_large"), { status: 413, body: { error: "too_large", max: 4 * MB } }) });
    await choose(h, file("shoe.png", "image/png"));
    await send(h);
    expect(h.shadow.textContent).toContain("You can send up to 4 MB.");
  });
});

describe("★★ the sent image's own echo replaces its pending row, nothing else does", () => {
  it("★★ a different message keeps the image pending; its echo (the server's signed link, same caption) replaces it", async () => {
    const handlers: Record<string, any> = {};
    (window as any).io = vi.fn(() => ({ on: (ev: string, fn: any) => { handlers[ev] = fn; }, io: { on: vi.fn() }, connected: false, disconnect: vi.fn(), close: vi.fn() }));
    const h = await boot({ images: IMAGES, socket: true, messages: [{ id: "m0", direction: "OUTBOUND", body: "Hi!", messageType: "text", createdAt: "2026-12-02T09:59:00Z" }] });
    await choose(h, file("shoe.png", "image/png"));
    await send(h);
    const pending = () => Array.from(h.shadow.querySelectorAll(".row[data-me='1'] .mst")).filter((x) => x.textContent === "· · ·").length;
    expect(pending()).toBe(1);
    handlers["visitor:message"]({ conversationId: "conv1", message: { id: "m8", direction: "INBOUND", body: "", messageType: "text", createdAt: "2026-12-02T10:00:01Z" } });
    await flush();
    expect(pending()).toBe(1);
    // Another image with other words is not this one.
    handlers["visitor:message"]({ conversationId: "conv1", message: { id: "m8b", direction: "INBOUND", body: "a different photo", messageType: "image", mediaUrl: "/api/media/s/m8b?exp=1&sig=x", createdAt: "2026-12-02T10:00:01Z" } });
    await flush();
    expect(pending()).toBe(1);
    // Backend 02.12: the echo is a RELATIVE signed path, never the /upload url.
    handlers["visitor:message"]({ conversationId: "conv1", message: { id: "m9", direction: "INBOUND", body: "", messageType: "image", mediaUrl: "/api/media/s/m9?exp=1764700000&sig=abc", createdAt: "2026-12-02T10:00:02Z" } });
    await flush();
    expect(pending()).toBe(0);
    const pics = Array.from(h.shadow.querySelectorAll(".row[data-me='1'] img.pic")).map((x) => x.getAttribute("src"));
    expect(pics).toContain("https://dev.gotcha.co.il/api/media/s/m9?exp=1764700000&sig=abc");
  });
});

describe("★★ images in the thread, safely", () => {
  const msg = (over: Record<string, unknown>) => ({
    id: "m1", direction: "OUTBOUND", body: "", messageType: "image", author: "Dana", authorKind: "agent",
    createdAt: "2026-12-02T10:00:00Z", ...over,
  });

  it("★★ an image from the team, with its caption under it", async () => {
    const h = await boot({ messages: [msg({ mediaUrl: "https://dev.gotcha.co.il/api/uploads/x.jpg", body: "This one?" })] });
    const img = $(h, "img.pic") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("https://dev.gotcha.co.il/api/uploads/x.jpg");
    expect(img.getAttribute("alt")).toBe("Image");
    expect($(h, ".row .bub")?.textContent).toBe("This one?");
  });

  it("★★ the server's relative path is read from its own origin", async () => {
    const h = await boot({ messages: [msg({ mediaUrl: "/api/uploads/x.jpg" })] });
    expect($(h, "img.pic")?.getAttribute("src")).toBe("https://dev.gotcha.co.il/api/uploads/x.jpg");
  });

  it.each([
    ["javascript:alert(1)"],
    ["data:image/png;base64,AAAA"],
    ["http://elsewhere.example/x.jpg"],
  ])("⚠ %s is never drawn", async (url) => {
    const h = await boot({ messages: [msg({ mediaUrl: url })] });
    expect($(h, "img.pic")).toBeNull();
  });

  it("★ a file that is not an image is not drawn as one", async () => {
    const h = await boot({ messages: [msg({ mediaUrl: "https://dev.gotcha.co.il/api/uploads/x.pdf", messageType: "document", body: "Invoice" })] });
    expect($(h, "img.pic")).toBeNull();
    expect($(h, ".row .bub")?.textContent).toBe("Invoice");
  });
});

describe("★★ videos in the thread (02.12): played only when tapped, by the same rules as images", () => {
  const msg = (over: Record<string, unknown>) => ({
    id: "m1", direction: "OUTBOUND", body: "", messageType: "video", author: "Dana", authorKind: "agent",
    createdAt: "2026-12-02T10:00:00Z", ...over,
  });
  const SIGNED = "/api/media/s/v1?exp=1764700000&sig=abc";

  it("★★ from the team: a player with controls, inline, metadata only, never autoplay; the caption under it", async () => {
    const h = await boot({ messages: [msg({ mediaUrl: SIGNED, body: "How it fits" })] });
    const v = $(h, "video.vid") as HTMLVideoElement;
    expect(v.getAttribute("src")).toBe("https://dev.gotcha.co.il" + SIGNED);
    expect(v.hasAttribute("controls")).toBe(true);
    expect(v.hasAttribute("playsinline")).toBe(true);
    expect(v.getAttribute("preload")).toBe("metadata");
    expect(v.hasAttribute("autoplay")).toBe(false);
    expect(v.autoplay).toBe(false);
    expect(v.getAttribute("aria-label")).toBe("Video");
    expect($(h, "img.pic")).toBeNull();
    expect($(h, ".row .bub")?.textContent).toBe("How it fits");
  });

  it("★★ from the visitor (a video sent on WhatsApp, in the same conversation): on the visitor's side", async () => {
    const h = await boot({ messages: [msg({ direction: "INBOUND", author: null, mediaUrl: SIGNED })] });
    expect($(h, ".row[data-me='1'] video.vid")).toBeTruthy();
  });

  it.each([["javascript:alert(1)"], ["data:video/mp4;base64,AAAA"], ["http://elsewhere.example/x.mp4"]])("⚠ %s is never played", async (url) => {
    const h = await boot({ messages: [msg({ mediaUrl: url })] });
    expect($(h, "video")).toBeNull();
  });

  it("★ an image is never drawn as a video, nor a video as an image", async () => {
    const h = await boot({ messages: [msg({ messageType: "image", mediaUrl: SIGNED })] });
    expect($(h, "video")).toBeNull();
    expect($(h, "img.pic")).toBeTruthy();
  });

  it("★ in Hebrew the player is named \"וידאו\"", async () => {
    const h = await boot({ language: "he", messages: [msg({ mediaUrl: SIGNED })] });
    expect($(h, "video.vid")?.getAttribute("aria-label")).toBe("וידאו");
  });

  it("★★ a pending media row is replaced by its video echo (the same rule as an image: same caption)", async () => {
    const handlers: Record<string, any> = {};
    (window as any).io = vi.fn(() => ({ on: (ev: string, fn: any) => { handlers[ev] = fn; }, io: { on: vi.fn() }, connected: false, disconnect: vi.fn(), close: vi.fn() }));
    const h = await boot({ images: IMAGES, socket: true });
    await choose(h, file("shoe.png", "image/png"));
    typeText(h, "look");
    await send(h);
    const pending = () => Array.from(h.shadow.querySelectorAll(".row[data-me='1'] .mst")).filter((x) => x.textContent === "· · ·").length;
    expect(pending()).toBe(1);
    handlers["visitor:message"]({ conversationId: "conv1", message: { id: "e1", direction: "INBOUND", body: "look", messageType: "video", mediaUrl: SIGNED, createdAt: "2026-12-02T10:00:02Z" } });
    await flush();
    expect(pending()).toBe(0);
  });
});

describe("★★ on a hand-over: continue with a נציג אנושי on WhatsApp (Omer, 02.12)", () => {
  // A hand-over has a conversation: with no messages the widget is on its welcome.
  const asked = [{ id: "m1", direction: "INBOUND", body: "Can I talk to someone?", messageType: "text", createdAt: "2026-12-02T10:00:00Z" }];
  it("★★ handed over, the account continues on WhatsApp: the card, in Omer's words", async () => {
    const h = await boot({ messages: asked, handedOver: true, language: "he" });
    const card = $(h, "[data-act=wa-handover]");
    expect(card?.textContent).toContain("אפשר להמשיך את השיחה עם נציג אנושי בוואטסאפ.");
    expect($(h, "[data-act=wa-handover-go]")?.textContent).toBe("להמשך עם נציג בוואטסאפ");
  });

  it("★★ the tap asks for the link with reason \"handover\", opened inside the click", async () => {
    const h = await boot({ messages: asked, handedOver: true });
    ($(h, "[data-act=wa-handover-go]") as HTMLButtonElement).click();
    await flush();
    expect(h.whatsappHandoff).toHaveBeenCalledWith({ locale: "en", text: undefined, reason: "handover" });
    expect(opened).toHaveLength(1);
    expect($(h, "[data-act=wa-handover]")).toBeNull();
    expect($(h, ".wa-note")).toBeTruthy();
  });

  it("★ phone mode: the tap opens the leave-your-number form, in Omer's words", async () => {
    const h = await boot({ messages: asked, handedOver: true, mode: "phone", language: "he" });
    ($(h, "[data-act=wa-handover-go]") as HTMLButtonElement).click();
    await flush();
    expect(h.whatsappHandoff).not.toHaveBeenCalled();
    expect(opened).toHaveLength(0);
    const form = $(h, ".wa-form")!;
    expect(form.textContent).toContain("השאירו מספר ונחזור אליכם בוואטסאפ");
    expect(form.querySelector(".wa-consent")?.textContent).toBe("בשליחה אתם מסכימים לקבל מ‑Amazonas הודעה בוואטסאפ על השיחה הזו.");
  });

  it("★ not handed over: no card", async () => {
    const h = await boot({ messages: asked });
    expect($(h, "[data-act=wa-handover]")).toBeNull();
  });

  it("★ WhatsApp off for this account: no card, even handed over", async () => {
    const h = await boot({ messages: asked, handedOver: true, mode: "off" });
    expect($(h, "[data-act=wa-handover]")).toBeNull();
  });
});

describe("★★ the nudge after a few turns is the server's switch", () => {
  const visitor = (id: string) => ({ id, direction: "INBOUND", body: `q ${id}`, messageType: "text", createdAt: `2026-12-02T10:0${id.slice(1)}:00Z` });

  it("★★ afterTurns 2: after the visitor's second message, once; \"No thanks\" puts it away", async () => {
    const h = await boot({ nudge: { afterTurns: 2 }, messages: [visitor("m1")] });
    expect($(h, "[data-act=wa-nudge]")).toBeNull();
    typeText(h, "and one more");
    await send(h);
    expect($(h, "[data-act=wa-nudge]")?.textContent).toContain("Prefer WhatsApp? You can continue the conversation there.");
    ($(h, "[data-act=wa-nudge-no]") as HTMLButtonElement).click();
    expect($(h, "[data-act=wa-nudge]")).toBeNull();
    typeText(h, "third");
    await send(h);
    expect($(h, "[data-act=wa-nudge]")).toBeNull();
  });

  it("★ \"Continue on WhatsApp\" opens the link", async () => {
    const h = await boot({ nudge: { afterTurns: 1 }, messages: [visitor("m1")] });
    ($(h, "[data-act=wa-nudge-go]") as HTMLButtonElement).click();
    await flush();
    expect(h.whatsappHandoff).toHaveBeenCalled();
    expect($(h, "[data-act=wa-nudge]")).toBeNull();
  });

  it("★★ no switch from the server: never, however many turns", async () => {
    const h = await boot({ messages: [visitor("m1"), visitor("m2"), visitor("m3")] });
    expect($(h, "[data-act=wa-nudge]")).toBeNull();
  });

  it("★ handed over: the hand-over card, not the nudge", async () => {
    const h = await boot({ nudge: { afterTurns: 1 }, handedOver: true, messages: [visitor("m1")] });
    expect($(h, "[data-act=wa-nudge]")).toBeNull();
    expect($(h, "[data-act=wa-handover]")).toBeTruthy();
  });

  it("★★ the server's range is 1 to 20 (Backend 02.12): 20 nudges after the twentieth message, 21 never", async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `v${i}`, direction: "INBOUND", body: `q ${i}`, messageType: "text", createdAt: new Date(Date.UTC(2026, 11, 2, 10, 0, i)).toISOString() }));
    expect($(await boot({ nudge: { afterTurns: 20 }, messages: many(19) }), "[data-act=wa-nudge]")).toBeNull();
    document.body.innerHTML = "";
    expect($(await boot({ nudge: { afterTurns: 20 }, messages: many(20) }), "[data-act=wa-nudge]")).toBeTruthy();
    document.body.innerHTML = "";
    expect($(await boot({ nudge: { afterTurns: 21 }, messages: many(25) }), "[data-act=wa-nudge]")).toBeNull();
  });

  it("★ in Hebrew: the nudge's words", async () => {
    const h = await boot({ nudge: { afterTurns: 1 }, language: "he", messages: [visitor("m1")] });
    expect($(h, "[data-act=wa-nudge]")?.textContent).toContain("נוח לכם יותר בוואטסאפ? אפשר להמשיך שם את השיחה.");
    expect($(h, "[data-act=wa-nudge-go]")?.textContent).toBe("המשך בוואטסאפ");
    expect($(h, "[data-act=wa-nudge-no]")?.textContent).toBe("לא תודה");
  });
});
