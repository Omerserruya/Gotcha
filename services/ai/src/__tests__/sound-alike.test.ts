/**
 * Sound-alike Hebrew letters (2026-12-01, Smoovee by voice: the transcript wrote "טמי 4" for the store's "תמי 4"; no
 * product and no knowledge matched it). ט/ת, כ/ק, ס/ש, א/ע, ו/ב and final letters, in the fits list, the store-word
 * cue and the knowledge keyword search.
 */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, assertPublicUrl: vi.fn(async () => undefined) };
});
import { soundFold, soundVariants, withFold } from "../services/sound-alike";
import { fitListMatches, namesStoreWord } from "../services/connectors/woocommerce.adapter";
import { lexicalKnowledge } from "../services/knowledge.service";

describe("the fold and the variants", () => {
  it("each pair folds to one letter; final letters to plain", () => {
    expect(soundFold("טמי")).toBe(soundFold("תמי"));
    expect(soundFold("קפה")).toBe(soundFold("כפה"));
    expect(soundFold("שמש")).toBe(soundFold("סמס"));
    expect(soundFold("עמק")).toBe(soundFold("אמכ"));
    expect(soundFold("ורטו")).toBe(soundFold("ברטו"));
    expect(soundFold("מלך")).toBe(soundFold("מלכ"));
    expect(soundFold("Alexa 4")).toBe("Alexa 4");
  });
  it("withFold keeps the form and adds its fold, only for Hebrew of three letters or more", () => {
    expect(withFold(["טמי"])).toEqual(["טמי", "תמי"]);
    expect(withFold(["בר"])).toEqual(["בר"]);
    expect(withFold(["xl"])).toEqual(["xl"]);
  });
  it("variants: the nearest spellings first, never the term, bounded", () => {
    expect(soundVariants("טמי")).toContain("תמי");
    expect(soundVariants("נספרסו")).toEqual(expect.arrayContaining(["נשפרסו"]));
    expect(soundVariants("טמי")).not.toContain("טמי");
    expect(soundVariants("קטקט", 6).length).toBeLessThanOrEqual(6);
    expect(soundVariants("בר")).toEqual([]);
  });
});

describe("★ 'טמי 4' finds what the store wrote as 'תמי 4'", () => {
  const LIST = [
    { id: 1, name: "סמובי אלכסה", stock_status: "instock", short_description: "<p>מתאים ל: תמי 4, מכונת קפה נספרסו ורטואו</p>" },
    { id: 2, name: "סמובי אריאל", stock_status: "instock", short_description: "<p>מתאים ל: מיקרוגל, ברי מים</p>" },
    { id: 3, name: "סמובי אדם", stock_status: "instock", short_description: "<p>מתאים ל: מעבדי מזון</p>" },
  ];
  it("the fits list: the voice transcript's spelling finds Alexa", () => {
    expect(fitListMatches(LIST, "היי, אני אשמח לבדוק על משטח לטמי 4", 5).map((p: any) => p.name)).toEqual(["סמובי אלכסה"]);
    expect(fitListMatches(LIST, "נשפרסו", 5).map((p: any) => p.name)).toEqual(["סמובי אלכסה"]);
  });
  it("the store-word cue: a sound-alike spelling of the store's word counts", () => {
    expect(namesStoreWord("אשמח לבדוק על טמי", ["תמי 4"])).toBe(true);
    expect(namesStoreWord("מה שעות הפעילות", ["תמי 4"])).toBe(false);
  });
  it("the knowledge keyword search: a chunk saying 'תמי 4' is a hit of the ask's own word", async () => {
    const chunks = [
      { content: "סמובי אלכסה מתאימה לתמי 4 ולמכונות קפה", chunkIndex: 0, documentId: "d1", document: { title: "התאמות" } },
      { content: "משלוחים תוך 3-7 ימי עסקים", chunkIndex: 1, documentId: "d2", document: { title: "משלוחים" } },
    ];
    const db = { knowledgeChunk: { findMany: vi.fn(async ({ where }: any) => chunks.filter((c) => where.OR.some((o: any) => c.content.includes(o.content.contains)))) } };
    const hits = await lexicalKnowledge("t", "טמי 4", 5, null, { db, kbIds: ["kb"] });
    expect(hits.map((h) => h.documentId)).toEqual(["d1"]);
  });
});
