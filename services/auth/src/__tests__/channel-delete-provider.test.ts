/** A deleted channel leaves its provider subscription (Meta deletion review item 2, 2026-12-09). */
import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("ioredis", () => ({ default: class { on = vi.fn(); quit = vi.fn(); async del() { return 0; } async get() { return null; } async set() { return "OK"; } } }));
const AX = vi.hoisted(() => ({ deleted: [] as string[] }));
vi.mock("axios", () => {
  const m = { get: async () => ({ data: {} }), post: async () => ({ data: {} }), delete: async (url: string) => { AX.deleted.push(url); return { data: {} }; } };
  return { default: m, ...m };
});
import { sharesProviderSubscription, unsubscribeChannelAtProvider } from "../routes/channels";

const rows: any[] = [];
const db = { channelAccount: { findMany: async ({ where }: any) => rows.filter((r) => r.tenantId === where.tenantId && r.id !== where.id.not && r.isActive && (typeof where.channel === "string" ? r.channel === where.channel : where.channel.in.includes(r.channel))) } };
const acc = (o: any) => ({ id: `a${rows.length}`, tenantId: "t1", isActive: true, platformMeta: null, ...o });
beforeEach(() => { rows.length = 0; AX.deleted = []; });

describe("sharesProviderSubscription", () => {
  it("a WhatsApp number alone on its WABA is not shared; a second number on it is", async () => {
    const a = acc({ channel: "WHATSAPP", externalId: "pn1", credentials: { wabaId: "W1", accessToken: "x" } });
    rows.push(a, acc({ channel: "WHATSAPP", externalId: "pn2", credentials: { wabaId: "W2" } }));
    expect(await sharesProviderSubscription("t1", a, db)).toBe(false);
    rows.push(acc({ channel: "WHATSAPP", externalId: "pn3", credentials: { wabaId: "W1" } }));
    expect(await sharesProviderSubscription("t1", a, db)).toBe(true);
  });
  it("a page: shared with an Instagram account through it, never with another workspace's", async () => {
    const page = acc({ channel: "MESSENGER", externalId: "P1", credentials: { accessToken: "x" } });
    rows.push(page, acc({ tenantId: "t2", channel: "INSTAGRAM", externalId: "ig0", credentials: { pageId: "P1" } }));
    expect(await sharesProviderSubscription("t1", page, db)).toBe(false);
    rows.push(acc({ channel: "INSTAGRAM", externalId: "ig1", credentials: {}, platformMeta: { pageId: "P1" } }));
    expect(await sharesProviderSubscription("t1", page, db)).toBe(true);
  });
});

describe("unsubscribeChannelAtProvider", () => {
  it("a page's subscription is deleted; a failure never throws", async () => {
    await unsubscribeChannelAtProvider({ channel: "MESSENGER", externalId: "P1", credentials: { accessToken: "x" } });
    expect(AX.deleted.some((u) => u.endsWith("/P1/subscribed_apps"))).toBe(true);
    await expect(unsubscribeChannelAtProvider({ channel: "MESSENGER", externalId: "P1", credentials: "not-decryptable" })).resolves.toBeUndefined();
  });
});
