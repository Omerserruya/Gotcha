/**
 * Sending the business's video of a product (2026-12-02): cache once on the uploads volume (evicting what the AI
 * service names), native within the channel's limit, a signed link above it, the site chats get the row, and a
 * failure never throws.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { Readable } from "stream";
import { deliverProductVideo, videoDelivery, videoLine, type DeliveryDeps, type VideoRef } from "../services/product-video-delivery";

const V = (o: Partial<VideoRef> = {}): VideoRef => ({ fileId: "f_abcdef", name: "חרדון.mp4", size: 5_000_000, mimeType: "video/mp4", md5: "m1", productId: "1", productTitle: "חרדון מזוקן", ...o });
const OLD = "11111111-1111-1111-1111-111111111111.mp4";
let dir: string;
let rows: any[];
let updates: any[];
let reports: any[];

function deps(o: { cached?: string | null; evict?: string[]; bytes?: number; content?: () => Promise<Readable> } = {}, adapter: any = null, base: string | null = "https://api.example.com"): DeliveryDeps {
  return {
    ai: {
      reserve: vi.fn(async () => ({ cached: o.cached ? { upload: o.cached } : null, evict: o.evict ?? [] })),
      content: vi.fn(o.content ?? (async () => Readable.from([Buffer.alloc(o.bytes ?? 1000, 1)]))),
      report: vi.fn(async (_t, c) => { reports.push(c); }),
    },
    uploadsDir: dir,
    createMessage: vi.fn(async (data) => { const r = { id: "cmmsg0000001", createdAt: new Date(), ...data }; rows.push(r); return r; }),
    updateMessage: vi.fn(async (id, data) => { updates.push({ id, ...data }); }),
    publish: vi.fn(async () => undefined),
    adapter,
    publicBaseUrl: base,
  };
}
const IN = (channel: string, video = V()) => ({ tenantId: "tenant01", conversationId: "conv01", channel, credentials: {}, accountId: "acc", recipientId: "rcp", video, caption: "חרדון מזוקן" });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vid-"));
  rows = []; updates = []; reports = [];
  process.env.CHANNEL_ENCRYPTION_KEY = process.env.CHANNEL_ENCRYPTION_KEY || "a".repeat(64);
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe("channel limits", () => {
  it("WhatsApp takes an mp4 up to 16 MB; over it, or another type, is a link", () => {
    expect(videoDelivery("WHATSAPP", 16 * 1024 ** 2, "video/mp4")).toBe("native");
    expect(videoDelivery("WHATSAPP", 16 * 1024 ** 2 + 1, "video/mp4")).toBe("link");
    expect(videoDelivery("WHATSAPP", 1000, "video/quicktime")).toBe("link");
    expect(videoDelivery("INSTAGRAM", 20 * 1024 ** 2, "video/mp4")).toBe("native");
    expect(videoDelivery("EMAIL", 1000, "video/mp4")).toBe("link");
  });
});

describe("delivery", () => {
  it("WhatsApp, small: downloads once, evicts what was named, sends a native video from a signed link", async () => {
    fs.writeFileSync(path.join(dir, OLD), "x");
    const adapter = { sendMediaMessage: vi.fn(async () => "wamid.1"), sendTextMessage: vi.fn() };
    const d = deps({ evict: [OLD], bytes: 2000 }, adapter);
    expect(await deliverProductVideo(IN("WHATSAPP"), d)).toBe("native");
    expect(fs.existsSync(path.join(dir, OLD))).toBe(false);
    const stored = fs.readdirSync(dir).filter((n) => n.endsWith(".mp4"));
    expect(stored).toHaveLength(1);
    expect(rows[0]).toMatchObject({ messageType: "video", mediaUrl: `/api/uploads/${stored[0]}`, direction: "OUTBOUND" });
    const [, , , url, type] = adapter.sendMediaMessage.mock.calls[0] as any[];
    expect(url).toMatch(/^https:\/\/api\.example\.com\/api\/media\/s\/cmmsg0000001\?exp=\d+&sig=/);
    expect(type).toBe("video");
    expect(updates[0]).toMatchObject({ externalMessageId: "wamid.1", status: "SENT" });
    expect(reports.at(-1)).toMatchObject({ added: { fileId: "f_abcdef", bytes: 2000 }, evicted: [OLD] });
  });
  it("WhatsApp, over 16 MB: the fixed too-large line with a 7-day signed link", async () => {
    const adapter = { sendMediaMessage: vi.fn(), sendTextMessage: vi.fn(async () => "wamid.2") };
    expect(await deliverProductVideo(IN("WHATSAPP", V({ size: 30 * 1024 ** 2 })), deps({}, adapter))).toBe("link");
    expect(adapter.sendMediaMessage).not.toHaveBeenCalled();
    const text = (adapter.sendTextMessage.mock.calls[0] as any[])[3] as string;
    expect(text).toMatch(/^הסרטון כבד מדי לשליחה כאן, אפשר לצפות בו בקישור: https:\/\/api\.example\.com\/api\/media\/s\//);
    const exp = Number(/exp=(\d+)/.exec(text)![1]);
    expect(exp - Date.now() / 1000).toBeGreaterThan(6 * 24 * 3600);
  });
  it("a cached copy is reused: no download", async () => {
    fs.writeFileSync(path.join(dir, OLD), "x");
    const d = deps({ cached: OLD }, null);
    expect(await deliverProductVideo(IN("WEBCHAT"), d)).toBe("row");
    expect(d.ai.content).not.toHaveBeenCalled();
    expect(rows[0].mediaUrl).toBe(`/api/uploads/${OLD}`);
    expect(reports).toEqual([{ touched: OLD }]);
  });
  it("the site chat gets the row, no provider send, no public origin needed", async () => {
    expect(await deliverProductVideo(IN("SHOPIFY_LIVE_CHAT"), deps({}, null, null))).toBe("row");
    expect(rows).toHaveLength(1);
  });
  it("a channel with no video (email) and a provider with no public origin: nothing", async () => {
    expect(await deliverProductVideo(IN("EMAIL"), deps())).toBe("skipped");
    expect(await deliverProductVideo(IN("WHATSAPP"), deps({}, { sendMediaMessage: vi.fn(), sendTextMessage: vi.fn() }, null))).toBe("skipped");
    expect(rows).toHaveLength(0);
  });
  it("a download over the cap, or a failing one, leaves no file and never throws", async () => {
    const d = deps({ content: async () => Readable.from((function* () { for (let i = 0; i < 101; i++) yield Buffer.alloc(1024 * 1024); })()) });
    expect(await deliverProductVideo(IN("WEBCHAT"), d)).toBe("skipped");
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(rows).toHaveLength(0);
    const bad = deps({ content: async () => { throw new Error("video content 502"); } });
    expect(await deliverProductVideo(IN("WEBCHAT"), bad)).toBe("skipped");
  });
});

describe("the business's link after the video (v2, 2026-12-06: keys video.followup_link and video.too_large_link)", () => {
  const LINK = "https://shop.example/guide";
  it("the lines: Hebrew as approved; English (no approved wording yet) is the link alone", () => {
    expect(videoLine("video.followup_link", "he", LINK)).toBe(`לפרטים נוספים: ${LINK}`);
    expect(videoLine("video.too_large_link", null, LINK)).toBe(`הסרטון כבד מדי לשליחה כאן, אפשר לצפות בו בקישור: ${LINK}`);
    expect(videoLine("video.followup_link", "en", LINK)).toBe(LINK);
  });
  it("WhatsApp: the video first, then the link line, each its own row", async () => {
    const order: string[] = [];
    const adapter = { sendMediaMessage: vi.fn(async () => { order.push("video"); return "wamid.1"; }), sendTextMessage: vi.fn(async (_c, _a, _r, body: string) => { order.push(body); return "wamid.2"; }) };
    expect(await deliverProductVideo(IN("WHATSAPP", V({ link: LINK, locale: "he", productId: null, productTitle: null })), deps({}, adapter))).toBe("native");
    expect(order).toEqual(["video", `לפרטים נוספים: ${LINK}`]);
    expect(rows.map((r) => r.messageType)).toEqual(["video", "text"]);
    expect(rows[1]).toMatchObject({ direction: "OUTBOUND", body: `לפרטים נוספים: ${LINK}` });
  });
  it("too large: the too-large line, then the business's link", async () => {
    const adapter = { sendMediaMessage: vi.fn(), sendTextMessage: vi.fn(async () => "wamid.3") };
    await deliverProductVideo(IN("WHATSAPP", V({ size: 30 * 1024 ** 2, link: LINK })), deps({}, adapter));
    const texts = adapter.sendTextMessage.mock.calls.map((c: any[]) => c[3]);
    expect(texts[0]).toMatch(/^הסרטון כבד מדי/);
    expect(texts[1]).toBe(`לפרטים נוספים: ${LINK}`);
  });
  it("a video the provider refused: no link line", async () => {
    const adapter = { sendMediaMessage: vi.fn(async () => null), sendTextMessage: vi.fn(async () => "x") };
    await deliverProductVideo(IN("WHATSAPP", V({ link: LINK })), deps({}, adapter));
    expect(adapter.sendTextMessage).not.toHaveBeenCalled();
    expect(rows.map((r) => r.messageType)).toEqual(["video"]);
  });
  it("the site chat: the video row, then the link row; no link set, no line", async () => {
    await deliverProductVideo(IN("WEBCHAT", V({ link: LINK })), deps({}, null, null));
    expect(rows.map((r) => [r.messageType, r.body])).toEqual([["video", "חרדון מזוקן"], ["text", `לפרטים נוספים: ${LINK}`]]);
    rows = [];
    await deliverProductVideo(IN("WEBCHAT"), deps({}, null, null));
    expect(rows.map((r) => r.messageType)).toEqual(["video"]);
  });
});
