/**
 * The business's language: the one language everything GOTCHA generates into its knowledge is written in (Omer
 * 2026-11-25: labels, headings, summaries, generated questions and answers, voice notes; no English scaffolding).
 *
 * Resolved once per tenant, in this order:
 *   1. the majority language of the business's own text: its profile (name, description), its knowledge documents and
 *      the customer questions its imports found. Enough letters to count (MIN_LETTERS), else no answer from it.
 *   2. the workspace's system language (Tenant.defaultLocale).
 *   3. English.
 * Not the language of the page the owner happens to be browsing: a Hebrew business seen through /en/ is still Hebrew.
 * Cached per tenant for CACHE_MS; a failed read is not cached.
 */
import { prisma } from "@chatcenter/shared";

export type BusinessLang = "he" | "en";
export const BUSINESS_LANG_NAMES: Record<BusinessLang, string> = { he: "Hebrew", en: "English" };
/** Letters needed before the business's own text decides. */
export const MIN_LETTERS = 200;
/**
 * The share of Hebrew letters that makes a business Hebrew (2026-11-25, dev report: a Hebrew workspace's content was
 * 2648 Hebrew letters to 3991 Latin, its product names in English). An English business has next to no Hebrew; a
 * Hebrew one with an English catalogue still has plenty.
 */
export const HEBREW_SHARE = 0.2;
export const CACHE_MS = 10 * 60 * 1000;
const DOCS = 30;
const DOC_CHARS = 2000;
const QUESTIONS = 50;

/** The language of these texts by letters, or null below `min` letters: Hebrew at `heShare` of the letters or more. */
export function majorityLanguage(texts: Array<string | null | undefined>, min = MIN_LETTERS, heShare = 0.5): BusinessLang | null {
  let he = 0;
  let en = 0;
  for (const t of texts) {
    const s = String(t ?? "");
    he += (s.match(/[֐-׿]/g) ?? []).length;
    en += (s.match(/[A-Za-z]/g) ?? []).length;
  }
  if (he + en < min) return null;
  return he >= heShare * (he + en) ? "he" : "en";
}

/** The language one short text is written in: Hebrew when it has Hebrew letters at least as many as Latin ones. */
export function textLanguage(...texts: Array<string | null | undefined>): BusinessLang {
  return majorityLanguage(texts, 1) ?? "en";
}

/**
 * A stored locale as he or en, else null (2026-11-25, prod: default_locale "English" for GOTCHA, "Hebrew" for Mineraz).
 * A code, a region code, the English or the Hebrew name; anything else is unknown, never a guess of English.
 */
export const localeLanguage = (locale: unknown): BusinessLang | null => {
  const l = String(locale ?? "").trim().toLowerCase();
  if (!l) return null;
  if (/^(he|iw)([-_].*)?$/.test(l) || l === "hebrew" || l === "עברית") return "he";
  if (/^en([-_].*)?$/.test(l) || l === "english" || l === "אנגלית") return "en";
  return null;
};

export interface BusinessLanguageSource {
  profile(tenantId: string): Promise<{ organizationName?: string | null; businessDescription?: string | null } | null>;
  documents(tenantId: string): Promise<string[]>;
  questions(tenantId: string): Promise<string[]>;
  defaultLocale(tenantId: string): Promise<string | null>;
}

const prismaSource: BusinessLanguageSource = {
  profile: (tenantId) => prisma.businessProfile.findUnique({ where: { tenantId }, select: { organizationName: true, businessDescription: true } }),
  documents: async (tenantId) =>
    (await prisma.knowledgeDocument.findMany({ where: { tenantId }, select: { content: true }, orderBy: { updatedAt: "desc" }, take: DOCS }))
      .map((d: any) => String(d.content ?? "").slice(0, DOC_CHARS)),
  questions: async (tenantId) =>
    (await prisma.knowledgeCandidate.findMany({ where: { tenantId }, select: { question: true }, orderBy: { createdAt: "desc" }, take: QUESTIONS }))
      .map((c: any) => String(c.question ?? "")),
  defaultLocale: async (tenantId) => (await prisma.tenant.findUnique({ where: { id: tenantId }, select: { defaultLocale: true } }))?.defaultLocale ?? null,
};

const cache = new Map<string, { lang: BusinessLang; at: number }>();
export const clearBusinessLanguageCache = () => cache.clear();

export async function businessLanguage(tenantId: string, source: BusinessLanguageSource = prismaSource, now = Date.now()): Promise<BusinessLang> {
  const hit = cache.get(tenantId);
  if (hit && now - hit.at < CACHE_MS) return hit.lang;
  try {
    const [profile, docs, questions] = await Promise.all([source.profile(tenantId), source.documents(tenantId), source.questions(tenantId)]);
    const own = majorityLanguage([profile?.organizationName, profile?.businessDescription, ...docs, ...questions], MIN_LETTERS, HEBREW_SHARE);
    const lang = own ?? localeLanguage(await source.defaultLocale(tenantId)) ?? "en";
    cache.set(tenantId, { lang, at: now });
    return lang;
  } catch (err: any) {
    console.warn(`[business-language] ${tenantId}: ${err?.message ?? err}; trying the workspace language`);
    return localeLanguage(await source.defaultLocale(tenantId).catch(() => null)) ?? "en";
  }
}

/**
 * The language GOTCHA answers the business's own people in (the Copilot, the command bar; Omer 2026-11-26: the Copilot
 * answered a Hebrew owner in English): the person's own interface language (User.locale, set by PUT /me/locale), else
 * the business's language. Never the page's (a browser on /en/ is no choice), never English by default.
 */
export async function ownerLanguage(tenantId: string, userId: string | null | undefined, db: any = prisma): Promise<BusinessLang> {
  if (userId) {
    // Best-effort: a failed read (or none) falls through to the business's language.
    const u = await (async () => db.user.findFirst({ where: { id: userId, tenantId }, select: { locale: true } }))().catch(() => null);
    const own = localeLanguage(u?.locale);
    if (own) return own;
  }
  return businessLanguage(tenantId).catch(() => "en" as BusinessLang);
}
