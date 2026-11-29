/**
 * The store's own banners and announcement bars, as a knowledge source (2026-11-29, Omer: the employee answers about
 * current promotions, only as the store states them). The site's home page is read, the text of its announcement /
 * promo / top bars is taken, and ONE knowledge document per site holds it, stamped with the day it was read:
 * "Banners shown on <domain>, read <YYYY-MM-DD>". It changes only when the banners change, and when none is shown any
 * more it says so (a sale that ended never stays in the knowledge as if it were on). Read at most every 6 hours per
 * workspace, from the knowledge-sync tick. Never a date the page does not show: the text is the page's own.
 */
import crypto from "node:crypto";
import { prisma, safeFetch } from "@chatcenter/shared";
import { upsertSyncedDocument } from "./embedding.service";

export const BANNER_SOURCE_TYPE = "site_banner";
export const BANNER_EVERY_MS = 6 * 60 * 60_000;
const PAGE_TIMEOUT_MS = 8000;
const MAX_BANNERS = 5;
const MAX_BANNER_CHARS = 200;

/** class / id words of an announcement, promo or top bar (never "banner" alone: a hero image is a "banner" too). */
const BAR_WORDS = /(?:^|[\s_-])(?:announcement(?:-bar)?|announce|promo(?:tion)?(?:-bar)?|top-?bar|topbar|marquee|notice-bar|site-notice|store-notice|sale-bar|header-promo|free-shipping-bar|ticker)(?:$|[\s_-])/i;

const decode = (s: string) => s
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&#039;/g, "'")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)));
const textOf = (html: string) => decode(html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

/** The banner texts of a page: each announcement / promo / top bar's text, once, at most five, each cut short. */
export function bannersIn(html: string): string[] {
  const page = String(html ?? "").replace(/<!--[\s\S]*?-->/g, " ");
  const out: string[] = [];
  const add = (raw: string) => {
    const t = textOf(raw).slice(0, MAX_BANNER_CHARS).trim();
    if (t.length >= 4 && /\p{L}/u.test(t) && !out.includes(t)) out.push(t);
  };
  for (const m of page.matchAll(/<marquee\b[^>]*>([\s\S]*?)<\/marquee>/gi)) add(m[1]);
  for (const m of page.matchAll(/<([a-z][a-z0-9]*)\b([^>]*?)>/gi)) {
    if (out.length >= MAX_BANNERS) break;
    const attrs = m[2] ?? "";
    const named = [...attrs.matchAll(/\b(?:class|id)\s*=\s*["']([^"']*)["']/gi)].map((a) => a[1]).join(" ");
    if (!named || !BAR_WORDS.test(named)) continue;
    const at = (m.index ?? 0) + m[0].length;
    const close = page.indexOf(`</${m[1]}`, at);
    add(page.slice(at, close > at ? Math.min(close, at + 1200) : at + 600));
  }
  return out.slice(0, MAX_BANNERS);
}

/** The document's text: the banners as the page shows them, with the site and the day read; or that none is shown. */
export function bannerDocument(domain: string, banners: string[], readOn: Date): { title: string; content: string } {
  const day = readOn.toISOString().slice(0, 10);
  const title = `Banners on ${domain}`;
  if (!banners.length) return { title, content: `No banner or announcement bar was shown on ${domain} when it was read on ${day}. Say nothing of a site banner offer.` };
  return { title, content: `Banners and announcement bars shown on ${domain}, as the site wrote them, read on ${day}:\n${banners.map((b) => `- ${b}`).join("\n")}` };
}

const lastRead = new Map<string, number>();

/** One workspace's banners, read and kept. "skipped" when read within 6 hours, or there is no site or knowledge base. */
export async function refreshSiteBanners(tenantId: string, now = Date.now(), fetcher: typeof safeFetch = safeFetch): Promise<"created" | "updated" | "skipped"> {
  if (now - (lastRead.get(tenantId) ?? 0) < BANNER_EVERY_MS) return "skipped";
  lastRead.set(tenantId, now);
  const profile = await prisma.businessProfile.findUnique({ where: { tenantId }, select: { websiteDomain: true } }).catch(() => null);
  const domain = String(profile?.websiteDomain ?? "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
  if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return "skipped";
  const kb = await prisma.knowledgeBase.findFirst({ where: { tenantId, isActive: true }, orderBy: { createdAt: "asc" }, select: { id: true } }).catch(() => null);
  if (!kb) return "skipped";
  let html = "";
  try {
    const r: any = await fetcher(`https://${domain}/`, { timeoutMs: PAGE_TIMEOUT_MS, maxBytes: 2_000_000, headers: { Accept: "text/html" } } as any);
    if (!r?.ok) return "skipped";
    html = String(r.text ?? "");
  } catch {
    // Unreadable now: what was read before stays, and the next read tries again.
    return "skipped";
  }
  const banners = bannersIn(html);
  const doc = bannerDocument(domain, banners, new Date(now));
  // Changed only when the banners change (the day read is not part of the key: an unchanged bar is not re-embedded).
  const changeKey = crypto.createHash("sha256").update(banners.join("\n") || "none").digest("hex").slice(0, 32);
  return upsertSyncedDocument({
    knowledgeBaseId: kb.id, tenantId, title: doc.title, content: doc.content,
    sourceType: BANNER_SOURCE_TYPE, sourceUrl: `site-banners:${domain}`, changeKey,
    metadata: { origin: "site_banners", domain, readOn: new Date(now).toISOString().slice(0, 10), banners: banners.length },
  });
}

/** Every workspace with a website and a knowledge base, one after the other; a failure never stops the next. */
export async function refreshAllSiteBanners(now = Date.now()): Promise<number> {
  const rows = await prisma.businessProfile.findMany({ where: { websiteDomain: { not: null } }, select: { tenantId: true } }).catch(() => [] as Array<{ tenantId: string }>);
  let changed = 0;
  for (const r of rows) {
    try {
      const out = await refreshSiteBanners(r.tenantId, now);
      if (out !== "skipped") changed++;
    } catch (err: any) {
      console.warn(`[site-banners] tenant=${r.tenantId}: ${err?.message ?? err}`);
    }
  }
  if (changed) console.log(`[site-banners] ${changed} site(s) changed`);
  return changed;
}
