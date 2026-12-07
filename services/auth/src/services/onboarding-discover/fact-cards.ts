/**
 * Onboarding A (2026-12-06): "what we learned", one fact at a time.
 *
 * Contract agreed with Frontend (frontend-v2 onboarding-v2.ts, cac6b8646 + f7e673791):
 *   GET  /api/onboarding/fact-cards              → { status: preparing|ready|none, cards }
 *   POST /api/onboarding/fact-cards/:id/answer   { verdict, text? } → { card, effect }
 *
 * The cards come from what onboarding already holds, never from a new model call here:
 * - the site scan's policies and opening hours (the discovery row), answered through editLearned, the same writer the
 *   review step uses, so the knowledge document and the employee's policy lines change in one place;
 * - the chat-history import's pending knowledge candidates (the AI service owns them; read and decided through its
 *   routes): a category the site says nothing about gets the chats' top answer as its own card; one the site covers
 *   gets the chats' answer as a detail row on the site's card;
 * - a "missing" card for shipping, returns, hours and payments when nothing was found for them.
 *
 * Answers, and a snapshot of each answered card, are kept on the discovery row (knowledge.factAnswers): an approved
 * candidate leaves the pending list, and its card must still be there on a reload. No migration.
 *
 * Statements and labels are in the scan's language (what the knowledge documents are written in).
 *
 * Owner rules (2026-12-06): the free text of an answer (any verdict) that is really a RULE for the AI employee
 * ("never promise delivery dates", "always hand refunds to a person") also becomes one of the employee's rules. The
 * AI service decides (POST /api/internal/onboarding/classify-rule, the only model call, fail safe: not a rule) and
 * writes it (POST /api/internal/onboarding/employee-rule, once, by normalized text). The fact is saved as before.
 * The rule is kept on the saved answer (factAnswers[cardId].rule = { type, text }; null = read and not a rule;
 * absent = not read), which is also where go-live finds it when there was no employee yet. A later answer with
 * other text replaces the card's rule (or removes it); the same text is not read again and never adds it twice.
 *
 * Filed by its words (2026-12-07, Smoovee dev walk): the same read names the text's topic. A correction whose topic
 * is another category than the card's (a delivery-time instruction typed on the returns card) does not replace the
 * card's knowledge: it is written as a document of its own (key fact:note:<cardId>, titled by its topic), and the
 * card's knowledge stays as it was. A later on-topic answer on that card takes that document away. Topic unknown
 * (no read, an error, "other") means the card's topic, as before.
 *
 * effect.rule, always present:
 *   "created"  the answer's text is a rule and it is on the employee now (new, or already there from this card);
 *   "pending"  the text is a rule and there is no employee yet: go-live applies it;
 *   "updated"  no rule in the text; the employee's policy lines were rewritten from the policies (as before);
 *   "none"     nothing changed on the employee.
 */
import { prisma } from "@chatcenter/shared";
import { aiInternal, ensureWebsiteKb, ONBOARDING_STATUSES, tr, writeDoc, type AiCall } from "./learn";
import { editLearned, LearnedEditRefused, removeDoc, scanLanguage } from "./learned";
import { isLive, readJob } from "./job-store";

export const FACT_CATEGORIES = ["shipping", "returns", "exchange", "hours", "payments", "warranty", "sizes", "contact", "other"] as const;
export type FactCategory = (typeof FACT_CATEGORIES)[number];
export type FactVerdict = "confirmed" | "rejected" | "corrected";
export const FACT_TEXT_MAX = 2000;
export const MAX_CARDS = 8;
const MAX_DETAILS = 4;
/** The categories a missing card asks about, in this order (Omer's default via the Supervisor). */
export const MISSING_ORDER: FactCategory[] = ["shipping", "returns", "hours", "payments"];
/** Order among the site's own cards when the chats say nothing about demand. */
const SITE_ORDER: FactCategory[] = ["shipping", "returns", "exchange", "hours", "payments", "warranty", "sizes", "contact", "other"];
/** Import stages before the knowledge candidates exist. */
const IMPORT_RUNNING = new Set(["SOURCE_SYNCING", "SOURCE_COMPLETE", "INGESTING", "IDENTITY_RESOLUTION", "CUSTOMER_LEARNING", "KNOWLEDGE_EXTRACTION", "KNOWLEDGE_CLUSTERING"]);

export interface FactCard {
  id: string;
  category: FactCategory;
  order: number;
  statement: string;
  details: Array<{ label: string; value: string }>;
  source: { kind: "website" | "shopify" | "woocommerce" | "upload" | "history"; url: string | null; title: string | null } | null;
  missing: boolean;
  answer: { verdict: FactVerdict; text: string | null; at: string } | null;
}
export interface FactEffect { knowledge: "written" | "removed" | "unchanged"; rule: "created" | "updated" | "none" | "pending" }
export interface OwnerRule { type: "never" | "handover"; text: string }
interface Stored {
  verdict: FactVerdict; text: string | null; at: string; card: FactCard; documentId?: string | null; rule?: OwnerRule | null;
  /** The text's topic as read with the rule (absent: not read). */
  topic?: FactCategory | null;
  /** Set when the answer was filed under its own topic instead of the card's. */
  offTopic?: FactCategory | null;
}

export class FactAnswerRefused extends Error {
  constructor(readonly code: "TEXT_REQUIRED" | "TEXT_TOO_LONG" | "CARD_NOT_FOUND" | "ONBOARDING_DONE" | "VERDICT_INVALID" | "NOT_LEARNED", readonly status: number) {
    super(code);
    this.name = "FactAnswerRefused";
  }
}

const obj = (v: unknown): Record<string, any> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {});
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** A scanned policy kind → a card category. Pure. */
export function policyCategory(kind: string): FactCategory {
  if (kind === "shipping" || kind === "exchange" || kind === "warranty") return kind;
  if (kind === "returns" || kind === "refund") return "returns";
  return "other";
}
/** An import candidate category → a card category. Pure. */
export function candidateCategory(c: string | null | undefined): FactCategory {
  switch (c) {
    case "SHIPPING_AND_DELIVERY": return "shipping";
    case "RETURNS_AND_CANCELLATION": return "returns";
    case "ORDERING_AND_PAYMENT": return "payments";
    case "LOCATION_AND_HOURS": return "hours";
    default: return "other";
  }
}

/**
 * Where a policy came from, as the card says it. "pasted" and "upload:<file>" are the owner's own words. Pure.
 * `platform` is the store the tenant has CONNECTED (connectedStore), never the platform the scan detected: a card
 * saying "from WooCommerce" for a workspace with no store connected was wrong (Frontend, 2026-12-07).
 */
export function policySource(sourceUrl: unknown, platform: string | null): FactCard["source"] {
  const s = str(sourceUrl);
  if (s.startsWith("upload:")) return { kind: "upload", url: null, title: s.slice(7) || null };
  if (s === "pasted") return { kind: "upload", url: null, title: null };
  if (/^https?:\/\//i.test(s)) {
    const kind = platform === "shopify" || platform === "woocommerce" ? platform : "website";
    return { kind, url: s, title: null };
  }
  return null;
}

/** The store's connected platform, for the card's source: shopify or woocommerce when one is CONNECTED, else null. */
export async function connectedStore(tenantId: string): Promise<"shopify" | "woocommerce" | null> {
  try {
    const row = await prisma.tenantIntegration.findFirst({
      where: { tenantId, status: "CONNECTED", integration: { slug: { in: ["shopify", "woocommerce"] } } },
      select: { integration: { select: { slug: true } } },
      orderBy: { createdAt: "asc" },
    });
    const slug = row?.integration?.slug;
    return slug === "shopify" || slug === "woocommerce" ? slug : null;
  } catch {
    return null;
  }
}

/** A plain amount ("347", 347, "₪30", "30 ש\"ח") as money in the scan's language; anything else as written. Pure. */
export function moneyValue(v: unknown, lang: string, currency: string = "ILS"): string {
  const raw = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
  const m = /^(?:₪|ils|nis)?\s*(\d+(?:[.,]\d{1,2})?)\s*(?:₪|ש"ח|ש״ח|שח|ils|nis|shekels?|שקלים?)?$/i.exec(raw);
  if (!m) return raw;
  const n = Number(m[1]!.replace(",", "."));
  if (!Number.isFinite(n)) return raw;
  const code = /^[A-Z]{3}$/.test(currency) ? currency : "ILS";
  try {
    return new Intl.NumberFormat(lang === "he" ? "he-IL" : "en-IL", { style: "currency", currency: code, minimumFractionDigits: 0, maximumFractionDigits: 2 })
      .format(n)
      .replace(/[\u200e\u200f]/g, "")
      .replace(/\u00a0/g, " ");
  } catch {
    return raw;
  }
}

/** A policy's terms as label/value rows, in the scan's language (the review step's own labels). Pure. */
export function termDetails(terms: unknown, lang: string, currency?: string | null): FactCard["details"] {
  const t = tr(lang);
  const x = obj(terms);
  const rows: FactCard["details"] = [];
  const add = (label: string | undefined, v: unknown, money = false) => {
    if (v === null || v === undefined || v === "") return;
    const value = typeof v === "boolean" ? (v ? t.yes : t.no) : money ? moneyValue(v, lang, currency ?? undefined) : String(v).trim();
    if (label && value) rows.push({ label, value });
  };
  add(t.window, x.windowDays);
  add(t.exchangeAllowed, obj(x.exchange).allowed);
  add(t.how, obj(x.exchange).how);
  add(t.times, obj(x.shipping).times);
  add(t.costs, obj(x.shipping).costs, true);
  add(t.freeOver, obj(x.shipping).freeOver, true);
  add(t.refundMethod, obj(x.refund).method);
  add(t.refundDays, obj(x.refund).days);
  add(t.months, obj(x.warranty).months);
  return rows;
}

interface Candidate { id: string; category: string | null; question: string; answer: string; customerCount: number; occurrenceCount: number; requiresLiveLookup?: boolean; alreadyCoveredBy?: unknown }

/** The newest import's pending candidates, and whether it is still working. Never throws. */
async function importState(tenantId: string, ai: AiCall): Promise<{ running: boolean; exists: boolean; candidates: Candidate[] }> {
  const list = await ai(tenantId, "GET", "/api/historical-imports");
  const latest = list.ok && Array.isArray(list.body?.imports) ? list.body.imports[0] : null;
  if (!latest?.id) return { running: false, exists: false, candidates: [] };
  const running = IMPORT_RUNNING.has(String(latest.status));
  const r = await ai(tenantId, "GET", `/api/historical-imports/${encodeURIComponent(latest.id)}/candidates?status=PENDING`);
  const candidates: Candidate[] = r.ok && Array.isArray(r.body?.candidates) ? r.body.candidates : [];
  // A fact the AI must look up live (an order, a slot) is not a card; an answer the knowledge already has is not either.
  return { running, exists: true, candidates: candidates.filter((c) => c && c.id && str(c.answer) && !c.requiresLiveLookup && !c.alreadyCoveredBy) };
}

/**
 * The cards, by order. Pure: the discovery row's parts, the pending candidates, the stored answers.
 * Ordering: categories the customers ask about most (summed customers over candidates) first; then the site's own
 * order; then the missing cards in MISSING_ORDER. At most MAX_CARDS.
 */
export function buildCards(input: {
  policies: any[];
  hours: string | null;
  platform: string | null;
  candidates: Candidate[];
  answers: Record<string, Stored>;
  lang: string;
  /** The store's currency when the scan found one (ISO code); ILS otherwise. */
  currency?: string | null;
}): FactCard[] {
  const t = tr(input.lang);
  const demand = new Map<FactCategory, number>();
  for (const c of input.candidates) {
    const cat = candidateCategory(c.category);
    demand.set(cat, (demand.get(cat) ?? 0) + Math.max(1, Number(c.customerCount) || 0));
  }
  const byCat = new Map<FactCategory, Candidate[]>();
  for (const c of [...input.candidates].sort((a, b) => (b.customerCount - a.customerCount) || (b.occurrenceCount - a.occurrenceCount))) {
    const cat = candidateCategory(c.category);
    byCat.set(cat, [...(byCat.get(cat) ?? []), c]);
  }
  const found: FactCard[] = [];
  const covered = new Set<FactCategory>();
  const usedCandidates = new Set<string>();
  const chatsRow = (cat: FactCategory) => {
    const top = byCat.get(cat)?.[0];
    if (!top || cat === "other") return null;
    usedCandidates.add(top.id);
    return { label: t.chatsSay!, value: str(top.answer) };
  };
  const card = (c: Omit<FactCard, "order" | "answer" | "missing"> & { missing?: boolean }): FactCard => ({ ...c, missing: !!c.missing, order: 0, answer: null });

  for (const p of input.policies) {
    if (!p?.kind || !str(p.summary)) continue;
    const category = policyCategory(String(p.kind));
    covered.add(category);
    // The chats' answer, when they have one for this category, takes the last of the 4 rows.
    const chats = chatsRow(category);
    const details = [...termDetails(p.terms, input.lang, input.currency).slice(0, chats ? MAX_DETAILS - 1 : MAX_DETAILS), ...(chats ? [chats] : [])];
    found.push(card({ id: `policy:${p.kind}`, category, statement: str(p.summary), details, source: policySource(p.sourceUrl, input.platform) }));
  }
  if (input.hours) {
    covered.add("hours");
    const chats = chatsRow("hours");
    found.push(card({ id: "hours", category: "hours", statement: input.hours, details: chats ? [chats] : [], source: { kind: "website", url: null, title: null } }));
  }
  // The chats' own cards: a category the site said nothing about, its most asked answer; "other" by how often asked.
  for (const [cat, list] of byCat) {
    if (covered.has(cat) && cat !== "other") continue;
    for (const c of cat === "other" ? list : list.slice(0, 1)) {
      if (usedCandidates.has(c.id)) continue;
      found.push(card({
        id: `chat:${c.id}`, category: cat, statement: str(c.answer),
        details: str(c.question) ? [{ label: t.q!, value: str(c.question) }] : [],
        source: { kind: "history", url: null, title: null },
      }));
      if (cat !== "other") covered.add(cat);
    }
  }
  // Every answered card stays, as it was answered when its source is gone (an approved candidate is no longer pending,
  // a "wrong" on the hours emptied them). Added BEFORE the sort, so it keeps its place instead of falling to the end.
  const ids = new Set(found.map((c) => c.id));
  for (const [id, s] of Object.entries(input.answers)) {
    if (!ids.has(id) && s?.card) { found.push({ ...s.card }); ids.add(id); if (s.card.missing) covered.add(s.card.category); }
  }
  const rank = (c: FactCard) => [-(demand.get(c.category) ?? 0), SITE_ORDER.indexOf(c.category), c.source?.kind === "history" ? 1 : 0] as const;
  found.sort((a, b) => {
    const x = rank(a), y = rank(b);
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  });

  const missing = MISSING_ORDER.filter((cat) => !covered.has(cat) && !found.some((c) => c.category === cat))
    .map((cat) => card({ id: `missing:${cat}`, category: cat, statement: "", details: [], source: null, missing: true }));

  // Order is by importance, answered or not, so a reload starts where the owner left off.
  const all = [...found, ...missing].slice(0, MAX_CARDS);
  return all.map((c, i) => {
    const s = input.answers[c.id];
    return { ...c, order: i + 1, answer: s ? { verdict: s.verdict, text: s.text, at: s.at } : null };
  });
}

async function discoveryParts(tenantId: string) {
  const d = await prisma.businessDiscovery.findUnique({ where: { tenantId }, select: { knowledge: true, communication: true, business: true } });
  if (!d) return null;
  const knowledge = obj(d.knowledge);
  const structured = obj(knowledge.structured);
  const currency = obj(obj(obj(d.business).productsSummary).priceRange).currency;
  return {
    knowledge,
    policies: Array.isArray(structured.policies) ? structured.policies : [],
    hours: str(obj(obj(d.communication).contact).hours) || null,
    // The connected store, not the scan's detected platform.
    platform: await connectedStore(tenantId),
    currency: typeof currency === "string" ? currency.toUpperCase() : null,
    answers: obj(knowledge.factAnswers) as Record<string, Stored>,
  };
}

/** GET: the cards and whether the scan or the import is still preparing them. */
export async function readFactCards(tenantId: string, ai: AiCall = aiInternal): Promise<{ status: "preparing" | "ready" | "none"; cards: FactCard[] }> {
  const [parts, job, imp] = await Promise.all([
    discoveryParts(tenantId),
    readJob(tenantId).catch(() => null),
    importState(tenantId, ai),
  ]);
  if (isLive(job)) return { status: "preparing", cards: [] };
  if (!parts) return { status: imp.exists ? "preparing" : "none", cards: [] };
  const lang = await scanLanguage(tenantId);
  const cards = buildCards({ policies: parts.policies, hours: parts.hours, platform: parts.platform, currency: parts.currency, candidates: imp.candidates, answers: parts.answers, lang });
  // The import is still reading the chats and the site gave nothing to ask about yet: worth the wait.
  if (imp.running && !cards.some((c) => !c.missing)) return { status: "preparing", cards: [] };
  return { status: "ready", cards };
}

async function saveAnswer(tenantId: string, id: string, stored: Stored): Promise<void> {
  const d = await prisma.businessDiscovery.findUnique({ where: { tenantId }, select: { knowledge: true } });
  const knowledge = obj(d?.knowledge);
  await prisma.businessDiscovery.update({
    where: { tenantId },
    data: { knowledge: { ...knowledge, factAnswers: { ...obj(knowledge.factAnswers), [id]: stored } } as any },
  });
}

const syncRule = (r: any): FactEffect["rule"] => (r?.employeeSync === "updated" ? "updated" : "none");

const asRule = (v: any): OwnerRule | null =>
  v && (v.type === "never" || v.type === "handover") && typeof v.text === "string" && v.text.trim() ? { type: v.type, text: v.text.trim() } : null;

const asTopic = (v: unknown): FactCategory | null =>
  typeof v === "string" && (FACT_CATEGORIES as readonly string[]).includes(v) ? (v as FactCategory) : null;

/** Categories one card covers for another: a returns card answers about exchanges too. */
const SAME_SUBJECT: FactCategory[][] = [["returns", "exchange"]];

/** The topic a correction belongs under instead of the card's, or null when it is the card's own (or unknown). Pure. */
export function offTopicOf(topic: FactCategory | null | undefined, cardCategory: FactCategory): FactCategory | null {
  if (!topic || topic === "other" || cardCategory === "other" || topic === cardCategory) return null;
  if (SAME_SUBJECT.some((g) => g.includes(topic) && g.includes(cardCategory))) return null;
  return topic;
}

/**
 * The answer's text read by the AI service: the rule in it, and its topic. Never throws.
 * rule: what to keep on the saved answer (undefined when it could not be read: the next answer reads it again).
 * The same text as last time is not read again.
 */
export async function readOwnerText(
  tenantId: string,
  input: { text: string; before: Stored | undefined; lang: () => Promise<string> },
  ai: AiCall,
): Promise<{ rule: OwnerRule | null | undefined; topic: FactCategory | null | undefined }> {
  if (!input.text) return { rule: null, topic: null };
  if (input.before?.text === input.text && input.before.rule !== undefined) {
    return { rule: asRule(input.before.rule), topic: input.before.topic === undefined ? undefined : asTopic(input.before.topic) };
  }
  const r = await ai(tenantId, "POST", "/api/internal/onboarding/classify-rule", { text: input.text, language: await input.lang().catch(() => null) });
  const v = r.ok ? r.body?.data : null;
  if (!v || v.source === "error") return { rule: undefined, topic: undefined };
  return { rule: v.isRule === true ? asRule(v.rule) : null, topic: v.source === "model" ? asTopic(v.topic) : null };
}

/**
 * The answer's text as a rule for the employee, through the AI service. Never throws.
 * applied: "created" when it is on the employee, "pending" when there is no employee yet, null otherwise.
 */
export async function ownerRule(
  tenantId: string,
  input: { text: string; before: Stored | undefined; lang: () => Promise<string>; read?: { rule: OwnerRule | null | undefined } },
  ai: AiCall,
): Promise<{ rule: OwnerRule | null | undefined; applied: "created" | "pending" | null }> {
  const previous = asRule(input.before?.rule);
  const rule = (input.read ?? (await readOwnerText(tenantId, input, ai))).rule;
  if (!rule && !previous) return { rule, applied: null };
  const w = await ai(tenantId, "POST", "/api/internal/onboarding/employee-rule", {
    ...(rule ? { rule } : {}),
    ...(previous ? { replaces: previous.text } : {}),
  });
  const result = w.ok ? String(w.body?.data?.result ?? "") : "";
  if (!rule) return { rule, applied: null };
  return { rule, applied: result === "created" || result === "exists" ? "created" : result === "no_employee" ? "pending" : null };
}

/** POST: one answer. A later answer replaces the earlier one, in the knowledge too. */
export async function answerFactCard(
  tenantId: string,
  cardId: string,
  input: { verdict?: unknown; text?: unknown },
  ai: AiCall = aiInternal,
): Promise<{ card: FactCard; effect: FactEffect }> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { status: true } });
  if (!tenant || !ONBOARDING_STATUSES.includes(String(tenant.status))) throw new FactAnswerRefused("ONBOARDING_DONE", 409);
  const verdict = input.verdict as FactVerdict;
  if (!["confirmed", "rejected", "corrected"].includes(verdict)) throw new FactAnswerRefused("VERDICT_INVALID", 400);
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (verdict === "corrected" && !text) throw new FactAnswerRefused("TEXT_REQUIRED", 400);
  if (text.length > FACT_TEXT_MAX) throw new FactAnswerRefused("TEXT_TOO_LONG", 400);

  const view = await readFactCards(tenantId, ai);
  const card = view.cards.find((c) => c.id === cardId);
  if (!card) throw new FactAnswerRefused("CARD_NOT_FOUND", 404);
  // A missing card is only told (Frontend offers no Right or Wrong on it).
  if (card.missing && verdict !== "corrected") throw new FactAnswerRefused("TEXT_REQUIRED", 400);
  const parts = await discoveryParts(tenantId);
  if (!parts) throw new FactAnswerRefused("NOT_LEARNED", 404);
  const before = parts.answers[cardId];

  let effect: FactEffect = { knowledge: "unchanged", rule: "none" };
  let documentId: string | null | undefined = before?.documentId;
  const edit = async (e: Parameters<typeof editLearned>[1]) => {
    try { return await editLearned(tenantId, e, ai); } catch (err) {
      if (err instanceof LearnedEditRefused && err.code === "NOT_FOUND") return null;
      throw err;
    }
  };

  // The text is read first: the rule in it, and what it is about, which decides where a correction is filed.
  const read = await readOwnerText(tenantId, { text, before, lang: () => scanLanguage(tenantId) }, ai);
  const offTopic = verdict === "corrected" ? offTopicOf(read.topic, card.category) : null;
  const noteKey = `fact:note:${cardId}`;
  if (offTopic) {
    // Filed by its words: its own document, the card's knowledge left as it was.
    const lang = await scanLanguage(tenantId);
    const kbId = await ensureWebsiteKb(tenantId);
    const t = tr(lang);
    await writeDoc(tenantId, kbId, { key: noteKey, title: t[offTopic] ?? t.other!, content: text, sourceUrl: null }, ai);
    effect.knowledge = "written";
  } else if (before?.offTopic) {
    await removeDoc(tenantId, await ensureWebsiteKb(tenantId), noteKey, ai);
  }

  if (offTopic) {
    // nothing more on the card's own knowledge
  } else if (cardId.startsWith("policy:")) {
    const kind = cardId.slice(7);
    if (verdict === "rejected") {
      const r = await edit({ section: "policies", id: kind, remove: true });
      effect = { knowledge: r ? "removed" : "unchanged", rule: syncRule(r) };
    } else if (verdict === "corrected") {
      const exists = parts.policies.some((p: any) => p?.kind === kind);
      // The owner's words are the policy: the summary replaced, or (after a "wrong") the policy pasted back.
      const r = await edit(exists ? { section: "policies", id: kind, value: { summary: text } } : { section: "policies", id: kind, value: { text } });
      effect = { knowledge: "written", rule: syncRule(r) };
    } else if (!parts.policies.some((p: any) => p?.kind === kind) && before?.card) {
      // "Right" after "wrong": the statement as it was shown is the owner's again.
      const r = await edit({ section: "policies", id: kind, value: { text: before.card.statement } });
      effect = { knowledge: "written", rule: syncRule(r) };
    }
  } else if (cardId === "hours" || cardId === "missing:hours") {
    if (verdict === "rejected") { await edit({ section: "contact", value: { hours: "" } }); effect.knowledge = "removed"; }
    else if (verdict === "corrected") { await edit({ section: "contact", value: { hours: text } }); effect.knowledge = "written"; }
    else if (!parts.hours && before?.card?.statement) { await edit({ section: "contact", value: { hours: before.card.statement } }); effect.knowledge = "written"; }
  } else if (cardId === "missing:shipping" || cardId === "missing:returns") {
    const r = await edit({ section: "policies", id: cardId.slice(8), value: { text } });
    effect = { knowledge: "written", rule: syncRule(r) };
  } else if (cardId === "missing:payments") {
    const lang = await scanLanguage(tenantId);
    const kbId = await ensureWebsiteKb(tenantId);
    await writeDoc(tenantId, kbId, { key: "fact:payments", title: tr(lang).payments!, content: text, sourceUrl: null }, ai);
    effect.knowledge = "written";
  } else if (cardId.startsWith("chat:")) {
    const candidateId = cardId.slice(5);
    const content = verdict === "corrected" ? text : card.statement;
    if (!before) {
      // The first answer decides the suggestion in the import, through the AI service's own approve / reject.
      if (verdict === "rejected") {
        await ai(tenantId, "POST", `/api/historical-imports/candidates/${encodeURIComponent(candidateId)}/reject`, {});
      } else {
        const r = await ai(tenantId, "POST", `/api/historical-imports/candidates/${encodeURIComponent(candidateId)}/approve`, verdict === "corrected" ? { answer: text } : {});
        documentId = r.ok ? (r.body?.documentId ?? null) : null;
        if (r.ok) effect.knowledge = "written";
      }
    } else {
      // A later answer: the knowledge follows it. The document the approval made goes; the owner's answer is kept
      // as an onboarding document of its own (rewritten in place on the next answer).
      if (documentId) {
        const doc = await prisma.knowledgeDocument.findFirst({ where: { id: documentId, tenantId }, select: { knowledgeBaseId: true } });
        if (doc) await ai(tenantId, "DELETE", `/api/knowledge-bases/${encodeURIComponent(doc.knowledgeBaseId)}/documents/${encodeURIComponent(documentId)}`);
        documentId = null;
      }
      const lang = await scanLanguage(tenantId);
      const kbId = await ensureWebsiteKb(tenantId);
      if (verdict === "rejected") {
        await removeDoc(tenantId, kbId, `fact:${candidateId}`, ai);
        effect.knowledge = before.verdict === "rejected" ? "unchanged" : "removed";
      } else {
        const question = card.details.find((d) => d.label === tr(lang).q)?.value;
        await writeDoc(tenantId, kbId, { key: `fact:${candidateId}`, title: question || tr(lang).faq!, content: question ? `${tr(lang).q}: ${question}\n${tr(lang).a}: ${content}` : content, sourceUrl: null }, ai);
        effect.knowledge = "written";
      }
    }
  }

  // The text as a rule for the employee, after the knowledge (a rule never stops a fact from being saved).
  const owner = await ownerRule(tenantId, { text, before, lang: () => scanLanguage(tenantId), read }, ai);
  if (owner.applied) effect = { ...effect, rule: owner.applied };

  const at = new Date().toISOString();
  const shown: FactCard = { ...card, answer: null };
  await saveAnswer(tenantId, cardId, {
    verdict, text: text || null, at, card: shown, documentId: documentId ?? null,
    ...(owner.rule !== undefined ? { rule: owner.rule } : {}),
    ...(read.topic !== undefined ? { topic: read.topic } : {}),
    offTopic,
  });
  const after = (await readFactCards(tenantId, ai)).cards.find((c) => c.id === cardId) ?? { ...shown };
  return { card: { ...after, answer: { verdict, text: text || null, at } }, effect };
}
