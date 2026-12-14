/**
 * The brand's Instagram stories, posts and reels, indexed (B1.5, 2026-12-14). Meta, the download and the database
 * are doubles: what is stored, what is skipped, and how Meta's rate limit backs an account off.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@chatcenter/shared", async () => {
  const actual = await vi.importActual<any>("@chatcenter/shared");
  return { ...actual, prisma: {}, createWorker: vi.fn(), decryptCredentials: (s: string) => JSON.parse(s) };
});

import { upsertItem, indexAccount, runContentTick, dropOldStoryFiles, kindOf, RateLimited, isRateLimit, STORY_LIFE_MS, BACKOFF_FIRST_S } from "../services/instagram-content.service";

function fakeDb(accounts: any[] = []) {
  const rows: any[] = [];
  let seq = 0;
  return {
    rows,
    channelAccount: { findMany: vi.fn(async () => accounts) },
    instagramContent: {
      findFirst: vi.fn(async (a: any) => rows.find((r) => r.tenantId === a.where.tenantId && r.mediaId === a.where.mediaId) ?? null),
      findMany: vi.fn(async (a: any) => rows.filter((r) => r.tenantId === a.where.tenantId && r.kind === "story" && r.expiresAt < a.where.expiresAt.lt && (r.mediaUrl || r.thumbnailUrl))),
      create: vi.fn(async (a: any) => { rows.push({ id: `c${++seq}`, ...a.data }); }),
      update: vi.fn(async (a: any) => { Object.assign(rows.find((r) => r.id === a.where.id), a.data); }),
    },
  };
}
function fakeRedis() {
  const m = new Map<string, { v: string; ex?: number }>();
  return {
    m,
    get: async (k: string) => m.get(k)?.v ?? null,
    set: async (k: string, v: string, _ex?: string, s?: number) => { m.set(k, { v, ex: s }); return "OK"; },
    del: async (k: string) => { m.delete(k); return 1; },
  };
}
const acct = { id: "A1", tenantId: "T1", externalId: "1789", credentials: JSON.stringify({ accessToken: "tok", igLogin: true }) };
const saved = (url: string) => ({ ok: true as const, localUrl: `/api/uploads/${url.includes("thumb") ? "11111111-1111-1111-1111-111111111111.jpg" : "22222222-2222-2222-2222-222222222222.jpg"}` });
const NOW = Date.parse("2026-12-14T10:00:00Z");

beforeEach(() => { vi.spyOn(console, "log").mockImplementation(() => {}); });

describe("upsertItem", () => {
  it("★ a live story: saved into uploads, Meta's link never stored, expires 24 h after it was published", async () => {
    const db = fakeDb();
    const save = vi.fn(async (u: string) => saved(u));
    const r = await upsertItem(acct, "stories", { id: "s1", media_type: "IMAGE", media_url: "https://scontent.cdninstagram.com/s1.jpg", permalink: "https://www.instagram.com/stories/brand/s1/", timestamp: "2026-12-14T08:00:00+0000" }, { db, save, now: () => NOW });
    expect(r).toBe("new");
    expect(db.rows[0]).toMatchObject({ tenantId: "T1", channelAccountId: "A1", mediaId: "s1", kind: "story", mediaType: "image", mediaUrl: "/api/uploads/22222222-2222-2222-2222-222222222222.jpg", downloadError: null });
    expect(db.rows[0].expiresAt.getTime()).toBe(Date.parse("2026-12-14T08:00:00Z") + STORY_LIFE_MS);
    expect(JSON.stringify(db.rows)).not.toContain("cdninstagram");
  });

  it("a reel: the video and its cover are both saved; seen again, nothing is downloaded twice", async () => {
    const db = fakeDb();
    const save = vi.fn(async (u: string) => saved(u));
    const item = { id: "r1", media_type: "VIDEO", media_url: "https://scontent.cdninstagram.com/r1.mp4", thumbnail_url: "https://scontent.cdninstagram.com/thumb.jpg", permalink: "https://www.instagram.com/reel/abc/", caption: "new drop" };
    expect(await upsertItem(acct, "media", item, { db, save })).toBe("new");
    expect(db.rows[0]).toMatchObject({ kind: "reel", mediaType: "video", thumbnailUrl: "/api/uploads/11111111-1111-1111-1111-111111111111.jpg", caption: "new drop" });
    expect(await upsertItem(acct, "media", { ...item, caption: "new drop, sizes S-L" }, { db, save })).toBe("updated");
    expect(save).toHaveBeenCalledTimes(2);
    expect(db.rows[0].caption).toBe("new drop, sizes S-L");
  });

  it("a failed download records why, and is tried again next time", async () => {
    const db = fakeDb();
    await upsertItem(acct, "media", { id: "p1", media_type: "IMAGE", media_url: "https://x.cdninstagram.com/p1.jpg" }, { db, save: async () => ({ ok: false, reason: "too_large" }) });
    expect(db.rows[0]).toMatchObject({ mediaUrl: null, downloadError: "too_large" });
    await upsertItem(acct, "media", { id: "p1", media_type: "IMAGE", media_url: "https://x.cdninstagram.com/p1.jpg" }, { db, save: async (u) => saved(u) });
    expect(db.rows[0]).toMatchObject({ mediaUrl: "/api/uploads/22222222-2222-2222-2222-222222222222.jpg", downloadError: null });
  });

  it("a post vs a reel, by the permalink; a non-https permalink is not kept", async () => {
    expect(kindOf("media", { permalink: "https://www.instagram.com/p/xyz/" })).toBe("post");
    expect(kindOf("media", { permalink: "https://www.instagram.com/reel/xyz/" })).toBe("reel");
    const db = fakeDb();
    await upsertItem(acct, "media", { id: "p2", media_type: "CAROUSEL_ALBUM", permalink: "javascript:x" }, { db, save: async (u) => saved(u) });
    expect(db.rows[0]).toMatchObject({ mediaType: "carousel", permalink: null, downloadError: "no_media_url" });
  });
});

describe("indexAccount and the tick", () => {
  it("★ stories every tick, posts only when due", async () => {
    const db = fakeDb();
    const list = vi.fn(async (_b: string, _u: string, edge: string) => edge === "stories" ? [{ id: "s1", media_type: "IMAGE", media_url: "https://x.cdninstagram.com/s1.jpg" }] : [{ id: "p1", media_type: "IMAGE", media_url: "https://x.cdninstagram.com/p1.jpg" }]);
    const r = await indexAccount(acct, { withPosts: false }, { db, list, save: async (u) => saved(u) });
    expect(r).toMatchObject({ stories: 1, posts: 0, postsRead: false });
    expect(list.mock.calls.map((c) => c[2])).toEqual(["stories"]);
    expect(list.mock.calls[0][0]).toBe("https://graph.instagram.com");
  });

  it("★ Meta's rate limit backs the account off for an hour, then doubles; an ERROR account is never read", async () => {
    const db = fakeDb([acct]);
    const redis = fakeRedis();
    const list = vi.fn(async () => { throw new RateLimited("4"); });
    await runContentTick({ db, redis, list, save: async (u) => saved(u) });
    expect(redis.m.get("igc:backoff:A1")).toMatchObject({ ex: BACKOFF_FIRST_S });
    await runContentTick({ db, redis, list });
    expect(list).toHaveBeenCalledTimes(1); // backed off: not called again
    redis.m.delete("igc:backoff:A1");
    await runContentTick({ db, redis, list });
    expect(redis.m.get("igc:backoff:A1")).toMatchObject({ ex: BACKOFF_FIRST_S * 2 });
    expect((db.channelAccount.findMany.mock.calls[0] as any)[0].where).toMatchObject({ channel: "INSTAGRAM", isActive: true, connectionStatus: "CONNECTED" });
  });

  it("one log line per tenant per tick, whatever the number of media", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const db = fakeDb([acct]);
    const items = (edge: string) => Array.from({ length: 5 }, (_, i) => ({ id: `${edge}${i}`, media_type: "IMAGE", media_url: `https://x.cdninstagram.com/${edge}${i}.jpg` }));
    await runContentTick({ db, redis: fakeRedis(), list: async (_b, _u, edge) => items(edge), save: async (u) => saved(u) });
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[instagram-content]"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/tenant=T1 accounts=1 stories=5 posts=5 new_files=10 failed=0/);
  });

  it("isRateLimit knows Meta's codes and 429", () => {
    expect(isRateLimit({ response: { data: { error: { code: 17 } } } })).toBe(true);
    expect(isRateLimit({ response: { status: 429 } })).toBe(true);
    expect(isRateLimit({ response: { data: { error: { code: 190 } } } })).toBe(false);
  });
});

describe("dropOldStoryFiles", () => {
  it("a story that ended over 7 days ago loses its files, keeps its row", async () => {
    const db = fakeDb();
    db.rows.push({ id: "c1", tenantId: "T1", kind: "story", mediaUrl: "/api/uploads/22222222-2222-2222-2222-222222222222.jpg", thumbnailUrl: "/api/uploads/22222222-2222-2222-2222-222222222222.jpg", expiresAt: new Date(NOW - 8 * 86400_000) });
    db.rows.push({ id: "c2", tenantId: "T1", kind: "story", mediaUrl: "/api/uploads/33333333-3333-3333-3333-333333333333.jpg", expiresAt: new Date(NOW - 86400_000) });
    const unlink = vi.fn();
    expect(await dropOldStoryFiles("T1", { db, unlink, now: () => NOW })).toBe(1);
    expect(unlink).toHaveBeenCalledTimes(1);
    expect(db.rows.map((r) => [r.id, r.mediaUrl])).toEqual([["c1", null], ["c2", "/api/uploads/33333333-3333-3333-3333-333333333333.jpg"]]);
  });
});
