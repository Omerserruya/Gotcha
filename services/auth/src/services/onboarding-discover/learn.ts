/**
 * The learn stages of the onboarding scan: extract → write_knowledge →
 * suggest_integrations, run after the pages are read.
 *
 * Each kind (policies, FAQ, profile and contact, brand, products) is
 * extracted, written to the "Website knowledge" base and announced on the
 * feed as soon as it lands - that is what makes the setup screen's "found so
 * far" real. Extraction is in services/ai (new LLM work lives there only);
 * this side picks the pages, writes the documents and keeps the structured
 * result on BusinessDiscovery for /learned and go-live.
 *
 * One kind failing is a warning and the others carry on; only a scan that
 * learned nothing at all fails.
 */
import { prisma, getInternalServiceKey, normalizeDiscoveryTechnology } from "@chatcenter/shared";
import type { LearnContext, ReadPage } from "./pipeline";
import { mainContentText } from "../site-crawl.service";
import type { ProductsSummary } from "./harvest";
import { extractBrandCandidates, prefillWidgetFromScan } from "../widget-brand-extract";

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || "http://ai:4006";

export const WEBSITE_KB_NAME = "Website knowledge";
const WEBSITE_KB_MARKER = "onboarding:website";

export type AiCall = (tenantId: string, method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown) => Promise<{ ok: boolean; status: number; body: any }>;

/** The AI service, as the tenant's internal ADMIN (internal secret as Bearer + x-tenant-id). Never throws. */
export const aiInternal: AiCall = async (tenantId, method, path, body) => {
  try {
    const res = await fetch(`${AI_SERVICE_URL}${path}`, {
      method,
      // authenticate() takes the internal secret as a Bearer token (with the
      // tenant in x-tenant-id); requireInternalKey routes read X-Internal-Key.
      // Both, so either kind of route accepts the call. Found on dev: the
      // header alone is a 401 on every authenticate-gated AI route.
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${getInternalServiceKey()}`,
        "X-Internal-Key": getInternalServiceKey(),
        "x-tenant-id": tenantId,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(120_000),
    });
    return { ok: res.ok, status: res.status, body: await res.json().catch(() => ({})) };
  } catch (err: any) {
    return { ok: false, status: 0, body: { error: err?.message ?? "ai_unreachable" } };
  }
};

/** A multipart body passed through to the AI service as it came (a file upload). Never throws. */
export type AiFileCall = (tenantId: string, path: string, body: Buffer, contentType: string) => Promise<{ ok: boolean; status: number; body: any }>;
export const aiInternalFile: AiFileCall = async (tenantId, path, body, contentType) => {
  try {
    const res = await fetch(`${AI_SERVICE_URL}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": contentType,
        Authorization: `Bearer ${getInternalServiceKey()}`,
        "X-Internal-Key": getInternalServiceKey(),
        "x-tenant-id": tenantId,
      },
      body: new Uint8Array(body),
      signal: AbortSignal.timeout(60_000),
    });
    return { ok: res.ok, status: res.status, body: await res.json().catch(() => ({})) };
  } catch (err: any) {
    return { ok: false, status: 0, body: { error: err?.message ?? "ai_unreachable" } };
  }
};

// ── page selection ───────────────────────────────────────────────────────────

const POLICY_TEXT = /(return|refund|exchange|shipping|delivery|warranty|terms|policy|החזר|החלפ|משלוח|אחריות|תקנון|מדיניות|ביטול)/i;

function pick(pages: ReadPage[], test: (p: ReadPage) => boolean, cap: number): Array<{ url: string; title: string | null; text: string }> {
  return pages.filter(test).slice(0, cap).map((p) => ({ url: p.url, title: p.title, text: p.text }));
}

export function pagesFor(kind: "policies" | "faq" | "profile" | "brand", pages: ReadPage[]) {
  switch (kind) {
    case "policies":
      return pick(pages, (p) => ["policy", "returns", "shipping"].includes(p.kind) || (p.kind !== "product" && POLICY_TEXT.test(p.title ?? "")), 8);
    case "faq":
      return pick(pages, (p) => p.kind === "faq" || p.kind === "help", 4);
    case "profile": {
      const home = pages.slice(0, 1);
      return [...home, ...pages.filter((p) => p.kind === "about" || p.kind === "contact")]
        .slice(0, 4).map((p) => ({ url: p.url, title: p.title, text: p.text }));
    }
    case "brand": {
      const home = pages.slice(0, 1);
      return [...home, ...pages.filter((p) => p.kind === "about"), ...pages.filter((p) => p.kind === "page" || p.kind === "other").slice(1, 3)]
        .slice(0, 4).map((p) => ({ url: p.url, title: p.title, text: p.text }));
    }
  }
}

/** The site's own language, from <html lang> or dir="rtl"; the scan writes in it. */
export function siteLanguage(html: string | undefined, fallback: string): string {
  const m = /<html\b[^>]*\blang=["']?([a-zA-Z]{2})/i.exec(html ?? "");
  if (m) return m[1]!.toLowerCase();
  if (/<html\b[^>]*\bdir=["']?rtl/i.test(html ?? "")) return "he";
  return fallback;
}

/**
 * The language the site itself declares (<html lang>, or dir="rtl"), or null when it declares none: the business's
 * language, unlike the scan's fallback (the onboarding page's).
 */
export function declaredSiteLanguage(html: string | undefined): "he" | "en" | null {
  const m = /<html\b[^>]*\blang=["']?([a-zA-Z]{2})/i.exec(html ?? "");
  if (m) { const l = m[1]!.toLowerCase(); return l === "he" || l === "iw" ? "he" : l === "en" ? "en" : null; }
  return /<html\b[^>]*\bdir=["']?rtl/i.test(html ?? "") ? "he" : null;
}

/** Statuses in which the workspace's language is still the onboarding page's, not a choice anyone made since. */
export const ONBOARDING_STATUSES = ["PENDING_ADMIN_SETUP", "PENDING_ONBOARDING", "PENDING_PAYMENT"];

/**
 * Onboarding sets the workspace's language from the business's own site (Omer, via the Supervisor, 2026-11-25:
 * Tenant.defaultLocale defaulted to "en" for Hebrew businesses whose owner signed up on an English page). Only while
 * the workspace is still onboarding, only from a language the site declares, never a failed scan's guess. Best-effort.
 */
export async function adoptSiteLanguage(tenantId: string, html: string | undefined): Promise<"he" | "en" | null> {
  const lang = declaredSiteLanguage(html);
  if (!lang) return null;
  try {
    const r = await prisma.tenant.updateMany({
      where: { id: tenantId, status: { in: ONBOARDING_STATUSES as any }, NOT: { defaultLocale: lang } },
      data: { defaultLocale: lang },
    });
    return r.count ? lang : null;
  } catch (err: any) {
    console.warn(`[discover] ${tenantId}: the site's language was not saved: ${err?.message ?? err}`);
    return null;
  }
}

// ── knowledge documents ──────────────────────────────────────────────────────

const T: Record<string, Record<string, string>> = {
  he: {
    returns: "מדיניות החזרות", exchange: "מדיניות החלפות", shipping: "משלוחים", refund: "החזר כספי", warranty: "אחריות",
    terms: "תקנון", privacy: "מדיניות פרטיות", other: "מדיניות", faq: "שאלות נפוצות", products: "המוצרים שלנו",
    profile: "על העסק ויצירת קשר", brand: "הקול של המותג", source: "מקור", window: "חלון החזרה (ימים)",
    exchangeAllowed: "החלפה אפשרית", how: "איך", times: "זמני משלוח", costs: "עלויות משלוח", freeOver: "משלוח חינם מעל",
    refundMethod: "אופן ההחזר", refundDays: "ימים להחזר", months: "חודשי אחריות", yes: "כן", no: "לא",
    count: "מספר מוצרים", categories: "קטגוריות", itemPrice: "מחיר", itemCategory: "קטגוריה", itemLink: "קישור", price: "טווח מחירים", examples: "דוגמאות", live: "מידע עדכני על מוצרים והזמנות מגיע מחיבור החנות.",
    hours: "שעות פעילות", address: "כתובת", contact: "יצירת קשר",
    // Onboarding fact cards (2026-12-06). Draft copy, for Omer.
    payments: "תשלום", chatsSay: "השיחות שלכם אומרות",
    q: "שאלה", a: "תשובה",
    personality: "אישיות", voice: "קול", tone: "טון", style: "סגנון", audience: "קהל יעד", positioning: "מיצוב",
    ctaStyle: "סגנון הנעה לפעולה", greetingExample: "דוגמה לפתיחה", vocabulary: "אוצר מילים",
    preferredTerminology: "מונחים מועדפים", forbiddenWords: "מילים שלא משתמשים בהן", languages: "שפות",
  },
  en: {
    returns: "Returns policy", exchange: "Exchange policy", shipping: "Shipping", refund: "Refunds", warranty: "Warranty",
    terms: "Terms", privacy: "Privacy policy", other: "Policy", faq: "Frequently asked questions", products: "Our products",
    profile: "About the business and contact", brand: "Brand voice", source: "Source", window: "Return window (days)",
    exchangeAllowed: "Exchange allowed", how: "How", times: "Shipping times", costs: "Shipping costs", freeOver: "Free shipping over",
    refundMethod: "Refund method", refundDays: "Days to refund", months: "Warranty months", yes: "yes", no: "no",
    count: "Number of products", categories: "Categories", itemPrice: "Price", itemCategory: "Category", itemLink: "Link", price: "Price range", examples: "Examples", live: "Live product and order details come from the store connection.",
    hours: "Hours", address: "Address", contact: "Contact",
    // Onboarding fact cards (2026-12-06). Draft copy, for Omer.
    payments: "Payments", chatsSay: "Your chats say",
    q: "Q", a: "A",
    personality: "personality", voice: "voice", tone: "tone", style: "style", audience: "audience", positioning: "positioning",
    ctaStyle: "ctaStyle", greetingExample: "greetingExample", vocabulary: "vocabulary",
    preferredTerminology: "preferredTerminology", forbiddenWords: "forbiddenWords", languages: "languages",
  },
};
export const tr = (lang: string) => T[lang === "he" ? "he" : "en"]!;

export interface KnowledgeDoc { key: string; title: string; content: string; sourceUrl: string | null }

/** Pages no extraction reads (a size guide, a care or buying guide): each its own document, the page's words whole. */
export const PAGE_DOCS_MAX = 6;
const PAGE_DOC_CHARS = 8000;
const PAGE_DOC_MIN_CHARS = 80;

/**
 * The pages read that no extraction took (2026-12-14, test org: /size-guide/ was read twice and its OS/OS+ ranges were
 * in no document, so "OS או OS+?" had nothing to answer from). Every page that is not the home page, a product, a
 * collection or a blog post and that the policies, FAQ and profile extractions did not read, with enough text to say
 * something. Its own words, never a summary: a size table loses nothing.
 */
export function unreadPages(pages: ReadPage[]): ReadPage[] {
  const taken = new Set((["policies", "faq", "profile"] as const).flatMap((k) => pagesFor(k, pages).map((p) => p.url)));
  const home = pages[0]?.url;
  return pages
    .filter((p) => p.url !== home && !taken.has(p.url) && !["product", "collection", "blog"].includes(p.kind))
    .filter((p) => (p.text ?? "").replace(/\s+/g, " ").trim().length >= PAGE_DOC_MIN_CHARS)
    .slice(0, PAGE_DOCS_MAX);
}

export function pageDoc(p: ReadPage): KnowledgeDoc {
  let path = p.url;
  try { path = decodeURIComponent(new URL(p.url).pathname).replace(/\/$/, "") || "/"; } catch { /* the url as is */ }
  const title = (p.title ?? "").trim() || path;
  // The page's own content, never the menu and footer every page repeats; the whole text when that reads too little.
  const main = p.html ? mainContentText(p.html) : "";
  const text = String(main.length >= PAGE_DOC_MIN_CHARS ? main : p.text ?? "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, PAGE_DOC_CHARS);
  return { key: `page:${path}`, title: title.slice(0, 200), content: `${title}\n${p.url}\n\n${text}`, sourceUrl: p.url };
}

export function policyDoc(p: any, lang: string): KnowledgeDoc {
  const t = tr(lang);
  const lines = [p.summary];
  // The owner's own pasted wording, kept whole: the summary alone would lose
  // the details a customer asks about.
  if (typeof p.text === "string" && p.text.trim() && p.text.trim() !== p.summary) lines.push(p.text.trim());
  const terms = p.terms ?? {};
  if (terms.windowDays != null) lines.push(`${t.window}: ${terms.windowDays}`);
  if (terms.exchange) {
    if (terms.exchange.allowed != null) lines.push(`${t.exchangeAllowed}: ${terms.exchange.allowed ? t.yes : t.no}`);
    if (terms.exchange.how) lines.push(`${t.how}: ${terms.exchange.how}`);
  }
  if (terms.shipping) {
    if (terms.shipping.times) lines.push(`${t.times}: ${terms.shipping.times}`);
    if (terms.shipping.costs) lines.push(`${t.costs}: ${terms.shipping.costs}`);
    if (terms.shipping.freeOver != null) lines.push(`${t.freeOver}: ${terms.shipping.freeOver}`);
  }
  if (terms.refund) {
    if (terms.refund.method) lines.push(`${t.refundMethod}: ${terms.refund.method}`);
    if (terms.refund.days != null) lines.push(`${t.refundDays}: ${terms.refund.days}`);
  }
  if (terms.warranty?.months != null) lines.push(`${t.months}: ${terms.warranty.months}`);
  // "pasted" and "upload:<file>" mark what the owner gave; only a page is a source link.
  const url = typeof p.sourceUrl === "string" && /^https?:\/\//i.test(p.sourceUrl) ? p.sourceUrl : null;
  if (url) lines.push(`${t.source}: ${url}`);
  return { key: `policy:${p.kind}`, title: t[p.kind] ?? t.other!, content: lines.join("\n"), sourceUrl: url };
}

export function faqDoc(faq: Array<{ q: string; a: string }>, lang: string): KnowledgeDoc {
  // The knowledge chunker splits on "Q:" and on "שאלה:" alike (embedding.service).
  const t = tr(lang);
  return { key: "faq", title: t.faq!, content: faq.map((f) => `${t.q}: ${f.q}\n${t.a}: ${f.a}`).join("\n\n"), sourceUrl: null };
}

/** A section break the knowledge chunker honours (a form feed on its own line). */
export const SECTION_BREAK = "\f";

export function productsDoc(p: ProductsSummary, currency: string | null, lang: string): KnowledgeDoc {
  const t = tr(lang);
  const cur = p.priceRange?.currency ?? currency ?? "";
  const lines = [
    `${t.count}: ${p.count}${p.more ? "+" : ""}`,
    p.categories.length ? `${t.categories}: ${p.categories.join(", ")}` : null,
    p.priceRange ? `${t.price}: ${p.priceRange.min}-${p.priceRange.max} ${cur}`.trim() : null,
    p.highlights.length ? `${t.examples}:\n${p.highlights.map((h) => `- ${h.title}${h.price != null ? ` (${h.price} ${cur})`.replace(" )", ")") : ""}`).join("\n")}` : null,
    t.live,
  ].filter(Boolean);
  // Every product of a small catalogue, one section each, so a question about
  // what fits "תמי 4" finds the Alexa's own section (Smoovee 2026-11-08). The
  // form feed between sections is the knowledge chunker's section break.
  const items = (p.items ?? []).map((i) => [
    i.title,
    i.price != null ? `${t.itemPrice}: ${i.price} ${cur}`.trim() : null,
    i.categories.length ? `${t.itemCategory}: ${i.categories.join(", ")}` : null,
    i.details || null,
    i.url ? `${t.itemLink}: ${i.url}` : null,
  ].filter(Boolean).join("\n"));
  return { key: "products", title: t.products!, content: [lines.join("\n"), ...items].join(`\n${SECTION_BREAK}\n`), sourceUrl: null };
}

export function profileDoc(r: any, lang: string): KnowledgeDoc {
  const t = tr(lang);
  const c = r.contact ?? {};
  const lines = [
    r.profile?.name, r.profile?.summary, r.profile?.valueProp,
    [...(c.emails ?? []), ...(c.phones ?? []), ...(c.whatsapp ?? []).map((w: string) => `WhatsApp ${w}`)].length
      ? `${t.contact}: ${[...(c.emails ?? []), ...(c.phones ?? []), ...(c.whatsapp ?? []).map((w: string) => `WhatsApp ${w}`)].join(", ")}` : null,
    c.address ? `${t.address}: ${c.address}` : null,
    c.hours ? `${t.hours}: ${c.hours}` : null,
  ].filter(Boolean);
  return { key: "profile", title: t.profile!, content: lines.join("\n"), sourceUrl: null };
}

export function brandDoc(b: any, lang: string): KnowledgeDoc {
  // Labelled in the site's language (Omer 2026-11-25: no English scaffolding in a Hebrew business's knowledge).
  const t = tr(lang);
  const fields = ["personality", "voice", "tone", "style", "audience", "positioning", "ctaStyle", "greetingExample"]
    .map((k) => (b[k] ? `${t[k] ?? k}: ${b[k]}` : null));
  const lists = ["vocabulary", "preferredTerminology", "forbiddenWords", "languages"]
    .map((k) => (Array.isArray(b[k]) && b[k].length ? `${t[k] ?? k}: ${b[k].join(", ")}` : null));
  return { key: "brand", title: t.brand!, content: [...fields, ...lists].filter(Boolean).join("\n"), sourceUrl: null };
}

/** The tenant's "Website knowledge" base (scope all: every employee reads it), created once. */
export async function ensureWebsiteKb(tenantId: string): Promise<string> {
  const existing = await prisma.knowledgeBase.findFirst({
    where: { tenantId, description: WEBSITE_KB_MARKER },
    select: { id: true },
  });
  if (existing) return existing.id;
  const kb = await prisma.knowledgeBase.create({
    data: { tenantId, name: WEBSITE_KB_NAME, description: WEBSITE_KB_MARKER, scope: "all" },
    select: { id: true },
  });
  return kb.id;
}

/**
 * The website base, attached to the workspace's active employees (2026-12-14, Supervisor B: the test org's scan
 * wrote 7 documents into a new "Website knowledge" base while its employee, hired before, listed only its own empty
 * base). Retrieval already reads a tenant-wide base for everyone; the attachment is what the employee's knowledge
 * page, its readiness and its activation rule count. Idempotent; returns how many links it added.
 */
export async function attachWebsiteKb(tenantId: string, kbId: string, db: any = prisma): Promise<number> {
  const agents = await db.aIAgent.findMany({ where: { tenantId, status: "ACTIVE" }, select: { id: true } });
  if (!agents.length) return 0;
  const r = await db.aIAgentKnowledge.createMany({
    data: agents.map((a: { id: string }) => ({ aiAgentId: a.id, knowledgeBaseId: kbId })),
    skipDuplicates: true,
  });
  return r?.count ?? 0;
}

/**
 * Create or replace one document by its dedupe key, through the AI service so
 * it is embedded. A rescan rewrites in place; it never stacks a second copy
 * the employee could quote instead of the current one.
 */
export async function writeDoc(tenantId: string, kbId: string, doc: KnowledgeDoc, ai: AiCall = aiInternal): Promise<string | null> {
  return (await writeDocResult(tenantId, kbId, doc, ai)).id;
}

/** writeDoc, plus the AI service's status when the write was refused. */
export async function writeDocResult(tenantId: string, kbId: string, doc: KnowledgeDoc, ai: AiCall = aiInternal): Promise<{ id: string | null; status?: number }> {
  const metadata = { dedupeKey: doc.key, source: "onboarding_scan" };
  const existing = await prisma.knowledgeDocument.findFirst({
    where: { tenantId, knowledgeBaseId: kbId, metadata: { path: ["dedupeKey"], equals: doc.key } },
    select: { id: true },
  });
  const body = { title: doc.title, content: doc.content, metadata, ...(doc.sourceUrl ? { sourceUrl: doc.sourceUrl } : {}) };
  const r = existing
    ? await ai(tenantId, "PUT", `/api/knowledge-bases/${encodeURIComponent(kbId)}/documents/${encodeURIComponent(existing.id)}`, body)
    : await ai(tenantId, "POST", `/api/knowledge-bases/${encodeURIComponent(kbId)}/documents`, { ...body, sourceType: "text" });
  if (!r.ok) return { id: null, status: r.status };
  return { id: (r.body?.data?.id as string | undefined) ?? existing?.id ?? null };
}

// ── discovery row ────────────────────────────────────────────────────────────

/** Merge one kind's structured result into the discovery row's JSON columns. */
async function mergeDiscovery(tenantId: string, change: (row: Record<string, any>) => Record<string, any>): Promise<void> {
  const row = await prisma.businessDiscovery.findUnique({
    where: { tenantId },
    select: { brand: true, business: true, knowledge: true, communication: true, technology: true, recommendation: true },
  });
  const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {});
  const current = {
    brand: obj(row?.brand), business: obj(row?.business), knowledge: obj(row?.knowledge),
    communication: obj(row?.communication), technology: obj(row?.technology), recommendation: obj(row?.recommendation),
  };
  await prisma.businessDiscovery.update({ where: { tenantId }, data: change(current) as any });
}

// ── the stages ───────────────────────────────────────────────────────────────

export interface LearnDeps { ai?: AiCall }

/** Pick the learn stages' dependencies (tests inject the AI service). */
export function learnStages(deps: LearnDeps = {}) {
  const ai = deps.ai ?? aiInternal;

  return async function learn(ctx: LearnContext): Promise<void> {
    const { tenantId, pages, harvest, emit } = ctx;
    const lang = siteLanguage(pages[0]?.html, ctx.locale);
    await adoptSiteLanguage(tenantId, pages[0]?.html);
    let learned = 0;
    let kbId: string | null = null;
    let documents = 0;

    // The widget's brand candidates, read from the home page while the
    // extraction runs (manifest and stylesheets, SSRF-guarded). Never fails the run.
    const homeHtml = pages.find((p) => p.url === ctx.origin)?.html;
    const brandCandidates = homeHtml ? extractBrandCandidates(ctx.origin, homeHtml).catch(() => null) : Promise.resolve(null);
    const kb = async () => (kbId ??= await ensureWebsiteKb(tenantId));
    const write = async (doc: KnowledgeDoc) => {
      if (!doc.content.trim()) return;
      const { id, status } = await writeDocResult(tenantId, await kb(), doc, ai);
      if (id) {
        documents++;
        await emit("write_knowledge", "found", "knowledge.written", { key: doc.key, title: doc.title }, { counts: { documents } });
      } else {
        // The status is what tells a 403 from the tenant gate apart from a
        // write error; without it the event says only that something failed.
        await emit("write_knowledge", "warn", "knowledge.write_failed", { key: doc.key, ...(status ? { status } : {}) });
      }
    };
    const extract = async (kind: "policies" | "faq" | "profile" | "brand") => {
      const input = pagesFor(kind, pages);
      if (!input.length) {
        await emit("extract", "progress", "extract.none", { kind });
        return null;
      }
      await emit("extract", "progress", "extract.reading", { kind, pages: input.length });
      const r = await ai(tenantId, "POST", "/api/ai-assist/onboarding-extract", { kind, locale: lang, pages: input });
      if (!r.ok) {
        await emit("extract", "warn", "extract.failed", { kind, status: r.status });
        return null;
      }
      if (!r.body?.data?.ok) {
        await emit("extract", "warn", "extract.empty", { kind });
        return null;
      }
      return r.body.data.result;
    };

    // ── products: exact from the platform feed, or "sampled" from product pages ──
    if (harvest.products) {
      await write(productsDoc(harvest.products, null, lang));
      // The item list lives in the document; the discovery row keeps the summary.
      const { items: _items, ...summary } = harvest.products;
      await mergeDiscovery(tenantId, (d) => ({ business: { ...d.business, productsSummary: summary } }));
      learned++;
    } else {
      const sampled = pages.filter((p) => p.kind === "product").length;
      // Never a catalogue size: these are the few pages we read.
      if (sampled) await emit("extract", "found", "products.sampled", { count: sampled }, { found: { productsSampled: sampled } });
    }

    // ── policies ──
    const pol = await extract("policies");
    if (pol?.policies?.length) {
      learned++;
      for (const p of pol.policies) {
        await emit("extract", "found", "policy.found", { kind: p.kind }, { found: { policies: [p.kind] }, counts: { policies: pol.policies.length } });
        await write(policyDoc(p, lang));
      }
      await mergeDiscovery(tenantId, (d) => {
        const flags: Record<string, boolean> = { ...(d.knowledge.policies ?? {}) };
        for (const p of pol.policies) flags[p.kind === "exchange" || p.kind === "refund" ? "returns" : p.kind] = true;
        return { knowledge: { ...d.knowledge, policies: flags, structured: { ...(d.knowledge.structured ?? {}), policies: pol.policies } } };
      });
    }

    // ── FAQ ──
    const faq = await extract("faq");
    if (faq?.faq?.length) {
      learned++;
      await emit("extract", "found", "faq.found", { count: faq.faq.length }, { found: { faqCount: faq.faq.length }, counts: { faqs: faq.faq.length } });
      await write(faqDoc(faq.faq, lang));
      await mergeDiscovery(tenantId, (d) => ({ knowledge: { ...d.knowledge, structured: { ...(d.knowledge.structured ?? {}), faq: faq.faq } } }));
    }

    // ── profile and contact ──
    const prof = await extract("profile");
    if (prof?.profile) {
      learned++;
      const hasContact = (prof.contact?.emails?.length ?? 0) + (prof.contact?.phones?.length ?? 0) + (prof.contact?.whatsapp?.length ?? 0) > 0;
      await emit("extract", "found", "profile.found", { hours: !!prof.contact?.hours, contact: hasContact }, {
        found: { contact: hasContact, hours: !!prof.contact?.hours },
      });
      await write(profileDoc(prof, lang));
      await mergeDiscovery(tenantId, (d) => ({
        business: { ...d.business, ...Object.fromEntries(Object.entries(prof.profile).filter(([, v]) => v != null)) },
        communication: { ...d.communication, contact: prof.contact },
      }));
      if (harvest.products && !harvest.products.priceRange?.currency && prof.currency) {
        // The Shopify feed carries no currency; the page's prices do.
        await write(productsDoc(harvest.products, prof.currency, lang));
      }
    }

    // ── brand ──
    const brand = await extract("brand");
    if (brand?.brand) {
      learned++;
      await emit("extract", "found", "brand.found", undefined, { found: { brand: true } });
      await write(brandDoc(brand.brand, lang));
      await mergeDiscovery(tenantId, (d) => ({
        brand: { ...d.brand, ...brand.brand },
        recommendation: { ...d.recommendation, ...(brand.employeeName ? { employeeName: brand.employeeName } : {}) },
      }));
    }

    // ── pages no extraction read: their own words (2026-12-14, the size guide) ──
    for (const p of unreadPages(pages)) await write(pageDoc(p));

    // ── technology + the row's lifecycle, so legacy readers see a finished scan ──
    await mergeDiscovery(tenantId, (d) => ({
      // The language the documents were written in; an edit writes in it too.
      // siteLang: only what the site declares (null otherwise), the workspace's language at the confirm step.
      knowledge: { ...d.knowledge, structured: { ...(d.knowledge.structured ?? {}), lang, siteLang: declaredSiteLanguage(pages[0]?.html) } },
      technology: normalizeDiscoveryTechnology({
        ...d.technology,
        platform: harvest.platform ? { slug: harvest.platform, name: harvest.platform === "shopify" ? "Shopify" : "WooCommerce" } : d.technology.platform,
        tools: (ctx.toolsSeen ?? ctx.tools.map((slug) => ({ slug, evidenceUrl: null }))).map((t) => ({ slug: t.slug, name: t.slug, evidenceUrl: t.evidenceUrl })),
      }),
      status: "COMPLETE",
      scanPhase: "done",
      scannedAt: new Date(),
    }));

    // ── the knowledge, on the employees already hired (2026-12-14) ──
    // A scan or a rescan that wrote documents: every active employee gets the base. Never fails the run.
    if (kbId && documents > 0) {
      await attachWebsiteKb(tenantId, kbId)
        .then((n) => { if (n) console.log(`[discover] ${tenantId}: website knowledge attached to ${n} employee(s)`); })
        .catch((err: any) => console.warn(`[discover] ${tenantId}: website knowledge not attached:`, err?.message ?? err));
    }

    // ── the website widget, designed from the site (2026-11-11) ──
    // Before the run is done, so the chat is ready by the Channels step. It
    // creates the web chat if missing and fills only fields at their defaults;
    // any failure leaves the defaults and never fails the run.
    await prefillWidgetFromScan(
      {
        authorization: "",
        origin: ctx.origin,
        candidates: await brandCandidates,
        report: { business: { name: prof?.profile?.name ?? null, summary: prof?.profile?.summary ?? null }, brand: brand?.brand ?? null },
      },
      async (_auth, body) => {
        const r = await ai(tenantId, "POST", "/api/ai-assist/widget-prefill", body);
        if (!r.ok) console.warn(`[widget-prefill] ${tenantId}: ai answered ${r.status}`);
        return r.ok ? r.body?.data ?? null : null;
      },
    ).then((r) => console.log(`[widget-prefill] ${tenantId}: ${r?.status ?? "no answer"}${r?.filled ? ` (${Object.keys(r.filled).join(", ")})` : ""}`));

    if (learned === 0 && pages.length > 0) {
      throw Object.assign(new Error("nothing could be learned from the pages read"), { code: "nothing_learned" });
    }

    // ── integrations to suggest ──
    const suggestions = await integrationSuggestions(tenantId);
    await emit("suggest_integrations", "found", "integrations.suggested", { count: suggestions.length, slugs: suggestions.map((s) => s.slug).join(",") });
  };
}

// ── suggestions ──────────────────────────────────────────────────────────────

export interface IntegrationSuggestion {
  slug: string;
  name: string;
  reason: "platform" | "detected_on_site";
  /** The page that loads the tool ("we saw ReturnGO on ..."), when known. */
  evidenceUrl?: string;
  connect: { kind: "oauth" | "key" };
  connected: boolean;
}

/**
 * Only what this business evidently uses: its store platform first, then
 * tools its pages actually load that exist in the catalogue. Never the whole
 * catalogue.
 */
export async function integrationSuggestions(tenantId: string): Promise<IntegrationSuggestion[]> {
  const disc = await prisma.businessDiscovery.findUnique({ where: { tenantId }, select: { technology: true } });
  const tech = normalizeDiscoveryTechnology(disc?.technology);
  const platform = tech.platform?.slug ?? null;
  const tools = (tech.tools ?? []).map((t: any) => t.slug).filter(Boolean) as string[];
  const evidence = new Map<string, string>(
    ((disc?.technology as any)?.tools ?? []).filter((t: any) => t?.slug && t?.evidenceUrl).map((t: any) => [t.slug, t.evidenceUrl]),
  );
  const wanted = [...(platform ? [platform] : []), ...tools.filter((t) => t !== platform)];
  if (!wanted.length) return [];

  const [catalog, connected] = await Promise.all([
    prisma.integrationCatalog.findMany({ where: { slug: { in: wanted } }, select: { id: true, slug: true, name: true, authType: true } }),
    prisma.tenantIntegration.findMany({ where: { tenantId, status: "CONNECTED" }, select: { integrationId: true } }),
  ]);
  const connectedIds = new Set(connected.map((c) => c.integrationId));
  const bySlug = new Map(catalog.map((c) => [c.slug, c]));
  return wanted
    .map((slug) => bySlug.get(slug))
    .filter((c): c is NonNullable<typeof c> => !!c)
    .map((c) => ({
      slug: c.slug,
      name: c.name,
      reason: c.slug === platform ? ("platform" as const) : ("detected_on_site" as const),
      ...(c.slug !== platform && evidence.get(c.slug) ? { evidenceUrl: evidence.get(c.slug)! } : {}),
      connect: { kind: String(c.authType).startsWith("OAUTH") ? ("oauth" as const) : ("key" as const) },
      connected: connectedIds.has(c.id),
    }));
}
