/**
 * Read results (item 6): a read's rows as one table-shaped block the screen
 * can draw, beside the cards the read already makes (those stay as they are):
 *   { type: "read_result", id, sourceId, kind, title, columns: [{ key, label, type }],
 *     rows: [{ cells: { [key]: string | number | null }, linkPath? }], moreLinkPath? }
 * Built from the read's own blocks, so the table says exactly what the cards say.
 */
import { prisma, REAL_CONVERSATION, type Viewer } from "@chatcenter/shared";
import { whereOf, tenantTimeZone, normalizeQuery, LIST_SHOWN_AS, NO_CARD, cardsOf } from "../assistant-query.service";

type Locale = "he" | "en";
export type ReadKind = "conversations" | "customers" | "orders" | "top_questions";
export interface ReadColumn { key: string; label: string; type: "text" | "number" | "date" }
export interface ReadRow { cells: Record<string, string | number | null>; linkPath?: string }
export interface ReadResultBlock {
  type: "read_result";
  id: string;
  sourceId: string;
  kind: ReadKind;
  title: string;
  columns: ReadColumn[];
  rows: ReadRow[];
  moreLinkPath?: string;
}

const COLS: Record<"conversation" | "customer" | "order", Array<[string, Record<Locale, string>]>> = {
  conversation: [["title", { he: "לקוח", en: "Customer" }], ["subtitle", { he: "איפה", en: "Where" }], ["preview", { he: "הודעה אחרונה", en: "Last message" }], ["meta", { he: "מתי", en: "When" }]],
  customer: [["title", { he: "שם", en: "Name" }], ["subtitle", { he: "ערוצים ופרטים", en: "Channels and details" }], ["meta", { he: "פעילות", en: "Activity" }]],
  order: [["title", { he: "הזמנה", en: "Order" }], ["subtitle", { he: "פרטים", en: "Details" }], ["meta", { he: "מתי", en: "When" }]],
};

/**
 * The read_result block(s) for a read's blocks: a list's rows, a split's
 * groups, a chart's days. Other blocks (a record card) have no table.
 */
export function readResultsOf(blocks: unknown[], kind: ReadKind, locale: Locale, nextId: (k: "b" | "s") => string, moreLinkPath?: string | null): ReadResultBlock[] {
  const out: ReadResultBlock[] = [];
  for (const b of blocks as any[]) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "record_list" && (b.kind === "conversation" || b.kind === "customer" || b.kind === "order")) {
      const cols = COLS[b.kind as "conversation" | "customer" | "order"];
      out.push({
        type: "read_result", id: nextId("b"), sourceId: b.sourceId, kind, title: b.title,
        columns: cols.map(([key, label]) => ({ key, label: label[locale], type: "text" as const })),
        rows: (b.items ?? []).map((it: any) => ({
          cells: Object.fromEntries(cols.map(([key]) => [key, typeof it?.[key] === "string" ? it[key] : null])),
          ...(typeof it?.deepLink === "string" && it.deepLink ? { linkPath: it.deepLink } : {}),
        })),
        ...(b.hasMore && moreLinkPath ? { moreLinkPath } : {}),
      });
    } else if (b.type === "breakdown") {
      out.push({
        type: "read_result", id: nextId("b"), sourceId: b.sourceId, kind, title: b.title,
        columns: [{ key: "label", label: locale === "he" ? "קבוצה" : "Group", type: "text" }, { key: "value", label: locale === "he" ? "כמות" : "Count", type: "number" }],
        rows: [...(b.items ?? []), ...(b.other ? [b.other] : [])].map((it: any) => ({ cells: { label: String(it.label ?? ""), value: Number(it.value) || 0 } })),
        ...(b.deepLink ? { moreLinkPath: b.deepLink } : moreLinkPath ? { moreLinkPath } : {}),
      });
    } else if (b.type === "chart") {
      const isDay = b.x?.kind === "day";
      const series: any[] = Array.isArray(b.series) ? b.series : [];
      out.push({
        type: "read_result", id: nextId("b"), sourceId: b.sourceId, kind, title: b.title,
        columns: [
          { key: "x", label: isDay ? (locale === "he" ? "יום" : "Day") : (locale === "he" ? "קטגוריה" : "Category"), type: isDay ? "date" : "text" },
          ...series.map((s) => ({ key: String(s.key), label: String(s.label), type: "number" as const })),
        ],
        rows: (b.x?.values ?? []).map((x: string, i: number) => ({ cells: { x, ...Object.fromEntries(series.map((s) => [String(s.key), Number(s.values?.[i]) || 0])) } })),
        ...(b.deepLink ? { moreLinkPath: b.deepLink } : moreLinkPath ? { moreLinkPath } : {}),
      });
    }
  }
  return out;
}

// ─── top_questions ──────────────────────────────────────────

const GAPS_PATH = "/studio/knowledge?section=gaps";
const TOPICS_PATH = "/analytics?tab=topics";

export interface TopQuestionsCtx { tenantId: string; viewer?: Viewer; locale: Locale; nextId: (k: "b" | "s") => string; canReadKnowledge: boolean }

/**
 * What customers ask about most in a period: the topics the close analysis
 * recorded on the conversations that started in it (the caller's visibility),
 * and the questions the AI could not answer yet (knowledge gaps, for a caller
 * who may read knowledge), counted together and ranked.
 */
export async function topQuestionsResult(ctx: TopQuestionsCtx, raw: { from: string; to: string; limit?: unknown }) {
  const q = normalizeQuery({ from: raw.from, to: raw.to });
  if ("error" in q) return { summary: { ok: false, error: q.error } };
  const limit = Math.min(20, Math.max(1, Number(raw.limit) || 10));
  const he = ctx.locale === "he";
  const tz = await tenantTimeZone(ctx.tenantId);
  const convWhere = await whereOf(ctx.tenantId, q, ctx.viewer, tz);
  const intel = await prisma.conversationIntelligence.findMany({
    where: { tenantId: ctx.tenantId, conversation: { ...REAL_CONVERSATION, ...convWhere } },
    select: { topics: true, metadata: true, analyzedAt: true },
    orderBy: { analyzedAt: "desc" },
    take: 2000,
  });
  const topics = new Map<string, { text: string; times: number; last: Date }>();
  let analyzed = 0;
  for (const row of intel) {
    // Only the close analysis records topics (older heuristics rows are not values).
    if ((row.metadata as any)?.source !== "close-analysis") continue;
    analyzed++;
    for (const t of Array.isArray(row.topics) ? row.topics : []) {
      if (typeof t !== "string" || !t.trim()) continue;
      const key = t.trim().toLowerCase();
      const e = topics.get(key) ?? { text: t.trim(), times: 0, last: row.analyzedAt };
      e.times++;
      if (row.analyzedAt > e.last) e.last = row.analyzedAt;
      topics.set(key, e);
    }
  }
  const gaps = ctx.canReadKnowledge
    ? await prisma.unansweredQuestion.findMany({
        where: { tenantId: ctx.tenantId, resolvedAt: null, lastAskedAt: { gte: new Date(`${q.from}T00:00:00.000Z`) } },
        orderBy: [{ askCount: "desc" }, { lastAskedAt: "desc" }],
        take: limit,
        select: { question: true, askCount: true, lastAskedAt: true },
      })
    : [];
  const kindWord = { topic: he ? "נושא" : "Topic", gap: he ? "לא נענתה" : "Unanswered" };
  const all = [
    ...[...topics.values()].map((t) => ({ question: t.text.slice(0, 200), times: t.times, kind: "topic" as const, last: t.last })),
    ...gaps.map((g) => ({ question: g.question.slice(0, 200), times: g.askCount, kind: "gap" as const, last: g.lastAskedAt })),
  ].sort((a, b) => b.times - a.times || b.last.getTime() - a.last.getTime());
  const top = all.slice(0, limit);
  const sId = ctx.nextId("s");
  const source = {
    id: sId, kind: "questions" as const, count: all.length, deepLink: TOPICS_PATH,
    label: he ? `${all.length} נושאים ושאלות` : `${all.length} topics and questions`,
    query: { tool: "top_questions" as const, params: { from: q.from, to: q.to } },
  };
  if (!top.length) {
    return { summary: { ok: true, cite: sId, total: 0, analyzedConversations: analyzed, shownAs: NO_CARD, cards: [] }, blocks: [], source };
  }
  const block: ReadResultBlock = {
    type: "read_result", id: ctx.nextId("b"), sourceId: sId, kind: "top_questions",
    title: he ? "מה הלקוחות שואלים הכי הרבה" : "What customers ask most",
    columns: [
      { key: "question", label: he ? "שאלה או נושא" : "Question or topic", type: "text" },
      { key: "times", label: he ? "פעמים" : "Times", type: "number" },
      { key: "kind", label: he ? "סוג" : "Kind", type: "text" },
      { key: "last", label: he ? "לאחרונה" : "Last", type: "date" },
    ],
    rows: top.map((r) => ({ cells: { question: r.question, times: r.times, kind: kindWord[r.kind], last: r.last.toISOString() }, linkPath: r.kind === "gap" ? GAPS_PATH : TOPICS_PATH })),
    ...(all.length > top.length ? { moreLinkPath: TOPICS_PATH } : {}),
  };
  const blocks = [block];
  return {
    summary: {
      ok: true, cite: sId, total: all.length,
      questions: top.map((r) => ({ question: r.question, times: r.times, unanswered: r.kind === "gap" })),
      analyzedConversations: analyzed,
      ...(all.length > top.length ? { moreRows: all.length - top.length } : {}),
      shownAs: LIST_SHOWN_AS,
      cards: cardsOf(blocks, ctx.locale),
    },
    blocks,
    source,
  };
}
