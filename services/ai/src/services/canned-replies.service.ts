/**
 * Canned replies (2026-12-09): a workspace's saved replies. A person inserts one with "/" in the
 * composer; the AI learns from each through one knowledge document (sourceType "canned_reply", in the
 * workspace's org-wide base), kept in step: written on create, re-embedded on edit, removed on delete.
 * The knowledge lists leave those documents out (routes/knowledge.ts): the replies have their own screen.
 *
 * Titles are unique per workspace whatever the case (titleKey). Every query is scoped by tenantId.
 * Indexing never fails a write: the reply is saved first, its document follows, and a failure is logged
 * (the document stays "failed" and the next edit tries again).
 */
import { prisma, writeAudit } from "@chatcenter/shared";
import { processDocument } from "./embedding.service";
import { deleteByDocumentId } from "./qdrant.service";

export const CANNED_SOURCE_TYPE = "canned_reply";
export const TITLE_MAX = 60;
export const BODY_MAX = 2000;
export const LIST_CAP = 500;

export class CannedReplyError extends Error {
  constructor(public status: number, public code: string, public field?: string) { super(code); }
}

export interface CannedReplyView { id: string; title: string; body: string; updatedAt: string }

const view = (r: { id: string; title: string; body: string; updatedAt: Date }): CannedReplyView => ({ id: r.id, title: r.title, body: r.body, updatedAt: new Date(r.updatedAt).toISOString() });

export const titleKeyOf = (title: string) => title.trim().replace(/\s+/g, " ").toLowerCase();

/** Pure: the title and body to store, or the 422 to return. */
export function cleanInput(input: { title?: unknown; body?: unknown }, partial: boolean): { title?: string; body?: string } {
  const out: { title?: string; body?: string } = {};
  if (input.title !== undefined || !partial) {
    if (typeof input.title !== "string" || !input.title.trim()) throw new CannedReplyError(422, "TITLE_REQUIRED", "title");
    const title = input.title.trim().replace(/\s+/g, " ");
    if (title.length > TITLE_MAX) throw new CannedReplyError(422, "TITLE_TOO_LONG", "title");
    out.title = title;
  }
  if (input.body !== undefined || !partial) {
    if (typeof input.body !== "string" || !input.body.trim()) throw new CannedReplyError(422, "BODY_REQUIRED", "body");
    const body = input.body.trim();
    if (body.length > BODY_MAX) throw new CannedReplyError(422, "BODY_TOO_LONG", "body");
    out.body = body;
  }
  if (partial && out.title === undefined && out.body === undefined) throw new CannedReplyError(422, "NOTHING_TO_CHANGE");
  return out;
}

const isUnique = (err: any) => err?.code === "P2002";

export async function listCannedReplies(tenantId: string): Promise<CannedReplyView[]> {
  const rows = await prisma.cannedReply.findMany({
    where: { tenantId },
    orderBy: [{ titleKey: "asc" }, { id: "asc" }],
    take: LIST_CAP,
    select: { id: true, title: true, body: true, updatedAt: true },
  });
  return rows.map(view);
}

// ─── The knowledge document ─────────────────────────────────

export type Indexer = (tenantId: string, replyId: string) => Promise<void>;

const docContent = (title: string, body: string) => `**${title}**\n\n${body}`;

/** Write (or rewrite) the reply's document and embed it. Throws on failure; callers log. */
export const indexReply: Indexer = async (tenantId, replyId) => {
  const reply = await prisma.cannedReply.findFirst({ where: { id: replyId, tenantId }, select: { id: true, title: true, body: true, knowledgeDocumentId: true } });
  if (!reply) return;
  const metadata = { origin: CANNED_SOURCE_TYPE, cannedReplyId: reply.id };
  let documentId: string | null = null;
  if (reply.knowledgeDocumentId) {
    const doc = await prisma.knowledgeDocument.findFirst({ where: { id: reply.knowledgeDocumentId, tenantId }, select: { id: true } });
    if (doc) {
      await prisma.knowledgeDocument.update({ where: { id: doc.id }, data: { title: reply.title, content: docContent(reply.title, reply.body), metadata, status: "pending" } });
      // The old wording's vectors go first, or the AI keeps quoting it.
      await deleteByDocumentId(doc.id);
      documentId = doc.id;
    }
  }
  if (!documentId) {
    const kb =
      (await prisma.knowledgeBase.findFirst({ where: { tenantId, isActive: true, scope: "all" }, orderBy: { createdAt: "asc" }, select: { id: true } })) ??
      (await prisma.knowledgeBase.create({ data: { tenantId, name: "Company Knowledge", description: "Answers to customer questions" }, select: { id: true } }));
    const doc = await prisma.knowledgeDocument.create({
      data: { knowledgeBaseId: kb.id, tenantId, title: reply.title, content: docContent(reply.title, reply.body), sourceType: CANNED_SOURCE_TYPE, metadata, status: "pending" },
      select: { id: true },
    });
    documentId = doc.id;
    await prisma.cannedReply.updateMany({ where: { id: reply.id, tenantId }, data: { knowledgeDocumentId: documentId } });
  }
  await processDocument(documentId);
};

async function removeDocument(tenantId: string, documentId: string | null): Promise<void> {
  if (!documentId) return;
  await deleteByDocumentId(documentId).catch((err: any) => console.warn(`[canned-replies] vectors not removed doc=${documentId}: ${err?.message}`));
  await prisma.knowledgeDocument.deleteMany({ where: { id: documentId, tenantId } });
}

/** Never throws: the reply is saved whatever happens to its document. Returns the promise for tests. */
export function indexInBackground(tenantId: string, replyId: string, index: Indexer = indexReply): Promise<void> {
  return index(tenantId, replyId).catch((err: any) => console.warn(`[canned-replies] not indexed tenant=${tenantId} reply=${replyId}: ${err?.message ?? err}`));
}

// ─── Writes ─────────────────────────────────────────────────

const audit = (tenantId: string, userId: string, action: string, id: string, metadata: Record<string, unknown> = {}) =>
  writeAudit({ tenantId, actorType: "user", actorId: userId, action, targetType: "canned_reply", targetId: id, metadata }).catch(() => undefined);

export async function createCannedReply(tenantId: string, userId: string, input: { title?: unknown; body?: unknown }, index: Indexer = indexReply): Promise<{ item: CannedReplyView; indexed: Promise<void> }> {
  const { title, body } = cleanInput(input, false) as { title: string; body: string };
  let row;
  try {
    row = await prisma.cannedReply.create({
      data: { tenantId, title, titleKey: titleKeyOf(title), body, createdBy: userId, updatedBy: userId },
      select: { id: true, title: true, body: true, updatedAt: true },
    });
  } catch (err) {
    if (isUnique(err)) throw new CannedReplyError(409, "DUPLICATE_TITLE", "title");
    throw err;
  }
  await audit(tenantId, userId, "canned_reply.created", row.id, { title });
  return { item: view(row), indexed: indexInBackground(tenantId, row.id, index) };
}

export async function updateCannedReply(tenantId: string, userId: string, id: string, input: { title?: unknown; body?: unknown }, index: Indexer = indexReply): Promise<{ item: CannedReplyView; indexed: Promise<void> }> {
  const patch = cleanInput(input, true);
  const existing = await prisma.cannedReply.findFirst({ where: { id, tenantId }, select: { id: true } });
  if (!existing) throw new CannedReplyError(404, "NOT_FOUND");
  try {
    await prisma.cannedReply.updateMany({
      where: { id, tenantId },
      data: { ...(patch.title !== undefined ? { title: patch.title, titleKey: titleKeyOf(patch.title) } : {}), ...(patch.body !== undefined ? { body: patch.body } : {}), updatedBy: userId },
    });
  } catch (err) {
    if (isUnique(err)) throw new CannedReplyError(409, "DUPLICATE_TITLE", "title");
    throw err;
  }
  const row = await prisma.cannedReply.findFirst({ where: { id, tenantId }, select: { id: true, title: true, body: true, updatedAt: true } });
  if (!row) throw new CannedReplyError(404, "NOT_FOUND");
  await audit(tenantId, userId, "canned_reply.updated", id, { fields: Object.keys(patch) });
  return { item: view(row), indexed: indexInBackground(tenantId, id, index) };
}

export async function deleteCannedReply(tenantId: string, userId: string, id: string): Promise<void> {
  const row = await prisma.cannedReply.findFirst({ where: { id, tenantId }, select: { id: true, title: true, knowledgeDocumentId: true } });
  if (!row) throw new CannedReplyError(404, "NOT_FOUND");
  await prisma.cannedReply.deleteMany({ where: { id, tenantId } });
  // Also any document that names this reply but was never linked (an index that raced the delete).
  const docs = await prisma.knowledgeDocument.findMany({
    where: { tenantId, sourceType: CANNED_SOURCE_TYPE, OR: [...(row.knowledgeDocumentId ? [{ id: row.knowledgeDocumentId }] : []), { metadata: { path: ["cannedReplyId"], equals: id } }] },
    select: { id: true },
  });
  for (const d of docs) await removeDocument(tenantId, d.id);
  await audit(tenantId, userId, "canned_reply.deleted", id, { title: row.title });
}
