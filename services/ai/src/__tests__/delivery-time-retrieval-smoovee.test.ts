/**
 * Smoovee 2026-11-24, after the FAQ was re-embedded into 12 chunks: "בוקר אור תוך כמה ימים מגיעים ההזמנות ? יש לי 2
 * בדרך" retrieved ten sources about ordering ("איך אפשר לבצע הזמנה", "מתי הזמנה נחשבת תקפה"...) and not the FAQ's
 * "Q: תוך כמה זמן הסמובי מגיע אלי הביתה? A: ... בין 3-7 ימי עסקים". "ההזמנות" pulled in every ordering procedure.
 */
import { describe, it, expect, vi } from "vitest";
vi.mock("../services/ai.service", () => ({ generateEmbedding: vi.fn(), initAIService: vi.fn() }));
import { lexicalKnowledge, mergeKnowledge, knowledgeLimit, DELIVERY_TIME_ASK, KNOWLEDGE_GAP_SCORE } from "../services/knowledge.service";

const HER = "בוקר אור תוך כמה ימים מגיעים ההזמנות ? יש לי 2 בדרך";
const CHUNKS = [
  { title: "שאלות נפוצות", content: "Q: איך אפשר לבצע הזמנה? A: מבצעים הזמנה באתר, בוחרים מוצר ומשלמים בקופה." },
  { title: "שאלות נפוצות", content: "Q: מתי הזמנה נחשבת תקפה? A: הזמנה נחשבת תקפה לאחר אישור התשלום." },
  { title: "שאלות נפוצות", content: "Q: תוך כמה זמן הסמובי מגיע אלי הביתה? A: המשלוחים יוצאים תוך יום עסקים, ומגיעים בין 3-7 ימי עסקים." },
  { title: "משלוחים", content: "המשלוחים מתבצעים באמצעות חברת שילוח. מתעדכנים ומתאמים את מועד הגעת המשלוח מול השליח." },
  { title: "תקנון", content: "ההזמנות באתר כפופות לתקנון. ביטול הזמנה לפי חוק הגנת הצרכן." },
  { title: "החזרות", content: "אפשר להחזיר מוצר תוך 14 ימים מקבלת ההזמנה, באריזתו המקורית." },
  { title: "שאלות נפוצות", content: "Q: מאילו מוקדים לאסוף? A: איסוף עצמי מהמחסן בנשר, בתיאום מראש." },
  { title: "שאלות נפוצות", content: "Q: כמה עולה משלוח? A: משלוח עד הבית בעלות 39 ש\"ח, חינם בהזמנה מעל 400 ש\"ח." },
].map((c, i) => ({ ...c, chunkIndex: i, documentId: `d${i}` }));

const db = { knowledgeChunk: { findMany: async (a: any) => {
  const terms: string[] = a.where.OR.map((o: any) => o.content.contains.toLowerCase());
  return CHUNKS.filter((c) => terms.some((t) => c.content.toLowerCase().includes(t))).map((c) => ({ content: c.content, chunkIndex: c.chunkIndex, documentId: c.documentId, document: { title: c.title } }));
} } };

describe("★ her delivery-time question finds the FAQ answer", () => {
  it("it is a delivery-time ask; it keeps 8 chunks", () => {
    expect(DELIVERY_TIME_ASK.test(HER)).toBe(true);
    expect(knowledgeLimit(HER)).toBe(8);
    expect(DELIVERY_TIME_ASK.test("כמה עולה משלוח?")).toBe(false);
  });
  it("★ the 3-7 business days chunk comes first, above the ordering procedures", async () => {
    const out = await lexicalKnowledge("t1", HER, 5, null, { db, kbIds: ["kb1"] });
    expect(out[0].content).toContain("בין 3-7 ימי עסקים");
    expect(out[0].score).toBeGreaterThan(0.55);
  });
  it("★ merged with ten vector hits about ordering, it stays in", () => {
    const vector = CHUNKS.filter((c) => !c.content.includes("3-7")).map((c, k) => ({ content: c.content, score: 0.5 + k * 0.01, documentTitle: c.title, chunkIndex: c.chunkIndex, documentId: c.documentId }));
    const lexical = [{ content: CHUNKS[2].content, score: 0.7, documentTitle: "שאלות נפוצות", chunkIndex: 2, documentId: "d2" }];
    const merged = mergeKnowledge(vector as any, lexical as any, knowledgeLimit(HER));
    expect(merged.some((c) => c.content.includes("3-7 ימי עסקים"))).toBe(true);
    expect(merged[0].content).toContain("3-7 ימי עסקים");
  });
  it("★ even against a chunk made of her own words, with one result the days chunk is it", async () => {
    const words = { content: "ההזמנות בדרך: בוקר אור, תוך כמה ימים מגיעים ההזמנות שלכם תלוי בתור", chunkIndex: 99, documentId: "d99", document: { title: "עדכונים" } };
    const db2 = { knowledgeChunk: { findMany: async (a: any) => [...(await db.knowledgeChunk.findMany(a)), words] } };
    const out = await lexicalKnowledge("t1", HER, 1, null, { db: db2, kbIds: ["kb1"] });
    expect(out[0].content).toContain("בין 3-7 ימי עסקים");
  });
  it("a returns window is days too, but not delivery: it gets no boost", async () => {
    const out = await lexicalKnowledge("t1", HER, 8, null, { db, kbIds: ["kb1"] });
    const returns = out.find((c) => c.content.includes("להחזיר"));
    expect(returns?.score ?? 0).toBeLessThanOrEqual(0.55);
  });
  it("another question keeps the old ranking (no boost)", async () => {
    const out = await lexicalKnowledge("t1", "כמה עולה משלוח?", 5, null, { db, kbIds: ["kb1"] });
    expect(out.every((c) => (c.score ?? 0) <= 0.55)).toBe(true);
    expect(KNOWLEDGE_GAP_SCORE).toBeLessThan(0.55);
  });
});
