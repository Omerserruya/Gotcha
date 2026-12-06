/**
 * Re-chunk and re-embed ONE knowledge document with the current chunker (2026-11-24: Smoovee's "שאלות נפוצות" was one
 * chunk of a dozen answers; the FAQ chunker makes one chunk per question with its answer).
 *
 *   npx tsx src/scripts/reembed-doc.ts --doc <id> --tenant <id>            (dry run: the new chunks, nothing written)
 *   npx tsx src/scripts/reembed-doc.ts --doc <id> --tenant <id> --write    (replace this document's chunks)
 *
 * The write never leaves the document with no chunks: every new chunk is embedded first (any failure stops it, nothing
 * changed); the new vectors are added beside the old; then one transaction writes the new chunk rows, deletes the old
 * rows and sets chunkCount; only then are the old vectors deleted (by their ids). Nothing else is touched: not the
 * document's text, title, status, metadata or summary, and no other document.
 */
import { randomUUID } from "crypto";
import { prisma, withCrossTenantAccess } from "@chatcenter/shared";
import { chunkDocument, generateEmbedding } from "../services/embedding.service";
import { upsertChunks, deletePointsByIds } from "../services/qdrant.service";
import { initAIService } from "../services/ai.service";

export interface ReembedArgs { doc: string; tenant: string; write: boolean }

export function parseReembedArgs(argv: string[]): ReembedArgs {
  const get = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const doc = String(get("--doc") ?? "").trim();
  const tenant = String(get("--tenant") ?? "").trim();
  if (!doc || !tenant) throw new Error("--doc <id> and --tenant <id> are required");
  return { doc, tenant, write: argv.includes("--write") };
}

export interface ReembedDeps {
  db: any;
  chunk: (text: string) => string[];
  embed: (text: string, ctx: { tenantId: string; documentId: string }) => Promise<number[]>;
  upsert: typeof upsertChunks;
  deletePoints: typeof deletePointsByIds;
  newId: () => string;
}

export async function reembedDocument(a: ReembedArgs, deps: ReembedDeps): Promise<{ written: boolean; before: number; chunks: string[]; why?: string }> {
  const doc = await deps.db.knowledgeDocument.findFirst({ where: { id: a.doc, tenantId: a.tenant }, select: { id: true, tenantId: true, knowledgeBaseId: true, title: true, content: true } });
  if (!doc) return { written: false, before: 0, chunks: [], why: "no such document for this tenant" };
  const old: Array<{ id: string }> = await deps.db.knowledgeChunk.findMany({ where: { tenantId: a.tenant, documentId: a.doc }, select: { id: true } });
  const chunks = deps.chunk(String(doc.content ?? ""));
  if (!a.write) return { written: false, before: old.length, chunks };
  if (!chunks.length) return { written: false, before: old.length, chunks, why: "the chunker produced nothing; the old chunks stay" };

  // 1. Every embedding first: a failure here changes nothing.
  const fresh: Array<{ id: string; text: string; vector: number[] }> = [];
  for (const text of chunks) fresh.push({ id: deps.newId(), text, vector: await deps.embed(text, { tenantId: a.tenant, documentId: a.doc }) });
  // 2. The new vectors beside the old.
  await deps.upsert(fresh.map((c, i) => ({ id: c.id, vector: c.vector, payload: { tenantId: a.tenant, documentId: a.doc, knowledgeBaseId: doc.knowledgeBaseId, documentTitle: doc.title, content: c.text, chunkIndex: i } })));
  // 3. The rows, in one transaction: new in, old out, the count.
  try {
    await deps.db.$transaction(async (tx: any) => {
      for (let i = 0; i < fresh.length; i++) await tx.knowledgeChunk.create({ data: { id: fresh[i].id, documentId: a.doc, tenantId: a.tenant, content: fresh[i].text, chunkIndex: i } });
      if (old.length) await tx.knowledgeChunk.deleteMany({ where: { tenantId: a.tenant, documentId: a.doc, id: { in: old.map((o) => o.id) } } });
      await tx.knowledgeDocument.update({ where: { id: a.doc }, data: { chunkCount: fresh.length } });
    });
  } catch (err) {
    // The rows did not change: take the new vectors back out, the old ones are still there.
    await deps.deletePoints(fresh.map((c) => c.id)).catch(() => undefined);
    throw err;
  }
  // 4. Only now the old vectors.
  await deps.deletePoints(old.map((o) => o.id));
  return { written: true, before: old.length, chunks };
}

async function main() {
  const a = parseReembedArgs(process.argv.slice(2));
  if (a.write) {
    if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set: run this inside the ai container");
    initAIService({ apiKey: process.env.OPENAI_API_KEY, baseURL: process.env.OPENAI_BASE_URL || undefined, defaultModel: process.env.OPENAI_DEFAULT_MODEL || undefined, defaultEmbeddingModel: process.env.EMBEDDING_MODEL || undefined });
  }
  const r = await withCrossTenantAccess(() => reembedDocument(a, { db: prisma, chunk: (t) => chunkDocument(t), embed: generateEmbedding, upsert: upsertChunks, deletePoints: deletePointsByIds, newId: randomUUID }));
  console.log(`[reembed-doc] ${a.write ? (r.written ? "WRITTEN" : `NOT written: ${r.why}`) : "DRY RUN, nothing written"}. doc=${a.doc} chunks before ${r.before}, after ${r.chunks.length}`);
  r.chunks.forEach((c, i) => console.log(`  ${i + 1}. ${c.replace(/\s+/g, " ").slice(0, 60)}`));
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch((err) => { console.error("[reembed-doc] failed:", err?.message ?? err); process.exit(1); });
}
