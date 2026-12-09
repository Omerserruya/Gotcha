/**
 * ★ The website widget's code snippet (web chat) on the socket instead of
 * polling:
 *   - it connects with the same secret its REST routes take (the session
 *     token from /init) and joins only its own conversation's room
 *   - a wrong token, another conversation's token, or a non-web-chat
 *     conversation is refused
 *   - the relay pushes web chat messages in the polling endpoint's shape and
 *     skips system events
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("bullmq", () => ({ Queue: class { add = vi.fn(); }, Worker: class {}, Job: class {} }));
vi.mock("ioredis", () => ({ default: class { publish = vi.fn(); on = vi.fn(); subscribe = vi.fn(); quit = vi.fn(); } }));

const H = vi.hoisted(() => ({ mw: null as any, conversations: [] as any[], emit: vi.fn(), sockets: [{ id: "s1" }] as any[], to: [] as string[] }));

vi.mock("socket.io", () => ({
  Server: class {
    use(fn: any) { H.mw = fn; }
    on() {}
    to(room: string) { H.to.push(room); return { emit: H.emit }; }
    in() { return { fetchSockets: async () => H.sockets }; }
  },
}));
vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    prisma: {
      conversation: {
        findUnique: async (a: any) => H.conversations.find((c) => c.id === a.where.id) ?? null,
        findFirst: async (a: any) => H.conversations.find((c) => c.id === a.where.id && c.tenantId === a.where.tenantId) ?? null,
      },
      channelAccount: { findFirst: async () => null },
      tenantIntegration: { findFirst: async () => ({ config: { storeUrl: "https://shop.example.com" } }) },
      user: {
        findFirst: async (a: any) =>
          a.where.tenantId === "T" && a.where.email === "tehila@shop.co.il" ? { name: "תהילה רוזן" } : null,
      },
    },
  };
});

import { initSocket } from "../lib/socket";
import { relayToVisitor } from "../subscribers/shopify-visitor-relay";

initSocket({} as any);
const connect = (auth: any) => new Promise<{ ok: boolean; socket: any; err?: string }>((resolve) => {
  const socket: any = { handshake: { auth, headers: {} } };
  H.mw(socket, (err?: Error) => resolve({ ok: !err, socket, err: err?.message }));
});

beforeEach(() => {
  H.emit.mockReset(); H.to = []; H.sockets = [{ id: "s1" }];
  H.conversations = [
    { id: "web1", tenantId: "T", channel: "WEBCHAT", customerExternalId: "sess_secret", channelAccountId: "ca_web" },
    { id: "web2", tenantId: "T", channel: "WEBCHAT", customerExternalId: "sess_other", channelAccountId: "ca_web" },
    { id: "wa1", tenantId: "T", channel: "WHATSAPP", customerExternalId: "972500000000", channelAccountId: "ca_wa" },
  ];
});

describe("★ the web chat visitor's socket", () => {
  it("its own token: connected, as a visitor of that one conversation", async () => {
    const r = await connect({ webchatToken: "sess_secret", conversationId: "web1" });
    expect(r.ok).toBe(true);
    expect(r.socket.kind).toBe("visitor");
    expect(r.socket.visitor).toEqual({ tenantId: "T", conversationId: "web1" });
  });

  it("refused: a wrong token, another conversation's token, a WhatsApp conversation, no conversation", async () => {
    for (const auth of [
      { webchatToken: "guess", conversationId: "web1" },
      { webchatToken: "sess_other", conversationId: "web1" },
      { webchatToken: "972500000000", conversationId: "wa1" },
      { webchatToken: "sess_secret" },
      { webchatToken: "sess_secret", conversationId: "missing" },
    ]) {
      const r = await connect(auth);
      expect(r.ok, JSON.stringify(auth)).toBe(false);
    }
  });
});

describe("★ the relay pushes web chat messages", () => {
  const ev = (message: any) => ({ event: "message:new", tenantId: "T", data: { conversationId: "web1", channel: "WEBCHAT", message: { id: "m1", direction: "OUTBOUND", body: "Hi!", senderName: "Maya", messageType: "text", createdAt: "2026-10-07T10:00:00.000Z", metadata: { secret: 1 }, ...message } } });

  it("in the polling endpoint's shape, to that conversation's room only", async () => {
    await relayToVisitor(ev({}) as any);
    expect(H.to).toContain("visitor:web1");
    expect(H.emit).toHaveBeenCalledWith("visitor:message", {
      conversationId: "web1",
      message: { id: "m1", direction: "OUTBOUND", body: "Hi!", senderName: "Maya", author: null, authorKind: "ai", createdAt: "2026-10-07T10:00:00.000Z", commerce: null, messageType: "text" },
    });
  });

  it("an image (2026-12-02): a signed link for that message, never the stored path; the placeholder is not text", async () => {
    process.env.CHANNEL_ENCRYPTION_KEY = "k".repeat(32);
    H.emit.mockClear();
    await relayToVisitor(ev({ body: "[Image]", messageType: "image", mediaUrl: "/api/uploads/0f8fad5b-d9cb-469f-a165-70867728950e.jpg" }) as any);
    const msg = H.emit.mock.calls.at(-1)![1].message;
    expect(msg.messageType).toBe("image");
    expect(msg.body).toBe("");
    expect(msg.mediaUrl).toMatch(/^\/api\/media\/s\/m1\?exp=\d+&sig=[0-9a-f]{64}$/);
  });

  // One Of A Kind, 2026-11-02: the owner's replies reached the shopper drawn as
  // the assistant's, under a banner that only an agent's message closes.
  it("a reply typed in the inbox goes as a person's, by their first name, never their email", async () => {
    await relayToVisitor(ev({ senderName: "tehila@shop.co.il" }) as any);
    const sent = H.emit.mock.calls[0][1].message;
    expect(sent.authorKind).toBe("agent");
    expect(sent.author).toBe("תהילה");
    expect(JSON.stringify(sent)).not.toContain("@");
  });

  it("system events are not pushed; nobody listening means no work", async () => {
    await relayToVisitor(ev({ messageType: "system", body: "" }) as any);
    expect(H.emit).not.toHaveBeenCalled();
    H.sockets = [];
    await relayToVisitor(ev({}) as any);
    expect(H.emit).not.toHaveBeenCalled();
  });
});

describe("★ a live card is the stored card (2026-12-09, dev shots: no dots and no \"from\" until a reload)", () => {
  it("the pushed commerce is projectWooCommerce of the stored metadata, priceFrom, swatches and variant pictures included", async () => {
    const { projectWooCommerce } = await import("@chatcenter/shared");
    const metadata = { commerce: { kind: "woo_commerce", storeUrl: "https://shop.example.com", channelAccountId: "ca_web", addToCartEnabled: true, source: "ai", products: [{
      productId: "50", handle: "tee", title: "Tee", imageUrl: null, productUrl: "https://shop.example.com/product/tee/", currency: "ILS",
      price: "104.30", compareAtPrice: "149", priceFrom: true, available: true, published: true, selectedVariantId: null, optionNames: ["צבע"], reason: null,
      variants: [{ variantId: "51", title: "שחור", price: "104.30", compareAtPrice: "149", available: true, options: ["שחור"], requiresSellingPlan: false, swatch: { hex: "#111111" }, imageUrl: "https://shop.example.com/black.jpg" }],
    }] } };
    await relayToVisitor({ event: "message:new", tenantId: "T", data: { conversationId: "web1", channel: "WEBCHAT", message: { id: "m9", direction: "OUTBOUND", body: "Tee", senderName: "AI", messageType: "woo_product", createdAt: "2026-12-09T10:00:00.000Z", metadata } } } as any);
    const pushed = H.emit.mock.calls.find((c) => c[0] === "visitor:message")![1].message.commerce;
    expect(pushed).toEqual(projectWooCommerce(metadata, { storeUrl: "https://shop.example.com", channelAccountId: "ca_web" }));
    expect(pushed.products[0].priceFrom).toBe(true);
    expect(pushed.products[0].variants[0].swatch).toEqual({ hex: "#111111" });
    expect(pushed.products[0].variants[0].imageUrl).toBe("https://shop.example.com/black.jpg");
  });
});

