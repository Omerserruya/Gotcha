/**
 * Re-chunk and re-embed one knowledge document (Smoovee's "שאלות נפוצות", 2026-11-24): a dry run that writes nothing,
 * and a write that never leaves the document without chunks and touches nothing else.
 */
import { describe, it, expect, vi } from "vitest";
vi.mock("../services/ai.service", () => ({ initAIService: vi.fn(), generateEmbedding: vi.fn() }));
vi.mock("../services/qdrant.service", () => ({ upsertChunks: vi.fn(), deletePointsByIds: vi.fn(), deleteByDocumentId: vi.fn() }));
vi.mock("../services/knowledge-summary.service", () => ({ ensureDocumentSummary: vi.fn() }));

import { parseReembedArgs, reembedDocument } from "../scripts/reembed-doc";
import { chunkDocument } from "../services/embedding.service";

const FAQ = `שאלות נפוצות
Q: תוך כמה זמן הסמובי מגיע אלי הביתה? A: בין 3-7 ימי עסקים.
Q: מה עובי החומר? A: 2.2 - 2.5 מ"מ.
Q: אפשר להחזיר? A: כן, תוך 14 יום.`;

function world(o: { failEmbedAt?: number; failTx?: boolean } = {}) {
  const log: string[] = [];
  const rows = new Map<string, any>([["old1", { id: "old1", documentId: "d1", tenantId: "t1" }]]);
  const doc = { id: "d1", tenantId: "t1", knowledgeBaseId: "kb1", title: "שאלות נפוצות", content: FAQ, chunkCount: 1, status: "ready", metadata: { summary: "x" } };
  let n = 0;
  const db = {
    knowledgeDocument: { findFirst: async (a: any) => (a.where.id === "d1" && a.where.tenantId === "t1" ? doc : null) },
    knowledgeChunk: { findMany: async () => [...rows.values()].map((r) => ({ id: r.id })) },
    $transaction: async (fn: any) => {
      log.push("tx");
      const staged = new Map(rows);
      const tx = {
        knowledgeChunk: {
          create: async (a: any) => { staged.set(a.data.id, a.data); },
          deleteMany: async (a: any) => { for (const id of a.where.id.in) staged.delete(id); },
        },
        knowledgeDocument: { update: async (a: any) => { if (o.failTx) throw new Error("db down"); log.push(`count=${a.data.chunkCount}`); expect(Object.keys(a.data)).toEqual(["chunkCount"]); } },
      };
      await fn(tx);
      rows.clear(); for (const [k, v] of staged) rows.set(k, v);
    },
  };
  const deps = {
    db,
    chunk: (t: string) => chunkDocument(t),
    embed: async () => { if (o.failEmbedAt != null && n === o.failEmbedAt) throw new Error("embedding down"); n++; return [0.1, 0.2]; },
    upsert: vi.fn(async (pts: any[]) => { log.push(`upsert ${pts.length}`); }),
    deletePoints: vi.fn(async (ids: string[]) => { log.push(`delete ${ids.join(",")}`); }),
    newId: (() => { let k = 0; return () => `new${++k}`; })(),
  };
  return { log, rows, deps };
}

describe("args", () => {
  it("--doc and --tenant required; --write opt-in", () => {
    expect(() => parseReembedArgs(["--doc", "d1"])).toThrow();
    expect(parseReembedArgs(["--doc", "d1", "--tenant", "t1"])).toEqual({ doc: "d1", tenant: "t1", write: false });
  });
});

describe("★ dry run", () => {
  it("prints the new chunks and writes nothing", async () => {
    const w = world();
    const r = await reembedDocument({ doc: "d1", tenant: "t1", write: false }, w.deps as any);
    expect(r).toMatchObject({ written: false, before: 1 });
    expect(r.chunks).toHaveLength(4);
    expect(r.chunks.find((c) => c.includes("תוך כמה זמן הסמובי"))).toContain("3-7 ימי עסקים");
    expect(w.log).toEqual([]);
  });
  it("another tenant's document is not found", async () => {
    expect((await reembedDocument({ doc: "d1", tenant: "t2", write: false }, world().deps as any)).why).toMatch(/no such document/);
  });
});

describe("★ the write: new first, old out after, nothing else", () => {
  it("embed all, add the new vectors, one transaction for the rows, then delete the old vectors by id", async () => {
    const w = world();
    const r = await reembedDocument({ doc: "d1", tenant: "t1", write: true }, w.deps as any);
    expect(r.written).toBe(true);
    expect(w.log).toEqual(["upsert 4", "tx", "count=4", "delete old1"]);
    expect([...w.rows.keys()]).toEqual(["new1", "new2", "new3", "new4"]);
  });
  it("an embedding fails: nothing changed at all", async () => {
    const w = world({ failEmbedAt: 2 });
    await expect(reembedDocument({ doc: "d1", tenant: "t1", write: true }, w.deps as any)).rejects.toThrow(/embedding down/);
    expect(w.log).toEqual([]);
    expect([...w.rows.keys()]).toEqual(["old1"]);
  });
  it("the transaction fails: the rows are as they were, the new vectors are taken back, the old stay", async () => {
    const w = world({ failTx: true });
    await expect(reembedDocument({ doc: "d1", tenant: "t1", write: true }, w.deps as any)).rejects.toThrow(/db down/);
    expect([...w.rows.keys()]).toEqual(["old1"]);
    expect(w.log).toEqual(["upsert 4", "tx", "delete new1,new2,new3,new4"]);
  });
});
