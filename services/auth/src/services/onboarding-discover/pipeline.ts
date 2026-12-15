/**
 * One learn-the-site run, stage by stage, narrating each real step.
 *
 * detect_platform → harvest_platform → sitemap → read_pages → extract →
 * write_knowledge → suggest_integrations → done
 *
 * Each line on the setup screen is an event this writes as the step happens -
 * there is no timer and no invented percentage. The run belongs to one jobId;
 * when a newer run supersedes it, its next write throws JobSuperseded and it
 * stops. A retry runs the whole pipeline again: fetching is cheap, and the
 * later stages skip the writes recorded in doneStages.
 */
import {
  type BlockedPage,
  type FetchedPage,
  type UnreadablePage,
  extractSignals,
  fetchPageForCrawl,
  isBlocked,
  isUnreadable,
  stableTextOf,
  TOOL_DEFS,
  CANDIDATE_PATHS,
  extractInternalLinks,
  type DiscoverySignals,
} from "../site-crawl.service";
import { type Fetcher, type PlatformHarvest, defaultFetcher, detectPlatform, harvestPlatform, platformFromAssets, wordpressContent } from "./harvest";
import { type PageKind, discoverSitemapUrls, kindOf, planPages } from "./sitemap";
import { siteLanguage } from "./learn";
import {
  type DiscoverJob,
  type EventKind,
  type JobCounts,
  type JobFound,
  type JobGap,
  type Stage,
  JobSuperseded,
  mutateJob,
  pushEvent,
} from "./job-store";

export interface ReadPage { url: string; kind: PageKind; title: string | null; text: string; html: string }

export interface LearnContext {
  tenantId: string;
  jobId: string;
  origin: string;
  locale: string;
  pages: ReadPage[];
  harvest: PlatformHarvest;
  signals: DiscoverySignals;
  /** Tools the site's pages actually load (toolEvidence), not ones its copy names. */
  tools: string[];
  /** The page each of those tools was seen on. */
  toolsSeen: Array<{ slug: string; evidenceUrl: string | null }>;
  emit: Emitter;
  /** Stages whose durable output already exists from an earlier attempt. */
  doneStages: Stage[];
  /** "rescan" on an existing workspace (no widget prefill; superseded older page documents retired). */
  mode?: "scan" | "rescan";
  /** Write nothing; record the plan on the job instead. */
  dryRun?: boolean;
}
/** The stages after reading (extraction, knowledge, suggestions), supplied by the caller. */
export type LearnStages = (ctx: LearnContext) => Promise<void>;

export type Emitter = (
  stage: Stage,
  kind: EventKind,
  key: string,
  params?: Record<string, string | number | boolean | null>,
  patch?: { found?: Partial<JobFound>; counts?: Partial<JobCounts>; stageDone?: Stage },
) => Promise<void>;

/** The scan's page reader: may answer that a page refused it. */
export type ScanPageFetcher = (url: string, timeoutMs?: number) => Promise<FetchedPage | UnreadablePage | BlockedPage | null>;

export interface PipelineDeps {
  fetch?: Fetcher;
  fetchPage?: ScanPageFetcher;
  learn?: LearnStages;
  /** Reading concurrency: polite on purpose. */
  concurrency?: number;
  heartbeatMs?: number;
}

const READ_CONCURRENCY = 3;
const HEARTBEAT_MS = 15_000;

/**
 * Tools the site actually LOADS: matched against script and link sources only.
 * The legacy signal matched page text too, so a site whose copy names Judge.me
 * "detected" Judge.me (found on a real site, 2026-10-23).
 */
export function toolsFromAssets(htmls: string[]): string[] {
  return toolEvidence(htmls.map((html) => ({ url: "", html }))).map((t) => t.slug);
}

/** Each tool a page loads, with the first page that loads it (the "we saw it on" link). */
export function toolEvidence(pages: Array<{ url: string; html: string }>): Array<{ slug: string; evidenceUrl: string | null }> {
  const found = new Map<string, string | null>();
  for (const page of pages) {
    const srcs: string[] = [];
    const re = /<(?:script|link|iframe|img)\b[^>]*?\b(?:src|href)=["']([^"']+)["']/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(page.html))) srcs.push(m[1]!);
    const hay = srcs.join("\n");
    for (const t of TOOL_DEFS) if (!found.has(t.slug) && t.re.test(hay)) found.set(t.slug, page.url || null);
  }
  return [...found.entries()].map(([slug, evidenceUrl]) => ({ slug, evidenceUrl }));
}

/** A short, readable path for the feed ("/policies/refund-policy"). */
function pathOf(url: string): string {
  try { return decodeURIComponent(new URL(url).pathname) || "/"; } catch { return url; }
}

export async function runDiscoverJob(tenantId: string, jobId: string, deps: PipelineDeps = {}): Promise<void> {
  const fetch = deps.fetch ?? defaultFetcher;
  // Reads as itself: the scan identifies us rather than posing as a browser.
  const fetchPage: ScanPageFetcher = deps.fetchPage ?? ((url, timeoutMs) => fetchPageForCrawl(url, timeoutMs, { identify: true }));
  let stage: Stage = "detect_platform";

  const emit: Emitter = async (s, kind, key, params, patch) => {
    // The learn stages move the run's stage through here, so a failure inside
    // them is recorded against the stage that actually failed.
    stage = s;
    await mutateJob(tenantId, jobId, (job) => {
      job.stage = s;
      pushEvent(job, s, kind, key, params);
      if (patch?.found) {
        const f = patch.found;
        // Cumulative: lists merge, counts take the larger value, flags only turn on.
        for (const [k, v] of Object.entries(f) as Array<[keyof JobFound, any]>) {
          const cur = job.found[k] as any;
          if (Array.isArray(cur)) (job.found as any)[k] = Array.from(new Set([...cur, ...(v as any[])]));
          else if (typeof cur === "number") (job.found as any)[k] = Math.max(cur, Number(v) || 0);
          else if (typeof cur === "boolean") (job.found as any)[k] = cur || !!v;
          else (job.found as any)[k] = v ?? cur;
        }
      }
      if (patch?.counts) Object.assign(job.counts, patch.counts);
      if (patch?.stageDone && !job.doneStages.includes(patch.stageDone)) job.doneStages.push(patch.stageDone);
    });
  };

  const start = await mutateJob(tenantId, jobId, (job) => {
    job.status = "RUNNING";
    // A retry runs from the top; the feed keeps its history.
    job.stage = "detect_platform";
    pushEvent(job, job.stage, "progress", "job.started", { domain: job.domain });
  });
  const origin = start.domain;
  const doneStages = [...start.doneStages];

  // A long extraction call must not look like a dead job.
  const beat = setInterval(() => {
    mutateJob(tenantId, jobId, () => {}).catch(() => {});
  }, deps.heartbeatMs ?? HEARTBEAT_MS);
  if (typeof (beat as any).unref === "function") (beat as any).unref();

  try {
    // ── detect_platform ──
    stage = "detect_platform";
    await emit(stage, "progress", "site.opening", { domain: origin });
    let home = await fetchPage(origin);
    if (isUnreadable(home)) home = await fetchPage(origin, 15_000);
    // Refused is not unreachable: the site is there and will not be read
    // automatically. Carry on with what the platform's own data gives, and
    // tell the owner they can upload or paste the rest.
    const homeBlocked = isBlocked(home) ? home : null;
    if (homeBlocked) {
      await emit(stage, "warn", "site.blocked", { scope: "home", reason: homeBlocked.reason }, { found: { blocked: true } });
    } else if (!home || isUnreadable(home)) {
      await fail(tenantId, jobId, stage, "site_unreachable");
      return;
    }
    const homePage = homeBlocked ? null : (home as FetchedPage);
    const platform = await detectPlatform(origin, homePage ? platformFromAssets(homePage.html) : null, fetch);
    await emit(stage, "found", platform ? "platform.detected" : "platform.none", platform ? { platform } : undefined, {
      found: { platform: platform ?? null },
    });

    // ── harvest_platform ──
    stage = "harvest_platform";
    let harvest: PlatformHarvest = { platform: null, products: null, policyUrls: [] };
    if (platform) {
      await emit(stage, "progress", "products.reading", { platform });
      // The site's language: a WPML store's Store API answers its default one otherwise.
      harvest = await harvestPlatform(origin, platform, fetch, homePage ? siteLanguage(homePage.html, "") : "");
      if (harvest.products) {
        await emit(stage, "found", "products.found", { count: harvest.products.count, more: harvest.products.more }, {
          found: { productCount: harvest.products.count },
          counts: { products: harvest.products.count },
        });
      } else if (harvest.feedUnavailable) {
        await emit(stage, "warn", "products.feed_unavailable", { platform, reason: harvest.feedUnavailable });
      }
    }

    // ── WordPress: the pages as data (2026-12-15) ──
    // A bot challenge can refuse every HTML page and the sitemap while the REST API answers with every page's
    // content. When it answers, its pages are what is read; the HTML crawl reads the site only when it does not.
    const wp = platform === "shopify" ? null : await wordpressContent(origin, fetch, homePage ? siteLanguage(homePage.html, "") : "");
    if (wp && wp.length) {
      stage = "read_pages";
      await emit(stage, "progress", "pages.planned", { count: wp.length, fromSitemap: false, source: "wordpress_api" }, { counts: { pagesPlanned: wp.length } });
      const pages: ReadPage[] = homePage ? [{ url: origin, kind: "page", title: homePage.title ?? null, text: homePage.text, html: homePage.html }] : [];
      const wpPages = wp.map((p) => ({ url: p.url, kind: (p.rank !== null ? WP_RANK_KIND[p.rank] : null) ?? kindOf(p.url), title: p.title, text: p.text, html: p.html }));
      // No home page read: the business's own about page stands first (the profile and brand read the first page).
      if (!homePage) {
        const about = wpPages.findIndex((p) => p.kind === "about");
        if (about > 0) wpPages.unshift(...wpPages.splice(about, 1));
      }
      pages.push(...wpPages);
      const signals = extractSignals(pages.map((p) => ({ url: p.url, html: p.html })));
      const toolsSeen = homePage ? toolEvidence([{ url: origin, html: homePage.html }]) : [];
      const tools = toolsSeen.map((t) => t.slug);
      await emit(stage, "progress", "pages.read", { count: pages.length, source: "wordpress_api" }, {
        counts: { pagesRead: pages.length, pagesBlocked: homeBlocked ? 1 : 0 },
        found: { tools, contact: signals.emails.length + signals.phones.length + signals.whatsapp.length > 0 },
      });
      for (const slug of tools) await emit(stage, "found", "tool.detected", { slug });
      if (deps.learn) {
        await deps.learn({ tenantId, jobId, origin, locale: start.locale, pages, harvest, signals, tools, toolsSeen, emit, doneStages, mode: start.mode ?? "scan", dryRun: start.dryRun === true });
      }
      await finish(tenantId, jobId);
      return;
    }

    // ── sitemap ──
    stage = "sitemap";
    await emit(stage, "progress", "sitemap.reading");
    const sm = await discoverSitemapUrls(origin, fetch);
    // No sitemap anywhere: the home page's own links and the conventional
    // policy paths, scored the same way.
    const fromSitemap = sm.urls.length > 0;
    const candidates = fromSitemap
      ? sm.urls
      : [
          ...(homePage ? extractInternalLinks(homePage.html, origin, 40) : []),
          // /policies/* and /pages/* are Shopify's conventions; elsewhere they are 404s.
          ...CANDIDATE_PATHS.filter((p) => platform === "shopify" || !/^\/(policies|pages)\//.test(p)).map((p) => new URL(p, origin).toString()),
        ];
    const plan = planPages({
      origin,
      // A Hebrew site's /he/ copy is the one its customers read: keep it, fold the other.
      preferLang: homePage ? siteLanguage(homePage.html, "") : "",
      sitemapUrls: candidates,
      platformPolicyUrls: harvest.policyUrls,
      haveProductFeed: !!harvest.products,
      robots: sm.robots,
    });
    await emit(stage, "progress", "pages.planned", { count: plan.length, fromSitemap }, {
      counts: { pagesPlanned: plan.length },
    });

    // ── read_pages ──
    stage = "read_pages";
    const pages: ReadPage[] = homePage
      ? [{ url: origin, kind: "page", title: homePage.title ?? null, text: homePage.text, html: homePage.html }]
      : [];
    const texts = new Set<string>(homePage ? [stableTextOf(homePage.html)] : []);
    const todo = plan.filter((p) => p.url !== origin && p.url !== origin.replace(/\/$/, ""));
    let next = 0;
    let read = pages.length;
    let blocked = homeBlocked ? 1 : 0;
    const worker = async () => {
      while (next < todo.length) {
        const p = todo[next++]!;
        await emit(stage, "progress", "page.reading", { path: pathOf(p.url), kind: p.kind });
        const r = await fetchPage(p.url, 8000);
        if (isBlocked(r)) { blocked++; continue; }
        if (!r || isUnreadable(r)) continue;
        const page = r as FetchedPage;
        const stable = stableTextOf(page.html);
        // A password-protected store answers every path with the same page.
        if (texts.has(stable)) continue;
        texts.add(stable);
        pages.push({ url: p.url, kind: p.kind === "other" ? kindOf(p.url) : p.kind, title: page.title ?? null, text: page.text, html: page.html });
        read++;
      }
    };
    await Promise.all(Array.from({ length: Math.min(deps.concurrency ?? READ_CONCURRENCY, todo.length || 1) }, worker));

    const signals = extractSignals(pages.map((p) => ({ url: p.url, html: p.html })));
    const toolsSeen = toolEvidence(pages.map((p) => ({ url: p.url, html: p.html })));
    const tools = toolsSeen.map((t) => t.slug);
    await emit(stage, "progress", "pages.read", { count: read }, {
      counts: { pagesRead: read, pagesBlocked: blocked },
      found: {
        tools,
        contact: signals.emails.length + signals.phones.length + signals.whatsapp.length > 0,
      },
    });
    for (const slug of tools) await emit(stage, "found", "tool.detected", { slug });
    if (blocked > 0 && !homeBlocked) {
      // Some pages refused us: the rest was read. Half or more is the site
      // blocking automatic reading, which the owner can work around.
      await emit(stage, "warn", blocked * 2 >= plan.length ? "site.blocked" : "pages.blocked", { scope: "pages", blocked, of: plan.length }, {
        found: { blocked: blocked * 2 >= plan.length },
      });
    }
    if (!homeBlocked && read <= 1 && plan.length > 1 && blocked === 0) {
      await emit(stage, "warn", "site.unreadable", { reason: texts.size <= 1 ? "same_page_everywhere" : "pages_unreadable" });
    }

    // ── extract → write_knowledge → suggest_integrations ──
    if (deps.learn) {
      await deps.learn({ tenantId, jobId, origin, locale: start.locale, pages, harvest, signals, tools, toolsSeen, emit, doneStages, mode: start.mode ?? "scan", dryRun: start.dryRun === true });
    }

    stage = "done";
    await finish(tenantId, jobId);
  } catch (err: any) {
    if (err instanceof JobSuperseded) return;
    console.error(`[onboarding-discover] ${tenantId} ${jobId} failed at ${stage}:`, err?.message ?? err);
    await fail(tenantId, jobId, stage, err?.code ?? "stage_failed").catch(() => {});
  } finally {
    clearInterval(beat);
  }
}

/** The WordPress page's kind by what it is (wpPolicyRank's order). */
const WP_RANK_KIND: Record<number, PageKind> = { 0: "returns", 1: "shipping", 2: "policy", 3: "faq", 4: "contact", 5: "about", 6: "policy" };

/**
 * The end of a run (2026-12-15, blocked-site honesty). What a customer asks first and the scan did not find is
 * a gap: policies, contact. With a gap the run ends PARTIAL, not COMPLETE, and `gaps` says which and why
 * (the home page refused us, or nothing was found), so the owner is asked for exactly that. Hours are not a gap
 * (many online stores publish none): `found.hours` says whether they were found.
 */
export function gapsOf(found: JobFound): JobGap[] {
  const reason: JobGap["reason"] = found.blocked ? "site_blocked" : "not_found";
  const gaps: JobGap[] = [];
  if (!found.policies?.length) gaps.push({ field: "policies", reason });
  if (!found.contact) gaps.push({ field: "contact", reason });
  return gaps;
}

async function finish(tenantId: string, jobId: string): Promise<void> {
  await mutateJob(tenantId, jobId, (job) => {
    const gaps = gapsOf(job.found);
    job.gaps = gaps;
    job.status = gaps.length ? "PARTIAL" : "COMPLETE";
    job.stage = "done";
    job.finishedAt = new Date().toISOString();
    pushEvent(job, "done", gaps.length ? "warn" : "progress", gaps.length ? "job.partial" : "job.done", gaps.length ? { gaps: gaps.map((g) => g.field).join(",") } : undefined);
  });
}

async function fail(tenantId: string, jobId: string, stage: Stage, code: string): Promise<void> {
  await mutateJob(tenantId, jobId, (job: DiscoverJob) => {
    job.status = "FAILED";
    job.stage = stage;
    job.error = { code, stage };
    job.finishedAt = new Date().toISOString();
    pushEvent(job, stage, "error", "job.failed", { code });
  }).catch((err) => {
    if (!(err instanceof JobSuperseded)) throw err;
  });
}
