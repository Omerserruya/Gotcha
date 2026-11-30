/**
 * WHY the AI could not answer a question on the knowledge-gaps list
 * (Omer 2026-11-30, "why the bot didn't know").
 *
 * The list said WHAT went unanswered. The owner's next question is always
 * "but we know that, why didn't it?", and there are four honest answers:
 *
 *   in_import_not_approved          the answer was mined from the business's
 *                                   imported history and is waiting in the
 *                                   review queue (a PENDING KnowledgeCandidate);
 *   answered_by_person_not_learned  a person on the business side answered it
 *                                   N times in live conversations, and none of
 *                                   it became knowledge;
 *   on_site_not_scanned             a page of the business's own site whose
 *                                   address names the topic was read by the
 *                                   site scan, but nothing from that page is in
 *                                   knowledge;
 *   nowhere                         none of the above: it really is missing.
 *
 * Precedence, when several apply, is the order above: an answer waiting for one
 * click beats an answer a person has to write up, which beats a page somebody
 * has to go and add.
 *
 * ── How a match is decided ──
 * Deterministic word overlap, not embeddings. The list is read by a person on
 * a screen, often, and an embedding per row per read would put a paid call on
 * every page view and send the customers' questions to the embedding provider
 * again for a label. Overlap is measured as the share of the QUESTION's content
 * words found in the other text (not the other way round), so a long customer
 * message that contains the question still matches it. Light stemming: a word
 * matches another when one is a prefix of the other (4+ letters), and a Hebrew
 * word also matches without its one- or two-letter prefix (ו, ה, ב, ל, מ, ש, כ).
 * Tuned for precision: a wrong reason sends the owner to the wrong fix, while a
 * missed one only says "nowhere", which is what the list said before.
 *
 * ── What "on the site" can prove ──
 * The crawl records only the URLs it READ (BusinessDiscovery.crawl.coverage),
 * not the page text and not the links it saw and skipped. So the one provable
 * case is: a page that was read, that no knowledge document is sourced from,
 * whose address words match the question. A page the crawl never reached
 * cannot be known about here, and is never claimed.
 *
 * Read-only. Computed lazily when the list is read and cached per tenant for a
 * few minutes; nothing is stored (UnansweredQuestion has no column for it, and
 * a reason goes stale the moment a candidate is approved anyway).
 */
import { prisma } from "@chatcenter/shared";
import { humanBusinessReplies, toRawVoiceMessage, VOICE_MESSAGE_SELECT } from "./historical-intelligence/brand-voice-input";
import { pairAgentReplies } from "./historical-intelligence/brand-voice";

export const GAP_REASONS = ["in_import_not_approved", "answered_by_person_not_learned", "on_site_not_scanned", "nowhere"] as const;
export type GapReason = (typeof GAP_REASONS)[number];

export type GapReasonDetail =
  | { candidateId: string; topic: string | null }
  | { count: number }
  | { url: string }
  | null;

export interface GapReasonResult {
  reason: GapReason;
  reasonDetail: GapReasonDetail;
}

/** What the reasons are decided from, read once per tenant. */
export interface GapEvidence {
  pendingCandidates: Array<{ id: string; question: string; topic: string | null }>;
  /** The customer message each person-written reply answered. */
  personAnswered: Array<{ customer: string }>;
  /** Pages the site scan read that no knowledge document is sourced from. */
  unscannedPages: string[];
  /** A source could not be read: "nowhere" cannot be claimed. */
  incomplete?: boolean;
}

// ── matching ────────────────────────────────────────────────────────────────

const STOPWORDS = new Set([
  // English
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "do", "does", "did", "can", "could",
  "will", "would", "should", "i", "you", "we", "they", "it", "my", "your", "our", "their", "me",
  "to", "of", "in", "on", "at", "for", "with", "and", "or", "but", "if", "how", "what", "when",
  "where", "who", "why", "which", "that", "this", "there", "please", "hi", "hello", "thanks",
  "much", "many", "any", "have", "has", "get", "from", "about", "need", "want", "know", "tell",
  "yes", "no", "ok", "so", "just", "like", "im", "its", "dont", "also", "some", "not", "us",
  // Hebrew
  "של", "את", "על", "עם", "זה", "זו", "זאת", "יש", "אין", "אני", "אתם", "אתה", "הוא", "היא", "הם",
  "אנחנו", "מה", "איך", "למה", "מתי", "איפה", "כמה", "האם", "לי", "לכם", "לך", "גם", "או", "אבל",
  "כי", "אם", "רק", "כן", "לא", "היי", "הי", "שלום", "תודה", "אפשר", "בבקשה", "עוד", "כל", "מי",
  "שלי", "שלכם", "יהיה", "היה", "אצלכם", "אצל", "הייתי", "רציתי", "לשאול", "אשמח", "טוב",
]);

/** Address words that name no topic: every shop has them. */
const URL_NOISE = new Set([
  "http", "https", "www", "html", "htm", "php", "aspx", "index", "home", "page", "pages", "product",
  "products", "collection", "collections", "category", "categories", "shop", "store", "blog", "blogs",
  "item", "items", "he", "en", "ar", "ru", "il", "com", "co", "net", "org", "amp",
]);

const HE_PREFIX1 = new Set(["ו", "ה", "ב", "ל", "מ", "ש", "כ"]);
const HE_PREFIX2 = new Set(["וה", "וב", "ול", "ומ", "וש", "שה", "שב", "של", "מה", "לה", "בה", "כש"]);

/** One content word, with the forms it may match by. */
type Token = string[];

function forms(word: string): Token {
  const out = [word];
  if (/^[֐-׿]/.test(word)) {
    if (word.length >= 5 && HE_PREFIX2.has(word.slice(0, 2))) out.push(word.slice(2));
    if (word.length >= 4 && HE_PREFIX1.has(word[0]!)) out.push(word.slice(1));
  }
  return out;
}

export function contentTokens(text: string, noise: Set<string> = STOPWORDS): Token[] {
  const seen = new Set<string>();
  const out: Token[] = [];
  for (const w of String(text ?? "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/)) {
    if (w.length < 2 || /^\d+$/.test(w) || noise.has(w) || STOPWORDS.has(w) || seen.has(w)) continue;
    seen.add(w);
    out.push(forms(w));
  }
  return out;
}

function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length < 4 || b.length < 4) return false;
  return a.startsWith(b) || b.startsWith(a);
}

function tokenIn(t: Token, others: Token[]): boolean {
  return others.some((o) => t.some((a) => o.some((b) => sameWord(a, b))));
}

/** How many of the question's words appear in the text. */
export function sharedWords(question: Token[], text: Token[]): number {
  return question.filter((t) => tokenIn(t, text)).length;
}

/**
 * Does `text` carry this question? Half of the question's content words, and at
 * least two of them (one, for a one-word question). Returns the share, or 0.
 */
export function questionMatch(question: Token[], text: Token[]): number {
  if (question.length === 0 || text.length === 0) return 0;
  const shared = sharedWords(question, text);
  if (shared < Math.min(2, question.length)) return 0;
  const share = shared / question.length;
  return share >= 0.5 ? share : 0;
}

/** The words of a page's address, percent-decoded (Hebrew slugs are encoded). */
export function urlTokens(url: string): Token[] {
  let path = url;
  try { path = new URL(url).pathname; } catch { /* a bare path */ }
  try { path = decodeURIComponent(path); } catch { /* keep it encoded */ }
  return contentTokens(path.replace(/[-_/.+]/g, " "), URL_NOISE);
}

/**
 * Does a page's address name this question's topic? Addresses are a few words,
 * so one shared word is enough for a short question and two for a longer one.
 */
export function urlMatch(question: Token[], url: string): boolean {
  const path = urlTokens(url);
  if (question.length === 0 || path.length === 0) return false;
  const shared = sharedWords(question, path);
  return shared >= (question.length >= 4 ? 2 : 1);
}

// ── the decision ────────────────────────────────────────────────────────────

/**
 * The reason for one question, from evidence already read. Pure. Null when no
 * reason was found but a source could not be read: "nowhere" is a claim that
 * every source was looked at, and is never made on a partial read.
 */
export function decideGapReason(question: string, evidence: GapEvidence): GapReasonResult | null {
  const q = contentTokens(question);

  let best: { id: string; topic: string | null; score: number } | null = null;
  for (const c of evidence.pendingCandidates) {
    const score = questionMatch(q, contentTokens(c.question));
    if (score > 0 && (!best || score > best.score)) best = { id: c.id, topic: c.topic, score };
  }
  if (best) return { reason: "in_import_not_approved", reasonDetail: { candidateId: best.id, topic: best.topic } };

  const count = evidence.personAnswered.filter((p) => questionMatch(q, contentTokens(p.customer)) > 0).length;
  if (count > 0) return { reason: "answered_by_person_not_learned", reasonDetail: { count } };

  const page = evidence.unscannedPages.find((u) => urlMatch(q, u));
  if (page) return { reason: "on_site_not_scanned", reasonDetail: { url: page } };

  return evidence.incomplete ? null : { reason: "nowhere", reasonDetail: null };
}

// ── reading the evidence ────────────────────────────────────────────────────

/** Live conversations looked at for a person's answers. */
export const PERSON_ANSWER_WINDOW_DAYS = 90;
/** The most recent messages weighed (both directions, the AI's included). */
export const PERSON_ANSWER_READ_CAP = 10_000;
export const PENDING_CANDIDATE_CAP = 2_000;

export type GapReasonDb = Pick<typeof prisma, "knowledgeCandidate" | "message" | "businessDiscovery" | "knowledgeDocument">;

function normUrl(u: string): string {
  try {
    const x = new URL(u);
    return `${x.host.toLowerCase().replace(/^www\./, "")}${x.pathname.replace(/\/+$/, "")}`;
  } catch {
    return u.trim().replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase();
  }
}

export async function loadGapEvidence(tenantId: string, db: GapReasonDb = prisma, now: Date = new Date()): Promise<GapEvidence> {
  const since = new Date(now.getTime() - PERSON_ANSWER_WINDOW_DAYS * 86_400_000);
  let incomplete = false;
  // Each source fails alone: one unreadable source must not hide the other reasons.
  const safe = async <T>(label: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    try { return await fn(); } catch (err) {
      incomplete = true;
      console.warn(`[gap-reason] ${label} unavailable:`, (err as Error).message);
      return fallback;
    }
  };

  const [pendingCandidates, personAnswered, unscannedPages] = await Promise.all([
    safe("pending candidates", async () => {
      const rows = await db.knowledgeCandidate.findMany({
        where: { tenantId, status: "PENDING" },
        select: { id: true, question: true, topic: true },
        orderBy: { occurrenceCount: "desc" },
        take: PENDING_CANDIDATE_CAP,
      });
      return rows.map((r) => ({ id: r.id, question: r.question, topic: r.topic ?? null }));
    }, [] as GapEvidence["pendingCandidates"]),

    safe("person answers", async () => {
      // LIVE only (the client's default, said out loud): imported history is
      // the candidates' source and is already reason one.
      const rows = await db.message.findMany({
        where: {
          tenantId,
          origin: "LIVE",
          conversationId: { not: null },
          createdAt: { gte: since },
          NOT: [{ body: "" }],
          // A rehearsal is not the business talking to a customer (voice-learn.ts).
          conversation: { is: { isTest: false, NOT: { customerExternalId: { startsWith: "sandbox:" } } } },
        },
        orderBy: { createdAt: "desc" },
        take: PERSON_ANSWER_READ_CAP,
        select: VOICE_MESSAGE_SELECT,
      });
      // The allow-list of a person's writing (inbox email, phone echo), with the
      // app's away/greeting messages and repeated templates left out.
      const input = humanBusinessReplies(rows.map(toRawVoiceMessage));
      return pairAgentReplies([
        ...input.outbound.map((m) => ({ ...m, direction: "OUTBOUND" as const })),
        ...input.inbound.map((m) => ({ ...m, direction: "INBOUND" as const })),
      ]).map((p) => ({ customer: p.customer }));
    }, [] as GapEvidence["personAnswered"]),

    safe("site pages", async () => {
      const discovery = await db.businessDiscovery.findUnique({ where: { tenantId }, select: { crawl: true } });
      const crawl = discovery?.crawl;
      const coverage = crawl && typeof crawl === "object" && !Array.isArray(crawl) ? (crawl as Record<string, unknown>).coverage : null;
      const read = Array.isArray(coverage) ? coverage.filter((u): u is string => typeof u === "string" && !!u.trim()) : [];
      if (read.length === 0) return [] as string[];
      const docs = await db.knowledgeDocument.findMany({
        where: { tenantId, sourceUrl: { not: null } },
        select: { sourceUrl: true },
        take: 5_000,
      });
      const inKnowledge = new Set(docs.map((d) => (d.sourceUrl ? normUrl(d.sourceUrl) : "")).filter(Boolean));
      return read.filter((u) => !inKnowledge.has(normUrl(u)));
    }, [] as string[]),
  ]);

  return { pendingCandidates, personAnswered, unscannedPages, ...(incomplete ? { incomplete: true } : {}) };
}

// ── cached, per tenant ──────────────────────────────────────────────────────

export const GAP_EVIDENCE_TTL_MS = 5 * 60_000;
const CACHE_MAX = 200;
const cache = new Map<string, { at: number; evidence: Promise<GapEvidence> }>();

export function __clearGapReasonCache(): void { cache.clear(); }

function evidenceFor(tenantId: string, db: GapReasonDb, now: Date): Promise<GapEvidence> {
  const hit = cache.get(tenantId);
  if (hit && now.getTime() - hit.at < GAP_EVIDENCE_TTL_MS) return hit.evidence;
  const evidence = loadGapEvidence(tenantId, db, now);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(tenantId, { at: now.getTime(), evidence });
  // A failed or partial read is not cached: the next screen load tries again.
  evidence.then((e) => { if (e.incomplete) cache.delete(tenantId); }, () => cache.delete(tenantId));
  return evidence;
}

/** Reasons for a page of questions, by question id. */
export async function gapReasonsFor(
  tenantId: string,
  questions: Array<{ id: string; question: string }>,
  db: GapReasonDb = prisma,
  now: Date = new Date(),
): Promise<Map<string, GapReasonResult>> {
  const out = new Map<string, GapReasonResult>();
  if (questions.length === 0) return out;
  const evidence = await evidenceFor(tenantId, db, now);
  for (const q of questions) {
    const r = decideGapReason(q.question, evidence);
    if (r) out.set(q.id, r);
  }
  return out;
}
