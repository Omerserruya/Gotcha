/** The Konimbo store webhook (2026-11-27, item C): the secret's hash finds the tenant; the event goes to ai. */
import { describe, it, expect, vi } from "vitest";
import express from "express";
import request from "supertest";

vi.mock("@chatcenter/shared", async (orig) => ({ ...((await orig()) as any), getInternalServiceKey: () => "internal-key" }));
import { konimboWebhookRouter, konimboKeyHash } from "../routes/konimbo-webhook";

const SECRET = "abcdefghijklmnopqrstuvwxyz0123";
const appWith = (db: any, f: any) => { const a = express(); a.use(express.json()); a.use("/api/webhook", konimboWebhookRouter({ db, fetch: f })); return a; };
const db = () => ({ tenantIntegration: { findFirst: vi.fn(async (q: any) => (q.where.config.equals === konimboKeyHash(SECRET) && q.where.status === "CONNECTED" ? { tenantId: "t1" } : null)) } });
const settle = () => new Promise((r) => setTimeout(r, 20));

describe("★ Konimbo webhook", () => {
  it("a known secret: 200 at once, the event forwarded to ai with the tenant", async () => {
    const f = vi.fn(async () => ({ ok: true, status: 200 })) as any;
    const r = await request(appWith(db(), f)).post(`/api/webhook/integrations/konimbo/${SECRET}`).send({ order: { id: 5, event: "order_created", phone: "050" } });
    expect(r.status).toBe(200);
    await settle();
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0];
    expect(url).toMatch(/\/api\/internal\/konimbo\/events$/);
    expect(JSON.parse(init.body)).toMatchObject({ tenantId: "t1", event: "order_created", payload: { order: { id: 5 } } });
    expect(init.headers["X-Internal-Key"]).toBe("internal-key");
  });
  it("an unknown or malformed secret: 200, nothing forwarded", async () => {
    const f = vi.fn() as any;
    await request(appWith(db(), f)).post(`/api/webhook/integrations/konimbo/${"z".repeat(30)}`).send({ item: { id: 1 } });
    await request(appWith(db(), f)).post("/api/webhook/integrations/konimbo/short").send({});
    await settle();
    expect(f).not.toHaveBeenCalled();
  });
  it("the inventory event is named from its payload", async () => {
    const f = vi.fn(async () => ({ ok: true, status: 200 })) as any;
    await request(appWith(db(), f)).post(`/api/webhook/integrations/konimbo/${SECRET}`).send({ item: { id: 5762508 } });
    await settle();
    expect(JSON.parse(f.mock.calls[0][1].body).event).toBe("item_inventory_updated");
  });
  it("the hash is the ai service's formula (konimbo-events.service konimboKeyHash): sha256 of \"konimbo:\" + secret", async () => {
    const crypto = await import("node:crypto");
    expect(konimboKeyHash("abc")).toBe(crypto.createHash("sha256").update("konimbo:abc").digest("hex"));
  });
});
