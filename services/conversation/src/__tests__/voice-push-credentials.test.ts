/**
 * A line's Twilio Push Credential sids (2026-12-13): the mobile app rings
 * for incoming calls only on a line that has one for its platform. Sids
 * only, validated by shape; null clears; another workspace's line is 404.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const H = vi.hoisted(() => ({ voice: null as any }));

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  const pass = (_q: any, _s: any, n: any) => n();
  return {
    ...actual,
    authenticate: (req: any, _r: any, n: any) => { req.user = { userId: "u1", role: "ADMIN" }; n(); },
    resolveTenant: (req: any, _r: any, n: any) => { req.tenantId = "T"; n(); },
    requireActiveTenant: () => pass,
    requireOnboardingOrActiveTenant: () => pass,
    requireRole: () => pass,
    requireEntitlement: () => pass,
    requireCapacity: () => pass,
    prisma: {
      tenant: { findUnique: async () => ({ voiceCopilotEnabled: true }) },
      communicationChannel: {
        findUnique: async (a: any) => {
          if (a.where.id === "ch1") return { tenantId: "T", channelType: "VOICE", voiceChannel: { ...H.voice } };
          if (a.where.id === "chX") return { tenantId: "OTHER", channelType: "VOICE", voiceChannel: { id: "vcX" } };
          return null;
        },
      },
      voiceChannel: {
        update: async (a: any) => {
          Object.assign(H.voice, a.data);
          return { iosPushCredentialSid: H.voice.iosPushCredentialSid ?? null, androidPushCredentialSid: H.voice.androidPushCredentialSid ?? null };
        },
      },
    },
  };
});

import router from "../routes/voice-channels";
const app = express();
app.use(express.json());
app.use("/api/voice-channels", router);

const IOS = "CR" + "a".repeat(32);
const AND = "CR" + "b".repeat(32);

beforeEach(() => {
  H.voice = { id: "vc1", iosPushCredentialSid: null, androidPushCredentialSid: null };
});

describe("/:id/push-credentials", () => {
  it("★ sets both sids, reads them back, and null clears one", async () => {
    const put = await request(app).put("/api/voice-channels/ch1/push-credentials").send({ iosPushCredentialSid: IOS, androidPushCredentialSid: AND });
    expect(put.status).toBe(200);
    expect(put.body.data).toEqual({ iosPushCredentialSid: IOS, androidPushCredentialSid: AND });
    const get = await request(app).get("/api/voice-channels/ch1/push-credentials");
    expect(get.body.data).toEqual({ iosPushCredentialSid: IOS, androidPushCredentialSid: AND });
    const clear = await request(app).put("/api/voice-channels/ch1/push-credentials").send({ androidPushCredentialSid: null });
    expect(clear.body.data).toEqual({ iosPushCredentialSid: IOS, androidPushCredentialSid: null });
  });

  it("★ refuses anything that is not a credential sid (no secrets stored here)", async () => {
    const r = await request(app).put("/api/voice-channels/ch1/push-credentials").send({ iosPushCredentialSid: "-----BEGIN PRIVATE KEY-----" });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: "invalid_push_credential_sid", field: "ios" });
    expect(H.voice.iosPushCredentialSid).toBeNull();
  });

  it("another workspace's line is 404; an empty body is 400", async () => {
    expect((await request(app).put("/api/voice-channels/chX/push-credentials").send({ iosPushCredentialSid: IOS })).status).toBe(404);
    expect((await request(app).get("/api/voice-channels/chX/push-credentials")).status).toBe(404);
    expect((await request(app).put("/api/voice-channels/ch1/push-credentials").send({})).status).toBe(400);
  });
});
