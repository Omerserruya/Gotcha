/**
 * ★ Instagram/Messenger avatars are our stored copies (2026-12-06; prod: 60 of 126 Meta links had expired).
 * A stored upload is kept with no network; a live Meta link is copied; an expired one is re-read from the profile
 * and copied; only images within 2 MB from Meta's hosts are written.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { avatarNeedsWork, isMetaCdnUrl, isStoredAvatar, metaLinkExpired, recentlyChecked, resolveStoredAvatar, storeAvatar, AVATAR_MAX_BYTES } from "../services/customer-avatar";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const hex = (ms: number) => Math.floor(ms / 1000).toString(16);
const cdn = (expiresMs: number) => `https://scontent.xx.fbcdn.net/v/t51/p.jpg?_nc_cat=1&oe=${hex(expiresMs)}&oh=abc`;
const STORED = "/api/uploads/0f8fad5b-d9cb-469f-a165-70867728950e.jpg";
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "avatar-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
const image = (bytes = 10, contentType = "image/jpeg") => async () => ({ data: Buffer.alloc(bytes, 1), contentType });

describe("what a field holds", () => {
  it("stored vs Meta link vs anything else", () => {
    expect(isStoredAvatar(STORED)).toBe(true);
    expect(isStoredAvatar("https://scontent.xx.fbcdn.net/x.jpg")).toBe(false);
    expect(isMetaCdnUrl(cdn(NOW))).toBe(true);
    expect(isMetaCdnUrl("https://evil.example/x.jpg")).toBe(false);
    expect(isMetaCdnUrl("http://scontent.xx.fbcdn.net/x.jpg")).toBe(false);
    expect([avatarNeedsWork(STORED), avatarNeedsWork(null), avatarNeedsWork(cdn(NOW + 1e9))]).toEqual([false, true, true]);
  });
  it("a Meta link's end is its oe (hex seconds); none or within a minute counts as expired", () => {
    expect(metaLinkExpired(cdn(NOW + 3600_000), NOW)).toBe(false);
    expect(metaLinkExpired(cdn(NOW + 30_000), NOW)).toBe(true);
    expect(metaLinkExpired(cdn(NOW - 1000), NOW)).toBe(true);
    expect(metaLinkExpired("https://scontent.xx.fbcdn.net/x.jpg", NOW)).toBe(true);
  });
  it("a profile with no picture is asked again after a day", () => {
    expect(recentlyChecked({ avatarCheckedAt: new Date(NOW - 3600_000).toISOString() }, NOW)).toBe(true);
    expect(recentlyChecked({ avatarCheckedAt: new Date(NOW - 25 * 3600_000).toISOString() }, NOW)).toBe(false);
    expect(recentlyChecked(null, NOW)).toBe(false);
  });
});

describe("★ storing", () => {
  it("an image from a Meta host becomes /api/uploads/<uuid>.<ext> on the volume", async () => {
    const url = await storeAvatar(cdn(NOW + 3600_000), { uploadsDir: dir, get: image(10, "image/png; charset=binary") });
    expect(url).toMatch(/^\/api\/uploads\/[0-9a-f-]{36}\.png$/);
    expect(fs.readdirSync(dir)).toEqual([url!.split("/").pop()]);
  });
  it("refused: not Meta, not an image, too large, a failed download", async () => {
    expect(await storeAvatar("https://evil.example/a.jpg", { uploadsDir: dir, get: image() })).toBeNull();
    expect(await storeAvatar(cdn(NOW), { uploadsDir: dir, get: image(10, "text/html") })).toBeNull();
    expect(await storeAvatar(cdn(NOW), { uploadsDir: dir, get: image(AVATAR_MAX_BYTES + 1) })).toBeNull();
    expect(await storeAvatar(cdn(NOW), { uploadsDir: dir, get: async () => { throw new Error("403"); } })).toBeNull();
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe("★ resolving a customer's avatar", () => {
  it("a stored copy in either field is used, with no network", async () => {
    let calls = 0;
    const get = async () => { calls++; return { data: Buffer.alloc(1), contentType: "image/jpeg" }; };
    const out = await resolveStoredAvatar([cdn(NOW - 1000), STORED], async () => { calls++; return null; }, { uploadsDir: dir, get }, NOW);
    expect(out).toBe(STORED);
    expect(calls).toBe(0);
  });
  it("a live Meta link is copied without reading the profile", async () => {
    let profileReads = 0;
    const out = await resolveStoredAvatar([cdn(NOW + 3600_000)], async () => { profileReads++; return null; }, { uploadsDir: dir, get: image() }, NOW);
    expect(out).toMatch(/^\/api\/uploads\//);
    expect(profileReads).toBe(0);
  });
  it("an expired link: the profile is read again and its picture copied", async () => {
    const fresh = cdn(NOW + 3600_000);
    const seen: string[] = [];
    const out = await resolveStoredAvatar([cdn(NOW - 1000), null], async () => fresh, { uploadsDir: dir, get: async (u) => { seen.push(u); return { data: Buffer.alloc(5), contentType: "image/jpeg" }; } }, NOW);
    expect(out).toMatch(/^\/api\/uploads\//);
    expect(seen).toEqual([fresh]);
  });
  it("no picture anywhere: null", async () => {
    expect(await resolveStoredAvatar([null, null], async () => null, { uploadsDir: dir, get: image() }, NOW)).toBeNull();
  });
});
