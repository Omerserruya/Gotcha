/**
 * Onboarding v2: structured facts from the pages the scan read (2026-10-23).
 *
 * The legacy discovery asked one big prompt for everything and kept policies
 * as found / not-found flags. An AI employee cannot answer "can I return this
 * after 20 days?" from a flag, so this extracts the TERMS - the window in
 * days, whether exchanges are allowed and how, shipping times and costs - and
 * FAQ as question/answer pairs, one small call per kind.
 *
 * The rule every prompt states and every normaliser enforces: only what the
 * page says. A field the page does not state is null, never a typical value.
 * The source URL travels with each item so the owner can check it.
 *
 * All calls go through generateResponse, so usage is logged and metered like
 * every other AI call.
 *
 * 2026-12-15 (Supervisor): the scan's tier (ONBOARDING_SCAN_MODEL, gpt-6.2-sol) reads every relevant page, not a
 * sample. A page longer than one part is cut into parts at paragraph breaks; a kind with more text than one call
 * takes is split into batches and the batches' results merged. Nothing is cut off to fit. One batch failing leaves
 * the others' results (marked partial); only every batch failing is "nothing".
 */
import { generateResponse, getOnboardingScanModel } from "./ai.service";
import { withoutWideDashes } from "../lib/wide-dash";

export type ExtractKind = "policies" | "faq" | "profile" | "brand" | "guides";

export interface ExtractPage { url: string; title?: string | null; text: string }

export const POLICY_KINDS = ["returns", "exchange", "shipping", "refund", "warranty", "terms", "privacy", "other"] as const;
export type PolicyKind = (typeof POLICY_KINDS)[number];

export interface PolicyTerms {
  windowDays: number | null;
  exchange: { allowed: boolean | null; how: string | null } | null;
  shipping: { times: string | null; costs: string | null; freeOver: number | null } | null;
  refund: { method: string | null; days: number | null } | null;
  warranty: { months: number | null } | null;
}
export interface ExtractedPolicy { kind: PolicyKind; summary: string; terms: PolicyTerms; sourceUrl: string | null }
export interface ExtractedFaq { q: string; a: string; sourceUrl: string | null }
export interface ExtractedProfile {
  profile: { name: string | null; industry: string | null; summary: string | null; valueProp: string | null };
  contact: { emails: string[]; phones: string[]; whatsapp: string[]; address: string | null; hours: string | null };
  currency: string | null;
}
export interface ExtractedBrand {
  brand: {
    personality: string | null; voice: string | null; tone: string | null; style: string | null;
    audience: string | null; positioning: string | null; vocabulary: string[]; preferredTerminology: string[];
    forbiddenWords: string[]; ctaStyle: string | null; greetingExample: string | null; languages: string[];
  };
  employeeName: string | null;
}
/** A guide or information page (a size guide, a care or buying guide): the facts it states, by page. */
export interface ExtractedGuide { title: string | null; facts: string[]; sourceUrl: string }
/** How many calls the kind took and how many failed (a failed batch leaves the others' results). */
export interface ExtractBatches { total: number; failed: number }
export type ExtractResult = (
  | { kind: "policies"; policies: ExtractedPolicy[] }
  | { kind: "faq"; faq: ExtractedFaq[] }
  | { kind: "profile" } & ExtractedProfile
  | { kind: "brand" } & ExtractedBrand
  | { kind: "guides"; guides: ExtractedGuide[] }
) & { batches?: ExtractBatches };

const LANG: Record<string, string> = { en: "English", he: "Hebrew", ar: "Arabic" };
/** One part of a page (characters). A longer page is cut into parts at paragraph breaks, never cut off. */
export const PART_CHARS = 20_000;
/** One call's text (characters). More text is more calls. */
export const BATCH_CHARS = 60_000;
/** Pages one request may carry; the scan reads at most about 200. */
export const MAX_PAGES = 250;
/** Calls per kind, a bound on one scan's bill; reaching it is logged, never silent. */
export const MAX_BATCHES = 12;
const BATCH_CONCURRENCY = 3;
export const FAQ_MAX = 150;
const FAQ_PER_CALL = 60;
const MAX_TOKENS: Record<ExtractKind, number> = { policies: 6000, faq: 12000, profile: 3000, brand: 3000, guides: 12000 };

const COMMON = (lang: string) => [
  "You read a business's own web pages and return JSON only.",
  "STRICT: state only what the pages say. When a page does not state a value, use null (or an empty list). Never fill a typical or likely value.",
  `Write free-text fields in ${lang}, the language the business's customers read. Keep the business's own terms.`,
  // Spelled by code point so this file itself carries no wide dash.
  `Never use the characters ${String.fromCharCode(0x2014)} or ${String.fromCharCode(0x2013)}. Use a plain hyphen or a comma.`,
  "Every item carries sourceUrl: the URL of the page it came from, exactly as given.",
].join("\n");

const PROMPTS: Record<ExtractKind, string> = {
  policies: [
    "Extract the store's customer policies as TERMS a support agent can apply.",
    `Return {"policies":[{"kind": one of ${POLICY_KINDS.map((k) => `"${k}"`).join("|")}, "summary": string (2-4 sentences, the rules a customer needs), "terms": {"windowDays": number|null, "exchange": {"allowed": boolean|null, "how": string|null}|null, "shipping": {"times": string|null, "costs": string|null, "freeOver": number|null}|null, "refund": {"method": string|null, "days": number|null}|null, "warranty": {"months": number|null}|null}, "sourceUrl": string}]}`,
    "One entry per distinct policy. windowDays is the number of days a customer has to return or cancel. freeOver is the order total above which shipping is free. Omit a policy the pages do not have.",
  ].join("\n"),
  faq: [
    "Extract the frequently asked questions and their answers as the pages state them.",
    `Return {"faq":[{"q": string, "a": string, "sourceUrl": string}]}. At most ${FAQ_PER_CALL}. Keep answers close to the page wording; do not merge or invent questions.`,
  ].join("\n"),
  profile: [
    "Extract who the business is and how to reach it.",
    'Return {"profile": {"name": string|null, "industry": string|null, "summary": string|null (2 sentences), "valueProp": string|null}, "contact": {"emails": string[], "phones": string[], "whatsapp": string[], "address": string|null, "hours": string|null (opening or service hours as written)}, "currency": string|null (ISO code of the prices shown, e.g. "ILS")}',
  ].join("\n"),
  brand: [
    "Describe how this business SOUNDS, so an AI employee can speak as it.",
    'Return {"brand": {"personality": string|null, "voice": string|null, "tone": string|null, "style": string|null, "audience": string|null, "positioning": string|null, "vocabulary": string[] (<=12), "preferredTerminology": string[] (<=10), "forbiddenWords": string[] (<=10), "ctaStyle": string|null, "greetingExample": string|null (ONE short opening line in the brand\'s own voice, language and emoji style), "languages": string[]}, "employeeName": string|null (a real first name that fits the brand\'s language and voice, never a role title)}',
  ].join("\n"),
  guides: [
    "These are the business's own guide and information pages (a size guide, a care guide, a buying guide, and the like).",
    "For each page, list what a customer could ask about, as the page states it.",
    'Return {"guides":[{"title": string|null (the page\'s own title), "facts": string[] (each one self-contained statement; a table row is one line with its column names and its exact values; at most 80), "sourceUrl": string}]}',
    "Numbers, sizes, units, materials and names exactly as written. Skip menus, footers, slogans and product listings. Leave out a page that states nothing a customer would ask about.",
  ].join("\n"),
};

/** One part of one page, as one call reads it. */
export interface PagePart { url: string; title: string | null; text: string; part: number; of: number }

/** Cut a text into parts of at most `max` characters, at a paragraph break, else a line break, else a space. */
export function splitText(text: string, max: number = PART_CHARS): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = window.lastIndexOf("\n\n");
    if (cut < max / 2) cut = window.lastIndexOf("\n");
    if (cut < max / 2) cut = window.lastIndexOf(" ");
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut);
  }
  if (rest.trim()) out.push(rest.trim());
  return out.filter(Boolean);
}

export function pageParts(pages: ExtractPage[]): PagePart[] {
  return pages.flatMap((p) => {
    const parts = splitText(withoutControlChars(p.text || ""));
    const title = p.title ? withoutControlChars(p.title) : null;
    return parts.map((text, i) => ({ url: p.url, title, text, part: i + 1, of: parts.length }));
  });
}

/** Parts packed into calls of at most BATCH_CHARS, in page order. A part is never split across calls. */
export function batchesOf(parts: PagePart[], max: number = BATCH_CHARS): PagePart[][] {
  const out: PagePart[][] = [];
  let cur: PagePart[] = [];
  let size = 0;
  for (const p of parts) {
    const n = p.text.length + p.url.length + 32;
    if (cur.length && size + n > max) { out.push(cur); cur = []; size = 0; }
    cur.push(p);
    size += n;
  }
  if (cur.length) out.push(cur);
  return out;
}

function corpus(parts: PagePart[]): string {
  return parts
    .map((p) => `# PAGE: ${p.url}${p.title ? ` (${p.title})` : ""}${p.of > 1 ? ` [part ${p.part} of ${p.of}]` : ""}\n${p.text}`)
    .join("\n\n");
}

/**
 * Control characters out (tab and newline stay). A page can carry a NUL, the
 * model echoes it, and Postgres refuses it in text and JSON alike - found on
 * dev, where one NUL in an FAQ answer failed the whole scan at write_knowledge.
 */
export function withoutControlChars(s: string): string {
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

function stripFences(s: string): string { return s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim(); }
const str = (v: unknown, cap = 2000): string | null => {
  const t = typeof v === "string" ? withoutControlChars(v).trim() : "";
  return t ? t.slice(0, cap) : null;
};
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const boolOrNull = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
const list = (v: unknown, cap: number): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map((s) => withoutControlChars(s).trim()).filter(Boolean).slice(0, cap) : [];

/** A source URL is kept only when it is one of the pages we gave the model. */
function source(v: unknown, pages: ExtractPage[]): string | null {
  const s = str(v, 2048);
  return s && pages.some((p) => p.url === s) ? s : null;
}

export function normalisePolicies(raw: any, pages: ExtractPage[]): ExtractedPolicy[] {
  const items = Array.isArray(raw?.policies) ? raw.policies : [];
  const out: ExtractedPolicy[] = [];
  for (const p of items.slice(0, 12)) {
    const kind = (POLICY_KINDS as readonly string[]).includes(p?.kind) ? (p.kind as PolicyKind) : "other";
    const summary = str(p?.summary, 1500);
    if (!summary) continue;
    const t = p?.terms ?? {};
    out.push({
      kind,
      summary,
      sourceUrl: source(p?.sourceUrl, pages),
      terms: {
        windowDays: num(t.windowDays),
        exchange: t.exchange && typeof t.exchange === "object" ? { allowed: boolOrNull(t.exchange.allowed), how: str(t.exchange.how, 500) } : null,
        shipping: t.shipping && typeof t.shipping === "object"
          ? { times: str(t.shipping.times, 300), costs: str(t.shipping.costs, 300), freeOver: num(t.shipping.freeOver) }
          : null,
        refund: t.refund && typeof t.refund === "object" ? { method: str(t.refund.method, 300), days: num(t.refund.days) } : null,
        warranty: t.warranty && typeof t.warranty === "object" ? { months: num(t.warranty.months) } : null,
      },
    });
  }
  return out;
}

export function normaliseFaq(raw: any, pages: ExtractPage[], cap = 40): ExtractedFaq[] {
  const items = Array.isArray(raw?.faq) ? raw.faq : [];
  const seen = new Set<string>();
  const out: ExtractedFaq[] = [];
  for (const f of items) {
    const q = str(f?.q, 500);
    const a = str(f?.a, 3000);
    if (!q || !a || seen.has(q.toLowerCase())) continue;
    seen.add(q.toLowerCase());
    out.push({ q, a, sourceUrl: source(f?.sourceUrl, pages) });
    if (out.length >= cap) break;
  }
  return out;
}

export function normaliseProfile(raw: any): ExtractedProfile {
  const p = raw?.profile ?? {};
  const c = raw?.contact ?? {};
  const cur = str(raw?.currency, 3);
  return {
    profile: { name: str(p.name, 200), industry: str(p.industry, 200), summary: str(p.summary, 1000), valueProp: str(p.valueProp, 500) },
    contact: {
      emails: list(c.emails, 10), phones: list(c.phones, 10), whatsapp: list(c.whatsapp, 10),
      address: str(c.address, 500), hours: str(c.hours, 500),
    },
    currency: cur && /^[A-Z]{3}$/.test(cur) ? cur : null,
  };
}

export function normaliseBrand(raw: any): ExtractedBrand {
  const b = raw?.brand ?? {};
  return {
    brand: {
      personality: str(b.personality, 500), voice: str(b.voice, 500), tone: str(b.tone, 300), style: str(b.style, 300),
      audience: str(b.audience, 500), positioning: str(b.positioning, 500),
      vocabulary: list(b.vocabulary, 12), preferredTerminology: list(b.preferredTerminology, 10),
      forbiddenWords: list(b.forbiddenWords, 10), ctaStyle: str(b.ctaStyle, 300),
      greetingExample: str(b.greetingExample, 300), languages: list(b.languages, 5),
    },
    employeeName: str(raw?.employeeName, 40),
  };
}

export function normaliseGuides(raw: any, pages: ExtractPage[]): ExtractedGuide[] {
  const items = Array.isArray(raw?.guides) ? raw.guides : [];
  const out: ExtractedGuide[] = [];
  for (const g of items) {
    // A guide is a page's facts: one the model cannot place on a page it read is not kept.
    const sourceUrl = source(g?.sourceUrl, pages);
    const facts = list(g?.facts, 80).map((f) => f.slice(0, 600));
    if (!sourceUrl || !facts.length) continue;
    out.push({ title: str(g?.title, 200), facts, sourceUrl });
  }
  return out;
}

// ── merging the batches ──────────────────────────────────────────────────────

const firstOf = <T>(...v: Array<T | null | undefined>): T | null => v.find((x) => x != null) ?? null;
const unionOf = (a: string[], b: string[], cap: number): string[] => {
  const seen = new Set(a.map((x) => x.toLowerCase()));
  return [...a, ...b.filter((x) => !seen.has(x.toLowerCase()) && (seen.add(x.toLowerCase()), true))].slice(0, cap);
};

/** One entry per policy kind: the first batch's terms, filled from later ones; distinct summaries kept, joined. */
export function mergePolicies(lists: ExtractedPolicy[][]): ExtractedPolicy[] {
  const byKind = new Map<PolicyKind, ExtractedPolicy>();
  for (const p of lists.flat()) {
    const had = byKind.get(p.kind);
    if (!had) { byKind.set(p.kind, { ...p, terms: { ...p.terms } }); continue; }
    if (!had.summary.includes(p.summary)) had.summary = `${had.summary}\n${p.summary}`.slice(0, 3000);
    had.sourceUrl = firstOf(had.sourceUrl, p.sourceUrl);
    const a = had.terms, b = p.terms;
    had.terms = {
      windowDays: firstOf(a.windowDays, b.windowDays),
      exchange: a.exchange || b.exchange ? { allowed: firstOf(a.exchange?.allowed, b.exchange?.allowed), how: firstOf(a.exchange?.how, b.exchange?.how) } : null,
      shipping: a.shipping || b.shipping
        ? { times: firstOf(a.shipping?.times, b.shipping?.times), costs: firstOf(a.shipping?.costs, b.shipping?.costs), freeOver: firstOf(a.shipping?.freeOver, b.shipping?.freeOver) }
        : null,
      refund: a.refund || b.refund ? { method: firstOf(a.refund?.method, b.refund?.method), days: firstOf(a.refund?.days, b.refund?.days) } : null,
      warranty: a.warranty || b.warranty ? { months: firstOf(a.warranty?.months, b.warranty?.months) } : null,
    };
  }
  return [...byKind.values()];
}

export function mergeFaq(lists: ExtractedFaq[][], cap: number = FAQ_MAX): ExtractedFaq[] {
  const seen = new Set<string>();
  const out: ExtractedFaq[] = [];
  for (const f of lists.flat()) {
    const k = f.q.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(f);
    if (out.length >= cap) break;
  }
  return out;
}

export function mergeProfiles(list: ExtractedProfile[]): ExtractedProfile {
  const [head, ...rest] = list;
  const out: ExtractedProfile = JSON.parse(JSON.stringify(head));
  for (const r of rest) {
    for (const k of Object.keys(out.profile) as Array<keyof ExtractedProfile["profile"]>) out.profile[k] = firstOf(out.profile[k], r.profile[k]);
    out.contact.emails = unionOf(out.contact.emails, r.contact.emails, 10);
    out.contact.phones = unionOf(out.contact.phones, r.contact.phones, 10);
    out.contact.whatsapp = unionOf(out.contact.whatsapp, r.contact.whatsapp, 10);
    out.contact.address = firstOf(out.contact.address, r.contact.address);
    out.contact.hours = firstOf(out.contact.hours, r.contact.hours);
    out.currency = firstOf(out.currency, r.currency);
  }
  return out;
}

export function mergeBrands(list: ExtractedBrand[]): ExtractedBrand {
  const [head, ...rest] = list;
  const out: ExtractedBrand = JSON.parse(JSON.stringify(head));
  const LISTS: Record<string, number> = { vocabulary: 12, preferredTerminology: 10, forbiddenWords: 10, languages: 5 };
  for (const r of rest) {
    for (const k of Object.keys(out.brand) as Array<keyof ExtractedBrand["brand"]>) {
      const cap = LISTS[k];
      (out.brand as any)[k] = cap ? unionOf((out.brand as any)[k], (r.brand as any)[k], cap) : firstOf((out.brand as any)[k], (r.brand as any)[k]);
    }
    out.employeeName = firstOf(out.employeeName, r.employeeName);
  }
  return out;
}

/** One entry per page: the facts of a page read in parts, together and once each. */
export function mergeGuides(lists: ExtractedGuide[][]): ExtractedGuide[] {
  const byUrl = new Map<string, ExtractedGuide>();
  for (const g of lists.flat()) {
    const had = byUrl.get(g.sourceUrl);
    if (!had) { byUrl.set(g.sourceUrl, { ...g, facts: [...g.facts] }); continue; }
    had.title = firstOf(had.title, g.title);
    had.facts = unionOf(had.facts, g.facts, 240);
  }
  return [...byUrl.values()];
}

// ── the call ─────────────────────────────────────────────────────────────────

async function callBatch(tenantId: string, kind: ExtractKind, lang: string, parts: PagePart[], batch: number, of: number): Promise<any | null> {
  try {
    const resp = await generateResponse({
      tenantId,
      model: getOnboardingScanModel(),
      temperature: 0.1,
      maxTokens: MAX_TOKENS[kind],
      responseFormat: { type: "json_object" },
      metadata: { type: `onboarding_extract_${kind}`, ...(of > 1 ? { batch, batches: of } : {}) },
      messages: [
        {
          role: "system",
          content: `${COMMON(lang)}\n\n${PROMPTS[kind]}${of > 1 ? `\n\nThese pages are batch ${batch} of ${of} from the same site; extract from these pages only.` : ""}`,
        },
        { role: "user", content: `--- PAGES ---\n${corpus(parts)}\n\nReturn the JSON.` },
      ],
    });
    const parsed = JSON.parse(stripFences(resp.content ?? ""));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (err: any) {
    console.warn(`[onboarding-extract] ${kind} batch ${batch}/${of} failed: ${err?.message ?? err}`);
    return null;
  }
}

async function inPool<T, R>(items: T[], size: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]!, i); } };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return out;
}

export async function extractOnboarding(input: {
  tenantId: string;
  kind: ExtractKind;
  locale?: string;
  pages: ExtractPage[];
}): Promise<ExtractResult | null> {
  const pages = input.pages.filter((p) => p && typeof p.url === "string" && typeof p.text === "string" && p.text.trim()).slice(0, MAX_PAGES);
  if (!pages.length) return null;
  const lang = LANG[input.locale || "en"] || "English";
  let batches = batchesOf(pageParts(pages));
  if (batches.length > MAX_BATCHES) {
    console.warn(`[onboarding-extract] ${input.tenantId} ${input.kind}: ${batches.length} batches, reading the first ${MAX_BATCHES}`);
    batches = batches.slice(0, MAX_BATCHES);
  }
  const raws = await inPool(batches, BATCH_CONCURRENCY, (parts, i) => callBatch(input.tenantId, input.kind, lang, parts, i + 1, batches.length));
  // Each batch's sources are checked against the pages that batch read.
  const ok = raws
    .map((raw, i) => ({ raw, read: [...new Map(batches[i]!.map((p) => [p.url, { url: p.url, text: p.text }])).values()] }))
    .filter((b) => b.raw);
  if (!ok.length) return null;
  const meta: ExtractBatches = { total: batches.length, failed: batches.length - ok.length };

  const result: ExtractResult =
    input.kind === "policies" ? { kind: "policies", policies: mergePolicies(ok.map((b) => normalisePolicies(b.raw, b.read))) }
    : input.kind === "faq" ? { kind: "faq", faq: mergeFaq(ok.map((b) => normaliseFaq(b.raw, b.read, FAQ_PER_CALL))) }
    : input.kind === "profile" ? { kind: "profile", ...mergeProfiles(ok.map((b) => normaliseProfile(b.raw))) }
    : input.kind === "brand" ? { kind: "brand", ...mergeBrands(ok.map((b) => normaliseBrand(b.raw))) }
    : { kind: "guides", guides: mergeGuides(ok.map((b) => normaliseGuides(b.raw, b.read))) };
  return withoutWideDashes({ ...result, batches: meta });
}
