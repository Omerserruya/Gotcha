/** Meta data-deletion and deauthorize callbacks (routes/meta-deletion.ts, 2026-12-09). */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import crypto from "crypto";
vi.mock("@chatcenter/shared", () => ({ prisma: {} }));
vi.mock("bullmq", () => ({ Queue: class {} }));
import { metaDeletionRouter, parseSignedRequest } from "../routes/meta-deletion";

const enc = (b: Buffer | string) => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const sign = (payload: object, secret: string) => { const p = enc(JSON.stringify(payload)); return `${enc(crypto.createHmac("sha256", secret).update(p).digest())}.${p}`; };
const rows: any[] = [];
const queued: string[] = [];
const db = { dataDeletionRequest: {
  create: async ({ data }: any) => { const r = { id: `r${rows.length}`, status: "received", channelsMatched: 0, createdAt: new Date(0), completedAt: null, ...data }; rows.push(r); return r; },
  findUnique: async ({ where }: any) => rows.find((r) => r.confirmationCode === where.confirmationCode) ?? null,
} };
const app = express();
app.use("/api/webhook", metaDeletionRouter({ db, enqueue: async (id) => { queued.push(id); } }));
beforeEach(() => { rows.length = 0; queued.length = 0; process.env.META_APP_SECRET = "fbsecret"; process.env.INSTAGRAM_APP_SECRET = "igsecret"; delete process.env.WHATSAPP_APP_SECRET; process.env.FRONTEND_URL = "https://app.test"; });

describe("parseSignedRequest", () => {
  it("verifies with the app's secret and tells which app; rejects a forged or malformed one", () => {
    const s = [{ app: "facebook", secret: "fbsecret" }, { app: "instagram", secret: "igsecret" }];
    expect(parseSignedRequest(sign({ algorithm: "HMAC-SHA256", user_id: "123" }, "igsecret"), s)).toEqual({ app: "instagram", userId: "123" });
    expect(parseSignedRequest(sign({ algorithm: "HMAC-SHA256", user_id: "123" }, "other"), s)).toBeNull();
    expect(parseSignedRequest(sign({ algorithm: "none", user_id: "123" }, "fbsecret"), s)).toBeNull();
    expect(parseSignedRequest("garbage", s)).toBeNull();
  });
});

describe("★ callbacks", () => {
  it("★ data deletion: recorded, queued, answered with the status url and code; the status page reads it", async () => {
    const r = await request(app).post("/api/webhook/meta/data-deletion").type("form").send({ signed_request: sign({ algorithm: "HMAC-SHA256", user_id: "555" }, "fbsecret") });
    expect(r.status).toBe(200);
    expect(r.body.confirmation_code).toMatch(/^[0-9A-F]{16}$/);
    expect(r.body.url).toBe(`https://app.test/data-deletion?code=${r.body.confirmation_code}`);
    expect(rows[0]).toMatchObject({ kind: "deletion", app: "facebook", metaUserId: "555" });
    expect(queued).toEqual([rows[0].id]);
    const st = await request(app).get(`/api/webhook/meta/data-deletion/status/${r.body.confirmation_code}`);
    expect(st.body.data).toMatchObject({ status: "received", channelsMatched: 0 });
    expect(JSON.stringify(st.body)).not.toContain("555");
  });
  it("deauthorize: recorded and queued; 200", async () => {
    const r = await request(app).post("/api/webhook/meta/deauthorize").type("form").send({ signed_request: sign({ algorithm: "HMAC-SHA256", user_id: "777" }, "igsecret") });
    expect(r.status).toBe(200);
    expect(rows[0]).toMatchObject({ kind: "deauthorize", app: "instagram", metaUserId: "777" });
  });
  it("★ a forged request: 400, nothing recorded or queued; an unknown code: 404", async () => {
    expect((await request(app).post("/api/webhook/meta/data-deletion").type("form").send({ signed_request: sign({ algorithm: "HMAC-SHA256", user_id: "1" }, "nope") })).status).toBe(400);
    expect(rows).toEqual([]);
    expect(queued).toEqual([]);
    expect((await request(app).get("/api/webhook/meta/data-deletion/status/ABCDEF0123456789")).status).toBe(404);
  });
});
