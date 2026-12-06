/**
 * POST /api/ai-bot/v3/turn sends the turn's reply with the tenant's store links tagged (commerce measurement), on a
 * copy after the turn returns: what the turn's last gate and audit saw is never changed, and a tagging failure sends
 * the reply as it was.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import express from "express";
import type { AddressInfo } from "net";

const db = vi.hoisted(() => ({
  tenantIntegration: { findMany: async () => [{ config: { shopDomain: "alea-shop.myshopify.com", primary_domain: "alea.co.il" } }] },
  businessProfile: { findUnique: async () => null },
  commerceConnection: { findMany: async () => [] },
  conversation: { findFirst: async () => ({ channel: "WHATSAPP" }) as any },
}));
vi.mock("@chatcenter/shared", async (orig) => ({ ...((await orig()) as any), prisma: db, requireInternalKey: (_req: any, _res: any, next: any) => next() }));
vi.mock("../services/shopify-live-chat.service", () => ({ listChannels: vi.fn(async () => []) }));
vi.mock("../services/ai-bot.service", () => ({ generateAIBotReply: vi.fn(), generateAIBotOneshot: vi.fn(), generateExecutionMessage: vi.fn() }));
vi.mock("../services/reply-engine/v3/flags", () => ({ v3Enabled: () => true }));
const turn = vi.hoisted(() => ({ last: null as any }));
vi.mock("../services/reply-engine/v3/engine", () => ({
  runV3Turn: vi.fn(async () => {
    turn.last = {
      reply: "יש לנו את צעיף המשי: https://alea.co.il/products/silk-scarf",
      claims: [{ kind: "fact", text: "https://alea.co.il/products/silk-scarf" }],
      handoff: null, actions: [], sideEffect: false, auditId: "a1", trace: { outcome: "answered" },
      card: { focus: "צעיף משי", shown: [{ title: "צעיף משי", url: "https://alea.co.il/products/silk-scarf" }] },
      structuredMessages: [],
      result: { reply: "legacy" },
    };
    return turn.last;
  }),
}));

import router from "../routes/ai-bot";
import { clearStoreHostsCache } from "../services/commerce-measure/egress";
import { setCommerceStoreForTests, unstoredCommerceStore } from "../services/commerce-measure/store";

const app = express().use(express.json()).use("/api/ai-bot", router);
// A real listener and fetch (no supertest: the ai image does not ship it).
let server: ReturnType<typeof app.listen>;
let base = "";
beforeAll(async () => { server = app.listen(0); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; });
afterAll(() => new Promise<void>((r) => server.close(() => r())));
const post = async () => {
  const r = await fetch(`${base}/api/ai-bot/v3/turn`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};
const body = { tenantId: "t1", conversationId: "c1", aiAgentId: "ag1", inboundIds: ["m1"], turnId: "turn1" };
const URL_ = "https://alea.co.il/products/silk-scarf";

beforeEach(() => clearStoreHostsCache());
afterEach(() => { setCommerceStoreForTests(null); db.conversation.findFirst = async () => ({ channel: "WHATSAPP" }); });

describe("★ v3 turn: store links tagged on the way out", () => {
  it("the reply gets the tags and the conversation's token; the turn's own object, card and claims are untouched", async () => {
    setCommerceStoreForTests({ ...unstoredCommerceStore, durable: true, linkToken: async () => "AbC123xyZ9" });
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body.reply).toBe(`יש לנו את צעיף המשי: ${URL_}?utm_source=gotcha&utm_medium=whatsapp&utm_campaign=ai_chat&gc=AbC123xyZ9`);
    expect(res.body.card.shown[0].url).toBe(URL_);
    expect(res.body.claims[0].text).toBe(URL_);
    expect(res.body).not.toHaveProperty("result");
    expect(turn.last.reply).toBe(`יש לנו את צעיף המשי: ${URL_}`);
  });
  it("no durable store: utm only", async () => {
    const res = await post();
    expect(res.body.reply).toBe(`יש לנו את צעיף המשי: ${URL_}?utm_source=gotcha&utm_medium=whatsapp&utm_campaign=ai_chat`);
  });
  it("tagging fails: the reply as the turn made it", async () => {
    db.conversation.findFirst = async () => { throw new Error("db down"); };
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body.reply).toBe(`יש לנו את צעיף המשי: ${URL_}`);
  });
});
