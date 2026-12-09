/** The turn's knowledge searches with their scores (tools.ts knowledgeTraceScope, 2026-12-09). */
import { describe, it, expect, vi } from "vitest";
vi.mock("../services/ai.service", () => ({ generateEmbedding: vi.fn(), generateResponse: vi.fn(), initAIService: vi.fn() }));
import { defaultKnowledge, knowledgeTraceScope } from "../services/reply-engine/tools";

const vector = async () => [{ content: "גובה המשטח", score: 0.71, documentTitle: "מה גובה המשטח?", chunkIndex: 0, documentId: "a" }];
const lexical = async () => [{ content: "תמי 4 (כל הדגמים): סמובי אלכסה", score: 0.63, documentTitle: "קטלוג", chunkIndex: 0, documentId: "b", modelHit: true } as any];

describe("knowledge scores trace", () => {
  it("inside a turn's scope: the query, the model, both lists with scores, and what was kept", async () => {
    const store: any[] = [];
    await knowledgeTraceScope.run(store, () => defaultKnowledge("t", "תמי 4 רגיל 0501234567", "a", { vector: vector as any, lexical: lexical as any }));
    expect(store).toHaveLength(1);
    expect(store[0]).toMatchObject({ query: "תמי 4 רגיל #", models: ["תמי 4"], vector: [{ t: "מה גובה המשטח?", s: 0.71 }], lexical: [{ t: "קטלוג", s: 0.63, m: true }] });
    expect(store[0].kept[0]).toBe("קטלוג");
  });
  it("outside a scope nothing is kept", async () => {
    await defaultKnowledge("t", "שאלה", "a", { vector: vector as any, lexical: lexical as any });
    expect(knowledgeTraceScope.getStore()).toBeUndefined();
  });
});
