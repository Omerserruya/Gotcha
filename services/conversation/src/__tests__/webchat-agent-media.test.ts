/**
 * An agent's image into a browser-delivered chat (2026-12-02, Omer: the inbox refused every image into the website
 * chat with "Channel not configured", the webchat account having no access token):
 *   - WEBCHAT / SHOPIFY_LIVE_CHAT: 201, the row written OUTBOUND + SENT with its media, no queue, no window check,
 *     the person takes over and a closed chat reopens, message:new goes out with the channel on the row
 *   - the visitor relay turns that event into a signed link for the widget
 *   - a provider channel with no token is still refused
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import express from "express";
import request from "supertest";
import fs from "fs";

const H = vi.hoisted(() => {
  const os = require("os"); const p = require("path"); const f = require("fs");
  const dir = f.mkdtempSync(p.join(os.tmpdir(), "wc-media-"));
  process.env.UPLOADS_DIR = dir;
  process.env.CHANNEL_ENCRYPTION_KEY = process.env.CHANNEL_ENCRYPTION_KEY || "a".repeat(64);
  return { dir, written: [] as any[], events: [] as any[], queued: [] as any[], channel: "WEBCHAT", creds: {} as any,
    window: vi.fn(async () => null), takeOver: vi.fn(async () => undefined), reopen: vi.fn(() => ({ status: "OPEN" })), applyReopen: vi.fn(async () => undefined) };
});

vi.mock("@chatcenter/shared", async () => {
  const actual: any = await vi.importActual("@chatcenter/shared");
  const prisma: any = {
    conversation: {
      findFirst: async (a: any) => (a.where.id === "c1" && a.where.tenantId === "T"
        ? { id: "c1", tenantId: "T", status: "CLOSED", channel: H.channel, channelAccountId: "ca1", customerExternalId: "v1", channelAccount: { id: "ca1", credentials: H.creds } }
        : null),
      update: async () => ({}),
    },
    message: { create: async (a: any) => { H.written.push(a.data); return { id: "m1", createdAt: new Date(), ...a.data }; } },
  };
  prisma.$transaction = async (fn: any) => fn(prisma);
  return {
    ...actual,
    currentRequestContext: () => undefined,
    authenticate: (req: any, _r: any, n: any) => { req.user = { userId: "u1", email: "agent@x.test", role: "ADMIN" }; n(); },
    resolveTenant: (req: any, _r: any, n: any) => { req.tenantId = "T"; n(); },
    requireActiveTenant: () => (_q: any, _s: any, n: any) => n(),
    validate: () => (_q: any, _s: any, n: any) => n(),
    decryptCredentials: (v: any) => v,
    outgoingMessageQueue: { add: async (...a: any[]) => { H.queued.push(a); } },
    publishEvent: async (e: any) => { H.events.push(e); },
    withHistoricalRecords: (fn: any) => fn(),
    prisma,
  };
});
vi.mock("../lib/socket", () => ({ getIO: () => ({ to: () => ({ emit: () => undefined }) }) }));
vi.mock("../lib/require-visible-conversation", () => ({ requireVisibleConversation: (_q: any, _s: any, n: any) => n() }));
vi.mock("../lib/reply-window-gate", () => ({ replyWindowRefusal: H.window }));
vi.mock("../services/reopen-on-send", () => ({ takeOverOnHumanReply: H.takeOver, reopenOnSend: H.reopen, applyReopenOnSend: H.applyReopen }));

import router from "../routes/messages";

const app = express();
app.use(express.json());
app.use("/api/conversations", router);

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const send = () => request(app).post("/api/conversations/c1/messages/media").field("caption", "").attach("file", png, { filename: "shirt.png", contentType: "image/png" });

beforeEach(() => {
  H.written = []; H.events = []; H.queued = [];
  H.creds = { widget: { color: "#000" } };
  for (const f of [H.window, H.takeOver, H.reopen, H.applyReopen]) f.mockClear();
});
afterAll(() => { fs.rmSync(H.dir, { recursive: true, force: true }); });

describe("★ an agent's image into the website chat", () => {
  for (const channel of ["WEBCHAT", "SHOPIFY_LIVE_CHAT"]) {
    it(`${channel}: written SENT with its media, no queue, no window check`, async () => {
      H.channel = channel;
      const r = await send();
      expect(r.status).toBe(201);
      expect(H.written).toHaveLength(1);
      const row = H.written[0];
      expect(row).toMatchObject({ direction: "OUTBOUND", messageType: "image", channel, status: "SENT", fileName: "shirt.png" });
      expect(row.mediaUrl).toMatch(/^\/api\/uploads\/[0-9a-f-]{36}\.png$/);
      expect(fs.existsSync(`${H.dir}/${row.mediaUrl.split("/").pop()}`)).toBe(true);
      expect(H.queued).toHaveLength(0);
      expect(H.window).not.toHaveBeenCalled();
      expect(H.takeOver).toHaveBeenCalledTimes(1);
      expect(H.applyReopen).toHaveBeenCalledWith("T", "c1", { status: "OPEN" });
      const ev = H.events.find((e) => e.event === "message:new");
      expect(ev?.data.message.channel).toBe(channel);
    });
  }

  it("the visitor relay gives the widget a signed link for it", async () => {
    H.channel = "WEBCHAT";
    await send();
    const ev = H.events.find((e) => e.event === "message:new");
    const { visitorMediaUrl } = await vi.importActual<any>("@chatcenter/shared");
    const signed = visitorMediaUrl({ id: ev.data.message.id, mediaUrl: ev.data.message.mediaUrl }, "T");
    expect(signed).toMatch(/^\/api\/media\/s\/.+\?exp=\d+&sig=/);
  });

  it("a provider channel with no token is still refused, nothing stored", async () => {
    H.channel = "WHATSAPP";
    const r = await send();
    expect(r.status).toBe(400);
    expect(H.written).toHaveLength(0);
    expect(H.queued).toHaveLength(0);
  });

  it("a provider channel keeps the window check and the queue", async () => {
    H.channel = "WHATSAPP"; H.creds = { accessToken: "tok" };
    const r = await send();
    expect(r.status).toBe(201);
    expect(H.window).toHaveBeenCalledTimes(1);
    expect(H.queued).toHaveLength(1);
    expect(H.written[0].status).toBe("PENDING");
  });
});
