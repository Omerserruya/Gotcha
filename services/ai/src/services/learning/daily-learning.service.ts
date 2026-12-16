/**
 * Daily learning (item 2): once a day per workspace, knowledge is learnt from
 * what PEOPLE on the business's team answered customers, never from what the
 * AI said, each with its source trail and a one-click undo.
 *
 * Knowledge only (Omer 2026-12-09): learning never writes an employee's rules.
 * The model is not asked for rules and a "rule" item it returns anyway is
 * dropped, for the daily job and a Command Center run alike. Rules learnt
 * before that stay readable and undoable.
 *
 * - On for every active workspace unless switched off: the durable setting
 *   "learning:enabled" (absent = on, only "false" is off; Omer 2026-12-07). DAILY_LEARNING_DISABLED=1 stops every run (the env kill
 *   switch). The daily job runs only workspaces that are on; a run a person
 *   starts from the Command Center (trigger "command_center") is a person's
 *   explicit ask and does not need the switch (the conversation-analysis rule:
 *   "a person asking is never switched off"), but the kill switch still holds.
 * - Real conversations only: not a test, not a sandbox, not hidden
 *   (packages/shared real-conversation.ts and relevance-hidden.ts).
 * - One logged model call per conversation (ai.service generateResponse, the
 *   platform model). An item counts only when every message it cites is a
 *   person's (conversation-history isPersonOutbound): the person-only rule is
 *   checked in code, not trusted to the model. Prices, stock, a one-off order
 *   fact and personal data are refused; phones, emails and the customer's name
 *   are masked in everything stored.
 * - Dedupe in three layers: the exact key (a hash of the normalised question
 *   and answer, stored as metadata.dedupeKey like learnAnswer's documents), the
 *   batch (one item per question), and the meaning (findExistingKnowledge): the
 *   same meaning is a duplicate; the same question with a DIFFERENT answer is a
 *   conflict, recorded on the run and never written, so nothing a person wrote
 *   is overwritten.
 * - Caps: 15 items per workspace per day.
 * - Every run is recorded (durable "learning:runs", the last 60), every write
 *   and every undo is audited.
 *
 * No migration: documents carry their trail in metadata; a rule learnt before
 * 2026-12-09 keeps its trail in the durable setting `agent:<id>:learnedRules`.
 */
import { createHash, randomUUID } from "crypto";
import { Queue } from "bullmq";
import { Prisma } from "@prisma/client";
import {
  prisma,
  getRedis,
  createWorker,
  readDurableSetting,
  writeDurableSetting,
  parseBusinessHours,
  dayOf,
  REAL_CONVERSATION,
  notHiddenWhere,
  readGuardrails,
  writeAudit,
  AuditAction,
} from "@chatcenter/shared";
import { generateResponse, getDefaultModel } from "../ai.service";
import { isPersonOutbound } from "../conversation-history.service";
import { learnAnswer, GapAnswerError } from "../knowledge-gap-answer.service";
import { findExistingKnowledge } from "../historical-intelligence/candidate-index";
import { closeQuestionsAnsweredBy, reopenQuestionsOf } from "./close-unanswered";
import { deleteByDocumentId } from "../qdrant.service";
import { maskPhones } from "../reply-engine/v3/engine";
import { setLearningRunner, type LearningRunArgs, type LearningOutcome } from "./learning-port";

// ─── Limits ─────────────────────────────────────────────────

export const ORIGIN = "daily_learning";
export const ENABLED_KEY = "learning:enabled";
export const RUNS_KEY = "learning:runs";
export const learnedRulesKey = (agentId: string) => `agent:${agentId}:learnedRules`;

export const MAX_ITEMS_PER_DAY = 15;
export const MAX_RUNS_KEPT = 60;
export const MAX_CONFLICTS_PER_RUN = 20;
/** Model calls per run: one per conversation, bounded. */
export const MAX_CONVERSATIONS_PER_RUN = 40;
const MAX_MESSAGES = 60;
const MAX_MESSAGE_CHARS = 600;
const MAX_TRANSCRIPT_CHARS = 9000;
const MAX_QUESTION = 300;
const MAX_ANSWER = 1500;
const LOCK_SECONDS = 1800;

export const killSwitchOn = () => process.env.DAILY_LEARNING_DISABLED === "1";

// ─── Types ──────────────────────────────────────────────────

export interface LearnedConflict {
  question: string;
  newAnswer: string;
  existingDocumentId?: string;
  existingTitle?: string;
  conversationIds: string[];
}

export interface LearningRun {
  runId: string;
  trigger: LearningRunArgs["trigger"];
  status: "running" | "done" | "failed";
  startedAt: string;
  finishedAt: string | null;
  conversations: number;
  items: number;
  conflicts: number;
  duplicates: number;
  dateFrom: string;
  dateTo: string;
  reason?: string;
  /** The workspace day the run learnt on (YYYY-MM-DD). */
  learnedOn: string;
  conflictList: LearnedConflict[];
}

export interface LearnedRuleRow {
  text: string;
  conversationIds: string[];
  at: string;
  runId: string;
}

export interface ExtractedItem {
  kind: "knowledge";
  question: string;
  /** The answer. */
  text: string;
  /** Real message ids, every one a person's. */
  evidenceMessageIds: string[];
}

interface TranscriptMessage {
  id: string;
  direction: string;
  body: string | null;
  senderName: string | null;
  origin?: string | null;
  metadata?: unknown;
  messageType?: string | null;
  createdAt?: Date | string | null;
}

// ─── Settings ───────────────────────────────────────────────

/**
 * On unless the workspace turned it off (Omer, 2026-12-07: on for everyone, new and existing).
 * Only a stored "false" is off; absent is on. Unreadable stays off for this run (never learn on a guess).
 */
export async function learningEnabled(tenantId: string): Promise<boolean> {
  let raw: string | null;
  try { raw = await readDurableSetting(tenantId, ENABLED_KEY); } catch { return false; }
  return raw !== "false";
}

export async function setLearningEnabled(tenantId: string, enabled: boolean, userId?: string): Promise<void> {
  await writeDurableSetting(tenantId, ENABLED_KEY, enabled ? "true" : "false", userId);
}

async function readJsonList<T>(tenantId: string, key: string): Promise<T[]> {
  const raw = await readDurableSetting(tenantId, key).catch(() => null);
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

export const readRuns = (tenantId: string) => readJsonList<LearningRun>(tenantId, RUNS_KEY);
export const readLearnedRules = (tenantId: string, agentId: string) => readJsonList<LearnedRuleRow>(tenantId, learnedRulesKey(agentId));

async function saveRun(tenantId: string, run: LearningRun): Promise<void> {
  const runs = (await readRuns(tenantId)).filter((r) => r && r.runId !== run.runId);
  runs.unshift(run);
  await writeDurableSetting(tenantId, RUNS_KEY, JSON.stringify(runs.slice(0, MAX_RUNS_KEPT)));
}

export async function workspaceTimezone(tenantId: string): Promise<string> {
  try {
    return parseBusinessHours(await readDurableSetting(tenantId, "businessHours"))?.timezone || "UTC";
  } catch {
    return "UTC";
  }
}

// ─── Normalising, keys, masking, refusals ───────────────────

export function normaliseText(t: string): string {
  return String(t ?? "")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The exact layer: one key per normalised question and answer (or rule). */
export function dedupeKeyOf(question: string, answer: string): string {
  return `${ORIGIN}:${createHash("sha256").update(`${normaliseText(question)}\n${normaliseText(answer)}`).digest("hex").slice(0, 32)}`;
}

export const ruleHash = (text: string) => createHash("sha256").update(normaliseText(text)).digest("hex").slice(0, 16);

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

const esc = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Words a name follows when someone is addressed ("Thanks Dana", "היי דנה"). */
const ADDRESS_BEFORE = "(?:hi|hey|hello|dear|thanks|thank you|bye|היי|הי|שלום|אהלן|תודה|ביי|יקר|יקרה)";

/**
 * Phones, emails and the customer's name masked in what is stored.
 *
 * The full name is masked wherever it stands. One part of it only where it is used as a name: at the start, or after
 * a greeting or a thanks (2026-12-15, Support: a customer whose chat name was an
 * ordinary word turned "ללא גלוטן" into "ללא the customer" in a learned answer). An item is general by design, so a
 * part standing mid-sentence is the business's word, not the customer's name.
 */
export function maskStored(t: string, names: Array<string | null | undefined> = []): string {
  let out = maskPhones(String(t ?? "").replace(EMAIL_RE, "[email]"));
  const cleanNames = [...new Set(names.map((n) => String(n ?? "").trim().replace(/\s+/g, " ")).filter((n) => n.length >= 2))];
  for (const full of cleanNames.sort((a, b) => b.length - a.length)) {
    if (full.includes(" ")) out = out.replace(new RegExp(`(?<![\\p{L}])${esc(full)}(?![\\p{L}])`, "gu"), "the customer");
  }
  const parts = [...new Set(cleanNames.flatMap((n) => n.split(" ")).filter((p) => p.length >= 2))].sort((a, b) => b.length - a.length);
  for (const p of parts) {
    const w = esc(p);
    out = out
      .replace(new RegExp(`^(\\s*)${w}(?![\\p{L}])`, "gu"), "$1the customer")
      .replace(new RegExp(`(?<![\\p{L}])(${ADDRESS_BEFORE}[\\s,]+)${w}(?![\\p{L}])`, "giu"), "$1the customer");
  }
  return out;
}

const PRICE_RE = /[₪$€£]|\b\d+(?:[.,]\d+)?\s*(?:nis|ils|usd|eur|shekels?|dollars?)\b|ש["״']?ח|שקל|מחיר|\bprices?\b|\bpriced\b|\bcosts?\b/i;
const STOCK_RE = /\bstock\b|\binventory\b|\bsold out\b|מלאי|אזל/i;
const ORDER_RE = /\border\s*(?:#|no\.?|number)|\btracking\b|#\s*\d{3,}|\b\d{5,}\b|הזמנה\s*(?:מס|#)|מספר\s*(?:ה)?הזמנה|מספר\s*מעקב/i;

/** Why an item may not be learnt, or null. */
/**
 * A one-day answer (2026-12-15, Support: "היום עד 19:00" in reply to "until when are you open today" was stored as a
 * standing fact). A day word (today, tomorrow, tonight, right now) makes an item one-day unless it is a rule that
 * holds every day (Supervisor): a condition ("if ordered by 12", "every day") or an ordering cutoff ("an order by
 * 14:00 leaves today"). "Your order ships today" has no cutoff: one order's status, refused.
 */
const DAY_WORD_RE = /(?<![\p{L}])(?:היום|מחר|הערב|הלילה|עכשיו|כרגע|בעוד\s+(?:שעה|כמה\s+דקות))(?![\p{L}])|\b(?:today|tomorrow|tonight|right now|this (?:morning|afternoon|evening))\b/iu;
const CONDITION_RE = /(?<![\p{L}])(?:אם|כש\p{L}+|כאשר|בכל|כל\s+(?:יום|בוקר|ערב))(?![\p{L}])|\b(?:if|when(?:ever)?|every|each|daily)\b/iu;
const ORDER_WORD_RE = /(?<![\p{L}])(?:ה?הזמנ\p{L}*|הוזמנ\p{L}*|שהוזמנ\p{L}*|מזמינ\p{L}*|שמזמינ\p{L}*)(?![\p{L}])|\b(?:orders?|ordered|placed)\b/iu;
const CUTOFF_RE = /(?:עד|לפני|until|before|by)\s*(?:השעה\s*)?\d{1,2}(?::\d{2})?/iu;
export function isOneDay(text: string): boolean {
  if (!DAY_WORD_RE.test(text)) return false;
  if (CONDITION_RE.test(text)) return false;
  if (ORDER_WORD_RE.test(text) && CUTOFF_RE.test(text)) return false;
  return true;
}

/**
 * No en or em dash in a stored fact (Omer's rule; 2026-12-15 the test org kept "3\u20135 ימי עסקים"). Between digits a
 * dash is a range: "עד" in a Hebrew text, "to" otherwise. Any other one is a plain hyphen.
 */
export function plainDashes(text: string): string {
  const t = String(text ?? "");
  const word = /[\u0590-\u05FF]/.test(t) ? "עד" : "to";
  return t.replace(/(\d)\s*[\u2013\u2014]\s*(?=\d)/g, `$1 ${word} `).replace(/[\u2013\u2014]/g, "-");
}

export function refusalOf(text: string): "price" | "stock" | "order" | "one_day" | null {
  if (isOneDay(text)) return "one_day";
  if (PRICE_RE.test(text)) return "price";
  if (STOCK_RE.test(text)) return "stock";
  if (ORDER_RE.test(text)) return "order";
  return null;
}

// ─── The extraction ─────────────────────────────────────────

const SYSTEM = [
  "You read one customer conversation of a business. Lines are numbered and labelled Customer, Team (a PERSON on the business's team) or AI (the business's AI employee).",
  "Find what the TEAM taught in its own words that would answer a future customer the same way: lasting facts about the business.",
  'Return JSON only: {"items": [{"question": the general customer question it answers, "answer": the answer, "evidenceMessageIds": the numbers of the Team lines it comes from}]}.',
  "Use ONLY Team lines. Never learn from AI lines or from what the customer said.",
  "Never include a price or an amount of money, stock or availability, a fact about one order (its status, a delivery date, a tracking number), or anyone's personal data (a name, a phone, an email, an address).",
  "Never include a one-day answer: what was true only on that day (\"open today until 19:00\", \"I'm sending it today\", a one-time event). A fact that holds every day is fine (\"an order placed by 14:00 ships the same day\").",
  "Write each item general and reusable, in the conversation's language. Return {\"items\": []} when nothing qualifies, and at most 3 items.",
].join("\n");

/** The numbered transcript and the map from a line number to the message. */
export function numberedTranscript(messages: TranscriptMessage[]): { text: string; byRef: Map<string, TranscriptMessage> } {
  const usable = messages.filter((m) => m.body && m.body.trim() && String(m.messageType ?? "text") !== "system").slice(-MAX_MESSAGES);
  const byRef = new Map<string, TranscriptMessage>();
  const lines = usable.map((m, i) => {
    const ref = String(i + 1);
    byRef.set(ref, m);
    const who = m.direction === "INBOUND" ? "Customer" : isPersonOutbound(m as any) ? "Team" : "AI";
    return `${ref}. ${who}: ${m.body!.trim().slice(0, MAX_MESSAGE_CHARS)}`;
  });
  // The end of a long conversation is kept.
  let out = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const next = out ? `${lines[i]}\n${out}` : lines[i]!;
    if (next.length > MAX_TRANSCRIPT_CHARS) break;
    out = next;
  }
  return { text: out, byRef };
}

/**
 * The model's JSON to items: unusable output is no items (never a guess); an
 * item is kept only when every line it cites is a person's message, and it is
 * refused when it carries a price, stock or an order fact. Knowledge only: an
 * item marked as a rule (or as anything else) is dropped, always.
 */
export function parseExtraction(raw: string, byRef: Map<string, TranscriptMessage>): ExtractedItem[] {
  let o: any;
  try { o = JSON.parse(raw); } catch { return []; }
  const list = Array.isArray(o?.items) ? o.items : [];
  const out: ExtractedItem[] = [];
  for (const it of list.slice(0, 5)) {
    if (!it || typeof it !== "object") continue;
    // The prompt no longer names a kind; an absent kind is knowledge, any other kind is dropped.
    if (it.kind !== undefined && it.kind !== "knowledge") continue;
    const question = typeof it.question === "string" ? it.question.trim() : "";
    const text = String(it.answer ?? "").trim();
    if (!text || !question) continue;
    if (question.length > MAX_QUESTION) continue;
    if (text.length > MAX_ANSWER) continue;
    const refs: string[] = Array.isArray(it.evidenceMessageIds) ? it.evidenceMessageIds.map((r: unknown) => String(r).replace(/^#/, "").trim()) : [];
    if (!refs.length) continue;
    const cited = refs.map((r) => byRef.get(r));
    // Person-only: every cited line must be a person's outbound message.
    if (cited.some((m) => !m || m.direction !== "OUTBOUND" || !isPersonOutbound(m as any))) continue;
    // Judged after masking: a phone is masked, never mistaken for an order number.
    if (refusalOf(maskStored(`${question}\n${text}`))) continue;
    out.push({ kind: "knowledge", question, text, evidenceMessageIds: [...new Set(cited.map((m) => m!.id))] });
  }
  return out;
}

async function extractFromConversation(tenantId: string, conversationId: string, messages: TranscriptMessage[]): Promise<ExtractedItem[] | null> {
  const { text, byRef } = numberedTranscript(messages);
  if (!text) return [];
  try {
    const res = await generateResponse({
      tenantId,
      model: getDefaultModel(),
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: text },
      ],
      temperature: 0,
      maxTokens: 1500,
      responseFormat: { type: "json_object" },
      metadata: { type: "daily_learning", conversationId, purpose: "daily_learning" },
    });
    return parseExtraction(res.content || "", byRef);
  } catch (err: any) {
    console.warn(`[daily-learning] model call failed conv=${conversationId}: ${err?.message}`);
    return null;
  }
}

// ─── Which conversations ────────────────────────────────────

/** Real, visible conversations in which a person answered inside the window. */
export async function conversationsToLearnFrom(tenantId: string, dateFrom: Date, dateTo: Date, aiAgentId?: string | null) {
  return prisma.conversation.findMany({
    where: {
      tenantId,
      isTest: REAL_CONVERSATION.isTest,
      NOT: { customerExternalId: { startsWith: REAL_CONVERSATION.NOT.customerExternalId.startsWith } },
      channel: { not: "VOICE" },
      ...(aiAgentId ? { assignedAiAgentId: aiAgentId } : {}),
      AND: [
        notHiddenWhere(),
        {
          messages: {
            some: {
              direction: "OUTBOUND",
              createdAt: { gte: dateFrom, lte: dateTo },
              OR: [{ senderName: { contains: "@" } }, { metadata: { path: ["source"], equals: "whatsapp_business_app" } }],
            },
          },
        },
      ],
    },
    orderBy: { lastMessageAt: "desc" },
    take: MAX_CONVERSATIONS_PER_RUN,
    select: { id: true, customerName: true, assignedAiAgentId: true },
  });
}

// ─── What already exists ────────────────────────────────────

type Existing = "new" | { duplicate: true } | { conflict: { existingDocumentId?: string; existingTitle?: string } };

/**
 * The meaning layer. The question with its answer matching a document is the
 * same meaning (a duplicate). The question alone matching a document better
 * than the question with this answer means the document answers it
 * differently: a conflict. Either way nothing is written.
 */
export async function againstExistingKnowledge(tenantId: string, question: string, answer: string): Promise<Existing> {
  const withAnswer = await findExistingKnowledge({ tenantId, question, answer });
  const questionOnly = await findExistingKnowledge({ tenantId, question, answer: "" });
  if (withAnswer && (!questionOnly || withAnswer.score >= questionOnly.score)) return { duplicate: true };
  if (questionOnly) {
    return { conflict: { ...(questionOnly.documentId ? { existingDocumentId: questionOnly.documentId } : {}), existingTitle: questionOnly.title } };
  }
  return "new";
}

/** Knowledge documents already learnt on a workspace day. */
async function learnedOnDay(tenantId: string, day: string): Promise<number> {
  return prisma.knowledgeDocument.count({
    where: { tenantId, AND: [{ metadata: { path: ["origin"], equals: ORIGIN } }, { metadata: { path: ["learnedOn"], equals: day } }] },
  });
}

// ─── The pass ───────────────────────────────────────────────

interface Cluster {
  question: string;
  text: string;
  conversationIds: string[];
}

interface PassResult { conversations: number; items: number; duplicates: number; conflicts: LearnedConflict[]; closedQuestions?: number }

async function auditLearned(tenantId: string, runId: string, targetType: string, targetId: string, metadata: Record<string, unknown>) {
  await writeAudit({ tenantId, actorType: "ai", actorId: `daily_learning:${runId}`, action: AuditAction.LEARNING_ITEM_LEARNED, targetType, targetId, metadata: { runId, ...metadata } });
}

export async function runLearningPass(args: LearningRunArgs & { runId: string; learnedOn: string; tz: string }): Promise<PassResult> {
  const { tenantId, runId, learnedOn } = args;
  const result: PassResult = { conversations: 0, items: 0, duplicates: 0, conflicts: [] };

  const room = MAX_ITEMS_PER_DAY - (await learnedOnDay(tenantId, learnedOn));
  if (room <= 0) return result;

  // 1. One call per conversation a person answered in.
  const clusters = new Map<string, Cluster>();
  const convs = await conversationsToLearnFrom(tenantId, args.dateFrom, args.dateTo, args.aiAgentId);
  for (const conv of convs) {
    const rows = await prisma.message.findMany({
      where: { tenantId, conversationId: conv.id, messageType: { not: "system" } },
      orderBy: { createdAt: "desc" },
      take: MAX_MESSAGES,
      select: { id: true, direction: true, body: true, senderName: true, origin: true, metadata: true, messageType: true, createdAt: true },
    });
    const messages = [...rows].reverse();
    const personInWindow = messages.some((m) => {
      const at = new Date(m.createdAt as any).getTime();
      return m.direction === "OUTBOUND" && isPersonOutbound(m as any) && at >= args.dateFrom.getTime() && at <= args.dateTo.getTime();
    });
    if (!personInWindow) continue;
    const items = await extractFromConversation(tenantId, conv.id, messages);
    if (items === null) continue;
    result.conversations++;
    for (const it of items) {
      const question = plainDashes(maskStored(it.question, [conv.customerName]));
      const text = plainDashes(maskStored(it.text, [conv.customerName]));
      // 3. The batch layer: one item per question.
      const key = normaliseText(question);
      const prior = clusters.get(key);
      if (prior) {
        result.duplicates++;
        if (!prior.conversationIds.includes(conv.id)) prior.conversationIds.push(conv.id);
        continue;
      }
      clusters.set(key, { question, text, conversationIds: [conv.id] });
    }
  }

  // 2. Write what is new, within the caps.
  const learnedDocs: string[] = [];
  for (const c of clusters.values()) {
    if (result.items >= room) break;
    const dedupeKey = dedupeKeyOf(c.question, c.text);
    // (i) exact
    const exact = await prisma.knowledgeDocument.findFirst({ where: { tenantId, metadata: { path: ["dedupeKey"], equals: dedupeKey } }, select: { id: true } });
    if (exact) { result.duplicates++; continue; }
    // (ii) meaning
    const existing = await againstExistingKnowledge(tenantId, c.question, c.text);
    if (existing !== "new" && "duplicate" in existing) { result.duplicates++; continue; }
    if (existing !== "new" && "conflict" in existing) {
      result.conflicts.push({ question: c.question, newAnswer: c.text, ...existing.conflict, conversationIds: c.conversationIds });
      continue;
    }
    let documentId: string;
    let knowledgeBaseId: string;
    try {
      ({ documentId, knowledgeBaseId } = await learnAnswer({
        tenantId,
        question: c.question,
        answer: c.text,
        dedupeKey,
        metadata: { origin: ORIGIN, learnedOn, runId, conversationIds: c.conversationIds },
      }));
    } catch (err: any) {
      // Knowledge the AI cannot retrieve is not learnt: the unembedded document goes.
      if (err instanceof GapAnswerError) {
        const left = await prisma.knowledgeDocument.findFirst({ where: { tenantId, metadata: { path: ["dedupeKey"], equals: dedupeKey } }, select: { id: true } });
        if (left) {
          await deleteByDocumentId(left.id).catch(() => undefined);
          await prisma.knowledgeDocument.deleteMany({ where: { id: left.id, tenantId } });
        }
        continue;
      }
      throw err;
    }
    result.items++;
    learnedDocs.push(documentId);
    await auditLearned(tenantId, runId, "knowledge_document", documentId, { kind: "knowledge", knowledgeBaseId, conversationIds: c.conversationIds });
  }
  // 3. The unanswered questions what was learnt answers are closed (close-unanswered.ts). Never fails the pass.
  if (learnedDocs.length) {
    try {
      result.closedQuestions = await closeQuestionsAnsweredBy(tenantId, learnedDocs, { runId });
    } catch (err: any) {
      console.warn(`[daily-learning] closing unanswered questions failed tenant=${tenantId}: ${err?.message ?? err}`);
    }
  }
  return result;
}

// ─── The runner (learning-port.ts) ──────────────────────────

const lockKey = (tenantId: string) => `learning:lock:${tenantId}`;

/**
 * Start one run: the run record is written "running" before this returns, the
 * pass runs in the background, and `done` settles with its outcome (never
 * rejects). One run per workspace at a time.
 */
export async function startLearningRun(args: LearningRunArgs): Promise<{ runId: string; done: Promise<LearningOutcome> }> {
  const runId = `lr_${randomUUID()}`;
  const tz = await workspaceTimezone(args.tenantId);
  const now = new Date();
  const run: LearningRun = {
    runId,
    trigger: args.trigger,
    status: "running",
    startedAt: now.toISOString(),
    finishedAt: null,
    conversations: 0,
    items: 0,
    conflicts: 0,
    duplicates: 0,
    dateFrom: args.dateFrom.toISOString(),
    dateTo: args.dateTo.toISOString(),
    learnedOn: dayOf(now, tz),
    conflictList: [],
  };
  const outcome = (r: LearningRun): LearningOutcome => ({ runId, status: r.status === "failed" ? "failed" : "done", items: r.items, conflicts: r.conflicts, duplicates: r.duplicates, ...(r.reason ? { reason: r.reason } : {}) });
  const fail = async (reason: string): Promise<LearningOutcome> => {
    const failed: LearningRun = { ...run, status: "failed", finishedAt: new Date().toISOString(), reason };
    await saveRun(args.tenantId, failed).catch(() => undefined);
    return outcome(failed);
  };

  const invalid = !(args.dateFrom instanceof Date) || !(args.dateTo instanceof Date) || !Number.isFinite(args.dateFrom.getTime()) || !Number.isFinite(args.dateTo.getTime()) || args.dateFrom > args.dateTo;
  if (killSwitchOn()) return { runId, done: fail("disabled") };
  if (invalid) return { runId, done: fail("invalid_range") };
  if (args.trigger === "daily" && !(await learningEnabled(args.tenantId))) return { runId, done: fail("not_enabled") };

  const r = getRedis();
  const locked = await r.set(lockKey(args.tenantId), runId, "EX", LOCK_SECONDS, "NX").catch(() => null);
  if (locked !== "OK") return { runId, done: fail("already_running") };

  await saveRun(args.tenantId, run);
  const done = (async (): Promise<LearningOutcome> => {
    try {
      const res = await runLearningPass({ ...args, runId, learnedOn: run.learnedOn, tz });
      const finished: LearningRun = {
        ...run,
        status: "done",
        finishedAt: new Date().toISOString(),
        conversations: res.conversations,
        items: res.items,
        conflicts: res.conflicts.length,
        duplicates: res.duplicates,
        conflictList: res.conflicts.slice(0, MAX_CONFLICTS_PER_RUN),
      };
      await saveRun(args.tenantId, finished);
      return outcome(finished);
    } catch (err: any) {
      console.error(`[daily-learning] run ${runId} failed:`, err?.message);
      return fail(String(err?.message ?? "failed").slice(0, 200));
    } finally {
      await r.del(lockKey(args.tenantId)).catch(() => undefined);
    }
  })();
  return { runId, done };
}

setLearningRunner(startLearningRun);

// ─── Undo ───────────────────────────────────────────────────

async function auditUndone(tenantId: string, userId: string | null, targetType: string, targetId: string, metadata: Record<string, unknown>) {
  await writeAudit({ tenantId, actorType: "user", actorId: userId, action: AuditAction.LEARNING_ITEM_UNDONE, targetType, targetId, metadata });
}

/** A learnt document: its vectors, then the row (the knowledge route's delete path). */
async function removeLearnedDocument(tenantId: string, documentId: string, userId: string | null): Promise<number> {
  const doc = await prisma.knowledgeDocument.findFirst({
    where: { id: documentId, tenantId, metadata: { path: ["origin"], equals: ORIGIN } },
    select: { id: true, metadata: true },
  });
  if (!doc) return 0;
  // The questions it closed open again (close-unanswered.ts), before the document and its record go.
  await reopenQuestionsOf(tenantId, doc.metadata).catch(() => 0);
  await deleteByDocumentId(doc.id);
  await prisma.knowledgeDocument.deleteMany({ where: { id: doc.id, tenantId } });
  const meta = (doc.metadata ?? {}) as Record<string, unknown>;
  await auditUndone(tenantId, userId, "knowledge_document", doc.id, { kind: "knowledge", runId: meta.runId ?? null, conversationIds: meta.conversationIds ?? [] });
  return 1;
}

/** A learnt rule: the employee's rule AND its source row. */
async function removeLearnedRule(tenantId: string, agentId: string, hash: string, userId: string | null): Promise<number> {
  const agent = await prisma.aIAgent.findFirst({ where: { id: agentId, tenantId }, select: { id: true, customGuardrails: true } });
  if (!agent) return 0;
  const rows = await readLearnedRules(tenantId, agent.id);
  const row = rows.find((r) => r && typeof r.text === "string" && ruleHash(r.text) === hash);
  if (!row) return 0;
  const rules = readGuardrails(agent.customGuardrails).filter((r) => normaliseText(r) !== normaliseText(row.text));
  await prisma.aIAgent.updateMany({ where: { id: agent.id, tenantId }, data: { customGuardrails: rules.length ? rules : Prisma.DbNull } });
  const rest = rows.filter((r) => r !== row);
  await writeDurableSetting(tenantId, learnedRulesKey(agent.id), rest.length ? JSON.stringify(rest) : null);
  await auditUndone(tenantId, userId, "ai_agent_rule", `${agent.id}:${hash}`, { kind: "rule", runId: row.runId, text: row.text, conversationIds: row.conversationIds });
  return 1;
}

/** "doc:<documentId>" or "rule:<agentId>:<hash>"; 0 when it is not this workspace's learnt item. */
export async function undoItem(tenantId: string, itemId: string, userId: string | null): Promise<number> {
  const doc = /^doc:(.+)$/.exec(itemId);
  if (doc) return removeLearnedDocument(tenantId, doc[1]!, userId);
  const rule = /^rule:([^:]+):([0-9a-f]{16})$/.exec(itemId);
  if (rule) return removeLearnedRule(tenantId, rule[1]!, rule[2]!, userId);
  return 0;
}

/** Every item of one run; null when the run is not this workspace's. */
export async function undoRun(tenantId: string, runId: string, userId: string | null): Promise<number | null> {
  const known = (await readRuns(tenantId)).some((r) => r?.runId === runId);
  const docs = await prisma.knowledgeDocument.findMany({
    where: { tenantId, AND: [{ metadata: { path: ["origin"], equals: ORIGIN } }, { metadata: { path: ["runId"], equals: runId } }] },
    select: { id: true },
  });
  const agents = await prisma.aIAgent.findMany({ where: { tenantId }, select: { id: true } });
  const ruleIds: Array<[string, string]> = [];
  for (const a of agents) {
    for (const r of await readLearnedRules(tenantId, a.id)) if (r?.runId === runId && typeof r.text === "string") ruleIds.push([a.id, ruleHash(r.text)]);
  }
  if (!known && !docs.length && !ruleIds.length) return null;
  let removed = 0;
  for (const d of docs) removed += await removeLearnedDocument(tenantId, d.id, userId);
  for (const [agentId, hash] of ruleIds) removed += await removeLearnedRule(tenantId, agentId, hash, userId);
  return removed;
}

// ─── Reads ──────────────────────────────────────────────────

export interface LearnedItemView {
  id: string;
  kind: "knowledge" | "rule";
  title: string;
  text: string;
  question?: string;
  employeeId?: string;
  employeeName?: string;
  knowledgeBaseId?: string;
  conversationIds: string[];
  learnedAt: string;
  runId: string;
}

const answerOf = (content: string, question: string): string => {
  const head = `**${question.trim()}**\n\n`;
  return content.startsWith(head) ? content.slice(head.length) : content;
};

/** Learnt items with their workspace day, optionally of one day only. */
export async function learnedItems(tenantId: string, tz: string, day?: string): Promise<Array<{ day: string; item: LearnedItemView }>> {
  const docs = await prisma.knowledgeDocument.findMany({
    where: { tenantId, AND: [{ metadata: { path: ["origin"], equals: ORIGIN } }, ...(day ? [{ metadata: { path: ["learnedOn"], equals: day } }] : [])] },
    orderBy: { createdAt: "desc" },
    take: 2000,
    select: { id: true, title: true, content: true, knowledgeBaseId: true, metadata: true, createdAt: true },
  });
  const out: Array<{ day: string; item: LearnedItemView }> = docs.map((d) => {
    const m = (d.metadata ?? {}) as Record<string, any>;
    return {
      day: String(m.learnedOn ?? ""),
      item: {
        id: `doc:${d.id}`,
        kind: "knowledge",
        title: d.title,
        text: answerOf(d.content ?? "", d.title),
        question: d.title,
        knowledgeBaseId: d.knowledgeBaseId,
        conversationIds: Array.isArray(m.conversationIds) ? m.conversationIds.map(String) : [],
        learnedAt: new Date(d.createdAt).toISOString(),
        runId: String(m.runId ?? ""),
      },
    };
  });
  const agents = await prisma.aIAgent.findMany({ where: { tenantId }, select: { id: true, name: true } });
  for (const a of agents) {
    for (const r of await readLearnedRules(tenantId, a.id)) {
      if (!r || typeof r.text !== "string" || !r.at) continue;
      const rDay = dayOf(new Date(r.at), tz);
      if (day && rDay !== day) continue;
      out.push({
        day: rDay,
        item: {
          id: `rule:${a.id}:${ruleHash(r.text)}`,
          kind: "rule",
          title: r.text,
          text: r.text,
          employeeId: a.id,
          employeeName: a.name,
          conversationIds: Array.isArray(r.conversationIds) ? r.conversationIds.map(String) : [],
          learnedAt: new Date(r.at).toISOString(),
          runId: String(r.runId ?? ""),
        },
      });
    }
  }
  return out.sort((x, y) => y.item.learnedAt.localeCompare(x.item.learnedAt));
}

export async function dailyView(tenantId: string, day: string) {
  const tz = await workspaceTimezone(tenantId);
  const [enabled, runs, items] = await Promise.all([learningEnabled(tenantId), readRuns(tenantId), learnedItems(tenantId, tz, day)]);
  const dayRuns = runs.filter((r) => r && (r.learnedOn ?? dayOf(new Date(r.startedAt), tz)) === day);
  return {
    date: day,
    enabled,
    runs: dayRuns.map((r) => ({ runId: r.runId, status: r.status, startedAt: r.startedAt, finishedAt: r.finishedAt ?? null, conversations: r.conversations ?? 0 })),
    items: items.map((x) => x.item),
    conflicts: dayRuns.flatMap((r) => (Array.isArray(r.conflictList) ? r.conflictList : [])),
    skipped: { duplicates: dayRuns.reduce((n, r) => n + (Number(r.duplicates) || 0), 0) },
  };
}

export async function daysView(tenantId: string, limit: number): Promise<Array<{ date: string; items: number; conflicts: number }>> {
  const tz = await workspaceTimezone(tenantId);
  const [runs, items] = await Promise.all([readRuns(tenantId), learnedItems(tenantId, tz)]);
  const days = new Map<string, { date: string; items: number; conflicts: number }>();
  const at = (d: string) => days.get(d) ?? days.set(d, { date: d, items: 0, conflicts: 0 }).get(d)!;
  for (const r of runs) {
    if (!r) continue;
    at(r.learnedOn ?? dayOf(new Date(r.startedAt), tz)).conflicts += Number(r.conflicts) || 0;
  }
  for (const x of items) if (x.day) at(x.day).items++;
  return [...days.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, limit);
}

// ─── The daily job ──────────────────────────────────────────

const QUEUE_NAME = "daily-learning";
const CRON = process.env.DAILY_LEARNING_CRON || "0 3 * * *";
const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";

/** Active workspaces with learning on (the default); one run each, in turn, at most one daily run per workspace day. */
export async function runDailyLearning(now = new Date()): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  if (killSwitchOn()) return counts;
  // Every active workspace but the ones that switched it off (on by default since 2026-12-07).
  const [tenants, settings] = await Promise.all([
    prisma.tenant.findMany({ where: { status: "ACTIVE" }, select: { id: true } }),
    prisma.tenantSetting.findMany({ where: { key: ENABLED_KEY }, select: { tenantId: true, value: true } }),
  ]);
  const off = new Set(settings.filter((r) => r.value === false || r.value === "false").map((r) => r.tenantId));
  for (const row of tenants.filter((t) => !off.has(t.id)).map((t) => ({ tenantId: t.id }))) {
    const tz = await workspaceTimezone(row.tenantId);
    const today = dayOf(now, tz);
    const ranToday = (await readRuns(row.tenantId)).some((r) => r?.trigger === "daily" && r.learnedOn === today && r.status !== "failed");
    if (ranToday) { counts.already_ran = (counts.already_ran ?? 0) + 1; continue; }
    try {
      const { done } = await startLearningRun({ tenantId: row.tenantId, trigger: "daily", dateFrom: new Date(now.getTime() - 24 * 3600_000), dateTo: now });
      const out = await done;
      counts[out.status] = (counts[out.status] ?? 0) + 1;
    } catch (err: any) {
      console.warn(`[daily-learning] tenant ${row.tenantId} failed: ${err?.message}`);
      counts.failed = (counts.failed ?? 0) + 1;
    }
  }
  if (Object.keys(counts).length) console.log(`[daily-learning] ${JSON.stringify(counts)}`);
  return counts;
}

let _started = false;
export async function startDailyLearning(): Promise<void> {
  if (_started) return;
  _started = true;
  const queue = new Queue(QUEUE_NAME, { connection: { url: REDIS_URL } });
  await queue
    .add("daily", { type: "daily" }, { repeat: { pattern: CRON }, removeOnComplete: { count: 10 }, removeOnFail: { count: 20 } })
    .catch((err) => console.error("[daily-learning] failed to schedule:", err?.message));
  // createWorker wraps the processor in withCrossTenantAccess: the job spans
  // workspaces (every query in a run is scoped by its own tenantId).
  createWorker(QUEUE_NAME, async () => { await runDailyLearning(); }, 1);
  console.log(`[daily-learning] job started (cron="${CRON}", ${MAX_ITEMS_PER_DAY} items/workspace/day${killSwitchOn() ? ", DISABLED by DAILY_LEARNING_DISABLED" : ""})`);
}
