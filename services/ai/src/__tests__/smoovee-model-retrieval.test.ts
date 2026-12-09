/**
 * Prod Smoovee 2026-12-09 (conv cmxg8dr3, ai 695b3e36b): "תמי 4 רגיל לא יודע יש משטח?" retrieved placement, height,
 * cleaning, "which details" and materials, and not "איזה דגם מתאים לתמי 4?" nor the catalogue's "תמי 4 (כל הדגמים,
 * כולל תמי 4 הרגיל): סמובי אלכסה": the keyword hit tied at 0.38 under five general vector matches. A chunk naming the
 * customer's model (a word and a number, any sound-alike spelling) is now a strong hit, first in the merge.
 */
import { describe, it, expect, vi } from "vitest";
vi.mock("../services/ai.service", () => ({ generateEmbedding: vi.fn(), initAIService: vi.fn() }));
import { lexicalKnowledge, mergeKnowledge, modelTerms, namesModel, MODEL_HIT_SCORE } from "../services/knowledge.service";

const CHUNKS = [
  { title: "איך מניחים תמי 4 על הסמובי?", content: "איך מניחים תמי 4 על הסמובי? כדי להניח תמי 4 על הסמובי, יש לוודא שכל הבסיס שלו נמצא על המשטח." },
  { title: "מה גובה המשטח?", content: "מה גובה המשטח, וכיצד יש להתחשב בו? משטח עם גלגלים מגביה את המכשיר." },
  { title: "איך מנקים את משטח הבמבוק?", content: "אפשר לנקות את משטח הבמבוק במטלית לחה." },
  { title: "אילו פרטים צריך למסור?", content: "כדי לקבל המלצה על משטח מתאים יש למסור את רוחב ועומק הבסיס." },
  { title: "מאילו חומרים עשויים המשטחים?", content: "המשטחים זמינים מפרספקס ובמבוק." },
  { title: "איזה דגם מתאים לתמי 4?", content: "איזה דגם מתאים לתמי 4? לכל בר מים תמי 4, כולל תמי 4 הרגיל, באבלס, אדג', מתאים סמובי אלכסה." },
  { title: "קטלוג המוצרים", content: "# איזה משטח מתאים לאיזה מכשיר\n- תמי 4 (כל הדגמים, כולל תמי 4 הרגיל): סמובי אלכסה\n- תמי 4 פרימו: סמובי אלכסה" },
  { title: "תמי 45", content: "מכשיר תמי 45 הוא דגם אחר לגמרי, משטח לפי מידות." },
].map((c, i) => ({ ...c, chunkIndex: 0, documentId: `d${i}` }));
const db = { knowledgeChunk: { findMany: async (a: any) => {
  const terms: string[] = a.where.OR.map((o: any) => o.content.contains.toLowerCase());
  return CHUNKS.filter((c) => terms.some((t) => c.content.toLowerCase().includes(t))).map((c) => ({ content: c.content, chunkIndex: c.chunkIndex, documentId: c.documentId, document: { title: c.title } }));
} } };
const HER = "תמי 4 רגיל לא יודע יש משטח?";

describe("★ the customer's model is a strong keyword hit", () => {
  it("modelTerms: a word and a number, prefix off, sound-folded; never a count or a measure", () => {
    expect(modelTerms(HER)).toEqual(["תמי 4"]);
    expect(modelTerms("בוא ננסה לבדוק על משטח לטמי 4")).toEqual(["תמי 4"]);
    expect(modelTerms("יש לי iPhone 15")).toEqual(["iphone 15"]);
    expect(modelTerms("בוקר אור תוך כמה ימים מגיעים ההזמנות ? יש לי 2 בדרך")).toEqual([]);
    expect(modelTerms("עד 4 ימים, מחיר 120, מידה 38")).toEqual([]);
  });
  it("namesModel: as words, any spelling; never inside a longer number", () => {
    expect(namesModel("לכל בר מים תמי 4, כולל", ["תמי 4"])).toBe(true);
    expect(namesModel("למכשיר טמי 4 פרימו", ["תמי 4"])).toBe(true);
    expect(namesModel("מכשיר תמי 45", ["תמי 4"])).toBe(false);
  });
  it("★ the model's own chunks rank first, above MODEL_HIT_SCORE, and the other model's do not", async () => {
    const out = await lexicalKnowledge("t1", HER, 5, null, { db, kbIds: ["kb1"] });
    const top = out.filter((c: any) => c.modelHit).map((c) => c.documentTitle);
    expect(top).toEqual(expect.arrayContaining(["איזה דגם מתאים לתמי 4?", "קטלוג המוצרים"]));
    expect(top).not.toContain("תמי 45");
    expect(out.find((c) => c.documentTitle === "קטלוג המוצרים")!.score).toBeGreaterThanOrEqual(MODEL_HIT_SCORE);
  });
  it("★ merged with five general 'משטח' vector hits scoring higher, the Alexa chunks are in the five", async () => {
    const lexical = await lexicalKnowledge("t1", HER, 5, null, { db, kbIds: ["kb1"] });
    const vector = CHUNKS.slice(0, 5).map((c, k) => ({ content: c.content, score: 0.75 - k * 0.01, documentTitle: c.title, chunkIndex: 0, documentId: c.documentId }));
    const merged = mergeKnowledge(vector as any, lexical, 5);
    expect(merged.map((c) => c.documentTitle)).toEqual(expect.arrayContaining(["איזה דגם מתאים לתמי 4?", "קטלוג המוצרים"]));
    expect(merged.some((c) => /סמובי אלכסה/.test(c.content))).toBe(true);
  });
  it("the voice spelling 'לטמי 4' finds the same chunks", async () => {
    const out = await lexicalKnowledge("t1", "בוא ננסה לבדוק על משטח לטמי 4", 5, null, { db, kbIds: ["kb1"] });
    expect(out.filter((c: any) => c.modelHit).map((c) => c.documentTitle)).toEqual(expect.arrayContaining(["איזה דגם מתאים לתמי 4?", "קטלוג המוצרים"]));
  });
});
