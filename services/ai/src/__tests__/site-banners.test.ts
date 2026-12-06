/**
 * The store's own banners as a knowledge source (2026-11-29, Omer: promotions as the store states them). Only the
 * announcement / promo / top bars' own text; one document per site, stamped with the day read; rewritten when the
 * banners change, and saying none is shown when they are gone; read at most every 6 hours a workspace.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({ profile: { websiteDomain: "chanivainberger.co.il" } as any, kb: { id: "kb1" } as any, upserts: [] as any[] }));
vi.mock("@chatcenter/shared", async (orig) => ({
  ...((await orig()) as any),
  prisma: {
    businessProfile: { findUnique: vi.fn(async () => H.profile), findMany: vi.fn(async () => (H.profile ? [{ tenantId: "t1" }] : [])) },
    knowledgeBase: { findFirst: vi.fn(async () => H.kb) },
  },
}));
vi.mock("../services/embedding.service", () => ({ upsertSyncedDocument: vi.fn(async (p: any) => { H.upserts.push(p); return "created"; }) }));

import { bannersIn, bannerDocument, refreshSiteBanners, BANNER_EVERY_MS } from "../services/site-banners.service";

const PAGE = `<html><head><script>var promo = "not a banner";</script></head><body>
<div class="announcement-bar"><span>משלוח חינם בקנייה מעל 300 ₪</span> <a href="/sale">עד 31.12</a></div>
<section class="hero banner"><h1>Spring collection</h1></section>
<div id="top-bar">20% הנחה על כל הסומקים</div>
<marquee>Black Friday sale now on</marquee>
<div class="announcement-bar"><span>משלוח חינם בקנייה מעל 300 ₪</span> <a href="/sale">עד 31.12</a></div>
</body></html>`;

beforeEach(() => { H.profile = { websiteDomain: "chanivainberger.co.il" }; H.kb = { id: "kb1" }; H.upserts = []; });

describe("★ the store's banners, as the page writes them", () => {
  it("announcement, top and promo bars and a marquee, once each; never a hero 'banner', a script or a comment", () => {
    expect(bannersIn(PAGE)).toEqual(["Black Friday sale now on", "משלוח חינם בקנייה מעל 300 ₪ עד 31.12", "20% הנחה על כל הסומקים"]);
    expect(bannersIn('<div class="site-banner hero"><img src="x"></div><!-- <div class="promo-bar">old</div> -->')).toEqual([]);
  });
  it("the document says the site, the day read, and the banners as written; with none, that none is shown", () => {
    const d = bannerDocument("x.co.il", ["20% הנחה"], new Date("2026-11-29T10:00:00Z"));
    expect(d.content).toBe("Banners and announcement bars shown on x.co.il, as the site wrote them, read on 2026-11-29:\n- 20% הנחה");
    expect(bannerDocument("x.co.il", [], new Date("2026-11-29T10:00:00Z")).content).toMatch(/^No banner or announcement bar was shown on x\.co\.il when it was read on 2026-11-29/);
  });
});

describe("★ kept as one knowledge document per site", () => {
  const page = (html: string) => vi.fn(async () => ({ ok: true, status: 200, text: html }));
  it("★ read and kept, with a key that changes only when the banners do", async () => {
    const now = Date.parse("2026-11-29T10:00:00Z");
    expect(await refreshSiteBanners("t1", now, page(PAGE) as any)).toBe("created");
    expect(H.upserts[0]).toMatchObject({ knowledgeBaseId: "kb1", tenantId: "t1", sourceType: "site_banner", sourceUrl: "site-banners:chanivainberger.co.il", title: "Banners on chanivainberger.co.il" });
    expect(H.upserts[0].content).toContain("- 20% הנחה על כל הסומקים");
    const key = H.upserts[0].changeKey;
    await refreshSiteBanners("t1", now + BANNER_EVERY_MS, page(PAGE) as any);
    expect(H.upserts[1].changeKey).toBe(key);
    await refreshSiteBanners("t1", now + 2 * BANNER_EVERY_MS, page("<div class='announcement-bar'>New offer</div>") as any);
    expect(H.upserts[2].changeKey).not.toBe(key);
  });
  it("★ the banners gone: the document says none is shown (an ended sale never stays)", async () => {
    await refreshSiteBanners("t2", Date.parse("2026-11-29T10:00:00Z"), page("<html><body>nothing</body></html>") as any);
    expect(H.upserts[0].content).toMatch(/^No banner or announcement bar was shown/);
  });
  it("at most every 6 hours a workspace; no site, no knowledge base, or an unreadable page: nothing written", async () => {
    const f = page(PAGE);
    const now = Date.parse("2026-11-29T10:00:00Z");
    await refreshSiteBanners("t3", now, f as any);
    expect(await refreshSiteBanners("t3", now + 60_000, f as any)).toBe("skipped");
    expect(f).toHaveBeenCalledTimes(1);
    H.profile = { websiteDomain: null };
    expect(await refreshSiteBanners("t4", now, f as any)).toBe("skipped");
    H.profile = { websiteDomain: "x.co.il" }; H.kb = null;
    expect(await refreshSiteBanners("t5", now, f as any)).toBe("skipped");
    H.kb = { id: "kb1" };
    expect(await refreshSiteBanners("t6", now, vi.fn(async () => ({ ok: false, status: 503 })) as any)).toBe("skipped");
    expect(await refreshSiteBanners("t7", now, vi.fn(async () => { throw new Error("timeout"); }) as any)).toBe("skipped");
    expect(H.upserts).toHaveLength(1);
  });
});
