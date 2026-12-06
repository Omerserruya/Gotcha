/**
 * A business's knowledge in its own language (2026-11-25, Alea: 44 of 53 documents carry "How we approach this:" inside
 * Hebrew text). The generator writes the business's labels now; the clean-up rewrites the old ones, translates the
 * English sentences only when the translation comes back whole, backs up before it writes, and re-embeds through the
 * normal path.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const H = vi.hoisted(() => ({ docs: [] as any[], updates: [] as any[], processed: [] as string[] }));
vi.mock("@chatcenter/shared", async (orig) => ({
  ...((await orig()) as any),
  withCrossTenantAccess: (fn: any) => fn(),
  prisma: {
    knowledgeDocument: {
      findMany: async ({ where }: any) => H.docs.filter((d) => d.tenantId === where.tenantId),
      updateMany: async ({ where, data }: any) => { H.updates.push({ where, data }); const d = H.docs.find((x) => x.id === where.id && x.tenantId === where.tenantId); if (d) d.content = data.content; return { count: d ? 1 : 0 }; },
    },
  },
}));
vi.mock("../services/embedding.service", () => ({ processDocument: vi.fn(async (id: string) => { H.processed.push(id); }) }));
const T = vi.hoisted(() => ({ fn: null as any }));
vi.mock("../services/ai.service", async (orig) => ({
  ...((await orig()) as any),
  generateResponse: (...a: any[]) => T.fn(...a),
  getDefaultModel: () => "test-model",
  platformPaidScope: { run: (_: any, f: any) => f() },
}));

import { knowledgeDocumentBody, textLanguage, KNOWLEDGE_LABELS } from "../services/historical-intelligence/approve";
import { relabel, englishSentences, rewrite, cleanup, parseCleanupArgs, translateSentences, main } from "../scripts/kb-language-cleanup";

beforeEach(() => { H.docs = []; H.updates = []; H.processed = []; T.fn = async () => ({ content: "{\"items\":[]}" }); });

describe("★ the generator writes the business's language", () => {
  it("a Hebrew question and answer get Hebrew labels; an English one English", () => {
    const he = knowledgeDocumentBody("כמה זמן לוקח משלוח?", "בדרך כלל 3 ימי עסקים.", "תמיד בודקים מול המחסן לפני שמבטיחים", true);
    expect(he).toContain(KNOWLEDGE_LABELS.he.approach);
    expect(he).toContain(KNOWLEDGE_LABELS.he.liveLookup);
    expect(he).not.toMatch(/How we approach this|live availability/);
    const en = knowledgeDocumentBody("How long is shipping?", "Usually 3 business days.", "We check the warehouse first", true);
    expect(en).toContain("How we approach this: We check the warehouse first");
    expect(en).toContain(KNOWLEDGE_LABELS.en.liveLookup);
  });
  it("the language of a text: Hebrew letters outnumbering Latin ones is Hebrew (a product name in English does not flip it)", () => {
    expect(textLanguage("איך מזמינים מפה בהתאמה אישית PVC?")).toBe("he");
    expect(textLanguage("Do you ship abroad?")).toBe("en");
    expect(textLanguage("", null)).toBe("en");
  });
});

describe("★ the clean-up", () => {
  const ALEA = "cmalea";
  const doc = (id: string, content: string) => ({ id, tenantId: ALEA, title: content.split("\n")[0], content });
  it("labels, both of them, into the target language; nothing else touched", () => {
    const c = "איך מתאמים קמפיין?\n\nדרך הוואטסאפ.\n\nThis depends on live availability. Treat it as the usual pattern, not a commitment: check the calendar or current stock before telling a customer anything specific.\n\nHow we approach this: קודם שואלים על המידות.";
    expect(relabel(c, "he")).toBe(`איך מתאמים קמפיין?\n\nדרך הוואטסאפ.\n\n${KNOWLEDGE_LABELS.he.liveLookup}\n\n${KNOWLEDGE_LABELS.he.approach} קודם שואלים על המידות.`);
  });
  it("English sentences: three Latin words or more and no Hebrew; links, emails and a lone product name are not", () => {
    expect(englishSentences("המפה עשויה PVC. We ship worldwide within ten days. ראו https://alea.co.il/maps. Email: info@alea.co.il")).toEqual(["We ship worldwide within ten days."]);
    expect(englishSentences("Contact us at info@alea.co.il")).toEqual(["Contact us at info@alea.co.il"]);
  });
  it("★ a dry run writes nothing and shows 3 diffs; the write backs up first, then rewrites and re-embeds each document", async () => {
    H.docs = [
      doc("d1", "איך מתאמים קמפיין?\n\nדרך הוואטסאפ.\n\nHow we approach this: קודם שואלים על המידות."),
      doc("d2", "מה המידות?\n\nכל מידה.\n\nHow we approach this: שואלים על החדר."),
      doc("d3", "יש משלוח לחו\"ל?\n\nWe ship worldwide within ten days."),
      doc("d4", "שאלה נקייה?\n\nתשובה בעברית בלבד."),
      { id: "x1", tenantId: "other", title: "x", content: "How we approach this: other tenant" },
    ];
    T.fn = async () => ({ content: JSON.stringify({ items: ["אנחנו שולחים לכל העולם תוך עשרה ימים."] }) });
    const lines: string[] = [];
    const dry = await cleanup(parseCleanupArgs(["--tenant", ALEA]), (s) => lines.push(s));
    expect(dry).toEqual({ docs: 4, labelled: 2, changed: 3, translated: 1, after: null });
    expect(H.updates).toEqual([]);
    expect(H.processed).toEqual([]);
    expect(lines.filter((l) => l.startsWith("\n=== ")).length).toBe(3);

    const backup = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "kb-")), "b.jsonl");
    const done = await cleanup(parseCleanupArgs(["--tenant", ALEA, "--write", "--backup", backup]), () => undefined);
    expect(done).toMatchObject({ changed: 3, after: 0 });
    const saved = fs.readFileSync(backup, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(saved.map((x) => x.id)).toEqual(["d1", "d2", "d3"]);
    expect(saved[0].content).toContain("How we approach this:");
    expect(H.processed).toEqual(["d1", "d2", "d3"]);
    expect(H.docs.find((d) => d.id === "d3")!.content).toBe("יש משלוח לחו\"ל?\n\nאנחנו שולחים לכל העולם תוך עשרה ימים.");
    // Another tenant's document is never read or touched.
    expect(H.docs.find((d) => d.id === "x1")!.content).toBe("How we approach this: other tenant");
    expect(H.updates.every((u) => u.where.tenantId === ALEA)).toBe(true);
  });
  it("a translation that does not come back whole leaves the sentence as it was; labels still go", async () => {
    // Hebrew, but one item for two sentences: not whole.
    T.fn = async () => ({ content: "{\"items\":[\"רק אחת\"]}" });
    expect(await translateSentences(ALEA, ["one two three.", "four five six."])).toBeNull();
    T.fn = async () => ({ content: "{\"items\":[]}" });
    H.docs = [doc("d1", "שאלה?\n\nWe ship worldwide within ten days.\n\nHow we approach this: בודקים.")];
    const r = await cleanup(parseCleanupArgs(["--tenant", ALEA]), () => undefined);
    expect(r).toMatchObject({ changed: 1, translated: 0 });
  });
  it("--no-translate makes no model call", async () => {
    T.fn = vi.fn();
    H.docs = [doc("d1", "שאלה?\n\nWe ship worldwide within ten days.")];
    const r = await cleanup(parseCleanupArgs(["--tenant", ALEA, "--no-translate"]), () => undefined);
    expect(T.fn).not.toHaveBeenCalled();
    expect(r.changed).toBe(0);
  });
  it("--write never without --backup", () => {
    expect(() => parseCleanupArgs(["--tenant", ALEA, "--write"])).toThrow(/--backup/);
    expect(() => parseCleanupArgs([])).toThrow(/--tenant/);
  });
  it("rewrite: the translations in place", () => {
    expect(rewrite("A b c d.", "he", new Map([["A b c d.", "א ב ג ד."]]))).toBe("א ב ג ד.");
  });
});

describe("★ a one-off run ends (2026-11-25, prod: both runs stayed up 18h after the summary)", () => {
  it("done: the connections are closed, then exit 0", async () => {
    const order: string[] = [];
    await main(["--tenant", "t1"], { run: async () => { order.push("run"); return {} as any; }, close: async () => { order.push("close"); }, exit: (c) => { order.push(`exit ${c}`); } });
    expect(order).toEqual(["run", "close", "exit 0"]);
  });
  it("failed (a bad argument or a thrown run): closed, then exit 1; a failing close still exits", async () => {
    const codes: number[] = [];
    await main([], { run: async () => ({}) as any, close: async () => undefined, exit: (c) => { codes.push(c); } });
    await main(["--tenant", "t1"], { run: async () => { throw new Error("boom"); }, close: async () => { throw new Error("redis gone"); }, exit: (c) => { codes.push(c); } });
    expect(codes).toEqual([1, 1]);
  });
});
