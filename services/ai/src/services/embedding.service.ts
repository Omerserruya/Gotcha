import { prisma } from "@chatcenter/shared";
import { RETIRED_STATUS } from "../lib/knowledge-retire";
import { upsertChunks, deleteByDocumentId } from "./qdrant.service";
import { generateEmbedding as aiGenerateEmbedding } from "./ai.service";
import { randomUUID } from "crypto";
import { ensureDocumentSummary } from "./knowledge-summary.service";

const CHUNK_SIZE = parseInt(process.env.RAG_CHUNK_SIZE || "500", 10);
const CHUNK_OVERLAP = parseInt(process.env.RAG_CHUNK_OVERLAP || "50", 10);

export async function generateEmbedding(
  text: string,
  context?: { tenantId: string; documentId?: string },
): Promise<number[]> {
  const result = await aiGenerateEmbedding({
    tenantId: context?.tenantId || "",
    input: text,
    metadata: { documentId: context?.documentId },
  });

  return result.embedding;
}

/**
 * An FAQ, one chunk per question with its answer (Smoovee 2026-11-24: "תוך כמה ימים מגיעים ההזמנות?" missed
 * "Q: תוך כמה זמן הסמובי מגיע אלי הביתה? A: ... בין 3-7 ימי עסקים": the FAQ sat in 500-word chunks of a dozen
 * answers each, so one answer's meaning was diluted by the rest and a paraphrase did not find it). Two shapes:
 * "Q: ... A: ..." / "שאלה: ... תשובה: ..." markers (inline or on their own lines), or lines ending in "?" each
 * followed by its answer. At least three questions, or it is not an FAQ. Null when the text is not one.
 */
export function faqChunks(text: string): string[] | null {
  const t = String(text ?? "");
  const marker = /(?:^|\s)(?:(?:Q|שאלה)\s*[:.]|ש\s*:)\s/gu;
  const starts = [...t.matchAll(marker)].map((m) => m.index! + (m[0].match(/^\s/) ? 1 : 0));
  if (starts.length >= 3) {
    const head = t.slice(0, starts[0]).trim();
    const out = starts.map((st, k) => t.slice(st, starts[k + 1] ?? t.length).replace(/\s+/g, " ").trim()).filter((x) => x.length > 3);
    return head ? [head, ...out] : out;
  }
  const lines = t.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const qIdx = lines.map((l, i) => (/[?؟]\s*$/.test(l) && l.length <= 200 ? i : -1)).filter((i) => i >= 0);
  if (qIdx.length < 3) return null;
  const out: string[] = [];
  if (qIdx[0] > 0) out.push(lines.slice(0, qIdx[0]).join(" "));
  qIdx.forEach((q, k) => {
    const answer = lines.slice(q + 1, qIdx[k + 1] ?? lines.length).join(" ");
    if (answer) out.push(`${lines[q]} ${answer}`);
  });
  return out.length >= 3 ? out : null;
}

export function chunkDocument(text: string, chunkSize = CHUNK_SIZE, overlap = CHUNK_OVERLAP): string[] {
  // A form feed on its own line is a section break its writer put (the
  // onboarding products document: one product per section, Smoovee
  // 2026-11-08): each section is its own chunk, so "תמי 4" retrieves the
  // product that fits it rather than 500 words of seven products.
  if (/\n\f\n/.test(text)) {
    return text.split(/\n\f\n/).map((s) => s.trim()).filter(Boolean).flatMap((s) => chunkDocument(s, chunkSize, overlap));
  }
  const faq = faqChunks(text);
  if (faq) return faq.flatMap((c) => (c.split(/\s+/).length > chunkSize ? chunkWindows(c, chunkSize, overlap) : [c]));
  return chunkWindows(text, chunkSize, overlap);
}

function chunkWindows(text: string, chunkSize: number, overlap: number): string[] {
  const words = text.split(/\s+/);
  if (words.length <= chunkSize) return [text.trim()];

  const chunks: string[] = [];
  let start = 0;
  while (start < words.length) {
    const end = Math.min(start + chunkSize, words.length);
    const chunk = words.slice(start, end).join(" ").trim();
    if (chunk) chunks.push(chunk);
    if (end >= words.length) break;
    start += chunkSize - overlap;
  }
  return chunks;
}

/**
 * Create-or-update a document that originates from an external sync source
 * (Google Drive, Confluence). Keyed by (knowledgeBaseId, sourceUrl) so a given
 * source page/file maps to exactly ONE document - re-syncing never duplicates.
 *
 * `changeKey` is an opaque version marker (Drive modifiedTime, Confluence
 * version number). When it matches what we stored last time the document is
 * left untouched (no re-embed, no LLM cost). When it differs - or the document
 * is new - the content is (re)written and re-embedded via processDocument.
 *
 * Returns the outcome so callers can report imported/updated/skipped counts.
 */
export async function upsertSyncedDocument(params: {
  knowledgeBaseId: string;
  tenantId: string;
  title: string;
  content: string;
  sourceType: string;
  sourceUrl: string;
  changeKey: string;
  metadata?: Record<string, unknown>;
}): Promise<"created" | "updated" | "skipped"> {
  const { knowledgeBaseId, tenantId, title, content, sourceType, sourceUrl, changeKey } = params;
  const metadata = { ...(params.metadata || {}), syncChangeKey: changeKey };

  const existing = await prisma.knowledgeDocument.findFirst({
    where: { knowledgeBaseId, tenantId, sourceUrl },
    select: { id: true, metadata: true },
  });

  if (existing) {
    const prev = ((existing.metadata as Record<string, unknown> | null) ?? {});
    const prevKey = (prev as any).syncChangeKey;
    // Unchanged at the source - nothing to do (avoids needless re-embedding).
    if (prevKey && changeKey && prevKey === changeKey) return "skipped";
    // A person's edit outranks the source (K11, 2026-10-13): the same rule the
    // website re-scan follows. Reported as skipped so callers' counts hold.
    if ((prev as any).manualEdit === true) {
      console.log(`[KnowledgeSync] ${existing.id} kept: edited by a person`);
      return "skipped";
    }

    // Merged, not replaced: the summary and provenance stay (an old error goes).
    const { error: _staleError, ...kept } = prev as Record<string, unknown>;
    await prisma.knowledgeDocument.update({
      where: { id: existing.id },
      data: { title, content, sourceType, metadata: { ...kept, ...metadata } as any, status: "pending" },
    });
    await processDocument(existing.id).catch((err) => {
      console.error(`[KnowledgeSync] Failed to re-embed ${existing.id}:`, err.message);
    });
    return "updated";
  }

  const doc = await prisma.knowledgeDocument.create({
    data: { knowledgeBaseId, tenantId, title, content, sourceType, sourceUrl, status: "pending", metadata },
  });
  await processDocument(doc.id).catch((err) => {
    console.error(`[KnowledgeSync] Failed to embed ${doc.id}:`, err.message);
  });
  return "created";
}

export async function processDocument(documentId: string): Promise<void> {
  const document = await prisma.knowledgeDocument.findUnique({
    where: { id: documentId },
  });
  if (!document) throw new Error(`Document ${documentId} not found`);
  // A retired document stays out of retrieval until it is restored (POST .../restore sets it pending first).
  if (document.status === RETIRED_STATUS) return;

  // Mark as processing
  await prisma.knowledgeDocument.update({
    where: { id: documentId },
    data: { status: "processing" },
  });

  try {
    // Delete existing chunks from Qdrant
    await deleteByDocumentId(documentId);

    // Delete existing chunk records from Postgres
    await prisma.knowledgeChunk.deleteMany({ where: { tenantId: document.tenantId, documentId } });

    // Chunk the document
    const chunks = chunkDocument(document.content);

    // Process each chunk: generate embedding and store in Qdrant
    const qdrantPoints: { id: string; vector: number[]; payload: any }[] = [];

    for (let i = 0; i < chunks.length; i++) {
      const chunkText = chunks[i];
      const embedding = await generateEmbedding(chunkText, { tenantId: document.tenantId, documentId });
      const chunkId = randomUUID();

      // Store metadata in Postgres
      await prisma.knowledgeChunk.create({
        data: {
          id: chunkId,
          documentId,
          tenantId: document.tenantId,
          content: chunkText,
          chunkIndex: i,
        },
      });

      // Collect for batch upsert to Qdrant
      qdrantPoints.push({
        id: chunkId,
        vector: embedding,
        payload: {
          tenantId: document.tenantId,
          documentId,
          knowledgeBaseId: document.knowledgeBaseId,
          documentTitle: document.title,
          content: chunkText,
          chunkIndex: i,
          sourceType: document.sourceType,
        },
      });
    }

    // Batch upsert all vectors to Qdrant
    await upsertChunks(qdrantPoints);

    // Mark as ready
    await prisma.knowledgeDocument.update({
      where: { id: documentId },
      data: { status: "ready", chunkCount: chunks.length },
    });

    console.log(`[Embedding] Processed document ${documentId}: ${chunks.length} chunks -> Qdrant`);

    // What the document contains, in a line, for the Knowledge center. Made
    // here because every ingest and update passes through; kept until the
    // content changes. Never fails the document.
    // A video entry's text is the business's own card (product-video.service): no summary line for it.
    if (document.sourceType !== "video") await ensureDocumentSummary(documentId);
  } catch (err: any) {
    console.error(`[Embedding] Failed to process document ${documentId}:`, err.message);
    await prisma.knowledgeDocument.update({
      where: { id: documentId },
      // Merged: replacing the whole bag dropped provenance, the sync change key
      // and the summary along with the error.
      data: { status: "error", metadata: { ...((document.metadata as Record<string, unknown> | null) ?? {}), error: err.message } as any },
    });
    throw err;
  }
}
