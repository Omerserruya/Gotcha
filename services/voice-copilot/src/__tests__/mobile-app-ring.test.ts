/**
 * Incoming calls in the mobile app (2026-12-13).
 *
 *  - the token: with a platform, identity mobile_<userId>, incoming allowed
 *    and the line's push credential; without one, the browser token as before
 *  - the device binding: register / unregister scoped to the signed-in user
 *  - an IN_PLATFORM ring dials client:mobile_<userId> next to the browser
 *    event, with the ring's details as custom parameters
 *  - answering in the app claims the call and joins the conference; a
 *    late answer is hung up; other legs are cancelled
 *  - FORWARD_TO_AGENT never rings the app
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";

const H = vi.hoisted(() => ({
  devices: [] as any[],
  users: [] as any[],
  members: [] as any[],
  busy: [] as any[],
  sessions: new Map<string, any>(),
  events: [] as any[],
  claims: [] as any[],
  transitions: [] as any[],
  claimResult: { ok: true } as any,
  inboundMode: "IN_PLATFORM" as "IN_PLATFORM" | "FORWARD_TO_AGENT",
  defaultAgentId: "u1" as string | null,
  knownName: "Dana Levi" as string | null,
}));

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    resolvePrincipal: async (t: string) => {
      if (t === "good-u1") return { userId: "u1", tenantId: "T" };
      if (t === "good-u2") return { userId: "u2", tenantId: "T" };
      throw new Error("bad");
    },
    publishEvent: async (e: any) => { H.events.push(e); },
    transitionVoiceCallSessionState: async (id: string, to: string) => { H.transitions.push({ id, to }); return { ok: true }; },
    claimIncomingCall: async (sessionId: string, userId: string) => {
      H.claims.push({ sessionId, userId });
      return H.claimResult;
    },
    prisma: {
      voiceAppDevice: {
        findMany: async (a: any) => H.devices.filter((d) => d.tenantId === a.where.tenantId && (!a.where.userId || a.where.userId.in.includes(d.userId))),
        upsert: async (a: any) => {
          const k = a.where.tenantId_userId_deviceId;
          const ex = H.devices.find((d) => d.tenantId === k.tenantId && d.userId === k.userId && d.deviceId === k.deviceId);
          if (ex) { Object.assign(ex, a.update); return ex; }
          const row = { id: `d${H.devices.length + 1}`, ...a.create };
          H.devices.push(row);
          return row;
        },
        deleteMany: async (a: any) => {
          const before = H.devices.length;
          H.devices = H.devices.filter((d) => !(d.tenantId === a.where.tenantId && d.userId === a.where.userId && d.deviceId === a.where.deviceId));
          return { count: before - H.devices.length };
        },
      },
      departmentMember: {
        findMany: async (a: any) => H.members.filter((m) => m.departmentId === a.where.departmentId).map((m) => ({ userId: m.userId })),
      },
      user: {
        findMany: async (a: any) => H.users.filter((u) => a.where.id.in.includes(u.id) && u.isActive).map((u) => ({ id: u.id })),
        findFirst: async () => null,
      },
      conversation: {
        findFirst: async () => (H.knownName ? { customerName: H.knownName } : null),
        upsert: async (a: any) => ({ id: a.create.id }),
        create: async () => ({ id: "conv-fwd" }),
      },
      channelAccount: { findFirst: async () => ({ id: "ca1" }) },
      voiceChannelPhoneNumber: {
        findUnique: async () => ({
          e164: "+97231234567",
          isActive: true,
          voiceChannel: {
            defaultAgentId: H.defaultAgentId,
            fallbackDepartmentId: null,
            ringTimeoutSeconds: 20,
            autoHangupSeconds: null,
            inboundMode: H.inboundMode,
            defaultAgent: { phoneNumber: "+972500000009" },
            parent: {
              id: "ch1", tenantId: "T", status: "ACTIVE", friendlyName: "Store line",
              tenant: { voiceIncomingEnabled: true, voiceCopilotEnabled: true, defaultCountryCode: "IL" },
            },
          },
        }),
      },
      voiceCallSession: {
        findMany: async (a: any) => H.busy.filter((b) => a.where.assignedAgentId.in.includes(b.assignedAgentId)),
        create: async (a: any) => {
          const row = { id: `s-${a.data.callSid}`, startedAt: new Date(), ...a.data };
          H.sessions.set(row.id, row);
          return row;
        },
        findUnique: async (a: any) => (a.where.id
          ? H.sessions.get(a.where.id) ?? null
          : [...H.sessions.values()].find((x) => x.callSid === a.where.callSid) ?? null),
      },
    },
  };
});

import { TwilioProvider } from "../providers/twilio/twilio-provider";
import { createTwilioTokenRouter } from "../routes/twilio-token";
import { createMobileDevicesRouter } from "../routes/mobile-devices";
import { createVoiceIncomingRouter } from "../routes/voice-incoming";
import { appDialTarget, cancelAppLegs, claimForApp, ringAppDevices } from "../lib/app-ring";

const IOS_SID = "CR" + "a".repeat(32);
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

function fakeRedis() {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  return {
    kv, hashes,
    async set(k: string, v: string, ..._rest: unknown[]) {
      if (_rest.includes("NX") && kv.has(k)) return null;
      kv.set(k, v);
      return "OK";
    },
    async get(k: string) { return kv.get(k) ?? null; },
    async del(k: string) { kv.delete(k); return 1; },
    async hset(k: string, f: string, v: string) { if (!hashes.has(k)) hashes.set(k, new Map()); hashes.get(k)!.set(f, v); return 1; },
    async hgetall(k: string) { return Object.fromEntries(hashes.get(k) ?? new Map()); },
    async hdel(k: string, ...fs: string[]) { for (const f of fs) hashes.get(k)?.delete(f); return fs.length; },
    async expire() { return 1; },
  };
}

/** A provider stub: records every dial and hang-up, mints a real token. */
function stubProvider(push: { ios?: string | null; android?: string | null } = { ios: IOS_SID }) {
  const real = new TwilioProvider({
    credentials: {
      accountSid: "AC" + "1".repeat(32), authToken: "tok", apiKeySid: "SK" + "2".repeat(32),
      apiKeySecret: "secret", twimlAppSid: "AP" + "3".repeat(32), callerId: "+97231234567",
      pushCredentialSids: push,
    },
    authType: "BYO",
    logger,
  });
  const dials: any[] = [];
  const ended: string[] = [];
  let n = 0;
  const p: any = {
    slug: "twilio", authType: "BYO", isClientConfigured: true, callerId: "+97231234567",
    mintClientAccessToken: (i: any) => real.mintClientAccessToken(i),
    pushCredentialSidFor: (pl: any) => real.pushCredentialSidFor(pl),
    validateInboundSignature: () => true,
    placeOutboundCall: async (i: any) => { dials.push(i); n += 1; return { callSid: `CAapp${n}` }; },
    endCall: async ({ callSid }: any) => { ended.push(callSid); },
  };
  return { p, dials, ended };
}

beforeEach(() => {
  H.devices = []; H.users = [{ id: "u1", isActive: true }, { id: "u2", isActive: true }, { id: "u3", isActive: false }];
  H.members = []; H.busy = []; H.sessions = new Map(); H.events = []; H.claims = []; H.transitions = [];
  H.claimResult = { ok: true }; H.inboundMode = "IN_PLATFORM"; H.defaultAgentId = "u1"; H.knownName = "Dana Levi";
});

describe("POST /token", () => {
  const appFor = (prov: any) => {
    const a = express();
    a.use(express.json());
    a.use("/token", createTwilioTokenRouter({ resolveProvider: async () => prov, logger }));
    return a;
  };
  const grantOf = (token: string) => (jwt.decode(token) as any).grants;

  it("★ ios: identity mobile_<userId>, incoming allowed, the line's push credential", async () => {
    const { p } = stubProvider();
    const r = await request(appFor(p)).post("/token").set("Authorization", "Bearer good-u1").send({ platform: "ios" });
    expect(r.status).toBe(200);
    expect(r.body.identity).toBe("mobile_u1");
    expect(r.body.incoming).toBe(true);
    const g = grantOf(r.body.token);
    expect(g.identity).toBe("mobile_u1");
    expect(g.voice.incoming).toEqual({ allow: true });
    expect(g.voice.push_credential_sid).toBe(IOS_SID);
  });

  it("★ no credential for the platform: incoming false, no push sid, outgoing still there", async () => {
    const { p } = stubProvider();
    const r = await request(appFor(p)).post("/token").set("Authorization", "Bearer good-u1").send({ platform: "android" });
    expect(r.status).toBe(200);
    expect(r.body.incoming).toBe(false);
    const g = grantOf(r.body.token);
    expect(g.voice.push_credential_sid).toBeUndefined();
    expect(g.voice.incoming).toBeUndefined();
    expect(g.voice.outgoing.application_sid).toMatch(/^AP/);
  });

  it("★ no platform: the browser token is unchanged (agent_<userId>, no incoming, no incoming field)", async () => {
    const { p } = stubProvider();
    const r = await request(appFor(p)).post("/token").set("Authorization", "Bearer good-u1").send({});
    expect(r.status).toBe(200);
    expect(r.body.identity).toBe("agent_u1");
    expect(r.body).not.toHaveProperty("incoming");
    expect(grantOf(r.body.token).voice.push_credential_sid).toBeUndefined();
  });

  it("an unknown platform is 400", async () => {
    const { p } = stubProvider();
    const r = await request(appFor(p)).post("/token").set("Authorization", "Bearer good-u1").send({ platform: "web" });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("invalid_platform");
  });
});

describe("/mobile/devices", () => {
  const build = (prov: any, redis = fakeRedis()) => {
    const a = express();
    a.use(express.json());
    a.use("/mobile", createMobileDevicesRouter({ resolveProvider: async () => prov, redis: redis as any, logger }));
    return a;
  };

  it("★ register is per tenant + user + install, idempotent; unregister removes only the caller's", async () => {
    const { p } = stubProvider();
    const a = build(p);
    const r1 = await request(a).post("/mobile/devices").set("Authorization", "Bearer good-u1").send({ platform: "ios", deviceId: "install-0001" });
    expect(r1.status).toBe(200);
    expect(r1.body.data).toEqual({ deviceId: "install-0001", platform: "ios", identity: "mobile_u1", incoming: true });
    await request(a).post("/mobile/devices").set("Authorization", "Bearer good-u1").send({ platform: "ios", deviceId: "install-0001" });
    expect(H.devices).toHaveLength(1);

    // Another user cannot remove it.
    const other = await request(a).delete("/mobile/devices/install-0001").set("Authorization", "Bearer good-u2");
    expect(other.body.data).toEqual({ removed: false });
    expect(H.devices).toHaveLength(1);

    const del = await request(a).delete("/mobile/devices/install-0001").set("Authorization", "Bearer good-u1");
    expect(del.body.data).toEqual({ removed: true });
    expect(H.devices).toHaveLength(0);
    const again = await request(a).delete("/mobile/devices/install-0001").set("Authorization", "Bearer good-u1");
    expect(again.status).toBe(200);
    expect(again.body.data).toEqual({ removed: false });
  });

  it("★ a device id with a colon round-trips: the app's DELETE sends it URL-encoded", async () => {
    const { p } = stubProvider();
    const a = build(p);
    const id = "android:3f2b8c1e-9d4a-4f7b-a1c2-0e5d6f7a8b9c";
    await request(a).post("/mobile/devices").set("Authorization", "Bearer good-u1").send({ platform: "android", deviceId: id });
    expect(H.devices.map((d) => d.deviceId)).toEqual([id]);
    const del = await request(a).delete(`/mobile/devices/${encodeURIComponent(id)}`).set("Authorization", "Bearer good-u1");
    expect(del.body.data).toEqual({ removed: true });
    expect(H.devices).toEqual([]);
  });

  it("refuses a bad platform, a bad device id, and no token", async () => {
    const { p } = stubProvider();
    const a = build(p);
    expect((await request(a).post("/mobile/devices").set("Authorization", "Bearer good-u1").send({ platform: "x", deviceId: "install-0001" })).body.error).toBe("invalid_platform");
    expect((await request(a).post("/mobile/devices").set("Authorization", "Bearer good-u1").send({ platform: "ios", deviceId: "x" })).body.error).toBe("invalid_device_id");
    expect((await request(a).post("/mobile/devices").send({ platform: "ios", deviceId: "install-0001" })).status).toBe(401);
  });

  it("GET /calls/:callSid answers only the leg's own user", async () => {
    const { p } = stubProvider();
    const redis = fakeRedis();
    redis.kv.set("voice:appleg:CAx", JSON.stringify({ sessionId: "s1", userId: "u1", tenantId: "T" }));
    H.sessions.set("s1", { id: "s1", tenantId: "T", conversationId: "c1", customerNumber: "+972500000001", state: "RINGING" });
    const a = build(p, redis);
    const mine = await request(a).get("/mobile/calls/CAx").set("Authorization", "Bearer good-u1");
    expect(mine.body.data).toEqual({ sessionId: "s1", conversationId: "c1", customerNumber: "+972500000001", state: "RINGING" });
    expect((await request(a).get("/mobile/calls/CAx").set("Authorization", "Bearer good-u2")).status).toBe(404);
  });
});

describe("ringing the app", () => {
  it("appDialTarget carries the ring's details as a query string", () => {
    const to = appDialTarget("u1", { sessionId: "s1", conversationId: "c1", customerName: "Dana Levi", lineName: null });
    expect(to).toBe("client:mobile_u1?sessionId=s1&conversationId=c1&customerName=Dana+Levi");
  });

  it("★ skips users without a device, inactive users, busy users and users already ringing", async () => {
    H.devices = [
      { tenantId: "T", userId: "u1", deviceId: "a" }, { tenantId: "T", userId: "u1", deviceId: "b" },
      { tenantId: "T", userId: "u2", deviceId: "c" }, { tenantId: "T", userId: "u3", deviceId: "d" },
      { tenantId: "OTHER", userId: "u9", deviceId: "e" },
    ];
    H.users.push({ id: "u9", isActive: true });
    H.busy = [{ assignedAgentId: "u2" }];
    const { p, dials } = stubProvider();
    const redis = fakeRedis();
    const base = { redis: redis as any, provider: p, logger, publicBaseUrl: "https://voice.example", tenantId: "T", sessionId: "s1", conversationId: "c1", customerNumber: "+972500000001", lineName: "Store line" };
    expect(await ringAppDevices({ ...base, scope: { kind: "tenant" } })).toEqual(["u1"]);
    expect(dials).toHaveLength(1);
    expect(dials[0]).toMatchObject({ from: "+972500000001", timeoutSeconds: 60 });
    expect(dials[0].to.startsWith("client:mobile_u1?sessionId=s1")).toBe(true);
    expect(dials[0].twimlUrl).toBe("https://voice.example/api/voice/incoming/app-answer?sessionId=s1&userId=u1");
    // A second ring for the same call does not dial u1 again.
    expect(await ringAppDevices({ ...base, scope: { kind: "tenant" } })).toEqual([]);
  });

  it("cancelAppLegs stops every leg except the one that answered", async () => {
    const { p, ended } = stubProvider();
    const redis = fakeRedis();
    await redis.hset("voice:applegs:s1", "CA1", "u1");
    await redis.hset("voice:applegs:s1", "CA2", "u2");
    await redis.hset("voice:applegs:s1", "CA3", "u4");
    expect(await cancelAppLegs({ redis: redis as any, provider: p, logger, sessionId: "s1", exceptCallSid: "CA2" })).toBe(2);
    expect(ended.sort()).toEqual(["CA1", "CA3"]);
    expect(await cancelAppLegs({ redis: redis as any, provider: p, logger, sessionId: "s1", exceptCallSid: "CA2" })).toBe(0);
  });

  it("claimForApp refuses a leg that is not this user's", async () => {
    const { p } = stubProvider();
    const out = await claimForApp({ redis: fakeRedis() as any, provider: p, logger, sessionId: "s1", userId: "u1", legCallSid: "CA1", to: "client:mobile_u2" });
    expect(out).toEqual({ ok: false, reason: "wrong_leg" });
    expect(H.claims).toEqual([]);
  });
});

describe("POST /api/voice/incoming", () => {
  const build = (prov: any, redis = fakeRedis()) => {
    const a = express();
    a.use("/api/voice/incoming", createVoiceIncomingRouter({
      resolveProviderByChannelId: async () => prov,
      publicBaseUrl: "https://voice.example",
      logger,
      redis: redis as any,
    }));
    return { a, redis };
  };
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it("★ IN_PLATFORM: the browser event fires AND the default agent's app is dialed at client:mobile_<id>", async () => {
    H.devices = [{ tenantId: "T", userId: "u1", deviceId: "a" }, { tenantId: "T", userId: "u2", deviceId: "b" }];
    const { p, dials } = stubProvider();
    const { a } = build(p);
    const r = await request(a).post("/api/voice/incoming/voice").type("form").send({ CallSid: "CAcust", To: "+97231234567", From: "+972500000001" });
    expect(r.status).toBe(200);
    expect(r.text).toContain("<Conference");
    await settle();
    expect(H.events.map((e) => e.event)).toEqual(["voice.incoming.ringing"]);
    expect(dials).toHaveLength(1);
    const to = new URL(dials[0].to.replace("client:", "client://"));
    expect(dials[0].to.split("?")[0]).toBe("client:mobile_u1");
    expect(Object.fromEntries(to.searchParams)).toEqual({ sessionId: "s-CAcust", conversationId: "voice-inbound-CAcust", customerName: "Dana Levi", lineName: "Store line" });
  });

  it("no default agent: everyone with a device rings", async () => {
    H.defaultAgentId = null;
    H.devices = [{ tenantId: "T", userId: "u1", deviceId: "a" }, { tenantId: "T", userId: "u2", deviceId: "b" }];
    const { p, dials } = stubProvider();
    const { a } = build(p);
    await request(a).post("/api/voice/incoming/voice").type("form").send({ CallSid: "CAcust2", To: "+97231234567", From: "+972500000001" });
    await settle();
    expect(dials.map((d) => d.to.split("?")[0]).sort()).toEqual(["client:mobile_u1", "client:mobile_u2"]);
  });

  it("★ FORWARD_TO_AGENT is unchanged: a <Dial><Number>, no app leg", async () => {
    H.inboundMode = "FORWARD_TO_AGENT";
    H.devices = [{ tenantId: "T", userId: "u1", deviceId: "a" }];
    const { p, dials } = stubProvider();
    const { a } = build(p);
    const r = await request(a).post("/api/voice/incoming/voice").type("form").send({ CallSid: "CAfwd", To: "+97231234567", From: "+972500000001" });
    expect(r.text).toContain("<Number>+972500000009</Number>");
    await settle();
    expect(dials).toEqual([]);
  });

  it("★ app answer: claims for that user, joins the conference, cancels the other app legs", async () => {
    H.sessions.set("s9", { id: "s9", tenantId: "T", channelId: "ch1", callSid: "CAcust9" });
    const { p, ended } = stubProvider();
    const { a, redis } = build(p);
    await redis.hset("voice:applegs:s9", "CAleg1", "u1");
    await redis.hset("voice:applegs:s9", "CAleg2", "u2");
    const r = await request(a).post("/api/voice/incoming/app-answer?sessionId=s9&userId=u1").type("form").send({ CallSid: "CAleg1", To: "client:mobile_u1" });
    expect(r.status).toBe(200);
    expect(r.text).toContain("<Conference");
    expect(r.text).toContain("inbound-CAcust9");
    expect(H.claims).toEqual([{ sessionId: "s9", userId: "u1" }]);
    expect(ended).toEqual(["CAleg2"]);
  });

  it("★ app answer after someone else claimed: the leg is hung up, nothing joins", async () => {
    H.sessions.set("s9", { id: "s9", tenantId: "T", channelId: "ch1", callSid: "CAcust9" });
    H.claimResult = { ok: false, reason: "already_claimed", byAgentId: "u2" };
    const { p } = stubProvider();
    const { a } = build(p);
    const r = await request(a).post("/api/voice/incoming/app-answer?sessionId=s9&userId=u1").type("form").send({ CallSid: "CAleg1", To: "client:mobile_u1" });
    expect(r.text).toContain("<Hangup");
    expect(r.text).not.toContain("<Conference");
  });

  it("★ the customer hangs up while ringing: MISSED, and the app legs are cancelled", async () => {
    H.sessions.set("s3", { id: "s3", callSid: "CAcust3", tenantId: "T", state: "RINGING", status: "ringing", answeredAt: null });
    const { p, ended } = stubProvider();
    const { a, redis } = build(p);
    await redis.hset("voice:applegs:s3", "CAleg7", "u1");
    const r = await request(a).post("/api/voice/incoming/status").type("form").send({ CallSid: "CAcust3", CallStatus: "canceled", To: "+97231234567" });
    expect(r.status).toBe(200);
    await settle();
    expect(H.transitions).toEqual([{ id: "s3", to: "MISSED" }]);
    expect(ended).toEqual(["CAleg7"]);
  });
});
