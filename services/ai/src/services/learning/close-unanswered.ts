/**
 * Daily learning closes the unanswered questions it answers (Omer 2026-12-09; prod 12-09: 75 items learned overnight,
 * resolved_at set on 0 of ~320 open rows).
 *
 * The match is the meaning layer daily learning already dedupes with (findExistingKnowledge): an open question, asked
 * of the workspace's knowledge on its own, whose best match is a document this learning wrote. Not an exact string.
 *
 * What it records, without a migration (UnansweredQuestion has resolvedAt and no metadata; the owner's own answer
 * path records its link on the knowledge it produced the same way, knowledge-gap-answer.service.ts):
 *   - the question row: resolvedAt;
 *   - the learned document: metadata.closedQuestions [{ id, at }] (the source is the document's own origin,
 *     "daily_learning", and its id is the learned item).
 * An undo of the learned document reopens exactly those rows, and only while resolvedAt is still the time learning
 * set: a question the owner answered since stays answered.
 */
import { prisma, writeAudit, AuditAction } from "@chatcenter/shared";
import { findExistingKnowledge } from "../historical-intelligence/candidate-index";

/** Open questions looked at per workspace and run: the newest first. Each costs one embedding. */
export const MAX_OPEN_QUESTIONS_PER_RUN = 400;

export interface ClosedQuestion { id: string; at: string }

export interface CloseDeps {
  db?: any;
  find?: typeof findExistingKnowledge;
  audit?: typeof writeAudit;
  now?: () => Date;
}

/** documentId -> the questions it closes (dry: nothing written). */
export async function questionsAnsweredBy(
  tenantId: string,
  documentIds: string[],
  deps: CloseDeps = {},
): Promise<Map<string, Array<{ id: string; question: string }>>> {
  const db = deps.db ?? prisma;
  const find = deps.find ?? findExistingKnowledge;
  const out = new Map<string, Array<{ id: string; question: string }>>();
  const learned = new Set(documentIds);
  if (!learned.size) return out;
  const open: Array<{ id: string; question: string }> = await db.unansweredQuestion.findMany({
    where: { tenantId, resolvedAt: null },
    select: { id: true, question: true },
    orderBy: { lastAskedAt: "desc" },
    take: MAX_OPEN_QUESTIONS_PER_RUN,
  });
  for (const q of open) {
    if (!q.question?.trim()) continue;
    const hit = await find({ tenantId, question: q.question, answer: "" }).catch(() => null);
    if (!hit?.documentId || !learned.has(hit.documentId)) continue;
    const list = out.get(hit.documentId) ?? [];
    list.push(q);
    out.set(hit.documentId, list);
  }
  return out;
}

/** Close the open questions these learned documents answer; recorded on each document. Returns how many closed. */
export async function closeQuestionsAnsweredBy(
  tenantId: string,
  documentIds: string[],
  ctx: { runId: string },
  deps: CloseDeps = {},
): Promise<number> {
  const db = deps.db ?? prisma;
  const audit = deps.audit ?? writeAudit;
  const now = deps.now ?? (() => new Date());
  const byDoc = await questionsAnsweredBy(tenantId, documentIds, deps);
  let closed = 0;
  for (const [documentId, questions] of byDoc) {
    const at = now();
    const done: ClosedQuestion[] = [];
    for (const q of questions) {
      // Only a row still open: two documents of one run never both claim it, and a racing owner answer wins.
      const r = await db.unansweredQuestion.updateMany({ where: { id: q.id, tenantId, resolvedAt: null }, data: { resolvedAt: at } });
      if (r?.count) done.push({ id: q.id, at: at.toISOString() });
    }
    if (!done.length) continue;
    const doc = await db.knowledgeDocument.findFirst({ where: { id: documentId, tenantId }, select: { id: true, metadata: true } });
    const meta = doc?.metadata && typeof doc.metadata === "object" && !Array.isArray(doc.metadata) ? (doc.metadata as Record<string, unknown>) : {};
    const prior = Array.isArray(meta.closedQuestions) ? (meta.closedQuestions as ClosedQuestion[]) : [];
    if (doc) await db.knowledgeDocument.update({ where: { id: documentId }, data: { metadata: { ...meta, closedQuestions: [...prior, ...done] } } });
    closed += done.length;
    await audit({
      tenantId,
      actorType: "ai",
      actorId: `daily_learning:${ctx.runId}`,
      action: AuditAction.LEARNING_ITEM_LEARNED,
      targetType: "knowledge_document",
      targetId: documentId,
      metadata: { runId: ctx.runId, closedQuestionIds: done.map((d) => d.id) },
    }).catch(() => undefined);
  }
  return closed;
}

/** An undone learned document's questions open again, each only while its resolvedAt is still learning's own. */
export async function reopenQuestionsOf(tenantId: string, metadata: unknown, deps: CloseDeps = {}): Promise<number> {
  const db = deps.db ?? prisma;
  const meta = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? (metadata as Record<string, unknown>) : {};
  const list = Array.isArray(meta.closedQuestions) ? (meta.closedQuestions as ClosedQuestion[]) : [];
  let reopened = 0;
  for (const q of list) {
    if (!q?.id || !q.at) continue;
    const r = await db.unansweredQuestion.updateMany({ where: { id: q.id, tenantId, resolvedAt: new Date(q.at) }, data: { resolvedAt: null } });
    reopened += r?.count ?? 0;
  }
  return reopened;
}
