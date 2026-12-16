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
import { prisma, getInternalServiceKey, normalizeDiscoveryTechnology, normalizeUrl } from "@chatcenter/shared";
import { mutateJob, type RescanPlan } from "./job-store";
import type { LearnContext, ReadPage } from "./pipeline";
import { mainContentText } from "../site-crawl.service";
import type { ProductsSummary } from "./harvest";
import { extractBrandCandidates, prefillWidgetFromScan } from "../widget-brand-extract";

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || "http://ai:4006";

export const WEBSITE_KB_NAME = "Website knowledge";
export const WEBSITE_KB_MARKER = "onboarding:website";

export type AiCall = (tenantId: string, method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown) => Promise<{ ok: boolean; status: number; body: any }>;

/** The AI service, as the tenant's internal ADMIN (internal secret as Bearer + x-tenant-id). Never throws. */
export const aiInternal: AiCall = async (tenantId, method, path, body) => {
  // An extraction reads a whole site's pages of one kind in batches on the scan's stronger model (2026-12-15).
  const timeoutMs = path === "/api/ai-assist/onboarding-extract" ? EXTRACT_TIMEOUT_MS : 120_000;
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
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { ok: res.ok, status: res.status, body: await res.json().catch(() => ({})) };
  } catch (err: any) {
    return { ok: false, status: 0, body: { error: err?.message ?? "ai_unreachable" } };
  }
};
/** One kind's extraction: up to 12 batched calls, 3 at a time, on the scan's tier. */
export const EXTRACT_TIMEOUT_MS = 600_000;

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

/**
 * Pages per kind (2026-12-15, Supervisor: every relevant page, not a sample). The caps were 8 policy, 4 FAQ and 4
 * profile pages for a cheap model; the AI service now batches a kind that is more than one call. Products never go
 * to the model: they come from the platform feed.
 */
export const KIND_PAGE_CAPS = { policies: 40, faq: 30, profile: 10, brand: 6 } as const;

export function pagesFor(kind: "policies" | "faq" | "profile" | "brand", pages: ReadPage[]) {
  switch (kind) {
    case "policies":
      return pick(pages, (p) => ["policy", "returns", "shipping"].includes(p.kind) || (p.kind !== "product" && POLICY_TEXT.test(p.title ?? "")), KIND_PAGE_CAPS.policies);
    case "faq":
      return pick(pages, (p) => p.kind === "faq" || p.kind === "help", KIND_PAGE_CAPS.faq);
    case "profile": {
      const home = pages.slice(0, 1);
      return [...home, ...pages.filter((p) => p.kind === "about" || p.kind === "contact")]
        .slice(0, KIND_PAGE_CAPS.profile).map((p) => ({ url: p.url, title: p.title, text: p.text }));
    }
    case "brand": {
      const home = pages.slice(0, 1);
      return [...home, ...pages.filter((p) => p.kind === "about"), ...pages.filter((p) => p.kind === "page" || p.kind === "other").slice(1, 5)]
        .slice(0, KIND_PAGE_CAPS.brand).map((p) => ({ url: p.url, title: p.title, text: p.text }));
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

/**
 * Pages no other extraction reads (a size guide, a care or buying guide): each its own document. Since 2026-12-15
 * the "guides" extraction reads them for their facts, and the page's own words stay below the facts.
 */
export const PAGE_DOCS_MAX = 60;
/** A page document's own words (2026-12-15: 8k to 20k, a long guide read whole). */
const PAGE_DOC_CHARS = 20_000;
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

/** The page's own content, never the menu and footer every page repeats; the whole text when that reads too little. */
function pageText(p: ReadPage): string {
  const main = p.html ? mainContentText(p.html) : "";
  return String(main.length >= PAGE_DOC_MIN_CHARS ? main : p.text ?? "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * One page's document. With the guides extraction's facts (2026-12-15): the facts first, then the page's own words
 * after a section break, so a size table loses nothing even when a fact was missed. Same key either way, so a
 * rescan replaces the page's document in place.
 */
export function pageDoc(p: ReadPage, facts: string[] = []): KnowledgeDoc {
  let path = p.url;
  try { path = decodeURIComponent(new URL(p.url).pathname).replace(/\/$/, "") || "/"; } catch { /* the url as is */ }
  const title = (p.title ?? "").trim() || path;
  const text = pageText(p).slice(0, PAGE_DOC_CHARS);
  const head = `${title}\n${p.url}`;
  const content = facts.length
    ? `${head}\n\n${facts.map((f) => `- ${f}`).join("\n")}\n${SECTION_BREAK}\n${text}`
    : `${head}\n\n${text}`;
  return { key: `page:${path}`, title: title.slice(0, 200), content, sourceUrl: p.url };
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

/** The website base when it exists; never creates one (a dry run). */
export async function findWebsiteKb(tenantId: string): Promise<string | null> {
  const kb = await prisma.knowledgeBase.findFirst({ where: { tenantId, description: WEBSITE_KB_MARKER }, select: { id: true } });
  return kb?.id ?? null;
}

/** What a dry run would do with one document. */
export async function planDocAction(tenantId: string, kbId: string | null, key: string): Promise<"create" | "update" | "kept_edited"> {
  if (!kbId) return "create";
  const existing = await prisma.knowledgeDocument.findFirst({
    where: { tenantId, knowledgeBaseId: kbId, metadata: { path: ["dedupeKey"], equals: key } },
    select: { metadata: true },
  });
  if (!existing) return "create";
  return (existing.metadata as any)?.manualEdit === true ? "kept_edited" : "update";
}

/**
 * An older scan's page documents the new run supersedes (2026-12-15, Supervisor): machine-made ("onboarding"
 * origin), a "url" source, no person's edit, not already retired, outside the website base, and at a page address
 * (normalized) the new run wrote. A person's own document has no such metadata and is never a candidate.
 */
export async function supersededDocs(tenantId: string, websiteKbId: string | null, written: Map<string, string>): Promise<RescanPlan["retire"]> {
  if (!written.size) return [];
  const rows = await prisma.knowledgeDocument.findMany({
    where: { tenantId, status: { not: "archived" }, ...(websiteKbId ? { knowledgeBaseId: { not: websiteKbId } } : {}), metadata: { path: ["origin"], equals: "onboarding" } },
    select: { id: true, title: true, sourceUrl: true, metadata: true },
    take: 2000,
  });
  const out: RescanPlan["retire"] = [];
  for (const d of rows as any[]) {
    const m = d.metadata ?? {};
    if (m.sourceType !== "url" || m.manualEdit === true || m.retired || m.syncChangeKey) continue;
    const url = normalizeUrl(String(m.sourceUrl ?? d.sourceUrl ?? "")) ;
    const by = url ? written.get(url) : undefined;
    if (by) out.push({ id: d.id, title: String(d.title ?? "").slice(0, 200), url: m.sourceUrl ?? d.sourceUrl ?? null, supersededBy: by });
  }
  return out;
}

/** The connected store's own details (address, currency), as one document. */
export function storeDetailsDoc(d: { address?: string | null; address2?: string | null; city?: string | null; postcode?: string | null; country?: string | null; currency?: string | null }, lang: string): KnowledgeDoc | null {
  const he = lang === "he";
  const address = [d.address, d.address2, [d.postcode, d.city].filter(Boolean).join(" "), d.country].map((x) => String(x ?? "").trim()).filter(Boolean).join(", ");
  const lines = [
    address ? `${he ? "כתובת החנות" : "Store address"}: ${address}` : "",
    d.currency ? `${he ? "מטבע" : "Currency"}: ${d.currency}` : "",
  ].filter(Boolean);
  if (!lines.length) return null;
  return { key: "store:details", title: he ? "פרטי החנות" : "Store details", content: lines.join("\n"), sourceUrl: null };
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
export async function writeDocResult(tenantId: string, kbId: string, doc: KnowledgeDoc, ai: AiCall = aiInternal): Promise<{ id: string | null; status?: number; kept?: "manual_edit" }> {
  const metadata = { dedupeKey: doc.key, source: "onboarding_scan" };
  const existing = await prisma.knowledgeDocument.findFirst({
    where: { tenantId, knowledgeBaseId: kbId, metadata: { path: ["dedupeKey"], equals: doc.key } },
    select: { id: true, metadata: true },
  });
  // A person corrected this document: a scan (first, retry or rescan) never writes over it (2026-12-15).
  if (existing && (existing.metadata as any)?.manualEdit === true) return { id: existing.id, kept: "manual_edit" };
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
    const dry = ctx.dryRun === true;
    const rescan = ctx.mode === "rescan";
    if (!dry) await adoptSiteLanguage(tenantId, pages[0]?.html);
    // A dry run records; a run writes. The discovery row is the scan's report: not touched by a dry run.
    const plan: RescanPlan = { write: [], retire: [] };
    const merge: typeof mergeDiscovery = dry ? async () => {} : mergeDiscovery;
    // Page address (normalized) -> the new document that holds it: what an older scan's page document gives way to.
    const written = new Map<string, string>();
    let learned = 0;
    let kbId: string | null = null;
    let documents = 0;

    // The widget's brand candidates, read from the home page while the
    // extraction runs (manifest and stylesheets, SSRF-guarded). Never fails the run.
    const homeHtml = pages.find((p) => p.url === ctx.origin)?.html;
    const brandCandidates = homeHtml ? extractBrandCandidates(ctx.origin, homeHtml).catch(() => null) : Promise.resolve(null);
    const kb = async () => (kbId ??= await ensureWebsiteKb(tenantId));
    let dryKb: string | null | undefined;
    const write = async (doc: KnowledgeDoc) => {
      if (!doc.content.trim()) return;
      const url = doc.sourceUrl ? normalizeUrl(doc.sourceUrl) : null;
      if (dry) {
        if (dryKb === undefined) dryKb = await findWebsiteKb(tenantId);
        const action = await planDocAction(tenantId, dryKb, doc.key);
        plan.write = plan.write.filter((w) => w.key !== doc.key);
        plan.write.push({ key: doc.key, title: doc.title, chars: doc.content.length, action });
        if (url && action !== "kept_edited") written.set(url, doc.key);
        return;
      }
      const { id, status, kept } = await writeDocResult(tenantId, await kb(), doc, ai);
      if (rescan) {
        plan.write = plan.write.filter((w) => w.key !== doc.key);
        if (id) plan.write.push({ key: doc.key, title: doc.title, chars: doc.content.length, action: kept ? "kept_edited" : "update" });
      }
      if (id && kept) {
        await emit("write_knowledge", "progress", "knowledge.kept_edited", { key: doc.key });
        return;
      }
      if (id && url) written.set(url, doc.key);
      if (id) {
        documents++;
        await emit("write_knowledge", "found", "knowledge.written", { key: doc.key, title: doc.title }, { counts: { documents } });
      } else {
        // The status is what tells a 403 from the tenant gate apart from a
        // write error; without it the event says only that something failed.
        await emit("write_knowledge", "warn", "knowledge.write_failed", { key: doc.key, ...(status ? { status } : {}) });
      }
    };
    // Every kind's call starts now and runs on the AI service side by side (2026-12-15: the scan's tier is slower
    // and a kind may be several calls); each kind is still announced, handled and written in turn, as before.
    type Kind = "policies" | "faq" | "profile" | "brand" | "guides";
    const unread = unreadPages(pages);
    const inputs: Record<Kind, Array<{ url: string; title: string | null; text: string }>> = {
      policies: pagesFor("policies", pages), faq: pagesFor("faq", pages), profile: pagesFor("profile", pages), brand: pagesFor("brand", pages),
      // The guides read the page's own content, not the menu and footer every page repeats.
      guides: unread.map((p) => ({ url: p.url, title: p.title, text: pageText(p) })),
    };
    const calls = new Map<Kind, ReturnType<AiCall>>();
    for (const kind of Object.keys(inputs) as Kind[]) {
      if (inputs[kind].length) calls.set(kind, ai(tenantId, "POST", "/api/ai-assist/onboarding-extract", { kind, locale: lang, pages: inputs[kind] }));
    }
    // The guides report under their own keys: the setup screen names an extract.* kind it does not know as
    // "policies", and has no words for guides yet (new copy is Omer's). It shows no key it does not know.
    const key = (kind: Kind, what: string) => (kind === "guides" ? `guides.${what}` : `extract.${what}`);
    const extract = async (kind: Kind) => {
      const input = inputs[kind];
      if (!input.length) {
        await emit("extract", "progress", key(kind, "none"), { kind });
        return null;
      }
      await emit("extract", "progress", key(kind, "reading"), { kind, pages: input.length });
      const r = await calls.get(kind)!;
      if (!r.ok) {
        await emit("extract", "warn", key(kind, "failed"), { kind, status: r.status });
        return null;
      }
      if (!r.body?.data?.ok) {
        await emit("extract", "warn", key(kind, "empty"), { kind });
        return null;
      }
      const batches = r.body.data.result?.batches;
      // Some of the kind's calls failed: the rest is kept, and said.
      if (batches?.failed > 0) await emit("extract", "warn", key(kind, "partial"), { kind, failed: batches.failed, of: batches.total });
      return r.body.data.result;
    };

    // ── products: exact from the platform feed, or "sampled" from product pages ──
    if (harvest.products) {
      await write(productsDoc(harvest.products, null, lang));
      // The item list lives in the document; the discovery row keeps the summary.
      const { items: _items, ...summary } = harvest.products;
      await merge(tenantId, (d) => ({ business: { ...d.business, productsSummary: summary } }));
      learned++;
    } else {
      const sampled = pages.filter((p) => p.kind === "product").length;
      // Never a catalogue size: these are the few pages we read.
      if (sampled) await emit("extract", "found", "products.sampled", { count: sampled }, { found: { productsSampled: sampled } });
    }

    // ── the connected store's own address and currency (2026-12-15), read with its keys by the AI service ──
    if (harvest.platform === "woocommerce") {
      const r = await ai(tenantId, "GET", "/api/ai-assist/store-details");
      const doc = r.ok && r.body?.data ? storeDetailsDoc(r.body.data, lang) : null;
      if (doc) await write(doc);
    }

    // ── policies ──
    const pol = await extract("policies");
    if (pol?.policies?.length) {
      learned++;
      for (const p of pol.policies) {
        await emit("extract", "found", "policy.found", { kind: p.kind }, { found: { policies: [p.kind] }, counts: { policies: pol.policies.length } });
        await write(policyDoc(p, lang));
      }
      await merge(tenantId, (d) => {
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
      await merge(tenantId, (d) => ({ knowledge: { ...d.knowledge, structured: { ...(d.knowledge.structured ?? {}), faq: faq.faq } } }));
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
      await merge(tenantId, (d) => ({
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
      await merge(tenantId, (d) => ({
        brand: { ...d.brand, ...brand.brand },
        recommendation: { ...d.recommendation, ...(brand.employeeName ? { employeeName: brand.employeeName } : {}) },
      }));
    }

    // ── pages no other extraction read (2026-12-14, the size guide): their facts, then their own words ──
    const guides = unread.length ? await extract("guides") : null;
    const factsOf = new Map<string, string[]>((guides?.guides ?? []).map((g: { sourceUrl: string; facts: string[] }) => [g.sourceUrl, g.facts]));
    if (factsOf.size) {
      learned++;
      await emit("extract", "found", "guides.found", { count: factsOf.size });
    }
    for (const p of unread) await write(pageDoc(p, factsOf.get(p.url) ?? []));

    // ── technology + the row's lifecycle, so legacy readers see a finished scan ──
    await merge(tenantId, (d) => ({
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
    if (!dry && kbId && documents > 0) {
      await attachWebsiteKb(tenantId, kbId)
        .then((n) => { if (n) console.log(`[discover] ${tenantId}: website knowledge attached to ${n} employee(s)`); })
        .catch((err: any) => console.warn(`[discover] ${tenantId}: website knowledge not attached:`, err?.message ?? err));
    }

    // ── the website widget, designed from the site (2026-11-11) ──
    // Before the run is done, so the chat is ready by the Channels step. It
    // creates the web chat if missing and fills only fields at their defaults;
    // any failure leaves the defaults and never fails the run.
    // Not on a rescan (2026-12-15): a live workspace's channels are its own; a rescan never creates one.
    if (!rescan && !dry) await prefillWidgetFromScan(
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

    // ── a rescan: an older scan's page documents the new ones hold give way (soft retire, restorable) ──
    if (rescan || dry) {
      const websiteKb = dry ? (dryKb === undefined ? await findWebsiteKb(tenantId) : dryKb) : kbId ?? (await findWebsiteKb(tenantId));
      plan.retire = await supersededDocs(tenantId, websiteKb, written);
      if (!dry) {
        const done: RescanPlan["retire"] = [];
        for (const d of plan.retire) {
          const kbOf = await prisma.knowledgeDocument.findFirst({ where: { id: d.id, tenantId }, select: { knowledgeBaseId: true } });
          if (!kbOf) continue;
          const r = await ai(tenantId, "POST", `/api/knowledge-bases/${encodeURIComponent(kbOf.knowledgeBaseId)}/documents/${encodeURIComponent(d.id)}/retire`, {
            reason: "superseded_by_website_scan", supersededBy: d.supersededBy.slice(0, 40),
          });
          if (r.ok) done.push(d);
          else console.warn(`[discover] ${tenantId}: ${d.id} not retired (${r.status} ${r.body?.code ?? ""})`);
        }
        plan.retire = done;
      }
      await emit("write_knowledge", "found", dry ? "rescan.planned" : "rescan.done", { write: plan.write.length, retire: plan.retire.length });
      await mutateJob(tenantId, ctx.jobId, (job) => { job.plan = plan; });
    }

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
