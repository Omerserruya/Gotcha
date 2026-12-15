import { Router, Request, Response } from "express";
import { prisma, authenticate, resolveTenant, requireOnboardingOrActiveTenant, requirePermissionOrRole, safeFetch, requireEntitlement, requireCapacity } from "@chatcenter/shared";
import { processDocument } from "../services/embedding.service";
import { retirable, RETIRED_STATUS } from "../lib/knowledge-retire";
import { summaryOf } from "../services/knowledge-summary.service";
import { deleteByDocumentId, deleteByKnowledgeBaseId } from "../services/qdrant.service";
import { parseFile, isAllowedMimeType, resolveMimeType } from "../services/file-parser.service";
import multer from "multer";

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
});

/**
 * Document metadata is provenance, not a free-form bag. It is written by the
 * onboarding projection and read back by the re-scan reconciler and the
 * Knowledge Manager, so it is allowlisted on the way in: a client must not be
 * able to smuggle a `tenantId` (which would be read as authoritative by a
 * future consumer) or an unbounded blob into a Json column.
 */
const DOC_META_KEYS = new Set([
  "origin", "topic", "sourceType", "dedupeKey", "sourceUrl", "normalizedUrl",
  "checksum", "scanVersion", "language", "createdDuringOnboarding",
  "lastRefreshedAt", "manualEdit",
]);

function sanitizeDocMetadata(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!DOC_META_KEYS.has(k)) continue;
    if (typeof v === "string") out[k] = v.slice(0, 2048);
    else if (typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

// PENDING_ONBOARDING is allowed: Movement 6 of onboarding uploads files and
// creates the first knowledge base BEFORE the tenant flips ACTIVE.
router.use(authenticate, resolveTenant, requireOnboardingOrActiveTenant(), requirePermissionOrRole("ai:knowledge:read", "ADMIN"));

// List knowledge bases
router.get("/", async (req: Request, res: Response) => {
  try {
    const knowledgeBases = await prisma.knowledgeBase.findMany({
      where: { tenantId: req.tenantId! },
      include: {
        documents: {
          // Canned replies have their own screen (routes/canned-replies.ts); their documents are not listed here.
          where: { sourceType: { not: "canned_reply" } },
          // `metadata` and `sourceUrl` are selected because the Knowledge
          // Manager renders provenance (where this came from, when it was last
          // refreshed, whether a human edited it) and the re-scan reconciler
          // matches on metadata.dedupeKey. `updatedAt` drives "last refreshed".
          select: {
            id: true, title: true, status: true, chunkCount: true,
            sourceType: true, sourceUrl: true, metadata: true,
            createdAt: true, updatedAt: true,
          },
          orderBy: { createdAt: "desc" },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    // `summary`: one stored line on what each document contains (B3), made when
    // it was processed - never generated here.
    res.json({
      data: knowledgeBases.map((kb) => ({
        ...kb,
        documents: kb.documents.map((d) => ({ ...d, summary: summaryOf(d.metadata) })),
      })),
    });
  } catch (err) {
    console.error("List knowledge bases error:", err);
    res.status(500).json({ error: "Failed to list knowledge bases" });
  }
});

/*
 * GET /api/knowledge-bases/search?q=&limit= - find knowledge by what it says
 * (2026-10-14): the documents whose title or content contain q, this
 * workspace's only, with a short snippet around the first match.
 *
 * A plain case-insensitive contains (ILIKE), which works for Hebrew as for
 * English: a person searching Knowledge Center types words they expect to
 * see. Meaning-based search (the vector index) answers a different question
 * and can come later as its own mode. Title matches first, then the most
 * recently changed. Same gate as the list (ai:knowledge:read).
 */
export const SEARCH_MAX_Q = 200;
export const SEARCH_MAX_LIMIT = 50;
const SNIPPET_SIDE = 60;

/** The text around the first match of q in content ("...before MATCH after..."), whitespace collapsed. */
export function snippetAround(content: string, q: string, side = SNIPPET_SIDE): string | null {
  const text = String(content ?? "").replace(/\s+/g, " ").trim();
  const at = text.toLowerCase().indexOf(q.toLowerCase());
  if (at < 0) return null;
  const start = Math.max(0, at - side);
  const end = Math.min(text.length, at + q.length + side);
  return `${start > 0 ? "..." : ""}${text.slice(start, end).trim()}${end < text.length ? "..." : ""}`;
}

router.get("/search", async (req: Request, res: Response) => {
  const q = typeof req.query.q === "string" ? req.query.q.replace(/\s+/g, " ").trim() : "";
  if (q.length < 2) { res.status(400).json({ error: "Search for at least 2 characters", code: "QUERY_TOO_SHORT" }); return; }
  if (q.length > SEARCH_MAX_Q) { res.status(400).json({ error: "The search is too long", code: "QUERY_TOO_LONG", max: SEARCH_MAX_Q }); return; }
  const rawLimit = Number.parseInt(String(req.query.limit ?? ""), 10);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, SEARCH_MAX_LIMIT) : 20;
  try {
    const rows = await prisma.knowledgeDocument.findMany({
      where: {
        tenantId: req.tenantId!,
        sourceType: { not: "canned_reply" },
        OR: [{ title: { contains: q, mode: "insensitive" } }, { content: { contains: q, mode: "insensitive" } }],
      },
      select: { id: true, knowledgeBaseId: true, title: true, content: true, updatedAt: true, knowledgeBase: { select: { name: true } } },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      take: 200,
    });
    const lower = q.toLowerCase();
    const hits = rows
      .map((d: any) => {
        const inTitle = String(d.title ?? "").toLowerCase().includes(lower);
        return {
          id: d.id,
          knowledgeBaseId: d.knowledgeBaseId,
          knowledgeBaseName: d.knowledgeBase?.name ?? null,
          title: d.title,
          matchIn: inTitle ? "title" : "content",
          // The content around the match; for a title-only match, the opening.
          snippet: snippetAround(d.content ?? "", q) ?? (String(d.content ?? "").replace(/\s+/g, " ").trim().slice(0, SNIPPET_SIDE * 2) || null),
          updatedAt: d.updatedAt,
        };
      })
      // Title matches first; the rest keep the recency order.
      .sort((a, b) => (a.matchIn === b.matchIn ? 0 : a.matchIn === "title" ? -1 : 1));
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ data: hits.slice(0, limit), q, hasMore: hits.length > limit });
  } catch (err) {
    console.error("Knowledge search error:", err);
    res.status(500).json({ error: "Failed to search knowledge" });
  }
});

/*
 * One document, for the Knowledge center's detail drawer (K6, 2026-10-11).
 * Same permission as the list (the router's ai:knowledge:read), scoped by
 * tenant AND knowledge base. Only stored text and allowlisted provenance leave
 * here - for a connected source (Drive, Confluence) that is the extracted text
 * we keep, never a token; a URL loses any credential-looking query parameter.
 */
const DOC_CONTENT_CAP = 20_000;
const DOC_SECTIONS_CAP = 50;
const SECTION_PREVIEW = 240;
const SECRET_PARAM = /token|key|secret|sig|signature|auth|password|code/i;

export function safeSourceUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    u.username = "";
    u.password = "";
    for (const k of [...u.searchParams.keys()]) if (SECRET_PARAM.test(k)) u.searchParams.delete(k);
    return u.toString();
  } catch {
    return null;
  }
}

router.get("/:id/documents/:docId", async (req: Request, res: Response) => {
  try {
    const doc = await prisma.knowledgeDocument.findFirst({
      where: { id: req.params.docId as string, knowledgeBaseId: req.params.id as string, tenantId: req.tenantId! },
      select: { id: true, knowledgeBaseId: true, title: true, content: true, sourceType: true, sourceUrl: true, status: true, chunkCount: true, metadata: true, createdAt: true, updatedAt: true },
    });
    if (!doc) { res.status(404).json({ error: "Document not found" }); return; }
    const [sectionCount, sections] = await Promise.all([
      prisma.knowledgeChunk.count({ where: { documentId: doc.id, tenantId: req.tenantId! } }),
      prisma.knowledgeChunk.findMany({
        where: { documentId: doc.id, tenantId: req.tenantId! },
        select: { chunkIndex: true, content: true },
        orderBy: { chunkIndex: "asc" },
        take: DOC_SECTIONS_CAP,
      }),
    ]);
    const content = doc.content ?? "";
    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      data: {
        id: doc.id,
        knowledgeBaseId: doc.knowledgeBaseId,
        title: doc.title,
        summary: summaryOf(doc.metadata),
        type: doc.sourceType,
        sourceUrl: safeSourceUrl(doc.sourceUrl),
        status: doc.status,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
        content: content.slice(0, DOC_CONTENT_CAP),
        contentLength: content.length,
        truncated: content.length > DOC_CONTENT_CAP,
        metadata: sanitizeDocMetadata(doc.metadata) ?? null,
        // What the AI reads: the stored sections it searches, not the raw text.
        ai: {
          sectionCount,
          sections: sections.map((c) => ({ index: c.chunkIndex, length: c.content.length, preview: c.content.slice(0, SECTION_PREVIEW) })),
          sectionsTruncated: sectionCount > sections.length,
          // No per-document facts are extracted today; null rather than [] so
          // "none found" is never claimed.
          facts: null,
        },
      },
    });
  } catch (err) {
    console.error("Get knowledge document error:", err);
    res.status(500).json({ error: "Failed to get document" });
  }
});

// Create knowledge base
router.post(
  "/",
  requirePermissionOrRole("ai:knowledge:write", "ADMIN"),
  requireEntitlement("ai.knowledge_base"),
  requireCapacity("limit:knowledge_sources", (tenantId) => prisma.knowledgeBase.count({ where: { tenantId } })),
  async (req: Request, res: Response) => {
  try {
    const { name, description } = req.body;
    if (!name) {
      res.status(400).json({ error: "Name is required" });
      return;
    }

    const kb = await prisma.knowledgeBase.create({
      data: {
        tenantId: req.tenantId!,
        name,
        description: description || null,
      },
    });
    res.status(201).json({ data: kb });
  } catch (err) {
    console.error("Create knowledge base error:", err);
    res.status(500).json({ error: "Failed to create knowledge base" });
  }
});

// Update knowledge base
router.patch("/:id", requirePermissionOrRole("ai:knowledge:write", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const kb = await prisma.knowledgeBase.findFirst({
      where: { id: String(req.params.id), tenantId: req.tenantId! },
    });
    if (!kb) { res.status(404).json({ error: "Knowledge base not found" }); return; }

    const { name, description, isActive } = req.body;
    const updated = await prisma.knowledgeBase.update({
      where: { id: kb.id },
      data: {
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(isActive !== undefined ? { isActive } : {}),
      },
    });
    res.json({ data: updated });
  } catch (err) {
    console.error("Update knowledge base error:", err);
    res.status(500).json({ error: "Failed to update knowledge base" });
  }
});

// Delete knowledge base
router.delete("/:id", requirePermissionOrRole("ai:knowledge:write", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const kb = await prisma.knowledgeBase.findFirst({
      where: { id: String(req.params.id), tenantId: req.tenantId! },
    });
    if (!kb) { res.status(404).json({ error: "Knowledge base not found" }); return; }

    await deleteByKnowledgeBaseId(kb.id);
    await prisma.knowledgeBase.delete({ where: { id: kb.id } });
    res.json({ data: { deleted: true } });
  } catch (err) {
    console.error("Delete knowledge base error:", err);
    res.status(500).json({ error: "Failed to delete knowledge base" });
  }
});

// Upload document to knowledge base
router.post("/:id/documents", requirePermissionOrRole("ai:knowledge:write", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const kb = await prisma.knowledgeBase.findFirst({
      where: { id: String(req.params.id), tenantId: req.tenantId! },
    });
    if (!kb) { res.status(404).json({ error: "Knowledge base not found" }); return; }

    let { title, content, sourceType, sourceUrl, metadata } = req.body;

    if (sourceType === "url" && sourceUrl) {
      try {
        // SSRF-hardened: scheme allowlist, DNS-resolved private/metadata IP
        // block, per-hop redirect revalidation. Never bare-fetch a URL that
        // came from a request body.
        const response = await safeFetch(String(sourceUrl), {
          headers: { "User-Agent": "ChatCenter-Bot/1.0" },
          timeoutMs: 30000,
        });
        if (!response.ok && response.status === 0) {
          throw new Error(response.error || "fetch blocked");
        }
        const html = response.text;
        const textContent = html
          .replace(/<script[\s\S]*?<\/script>/gi, "")
          .replace(/<style[\s\S]*?<\/style>/gi, "")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim();
        content = textContent.slice(0, 100000);
        title = title || new URL(sourceUrl).hostname;
      } catch (err) {
        console.error("[KB] URL crawl failed:", err);
        // Fall back to storing URL as content if fetch fails
      }
    }

    if (!title || !content) {
      res.status(400).json({ error: "Title and content are required" });
      return;
    }

    const doc = await prisma.knowledgeDocument.create({
      data: {
        knowledgeBaseId: kb.id,
        tenantId: req.tenantId!,
        title,
        content,
        sourceType: sourceType || "text",
        sourceUrl: sourceUrl || null,
        // Provenance travels with the document: which onboarding source it
        // came from, its content checksum and its dedupe key. Without this the
        // re-scan has no way to recognise a page it already ingested and can
        // only ever append, which is how a knowledge base grows a fresh copy
        // of every page on each refresh.
        metadata: sanitizeDocMetadata(metadata),
        status: "pending",
      },
    });

    // Auto-trigger processing, same as the file-upload route. Without this a
    // document created here stays `pending` with no embeddings, so it is never
    // retrievable - the readiness report's "answer it now" gap resolver looked
    // like it saved while the employee never actually learned the answer.
    processDocument(doc.id).catch((err) => {
      console.error(`[Knowledge] Background processing failed for ${doc.id}:`, err.message);
    });

    res.status(201).json({ data: doc });
  } catch (err) {
    console.error("Upload document error:", err);
    res.status(500).json({ error: "Failed to upload document" });
  }
});

// Update a document in place (content and/or provenance metadata).
//
// This route is what makes a website re-scan a REFRESH rather than an append.
// Without it the only way to reflect a changed page was to create a second
// document, so every refresh grew the knowledge base and retrieval started
// returning several stale copies of the same page ranked above the current
// one. Re-embedding is triggered only when the body actually changed, so an
// unchanged page costs nothing.
router.put("/:id/documents/:docId", requirePermissionOrRole("ai:knowledge:write", "ADMIN"), async (req: Request, res: Response) => {
  try {
    // Tenant scoping is on the WHERE, not on a post-hoc check: a document id
    // from another tenant simply does not match and 404s.
    const doc = await prisma.knowledgeDocument.findFirst({
      where: { id: String(req.params.docId), knowledgeBaseId: String(req.params.id), tenantId: req.tenantId! },
    });
    if (!doc) { res.status(404).json({ error: "Document not found" }); return; }

    const { title, content, metadata, manualEdit } = req.body as {
      title?: string; content?: string; metadata?: unknown; manualEdit?: boolean;
    };

    const nextContent = typeof content === "string" && content.trim() ? content : doc.content;
    const contentChanged = nextContent !== doc.content;

    // A human editing the body stamps manualEdit, which makes later machine
    // refreshes leave this document alone. The flag is sticky: once a person
    // has corrected an entry, a scan must not quietly un-correct it.
    const priorMeta = (doc.metadata && typeof doc.metadata === "object" && !Array.isArray(doc.metadata))
      ? (doc.metadata as Record<string, unknown>)
      : {};
    const incoming = sanitizeDocMetadata(metadata) ?? {};
    const nextMeta: Record<string, unknown> = { ...priorMeta, ...incoming };
    if (manualEdit === true) nextMeta.manualEdit = true;
    else if (priorMeta.manualEdit === true) nextMeta.manualEdit = true;

    const updated = await prisma.knowledgeDocument.update({
      where: { id: doc.id },
      data: {
        title: typeof title === "string" && title.trim() ? title.trim() : doc.title,
        content: nextContent,
        metadata: nextMeta,
        // Only a content change invalidates the vectors.
        status: contentChanged ? "pending" : doc.status,
      },
    });

    if (contentChanged) {
      // Drop the old vectors FIRST. Re-embedding without deleting leaves the
      // superseded chunks in Qdrant, so retrieval keeps answering from text
      // the customer already corrected.
      await deleteByDocumentId(doc.id).catch((err) => {
        console.error(`[Knowledge] Failed clearing vectors for ${doc.id}:`, err?.message);
      });
      processDocument(doc.id).catch((err) => {
        console.error(`[Knowledge] Background reprocessing failed for ${doc.id}:`, err.message);
      });
    }

    res.json({ data: { ...updated, reprocessing: contentChanged } });
  } catch (err) {
    console.error("Update document error:", err);
    res.status(500).json({ error: "Failed to update document" });
  }
});

// Delete document
router.delete("/:id/documents/:docId", requirePermissionOrRole("ai:knowledge:write", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const doc = await prisma.knowledgeDocument.findFirst({
      where: { id: String(req.params.docId), knowledgeBaseId: String(req.params.id), tenantId: req.tenantId! },
    });
    if (!doc) { res.status(404).json({ error: "Document not found" }); return; }
    // A synced item (Drive, Confluence) is recreated by the next hourly sync,
    // so deleting it here would look like it worked and then come back
    // (K11, 2026-10-13). It is removed at the source, or by not syncing it.
    if ((doc.metadata as any)?.syncChangeKey) {
      res.status(409).json({
        error: "This document is kept in sync with its source. Remove it there, or stop syncing it, and it leaves the knowledge base.",
        code: "SYNCED_DOCUMENT",
        sourceType: doc.sourceType,
        sourceUrl: safeSourceUrl(doc.sourceUrl),
      });
      return;
    }

    await deleteByDocumentId(doc.id);
    await prisma.knowledgeDocument.delete({ where: { id: doc.id } });
    res.json({ data: { deleted: true } });
  } catch (err) {
    console.error("Delete document error:", err);
    res.status(500).json({ error: "Failed to delete document" });
  }
});

router.post("/:id/documents/:docId/retire", requirePermissionOrRole("ai:knowledge:write", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const doc = await prisma.knowledgeDocument.findFirst({
      where: { id: String(req.params.docId), knowledgeBaseId: String(req.params.id), tenantId: req.tenantId! },
      select: { id: true, status: true, sourceType: true, metadata: true },
    });
    if (!doc) { res.status(404).json({ error: "Document not found" }); return; }
    const refused = retirable(doc);
    if (refused) { res.status(409).json({ error: "This document is not retired by a scan", code: refused }); return; }
    const b = (req.body ?? {}) as { reason?: unknown; supersededBy?: unknown };
    const retired = {
      at: new Date().toISOString(),
      reason: typeof b.reason === "string" && /^[a-z_]{1,40}$/.test(b.reason) ? b.reason : "superseded",
      supersededBy: typeof b.supersededBy === "string" ? b.supersededBy.slice(0, 40) : null,
      priorStatus: doc.status,
    };
    await deleteByDocumentId(doc.id);
    await prisma.$transaction([
      prisma.knowledgeChunk.deleteMany({ where: { documentId: doc.id } }),
      prisma.knowledgeDocument.update({
        where: { id: doc.id },
        data: { status: RETIRED_STATUS, chunkCount: 0, metadata: { ...((doc.metadata as object) ?? {}), retired } },
      }),
    ]);
    res.json({ data: { retired: true, id: doc.id } });
  } catch (err) {
    console.error("Retire document error:", err);
    res.status(500).json({ error: "Failed to retire document" });
  }
});

router.post("/:id/documents/:docId/restore", requirePermissionOrRole("ai:knowledge:write", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const doc = await prisma.knowledgeDocument.findFirst({
      where: { id: String(req.params.docId), knowledgeBaseId: String(req.params.id), tenantId: req.tenantId! },
      select: { id: true, status: true, metadata: true },
    });
    if (!doc) { res.status(404).json({ error: "Document not found" }); return; }
    if (doc.status !== RETIRED_STATUS) { res.status(409).json({ error: "This document is not retired", code: "not_retired" }); return; }
    const { retired: _retired, ...meta } = ((doc.metadata as Record<string, unknown>) ?? {});
    await prisma.knowledgeDocument.update({ where: { id: doc.id }, data: { status: "pending", metadata: meta as any } });
    processDocument(doc.id).catch((err) => console.error(`[Knowledge] Restore processing failed for ${doc.id}:`, err?.message));
    res.json({ data: { restored: true, id: doc.id } });
  } catch (err) {
    console.error("Restore document error:", err);
    res.status(500).json({ error: "Failed to restore document" });
  }
});

// Upload file document to knowledge base
router.post("/:id/documents/upload", requirePermissionOrRole("ai:knowledge:write", "ADMIN"), upload.single("file"), async (req: Request, res: Response) => {
  try {
    const kb = await prisma.knowledgeBase.findFirst({
      where: { id: String(req.params.id), tenantId: req.tenantId! },
    });
    if (!kb) { res.status(404).json({ error: "Knowledge base not found" }); return; }

    const file = req.file;
    if (!file) { res.status(400).json({ error: "File is required" }); return; }

    const mime = resolveMimeType(file.mimetype, file.originalname);
    if (!isAllowedMimeType(mime)) {
      res.status(400).json({ error: "Unsupported file type. Allowed: PDF, DOCX, DOC, MD, TXT" });
      return;
    }

    const title = (req.body.title as string) || file.originalname.replace(/\.[^.]+$/, "");
    const content = await parseFile(file.buffer, mime);

    if (!content.trim()) {
      res.status(400).json({ error: "Could not extract text from file" });
      return;
    }

    const doc = await prisma.knowledgeDocument.create({
      data: {
        knowledgeBaseId: kb.id,
        tenantId: req.tenantId!,
        title,
        content,
        sourceType: "file",
        status: "pending",
        metadata: {
          originalFilename: file.originalname,
          mimeType: file.mimetype,
          fileSize: file.size,
        },
      },
    });

    // Auto-trigger processing
    processDocument(doc.id).catch((err) => {
      console.error(`[Knowledge] Background processing failed for ${doc.id}:`, err.message);
    });

    res.status(201).json({ data: doc });
  } catch (err: any) {
    console.error("File upload error:", err.message);
    res.status(500).json({ error: "Failed to upload file" });
  }
});

// Trigger document processing (embedding generation)
router.post("/:id/documents/:docId/process", requirePermissionOrRole("ai:knowledge:write", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const doc = await prisma.knowledgeDocument.findFirst({
      where: { id: String(req.params.docId), knowledgeBaseId: String(req.params.id), tenantId: req.tenantId! },
    });
    if (!doc) { res.status(404).json({ error: "Document not found" }); return; }

    // Process async - don't block the request
    processDocument(doc.id).catch((err) => {
      console.error(`[Knowledge] Background processing failed for ${doc.id}:`, err.message);
    });

    res.json({ data: { status: "processing", documentId: doc.id } });
  } catch (err) {
    console.error("Process document error:", err);
    res.status(500).json({ error: "Failed to trigger processing" });
  }
});

export default router;
