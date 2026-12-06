/** A chat visitor's image (2026-12-02): only this conversation's own upload is sent; the visitor gets a signed link. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const store = new Map<string, string>();
vi.mock("@chatcenter/shared", async (orig) => ({
  ...((await orig()) as any),
  getRedis: () => ({ set: vi.fn(async (k: string, v: string) => { store.set(k, v); return "OK"; }), get: vi.fn(async (k: string) => store.get(k) ?? null) }),
  getInternalServiceKey: () => "ik",
}));

import { storeVisitorImage, rememberVisitorImage, visitorImageFor, visitorBody, visitorImagesFeature, VISITOR_IMAGE_MAX_BYTES } from "../services/visitor-image.service";
import { visitorMediaUrl } from "@chatcenter/shared/src/lib/media-url";
import { projectVisitorMessage } from "@chatcenter/shared/src/lib/shopify-live-chat";

const URL1 = "/api/uploads/0f8fad5b-d9cb-469f-a165-70867728950e.jpg";

describe("visitor image", () => {
  beforeEach(() => { store.clear(); process.env.CHANNEL_ENCRYPTION_KEY = "k".repeat(32); });
  it("the cap is the model's image cap, and the widget is told it", () => {
    expect(VISITOR_IMAGE_MAX_BYTES).toBe(5 * 1024 * 1024);
    expect(visitorImagesFeature()).toEqual({ maxBytes: VISITOR_IMAGE_MAX_BYTES, types: ["image/jpeg", "image/png", "image/webp", "image/gif"] });
  });
  it("the bytes go to the conversation service with the internal key; its answers map to the widget's", async () => {
    const f = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ url: URL1, mimeType: "image/jpeg", byteSize: 1234 }) }));
    expect(await storeVisitorImage(Buffer.from("x"), f as any)).toEqual({ ok: true, url: URL1, mimeType: "image/jpeg", byteSize: 1234 });
    const [url, init] = (f.mock.calls as any[])[0];
    expect(url).toMatch(/\/internal\/uploads\/visitor-image$/);
    expect(init.headers["X-Internal-Key"]).toBe("ik");
    expect(await storeVisitorImage(Buffer.from("x"), (async () => ({ ok: false, status: 413, json: async () => ({}) })) as any)).toMatchObject({ ok: false, status: 413, error: "too_large", max: VISITOR_IMAGE_MAX_BYTES });
    expect(await storeVisitorImage(Buffer.from("x"), (async () => ({ ok: false, status: 415, json: async () => ({}) })) as any)).toMatchObject({ status: 415, error: "unsupported_type" });
    // A url that is not a stored upload is never trusted, even from the service.
    expect(await storeVisitorImage(Buffer.from("x"), (async () => ({ ok: true, status: 200, json: async () => ({ url: "https://evil.example/x.jpg" }) })) as any)).toMatchObject({ ok: false });
  });
  it("only this conversation's own upload may be sent", async () => {
    await rememberVisitorImage("c1", { url: URL1, mimeType: "image/jpeg", byteSize: 10 });
    expect(await visitorImageFor("c1", URL1)).toEqual({ mimeType: "image/jpeg", byteSize: 10 });
    expect(await visitorImageFor("c2", URL1)).toBeNull();
    expect(await visitorImageFor("c1", "https://evil.example/a.jpg")).toBeNull();
    expect(await visitorImageFor("c1", "/api/uploads/../../etc/passwd")).toBeNull();
  });
  it("the visitor's link is a signed path for the message, never the stored or logged-in one", () => {
    const signed = visitorMediaUrl({ id: "m1", mediaUrl: URL1 }, "t1")!;
    expect(signed).toMatch(/^\/api\/media\/s\/m1\?exp=\d+&sig=[0-9a-f]{64}$/);
    expect(visitorMediaUrl({ id: "m1", mediaUrl: "/api/conversations/c1/messages/m1/media/0f8fad5b-d9cb-469f-a165-70867728950e.jpg" }, "t1")).toMatch(/^\/api\/media\/s\/m1\?/);
    expect(visitorMediaUrl({ id: "m1", mediaUrl: URL1 }, null)).toBeNull();
    expect(visitorMediaUrl({ id: "m1", mediaUrl: "http://x/y.jpg" }, "t1")).toBeNull();
    expect(visitorMediaUrl({ id: "m1", mediaUrl: "https://cdn.example/y.jpg" }, "t1")).toBe("https://cdn.example/y.jpg");
  });
  it("the Shopify projection carries it, and the placeholder is not text", () => {
    const v = projectVisitorMessage({ id: "m1", direction: "INBOUND", body: "[Image]", messageType: "image", senderName: null, metadata: {}, mediaUrl: URL1, createdAt: new Date() }, { assistantName: "A", shopDomain: "s", channelAccountId: "ch", tenantId: "t1" } as any)!;
    expect(v.mediaUrl).toMatch(/^\/api\/media\/s\/m1\?/);
    expect(v.body).toBe("");
    expect(visitorBody("[Image]", true)).toBe("");
    expect(visitorBody("look", true)).toBe("look");
  });
});

import { normalizeWhatsapp, normalizeNudgeAfterTurns } from "@chatcenter/shared/src/lib/shopify-chat-ux";
describe("the WhatsApp nudge setting", () => {
  it("absent is off; a whole number 1 to 20 is kept; a save without it keeps it", () => {
    expect("nudgeAfterTurns" in normalizeWhatsapp({ enabled: true })).toBe(false);
    expect(normalizeWhatsapp({ nudgeAfterTurns: 3 }).nudgeAfterTurns).toBe(3);
    for (const bad of [0, 21, 2.5, "x", null, -1]) expect(normalizeNudgeAfterTurns(bad)).toBeNull();
    expect(normalizeWhatsapp({ enabled: true }, normalizeWhatsapp({ nudgeAfterTurns: 4 })).nudgeAfterTurns).toBe(4);
    expect("nudgeAfterTurns" in normalizeWhatsapp({ nudgeAfterTurns: null }, normalizeWhatsapp({ nudgeAfterTurns: 4 }))).toBe(false);
  });
});
