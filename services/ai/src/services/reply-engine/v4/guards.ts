import { neverSaid } from "../owner-rules";
import type { V4ClaimKind, V4GuardResult, V4ModelOutput } from "./contract";

/**
 * The FOUR guards (spec item 2), and nothing else: no length, style, slash, gender or "not stated" gate. Each returns
 * pass/fail with short machine reasons; the engine gives the model ONE targeted retry with those reasons, then sends a
 * safe answer plus an owner question.
 *   (a) facts: price, stock, order status, date/time, link, product name, "not carried" come from a tool result or a doc
 *   (b) commitments: "reserved", "booked", "we'll call at 15:00" only when an action, a hand-over or an owner question backs them
 *   (c) blocked topics: the business's never-say list
 *   (d) privacy: no other person's phone, email or card number; no internal text
 */

export interface V4Source {
  /** "tool:<n>" or "doc:<id>". */
  id: string;
  kind: "tool" | "doc";
  text: string;
  ok: boolean;
  /** A write that ran (backs a commitment). */
  action?: boolean;
  /** A catalogue or knowledge search. */
  search?: boolean;
  /** For a search: how many results came back; null = it did not return. */
  results?: number | null;
  /** A store search's state (tools.ts): "hit" = a product named like the query came back. */
  searchState?: "hit" | "miss" | "empty" | "unknown" | null;
}

export interface GuardInput {
  output: V4ModelOutput;
  sources: Map<string, V4Source>;
  /** The customer's own messages in this conversation (her own phone or email may be said back). */
  customerTexts: string[];
  /** The business's never-say list (owner rules). */
  never: string[];
  /** The turn ends in a hand-over / an owner question (what may back a commitment). */
  handoff: boolean;
  ownerQuestion: boolean;
}

const FACT_KINDS: ReadonlySet<V4ClaimKind> = new Set(["price", "stock", "order_status", "datetime", "link", "product_name", "not_carried"]);

const norm = (s: string) => String(s ?? "").toLowerCase().replace(/[֑-ׇ]/g, "").replace(/[״"׳']/g, "").replace(/\s+/g, " ").trim();
const numbersIn = (s: string) => (String(s ?? "").replace(/(\d),(\d{3})/g, "$1$2").match(/\d+(?:\.\d+)?/g) ?? []).map((n) => String(Number(n)));
const LINK = /https?:\/\/[^\s<>"'`)]+/giu;
const linkKey = (u: string) => { try { return decodeURI(u); } catch { return u; } };
const keyOf = (u: string) => linkKey(u).toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[/.,!?]+$/, "");

/** A price in the reply: a number next to a currency sign or word. */
const PRICE = /(?:₪\s*\d[\d,]*(?:\.\d+)?|\d[\d,]*(?:\.\d+)?\s*(?:₪|(?:ש["״]?ח|שקל(?:ים)?|nis|ils|usd|dollars?)(?![\p{L}\p{N}]))|\$\s*\d[\d,]*(?:\.\d+)?)/giu;
/** "We don't have / carry / sell it" in the reply. */
const NOT_CARRIED = /(?:אין\s+לנו|לא\s+(?:מוכרים|מחזיקים|קיים|קיימת|קיימים|קיימות)\s*(?:אצלנו|בחנות|במלאי)?|לא\s+מופיע(?:ה|ים|ות)?\s+(?:אצלנו|בחנות|בין\s+המוצרים|בקטלוג)|אין\s+בקטלוג|אין\s+במלאי|לא\s+במלאי|we\s+(?:do\s+not|don['’]t)\s+(?:have|carry|sell|stock)|not\s+(?:in\s+stock|available|in\s+our\s+catalog(?:ue)?)|out\s+of\s+stock)/iu;
/** A promise in the reply. */
const COMMITS = /(?:שמרתי|שריינתי|שריינו|הזמנתי\s+(?:לך|לכם|עבורך)|קבעתי|נחזור\s+אלי(?:ך|יך|כם)|ניצור\s+(?:איתך|איתכם|אתך)\s+קשר|נתקשר\s+אלי(?:ך|יך|כם)|נעדכן\s+(?:אותך|אותכם)|i(?:'ve|\s+have)\s+(?:reserved|booked|held)|we(?:'ll|\s+will)\s+(?:call|get\s+back|contact|update)\s+you)/iu;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE = /(?<!\d)(?:\+?\d[\d\s-]{6,}\d)(?!\d)/g;
const INTERNAL = /(?:owner_question|handoff_reason|\[internal\]|שאלה\s+לבעל(?:ת)?\s+העסק|שאלה\s+לצוות|tool:\d+|doc:[\w-]+)/iu;

function sourceFor(sources: Map<string, V4Source>, id: string | null): V4Source | null {
  if (!id) return null;
  return sources.get(id) ?? null;
}

export function factsGuard(i: GuardInput): V4GuardResult {
  const reasons: string[] = [];
  const reply = String(i.output.reply ?? "");
  const all = [...i.sources.values()];
  const allText = norm(all.map((s) => s.text).join("\n"));
  for (const c of i.output.claims ?? []) {
    if (c.kind === "other") continue;
    if (!FACT_KINDS.has(c.kind) && !c.sourceId) { reasons.push(`${c.kind}:no_source:${String(c.value).slice(0, 40)}`); continue; }
    if (!FACT_KINDS.has(c.kind)) continue;
    const src = sourceFor(i.sources, c.sourceId);
    if (!src || !src.ok) { reasons.push(`${c.kind}:unsourced:${String(c.value).slice(0, 40)}`); continue; }
    if (c.kind === "not_carried" && !(src.search && src.results != null)) { reasons.push(`not_carried:no_returned_search:${String(c.value).slice(0, 40)}`); continue; }
    // The search found a product named like what she asked for: "we don't carry it" contradicts it.
    if (c.kind === "not_carried" && src.searchState === "hit") { reasons.push(`not_carried:search_hit:${String(c.value).slice(0, 40)}`); continue; }
    if (c.kind === "price") {
      const nums = numbersIn(c.value);
      const have = new Set(numbersIn(src.text));
      if (nums.some((n) => !have.has(n))) reasons.push(`price:not_in_source:${String(c.value).slice(0, 40)}`);
    }
  }
  // Facts the reply states without declaring them.
  const declaredPrices = new Set((i.output.claims ?? []).filter((c) => c.kind === "price").flatMap((c) => numbersIn(c.value)));
  for (const m of reply.match(PRICE) ?? []) {
    const nums = numbersIn(m);
    if (nums.some((n) => !declaredPrices.has(n))) reasons.push(`price:undeclared:${m.trim().slice(0, 30)}`);
  }
  const sourceLinks = new Set((allText.match(LINK) ?? []).map(keyOf));
  for (const u of reply.match(LINK) ?? []) {
    if (!sourceLinks.has(keyOf(norm(u)))) reasons.push(`link:unsourced:${u.slice(0, 60)}`);
  }
  if (NOT_CARRIED.test(reply) && !(i.output.claims ?? []).some((c) => c.kind === "not_carried" || c.kind === "stock")) {
    reasons.push("not_carried:undeclared");
  }
  return { guard: "facts", pass: reasons.length === 0, reasons };
}

export function commitmentsGuard(i: GuardInput): V4GuardResult {
  const reasons: string[] = [];
  for (const c of i.output.commitments ?? []) {
    const b = c.backedBy;
    if (b === "handoff" ? i.handoff : b === "owner_question" ? i.ownerQuestion : !!b && !!sourceFor(i.sources, b)?.action && !!sourceFor(i.sources, b)?.ok) continue;
    reasons.push(`commitment:unbacked:${c.kind}`);
  }
  if (COMMITS.test(String(i.output.reply ?? "")) && !(i.output.commitments ?? []).length) reasons.push("commitment:undeclared");
  return { guard: "commitments", pass: reasons.length === 0, reasons };
}

export function blockedTopicsGuard(i: GuardInput): V4GuardResult {
  const hit = neverSaid(i.output.reply, i.never);
  return { guard: "blocked_topics", pass: hit.length === 0, reasons: hit.map((e) => `blocked:${e.slice(0, 40)}`) };
}

export function privacyGuard(i: GuardInput): V4GuardResult {
  const reasons: string[] = [];
  const reply = String(i.output.reply ?? "");
  const known = norm([...i.customerTexts, ...[...i.sources.values()].map((s) => s.text)].join("\n"));
  const digits = (s: string) => s.replace(/\D/g, "");
  const knownDigits = known.replace(/[^\d]/g, " ");
  for (const e of reply.match(EMAIL) ?? []) if (!known.includes(e.toLowerCase())) reasons.push("privacy:email");
  for (const p of reply.match(PHONE) ?? []) {
    const d = digits(p);
    if (d.length >= 13 && d.length <= 19) { reasons.push("privacy:card"); continue; }
    if (d.length >= 7 && !knownDigits.includes(d) && !known.replace(/\D/g, "").includes(d)) reasons.push("privacy:phone");
  }
  if (INTERNAL.test(reply)) reasons.push("privacy:internal");
  return { guard: "privacy", pass: reasons.length === 0, reasons: [...new Set(reasons)] };
}

export function runGuards(i: GuardInput): V4GuardResult[] {
  return [factsGuard(i), commitmentsGuard(i), blockedTopicsGuard(i), privacyGuard(i)];
}

export const guardsPass = (g: V4GuardResult[]) => g.every((x) => x.pass);

/** The one targeted retry's note: what failed, in the model's terms. */
export function retryNote(g: V4GuardResult[]): string {
  const lines = g.filter((x) => !x.pass).flatMap((x) => x.reasons.map((r) => `- ${x.guard}: ${r}`));
  return [
    "Your reply failed these checks. Fix exactly these and nothing else, then call v4_respond again:",
    ...lines,
    "facts: every price, stock state, order status, date or time, link, product name and \"we don't carry\" must cite a tool result (tool:<n>) or a doc (doc:<id>) in claims, with the same value. If you have no source, do not state it: search, or say you will check and set owner_question.",
    "commitments: promise a reservation, a booking or a call only when an action ran, or set status handoff / owner_question and cite it in backedBy.",
    "blocked: never use the business's never-say words.",
    "privacy: never write anyone's phone, email or card number the customer did not give, and never internal notes.",
  ].join("\n");
}
