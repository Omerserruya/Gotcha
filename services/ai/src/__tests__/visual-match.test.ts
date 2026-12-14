/**
 * Which store product is in this picture (P2, 2026-12-14): the confidence rules are ours, not the model's; the
 * caption is a strong signal; a photo is described once; a failure is "none", never a throw.
 */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", () => ({ prisma: {} }));
vi.mock("../services/ai.service", () => ({ generateResponse: vi.fn(), getDefaultModel: () => "gpt-6-luna" }));
vi.mock("../services/product-index.service", () => ({ columnReady: async () => false }));
import { matchProductFromImage, describeCatalog, detailExamples, VISUAL_SEED, withMeaning, coloursAgree, colourFamilies, productColours, rankCandidates, catalogueVocabulary, catalogueVariants, imageHash, descText, words, withKinds, familyKey, families, ownColourWords, describeViews, viewsHash, cleanLook, lookResult, itemLine } from "../services/visual-match.service";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const fetchImage = async () => PNG;
const desc = (type: string, colours: string[], details: string[] = []) => JSON.stringify({ type, colours, cut: "", material: "", details, textOnItem: "" });
const products = [
  { productId: "p1", storeKey: "s", title: "Linen midi dress black", docText: "dress", visualText: "dress שמלה black שחור midi linen", imageUrl: "https://shop.example/p1.jpg", permalink: null },
  { productId: "p2", storeKey: "s", title: "Linen midi dress white", docText: "dress", visualText: "dress שמלה white לבן midi linen", imageUrl: "https://shop.example/p2.jpg", permalink: null },
  { productId: "p4", storeKey: "s", title: "Satin slip dress", docText: "dress", visualText: "dress שמלה midi satin", imageUrl: "https://shop.example/p4.jpg", permalink: null },
  { productId: "p3", storeKey: "s", title: "Leather sneakers", docText: "shoes", visualText: "sneakers נעליים white leather", imageUrl: "https://shop.example/p3.jpg", permalink: null },
];
const db = { productIndex: { findMany: vi.fn(async () => products), update: vi.fn(async () => ({})) } };
function redis() { const m = new Map<string, string>(); return { m, get: async (k: string) => m.get(k) ?? null, set: async (k: string, v: string, ...a: any[]) => { if (a.includes("NX") && m.has(k)) return null; m.set(k, v); return "OK"; } }; }
/** A model that answers by product (the label each product has in THIS call's order), as both opinions would. */
const modelAnswering = (compare: { pick: string | null; confidence: string; alternatives?: string[]; reason?: string }, second?: typeof compare) => {
  let n = 0;
  return vi.fn(async ({ messages }: any) => {
    const content = messages[0].content;
    const isCompare = content.some((p: any) => typeof p.text === "string" && p.text.startsWith("Image C1"));
    if (!isCompare) return { content: desc("dress (שמלה)", ["black (שחור)"], ["midi"]), inputTokens: 1000, outputTokens: 100 };
    const ans = second && n++ % 2 === 1 ? second : compare;
    const titles = Object.fromEntries(products.map((p) => [p.productId, p.title]));
    const labelOf = (pid: string | null) => {
      if (!pid) return null;
      const hit = content.find((p: any) => typeof p.text === "string" && /^Image C\d+:/.test(p.text) && p.text.replace(/^Image C\d+: /, "").replace(/ \(the same model in other colours: [C\d, ]+\)$/, "") === (titles[pid] ?? "§"));
      return hit ? hit.text.match(/^Image (C\d+):/)[1] : pid; // an unknown id stays as given (an invalid label)
    };
    return { content: JSON.stringify({ ...ans, pick: labelOf(ans.pick), alternatives: (ans.alternatives ?? []).map(labelOf) }), inputTokens: 1000, outputTokens: 100 };
  });
};

describe("matchProductFromImage", () => {
  it("★ high names one product; usage counted over both calls", async () => {
    const model = modelAnswering({ pick: "p1", confidence: "high", alternatives: [], reason: "same dress" });
    const r = await matchProductFromImage("T1", { bytes: PNG }, {}, { model, fetchImage, db, redis: redis() });
    expect(r.confidence).toBe("high");
    expect(r.products.map((p) => p.productId)).toEqual(["p1"]);
    expect(r.usage).toMatchObject({ calls: 3, inputTokens: 3000, outputTokens: 300 });
  });

  it("★ medium gives two or three to ask \"this one?\"; a label outside the candidates is dropped", async () => {
    const model = modelAnswering({ pick: "p1", confidence: "medium", alternatives: ["p2", "C9"], reason: "black or white" });
    const r = await matchProductFromImage("T1", { bytes: PNG }, {}, { model, fetchImage, db, redis: redis() });
    expect(r.confidence).toBe("medium");
    expect(r.products.map((p) => p.productId)).toEqual(["p1", "p2"]);
  });

  it("★ high with no valid pick is not trusted: none", async () => {
    const model = modelAnswering({ pick: "C7", confidence: "high", alternatives: [] });
    const r = await matchProductFromImage("T1", { bytes: PNG }, {}, { model, fetchImage, db, redis: redis() });
    expect(r).toMatchObject({ confidence: "none", products: [] });
  });

  it("a picture with no item for sale asks nothing more of the model", async () => {
    const model = vi.fn(async () => ({ content: desc("none", []), inputTokens: 900, outputTokens: 20 }));
    const r = await matchProductFromImage("T1", { bytes: PNG }, {}, { model, fetchImage, db, redis: redis() });
    expect(r).toMatchObject({ confidence: "none", reason: "no_item_in_picture" });
    expect(model).toHaveBeenCalledTimes(1);
  });

  it("an unreadable picture, or a model failure, is none and never throws", async () => {
    expect((await matchProductFromImage("T1", { bytes: Buffer.from("nope") }, {}, { fetchImage, db, redis: redis() })).reason).toBe("image_unreadable");
    const model = vi.fn(async () => { throw new Error("boom"); });
    expect((await matchProductFromImage("T1", { bytes: PNG }, {}, { model, fetchImage, db, redis: redis() })).reason).toBe("model_failed");
  });

  it("★ a chat photo matched with words A answers a later turn's words B from the cache: the same product, no compare (Backend-Team 12-14)", async () => {
    const model = modelAnswering({ pick: "p1", confidence: "high" });
    const r1 = redis();
    const first = await matchProductFromImage("T1", { bytes: PNG, cacheKey: "msg:m2" }, { text: "יש לכם את זה?" }, { model, fetchImage, db, redis: r1 });
    const calls = model.mock.calls.length;
    const later = await matchProductFromImage("T1", { bytes: PNG, cacheKey: "msg:m2" }, { text: "כמה זה עולה?" }, { model, fetchImage, db, redis: r1 });
    expect(later).toMatchObject({ cached: true, confidence: "high" });
    expect(later.products.map((p) => p.productId)).toEqual(first.products.map((p) => p.productId));
    expect(model.mock.calls.length).toBe(calls);
  });
  it("★ an outfit where only the main item matched: kept under its words only, so \"and the trousers?\" is matched again (c5 live 12-14)", async () => {
    const r1 = redis();
    const item = (type: string) => ({ type, colours: [], cut: "", material: "", details: [], textOnItem: "" });
    const titles = Object.fromEntries(products.map((p) => [p.productId, p.title]));
    const model = vi.fn(async ({ messages }: any) => {
      const content = messages[0].content;
      if (!content.some((p: any) => typeof p.text === "string" && p.text.startsWith("Image C1"))) return { content: JSON.stringify({ items: [item("dress"), item("sneakers")], named: null }), inputTokens: 1, outputTokens: 1 };
      if (!String(content[0].text).includes("this one: dress")) return { content: JSON.stringify({ pick: null, confidence: "none" }), inputTokens: 1, outputTokens: 1 };
      const hit = content.find((p: any) => typeof p.text === "string" && p.text.startsWith("Image C") && p.text.includes(titles.p1));
      return { content: JSON.stringify({ pick: hit.text.match(/^Image (C\d+):/)[1], confidence: "medium", alternatives: [] }), inputTokens: 1, outputTokens: 1 };
    });
    const first = await matchProductFromImage("T1", { bytes: PNG, cacheKey: "msg:m4" }, { text: "יש לכם את זה?" }, { model, fetchImage, db, redis: r1 });
    expect(first.look).toBeUndefined();
    expect(first.items).toBe(2);
    expect(r1.m.has("vis:match:T1:msg:m4")).toBe(false);
    const calls = model.mock.calls.length;
    const later = await matchProductFromImage("T1", { bytes: PNG, cacheKey: "msg:m4" }, { text: "והנעליים?" }, { model, fetchImage, db, redis: r1 });
    expect(later.cached).toBeUndefined();
    expect(model.mock.calls.length).toBeGreaterThan(calls);
    // An older no-words result of a picture of several items never answers other words either.
    r1.m.set("vis:match:T1:ig:7", JSON.stringify({ confidence: "high", products: [], items: 3 }));
    expect((await matchProductFromImage("T1", { bytes: PNG, cacheKey: "ig:7" }, { text: "והתיק?" }, { model, fetchImage, db, redis: r1 })).cached).toBeUndefined();
  });
  it("a look is kept under its words only, never the picture's own key", async () => {
    const r1 = redis();
    const item = (type: string) => ({ type, colours: [], cut: "", material: "", details: [], textOnItem: "" });
    const titles = Object.fromEntries(products.map((p) => [p.productId, p.title]));
    const model = vi.fn(async ({ messages }: any) => {
      const content = messages[0].content;
      if (!content.some((p: any) => typeof p.text === "string" && p.text.startsWith("Image C1"))) return { content: JSON.stringify({ items: [item("dress"), item("sneakers")], named: null }), inputTokens: 1, outputTokens: 1 };
      const id = String(content[0].text).includes("this one: dress") ? "p1" : "p3";
      const hit = content.find((p: any) => typeof p.text === "string" && p.text.startsWith("Image C") && p.text.includes(titles[id]));
      return { content: JSON.stringify({ pick: hit.text.match(/^Image (C\d+):/)[1], confidence: "high", alternatives: [] }), inputTokens: 1, outputTokens: 1 };
    });
    const r = await matchProductFromImage("T1", { bytes: PNG, cacheKey: "msg:m3" }, { text: "יש לכם את זה?" }, { model, fetchImage, db, redis: r1 });
    expect(r.look?.length).toBe(2);
    expect(r1.m.has("vis:match:T1:msg:m3")).toBe(false);
    // The same words again: the look from the cache. Other words ("and the shoes?"): matched again.
    expect((await matchProductFromImage("T1", { bytes: PNG, cacheKey: "msg:m3" }, { text: "יש  לכם את זה? " }, { model, fetchImage, db, redis: r1 })).cached).toBe(true);
    const calls = model.mock.calls.length;
    const shoes = await matchProductFromImage("T1", { bytes: PNG, cacheKey: "msg:m3" }, { text: "והנעליים?" }, { model, fetchImage, db, redis: r1 });
    expect(shoes.cached).toBeUndefined();
    expect(model.mock.calls.length).toBeGreaterThan(calls);
  });
  it("an IG item's match made with no words still answers a DM about it, unless it is a look", async () => {
    const model = modelAnswering({ pick: "p1", confidence: "high" });
    const r1 = redis();
    await matchProductFromImage("T1", { bytes: PNG, cacheKey: "ig:9" }, {}, { model, fetchImage, db, redis: r1 });
    const dm = await matchProductFromImage("T1", { bytes: PNG, cacheKey: "ig:9" }, { text: "כמה זה עולה?" }, { model, fetchImage, db, redis: r1 });
    expect(dm).toMatchObject({ cached: true, confidence: "high" });
    r1.m.set("vis:match:T1:ig:8", JSON.stringify({ confidence: "medium", products: [], look: [{ item: "coat" }, { item: "bag" }] }));
    const calls = model.mock.calls.length;
    const named = await matchProductFromImage("T1", { bytes: PNG, cacheKey: "ig:8" }, { text: "והתיק?" }, { model, fetchImage, db, redis: r1 });
    expect(named.cached).toBeUndefined();
    expect(model.mock.calls.length).toBeGreaterThan(calls);
  });
  it("the same media is answered from the cache, no model call", async () => {
    const r1 = redis();
    const model = modelAnswering({ pick: "p1", confidence: "high", alternatives: [] });
    await matchProductFromImage("T1", { bytes: PNG, cacheKey: "ig:123" }, {}, { model, fetchImage, db, redis: r1 });
    const again = await matchProductFromImage("T1", { bytes: PNG, cacheKey: "ig:123" }, {}, { model, fetchImage, db, redis: r1 });
    expect(again).toMatchObject({ cached: true, confidence: "high" });
    expect(model).toHaveBeenCalledTimes(3);
  });

  it("★ two opinions: high on different products is medium with both; high against none is medium", async () => {
    const split = await matchProductFromImage("T1", { bytes: PNG }, {}, { model: modelAnswering({ pick: "p1", confidence: "high" }, { pick: "p4", confidence: "high" }), fetchImage, db, redis: redis() });
    expect(split.confidence).toBe("medium");
    expect(split.products.map((p) => p.productId).sort()).toEqual(["p1", "p4"]);
    const half = await matchProductFromImage("T1", { bytes: PNG }, {}, { model: modelAnswering({ pick: "p1", confidence: "high" }, { pick: null, confidence: "none" }), fetchImage, db, redis: redis() });
    expect(half).toMatchObject({ confidence: "medium" });
    // Two colours of one model, split: each pick is taken in the colour seen, so both name the black one (Omer's Ralen photo 12-14).
    const sib = await matchProductFromImage("T1", { bytes: PNG }, {}, { model: modelAnswering({ pick: "p1", confidence: "high" }, { pick: "p2", confidence: "high" }), fetchImage, db, redis: redis() });
    expect(sib.products.map((p) => p.productId)).toEqual(["p1"]);
  });

  it("★ consistent (Omer 12-14): a split's list is in the same order whichever opinion said what, and the seed is fixed", async () => {
    const ab = await matchProductFromImage("T1", { bytes: PNG }, {}, { model: modelAnswering({ pick: "p1", confidence: "high" }, { pick: "p4", confidence: "high" }), fetchImage, db, redis: redis() });
    const ba = await matchProductFromImage("T1", { bytes: PNG }, {}, { model: modelAnswering({ pick: "p4", confidence: "high" }, { pick: "p1", confidence: "high" }), fetchImage, db, redis: redis() });
    expect(ab.products.map((p) => p.productId)).toEqual(ba.products.map((p) => p.productId));
    // A product both opinions name comes before one only one names.
    const two = await matchProductFromImage("T1", { bytes: PNG }, {}, { model: modelAnswering({ pick: "p4", confidence: "medium", alternatives: [] }, { pick: "p1", confidence: "medium", alternatives: ["p4"] }), fetchImage, db, redis: redis() });
    expect(two.products[0].productId).toBe("p4");
    expect(VISUAL_SEED).toBe(1214);
  });
  it("★ a second way in: the description's meaning brings a product its words missed into the last places", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ productId: `w${i}`, storeKey: "s", title: `turtleneck top ${i}`, imageUrl: `https://x/w${i}.jpg` }));
    rows.push({ productId: "1059", storeKey: "s", title: "חולצת דיילי אפורה", imageUrl: "https://x/1059.jpg" } as any);
    const d = JSON.parse(desc("turtleneck top (חולצת גולף)", ["gray (אפור)"]));
    const words = rankCandidates(rows, d, "");
    expect(words.map((c) => c.productId)).not.toContain("1059");
    const meaning = vi.fn(async () => ["w0", "1059", "nope"]);
    const out = await withMeaning("T1", rows, words, d, { meaning });
    expect(out).toHaveLength(10);
    expect(out.map((c) => c.productId)).toContain("1059");
    expect(out.slice(0, 9).map((c) => c.productId)).toEqual(words.slice(0, 9).map((c) => c.productId));
    // A failed or slow search leaves the shortlist as it was.
    expect(await withMeaning("T1", rows, words, d, { meaning: async () => { throw new Error("down"); } })).toEqual(words);
  });
  describe("★ Omer's beige Ralen jacket (live IG photo, 2026-12-14 17:37): the store's own colour word and the model's siblings", () => {
    // The real rows of the test store (titles and their photos' colours), and the description of Omer's photo as it was made live.
    const vd = (type: string, colours: string[], details: string[] = []) => ({ type, colours, cut: "", material: "", details, textOnItem: "" });
    const rows: any[] = [
      ["2601", "ג'קט ראלן שחור", vd("jacket (ז׳קט)", ["black (שחור)"], ["wide pointed collar with embossed basket-weave texture", "front snap-button closure"])],
      ["2618", "ג'קט ראלן חום", vd("jacket (מעיל)", ["brown (חום)", "black (שחור)"], ["black textured pointed collar", "zip-front closure with snap-button placket"])],
      ["2584", "ג'קט ראלן בז'", vd("jacket (מעיל)", ["tan (שזוף)", "black (שחור)"], ["black woven-texture pointed collar", "zip-front closure", "snap-button storm flap"])],
      ["2675", "ג'קט אלורי בז'", vd("jacket (ז׳קט)", ["beige (בז׳)", "blue (כחול)"])],
      ["2922", "מעיל רובי דמוי עור שחור", vd("coat (מעיל)", ["black (שחור)"])],
      ["2933", "מעיל רובי דמוי עור חום כהה", vd("coat (מעיל)", ["dark brown (חום כהה)"])],
      ["2960", "מעיל רודי דמוי עור שחור", vd("coat (מעיל)", ["black (שחור)"])],
      ["2974", "מעיל אלביס שחור", vd("coat (מעיל)", ["black (שחור)"])],
      ["2990", "מעיל אלביס חום", vd("coat (מעיל)", ["dark brown (חום כהה)"])],
      ["3013", "מעיל ברנדון דמוי עור חום כהה", vd("coat (מעיל)", ["dark brown (חום כהה)", "white (לבן)"])],
    ].map(([productId, title, visualDesc]) => ({ productId, storeKey: "s", title, visualDesc, visualText: descText(visualDesc as any), imageUrl: `https://x/${productId}.jpg` }));
    const seen = vd("jacket (ז׳קט)", ["beige (בז׳)", "black (שחור)"], ["zip-front closure", "wide black pointed collar", "fine diagonal stripes on collar", "snap button near collar", "long sleeves"]);

    it("the three Ralen colours are one model, and all three are compared", () => {
      const fam = families(rows);
      expect([...fam.values()].find((ids) => ids.includes("2584"))?.sort()).toEqual(["2584", "2601", "2618"]);
      const ids = rankCandidates(rows, seen as any, "יש לכם את זה?").map((c) => c.productId);
      expect(ids).toEqual(expect.arrayContaining(["2584", "2601", "2618"]));
    });
    it("siblings never push out a product in the top by its own score", () => {
      const many = Array.from({ length: 12 }, (_, i) => ({ productId: `f${i}`, storeKey: "s", title: `מעיל דגם${String.fromCharCode(1488 + (i % 4))} ${["שחור", "חום", "בז'"][i % 3]}`, visualDesc: vd("coat (מעיל)", ["black"]), visualText: "coat מעיל jacket black", imageUrl: `https://x/f${i}.jpg` }));
      const all = [...rows, ...many];
      const ids = rankCandidates(all, seen as any, "").map((c) => c.productId);
      const byScore = rankCandidates(all, seen as any, "", 60).slice().sort((a, b) => b.score - a.score);
      const cut = byScore[9].score;
      // Every product scoring above the tenth-best score is in, whatever siblings came along.
      for (const c of byScore.filter((c) => c.score > cut)) expect(ids).toContain(c.productId);
      expect(ids).toHaveLength(10);
      expect(ids).toEqual(expect.arrayContaining(["2584", "2618", "2601"]));
    });
    it("beige, tan, camel, sand and בז' are one colour; brown is another", () => {
      expect(coloursAgree(seen as any, ["tan (שזוף)"])).toBe(true);
      expect(coloursAgree(seen as any, ["camel"])).toBe(true);
      expect(coloursAgree(vd("jacket", ["beige (בז׳)"]) as any, ["brown (חום)"])).toBe(false);
      expect(colourFamilies(["בז'"])).toEqual(new Set(["beige"]));
    });
    it("the title's colour word wins over the photo's description", () => {
      expect(productColours(rows.find((r) => r.productId === "2584"))).toEqual(["בז"]);
      expect(productColours({ title: "Selina blazer", visualDesc: { colours: ["ivory"] } })).toEqual(["ivory"]);
      // A variant attribute wins over the title and the photo (Woo pa_color, Shopify options), in either language.
      expect(productColours({ title: "Selina blazer black", docText: "Selina blazer | Blazers | Size: S, M; Color: Camel", visualDesc: { colours: ["brown"] } })).toEqual(["camel"]);
      expect(productColours({ title: "בלייזר סלינה", docText: "בלייזר סלינה | | צבעים: שחור, בז'", visualDesc: { colours: ["ivory"] } })).toEqual(["שחור", "בז"]);
      // Titles without a colour word group by the attribute's colour.
      const attrRows = [
        { productId: "a1", title: "Selina blazer", docText: "Selina blazer | Color: Black", visualDesc: { colours: ["black"] } },
        { productId: "a2", title: "Selina blazer", docText: "Selina blazer | Color: Camel", visualDesc: { colours: ["tan"] } },
      ];
      expect([...families(attrRows as any).values()]).toEqual([["a1", "a2"]]);
    });
    it("a medium pick of the brown one is answered with the beige one the photo shows", async () => {
      const db2 = { productIndex: { findMany: async () => rows, update: async () => ({}) } } as any;
      const descModel = vi.fn(async ({ messages }: any) => {
        const content = messages[0].content;
        const isCompare = content.some((p: any) => typeof p.text === "string" && p.text.startsWith("Image C1"));
        if (!isCompare) return { content: JSON.stringify(seen), inputTokens: 1, outputTokens: 1 };
        // Both opinions say "the brown Ralen, medium", as the live turn did.
        const hit = content.find((p: any) => typeof p.text === "string" && /^Image C\d+: ג'קט ראלן חום/.test(p.text));
        return { content: JSON.stringify({ pick: hit ? hit.text.match(/^Image (C\d+):/)[1] : null, confidence: "medium", alternatives: [], reason: "similar collar" }), inputTokens: 1, outputTokens: 1 };
      });
      const r = await matchProductFromImage("T1", { bytes: PNG }, { text: "יש לכם את זה?" }, { model: descModel, fetchImage, db: db2, redis: redis() });
      expect(r.products[0].productId).toBe("2584");
      expect(r.products.map((p) => p.productId)).not.toContain("2601");
    });
  });
  it("★ the meaning places never take a lone product that scored at the top (gal-1497, 12-14); siblings go after the weakest", async () => {
    const mk = (productId: string, score: number, family?: string) => ({ productId, storeKey: "s", title: productId, imageUrl: `https://x/${productId}.jpg`, permalink: null, score, ...(family ? { family } : {}) });
    const cands = [mk("a1", 22, "A"), mk("a2", 20, "A"), mk("a3", 20, "A"), mk("lone", 22), mk("b1", 19, "B"), mk("b2", 19, "B"), mk("c", 12), mk("d", 11), mk("e1", 17, "E"), mk("e2", 17, "E")];
    const rows = [...cands, mk("m1", 0), mk("m2", 0), mk("m3", 0)];
    const out = await withMeaning("T1", rows, cands as any, JSON.parse(desc("sweater", ["beige"])), { meaning: async () => ["m1", "m2", "m3"] });
    const ids = out.map((c) => c.productId);
    expect(ids).toHaveLength(10);
    expect(ids).toEqual(expect.arrayContaining(["lone", "m1", "m2", "m3", "a1", "a2", "a3"]));
    expect(ids).not.toContain("c");
    expect(ids).not.toContain("d");
  });
  it("★ the main item (Omer 12-14): both prompts say to match the largest, central, in-focus item unless the customer names another", async () => {
    const seen: string[] = [];
    const model = vi.fn(async ({ messages }: any) => {
      seen.push(messages[0].content[0].text);
      return { content: seen.length === 1 ? desc("dress (שמלה)", ["black (שחור)"]) : JSON.stringify({ pick: null, confidence: "none" }), inputTokens: 1, outputTokens: 1 };
    });
    await matchProductFromImage("T1", { bytes: PNG }, {}, { model, fetchImage, db, redis: redis() });
    // The customer's picture is described item by item (Omer 12-14: a look); one item is matched as the main item.
    expect(seen[0]).toContain("every distinct item a store could sell");
    expect(seen[0]).toContain("named");
    expect(seen.slice(1).join(" ")).toContain("match ONLY the main item");
  });
  it("★ a colour the customer's picture does not have is never high (a different model)", async () => {
    // p2 here is another design, not p1 in another colour.
    const rows = products.map((p) => ({ ...p, ...(p.productId === "p2" ? { title: "Cotton wrap dress white" } : {}), visualDesc: { colours: p.productId === "p2" ? ["white (לבן)"] : ["black (שחור)"] } }));
    const dbc = { productIndex: { findMany: vi.fn(async () => rows) } };
    const titles = { p2: "Cotton wrap dress white" };
    const model = vi.fn(async ({ messages }: any) => {
      const content = messages[0].content;
      if (!content.some((p: any) => typeof p.text === "string" && p.text.startsWith("Image C1"))) return { content: desc("dress (שמלה)", ["black (שחור)"]), inputTokens: 1, outputTokens: 1 };
      const hit = content.find((p: any) => typeof p.text === "string" && p.text.includes(titles.p2));
      return { content: JSON.stringify({ pick: hit.text.match(/^Image (C\d+):/)[1], confidence: "high", alternatives: [] }), inputTokens: 1, outputTokens: 1 };
    });
    const r = await matchProductFromImage("T1", { bytes: PNG }, {}, { model, fetchImage, db: dbc, redis: redis() });
    expect(r.confidence).toBe("medium");
    expect(r.products[0].productId).toBe("p2");
  });

  it("★ A2 (12-14): the same model, in the colour seen: a pick of the black one for an ivory picture is the ivory one", async () => {
    const rows = [
      { productId: "b", storeKey: "s", title: "בלייזר סלינה שחור", docText: "Color: שחור", visualText: "blazer בלייזר black שחור lace-up back four-button cuffs", visualDesc: { colours: ["black (שחור)"] }, imageUrl: "https://shop.example/b.jpg", permalink: null },
      { productId: "i", storeKey: "s", title: "בלייזר סלינה בז'", docText: "Color: בז'", visualText: "blazer בלייזר ivory שנהב notched lapels two buttons", visualDesc: { colours: ["ivory (שנהב)"] }, imageUrl: "https://shop.example/i.jpg", permalink: null },
      { productId: "j", storeKey: "s", title: "ג'קט אדריאנה חום בהיר", docText: "Color: חום בהיר", visualText: "jacket ג'קט light brown חום בהיר", visualDesc: { colours: ["light brown (חום בהיר)"] }, imageUrl: "https://shop.example/j.jpg", permalink: null },
    ];
    const dbc = { productIndex: { findMany: vi.fn(async () => rows) } };
    const prompts: string[] = [];
    const model = vi.fn(async ({ messages }: any) => {
      const content = messages[0].content;
      if (!content.some((p: any) => typeof p.text === "string" && p.text.startsWith("Image C1"))) return { content: desc("jacket (ג'קט)", ["ivory (שנהב)"], ["lace-up back"]), inputTokens: 1, outputTokens: 1 };
      prompts.push(content.filter((p: any) => typeof p.text === "string").map((p: any) => p.text).join("\n"));
      const hit = content.find((p: any) => typeof p.text === "string" && p.text.includes("סלינה שחור"));
      return { content: JSON.stringify({ pick: hit.text.match(/^Image (C\d+):/)[1], confidence: "high", alternatives: [], reason: "lace-up back" }), inputTokens: 1, outputTokens: 1 };
    });
    const r = await matchProductFromImage("T1", { bytes: PNG }, { text: "מה הגקט הזה" }, { model, fetchImage, db: dbc, redis: redis() });
    expect(r.confidence).toBe("high");
    expect(r.products.map((p) => p.productId)).toEqual(["i"]);
    expect(r.reason).toMatch(/the same model, in the colour seen/);
    // The model is told which candidates are one design, and that a detail seen on one colour is the model's.
    expect(prompts[0]).toMatch(/the same model in other colours: C\d/);
    expect(prompts[0]).toMatch(/a telling detail seen in any colour's photo belongs to the whole model/);
  });
});

describe("★ A2 (12-14): words, kinds of item and models", () => {
  it("a geresh is part of the word: ג'קט, ג׳קט and גקט are one", () => {
    expect(words("ג'קט ג׳קט גקט בז'")).toEqual(["גקט", "גקט", "גקט", "בז"]);
  });
  it("a jacket covers a blazer, in both languages", () => {
    const k = withKinds(words("מה הגקט הזה jacket"));
    expect(k.has("בלייזר")).toBe(true);
    expect(k.has("blazer")).toBe(true);
    expect(withKinds(["שמלה"]).has("בלייזר")).toBe(false);
  });
  it("a model is the title without colours: its own, its colour attribute and common colour words", () => {
    expect(familyKey("בלייזר סלינה בז'")).toBe("בלייזר סלינה");
    expect(familyKey("בלייזר סלינה שחור")).toBe("בלייזר סלינה");
    expect(familyKey("Linen midi dress Sunset", ownColourWords({ docText: "Size: S; Color: Sunset" }))).toBe("linen midi dress");
    expect(familyKey("חולצה שחורה")).toBe("");
    const f = families([{ productId: "1", title: "בלייזר סלינה בז'" }, { productId: "2", title: "בלייזר סלינה שחור" }, { productId: "3", title: "בלייזר מדיסון שמנת" }]);
    expect([...f.entries()]).toEqual([["בלייזר סלינה", ["1", "2"]]]);
  });
  it("★ a model's details count for every colour, and a shortlisted model brings its other colours", () => {
    const rows = [
      { productId: "b", storeKey: "s", title: "בלייזר סלינה שחור", visualText: "blazer בלייזר black lace-up back four-button cuffs", imageUrl: "https://x/b.jpg" },
      { productId: "i", storeKey: "s", title: "בלייזר סלינה בז'", visualText: "blazer בלייזר ivory notched lapels", imageUrl: "https://x/i.jpg" },
      { productId: "m", storeKey: "s", title: "בלייזר מדיסון שמנת", visualText: "blazer בלייזר ivory notched lapels", imageUrl: "https://x/m.jpg" },
      { productId: "a", storeKey: "s", title: "ג'קט אדריאנה חום בהיר", visualText: "jacket ג'קט light brown", imageUrl: "https://x/a.jpg" },
    ];
    const d = JSON.parse(desc("jacket (ג'קט)", ["ivory (שנהב)"], ["lace-up back", "four-button cuffs"]));
    const ranked = rankCandidates(rows, d, "מה הגקט הזה");
    expect(ranked[0].productId).toBe("i");
    expect(ranked.find((c) => c.productId === "i")!.score).toBeGreaterThan(ranked.find((c) => c.productId === "m")!.score);
    // Blazers are not shut out by the customer's word "jacket".
    expect(ranked.find((c) => c.productId === "m")!.score).toBeGreaterThan(3);
    // With a shortlist of two, the model's other colour comes right after it, ahead of a closer-scoring other model,
    // and never past the shortlist's size.
    expect(rankCandidates(rows, d, "", 2).map((c) => c.productId)).toEqual(["i", "b"]);
    expect(rankCandidates(rows, d, "", 1).map((c) => c.productId)).toEqual(["i"]);
  });
});

describe("★ the store's own words for kinds and variants (12-14)", () => {
  const r = (productId: string, title: string, type: string, categories: string[], colours: string[] = []) => ({ productId, title, categories, visualDesc: { type, colours } });
  const wear = [
    r("1", "Lisse טייץ V", "leggings (טייץ)", ["טייצים", "חדש באתר"]),
    r("2", "Lisse חזיית קולר", "sports bra (חזיית ספורט)", ["חזיות ספורט", "חדש באתר"]),
    r("3", "Lisse גופיית כיווצים", "tank top (גופייה)", ["גופיות", "חדש באתר"]),
    r("4", "Oasis טייץ קלאסי", "leggings (טייץ)", ["טייצים", "חדש באתר"]),
    r("5", "Oasis חזיית משולשים", "sports bra (חזיית ספורט)", ["חזיות ספורט", "חדש באתר"]),
    r("6", "Oasis ג׳קט", "jacket (ג׳קט)", ["ג׳קטים", "חדש באתר"]),
    r("7", "בלייזר סלינה בז'", "blazer (בלייזר)", ["בלייזרים", "מעילים וג'קטים"]),
    r("8", "בלייזר מדיסון שמנת", "blazer (בלייזר)", ["בלייזרים", "מעילים וג'קטים"]),
    r("9", "ג'קט אלורי בז'", "jacket (ג'קט)", ["ג'קטים", "מעילים וג'קטים"]),
  ];
  it("a collection name or a store-wide category is not a kind; a kind word reaches its near kinds through the store's categories", () => {
    const v = catalogueVocabulary(wear);
    expect(v.fromCatalogue).toBe(true);
    const leggings = v.expand(["טייץ"]);
    expect(leggings.has("leggings")).toBe(true);
    expect(leggings.has("lisse")).toBe(false);
    expect(leggings.has("חדש")).toBe(false);
    // The store files blazers under "מעילים וג'קטים": the customer's ג'קט reaches them.
    const jacket = v.expand(words("מה הג'קט הזה"));
    expect(jacket.has("בלייזר")).toBe(true);
    expect(jacket.has("טייץ")).toBe(false);
    // A described type reaches the store's word for it, plural or not.
    expect(v.expand(["blazer"]).has("בלייזר")).toBe(true);
  });
  it("a bookshop: its own words, and a model number is another book, never a variant", () => {
    const books = [
      r("1", "ספר לימוד לשאלון 803 (3 יח\"ל)", "book (ספר)", ["ספרי מתמטיקה לבגרות"], ["blue"]),
      r("2", "ספר לימוד לשאלון 805 (4 יח\"ל)", "book (ספר)", ["ספרי מתמטיקה לבגרות"], ["pink"]),
      r("3", "תנ\"ך לבגרות - ספר הלימוד השלם", "book (ספר)", ["תנ\"ך לבגרות"], ["orange"]),
      r("4", "קורס אמירנט - מסלול חודש", "screenshot (צילום מסך)", ["אמירנט"], ["white"]),
      r("5", "קורס אמירנט - מסלול חודשיים", "screenshot (צילום מסך)", ["אמירנט"], ["white"]),
      r("6", "פתרונות וידאו שאלון 801", "screenshot (צילום מסך)", ["ספרים ופתרונות דיגיטליים"], ["white"]),
    ];
    const variants = catalogueVariants(books);
    expect(variants.has("803")).toBe(false);
    expect(variants.has("חודש")).toBe(true);
    const v = catalogueVocabulary(books, variants);
    expect(v.expand(["book"]).has("ספר")).toBe(true);
    expect(v.expand(["ספרים"]).has("book")).toBe(true);
    expect(v.expand(["book"]).has("קורס")).toBe(false);
    // A fashion word means nothing here.
    expect([...v.expand(["jacket"])]).toEqual(["jacket"]);
  });
  it("a catalogue not yet described falls back to the fixed list", () => {
    const v = catalogueVocabulary([{ productId: "1", title: "בלייזר סלינה" }, { productId: "2", title: "ג'קט אלורי" }]);
    expect(v.fromCatalogue).toBe(false);
    expect(v.expand(["גקט"]).has("בלייזר")).toBe(true);
  });
});

describe("★ A2 (12-14): described from the gallery too", () => {
  it("the main photo and the gallery's first two; the old hash when there is no gallery", () => {
    expect(describeViews("https://s/a.jpg", ["https://s/a.jpg", "https://s/b.jpg", "http://s/c.jpg", "https://s/d.jpg", "https://s/e.jpg"])).toEqual(["https://s/a.jpg", "https://s/b.jpg", "https://s/d.jpg"]);
    expect(describeViews("https://s/a.jpg", null)).toEqual(["https://s/a.jpg"]);
    expect(viewsHash(["https://s/a.jpg"])).toBe(imageHash("https://s/a.jpg"));
    expect(viewsHash(["https://s/a.jpg", "https://s/b.jpg"])).not.toBe(imageHash("https://s/a.jpg"));
  });
  it("★ a product with a gallery is described again, from three photos in one call; one without stays", async () => {
    const rows = [
      { id: "g", imageUrl: "https://shop.example/g.jpg", imageUrls: ["https://shop.example/g-back.jpg", "https://shop.example/g-side.jpg", "https://shop.example/g-4.jpg"], visualImageHash: imageHash("https://shop.example/g.jpg") },
      { id: "n", imageUrl: "https://shop.example/n.jpg", imageUrls: null, visualImageHash: imageHash("https://shop.example/n.jpg") },
    ];
    const update = vi.fn(async () => ({}));
    const fetched: string[] = [];
    const model = vi.fn(async (_: any) => ({ content: desc("blazer (בלייזר)", ["ivory (שנהב)"], ["lace-up back"]), inputTokens: 3400, outputTokens: 90 }));
    const out = await describeCatalog("T1", { db: { productIndex: { findMany: async () => rows, update } }, galleryReady: true, model, fetchImage: async (u: string) => { fetched.push(u); return PNG; }, redis: redis(), now: () => Date.parse("2026-12-14T16:00:00Z") });
    expect(out).toMatchObject({ described: 1 });
    expect(fetched).toEqual(["https://shop.example/g.jpg", "https://shop.example/g-back.jpg", "https://shop.example/g-side.jpg"]);
    const content = (model.mock.calls[0] as any)[0].messages[0].content;
    expect(content.filter((p: any) => p.type === "image_url").map((p: any) => p.image_url.detail)).toEqual(["auto", "low", "low"]);
    expect(content[0].text).toMatch(/ONE item for sale from different sides/);
    expect((update.mock.calls[0] as any)[0]).toMatchObject({ where: { id: "g" }, data: { visualImageHash: viewsHash(["https://shop.example/g.jpg", "https://shop.example/g-back.jpg", "https://shop.example/g-side.jpg"]) } });
  });
});

describe("rankCandidates", () => {
  it("★ the caption naming a product puts it first, over a closer description", () => {
    const d = JSON.parse(desc("dress (שמלה)", ["white (לבן)"]));
    expect(rankCandidates(products, d, "")[0].productId).toBe("p2");
    expect(rankCandidates(products, d, "new in: the black linen dress")[0].productId).toBe("p1");
  });
  it("descText flattens both scripts", () => {
    expect(descText(JSON.parse(desc("dress (שמלה)", ["black (שחור)"])))).toBe("dress שמלה black שחור");
  });
});

describe("★ the compare prompt's detail examples come from the store (12-14)", () => {
  it("the shortlist's own most common details, never a fixed clothing list", () => {
    const books = [{ visualDesc: { details: ["volume letter (כרך)", "exam number", "number pattern"] } }, { visualDesc: { details: ["exam number", "author line"] } }, {}];
    const ex = detailExamples(books);
    expect(ex[0]).toBe("exam number");
    expect(ex).toContain("volume letter");
    expect(ex.join(" ")).not.toMatch(/neckline|straps/);
    expect(detailExamples([])).toEqual([]);
  });
});

describe("describeCatalog", () => {
  it("★ a store photo is always something for sale: a product once described none is retried once, then left", async () => {
    const u = "https://shop.example/course.jpg";
    const rows = [
      { id: "old-none", imageUrl: u, visualImageHash: imageHash(u), visualDesc: { type: "none" } },
      { id: "kept-none", imageUrl: u, visualImageHash: `${imageHash(u)}:none`, visualDesc: { type: "none" } },
      { id: "fine", imageUrl: u, visualImageHash: imageHash(u), visualDesc: { type: "dress" } },
    ];
    const update = vi.fn(async () => ({}));
    const prompts: string[] = [];
    const model = vi.fn(async ({ messages }: any) => { prompts.push(messages[0].content[0].text); return { content: desc("course screenshot (צילום מסך של קורס)", ["white (לבן)"]), inputTokens: 900, outputTokens: 80 }; });
    const out = await describeCatalog("T1", { db: { productIndex: { findMany: async () => rows, update } }, model, fetchImage, redis: redis(), now: () => Date.parse("2026-12-14T10:00:00Z") });
    expect(out.described).toBe(1);
    expect(update.mock.calls.map((c: any) => c[0].where.id)).toEqual(["old-none"]);
    expect(prompts[0]).toContain("never answer type \"none\"");
    expect((update.mock.calls[0] as any)[0].data).toMatchObject({ visualImageHash: imageHash(u), visualText: expect.stringContaining("course screenshot") });
    // Still none on the retry: marked, so the hourly job does not spend on it again.
    const update2 = vi.fn(async () => ({}));
    const none = vi.fn(async () => ({ content: desc("none", []), inputTokens: 900, outputTokens: 20 }));
    await describeCatalog("T1", { db: { productIndex: { findMany: async () => [rows[0]], update: update2 } }, model: none, fetchImage, redis: redis(), now: () => Date.parse("2026-12-14T10:00:00Z") });
    expect((update2.mock.calls[0] as any)[0].data).toMatchObject({ visualImageHash: `${imageHash(u)}:none`, visualText: "" });
  });
  it("★ describes only new or changed images, within the day's cap", async () => {
    const rows = [
      { id: "a", imageUrl: "https://shop.example/a.jpg", visualImageHash: imageHash("https://shop.example/a.jpg") },
      { id: "b", imageUrl: "https://shop.example/b.jpg", visualImageHash: null },
      { id: "c", imageUrl: "https://shop.example/c2.jpg", visualImageHash: imageHash("https://shop.example/c.jpg") },
    ];
    const update = vi.fn(async () => ({}));
    const d2 = { productIndex: { findMany: async () => rows, update } };
    const model = vi.fn(async () => ({ content: desc("dress (שמלה)", ["red (אדום)"]), inputTokens: 1200, outputTokens: 90 }));
    const r1 = redis();
    const out = await describeCatalog("T1", { db: d2, model, fetchImage, redis: r1, now: () => Date.parse("2026-12-14T10:00:00Z") });
    expect(out).toMatchObject({ described: 2, failed: 0 });
    expect(update.mock.calls.map((c: any) => c[0].where.id)).toEqual(["b", "c"]);
    expect((update.mock.calls[0] as any)[0].data).toMatchObject({ visualText: "dress שמלה red אדום", visualModel: "gpt-6-luna" });
    expect(r1.m.get("vis:desc:T1:2026-12-14")).toBe("2");
    process.env.VISUAL_DESCRIBE_DAILY_CAP = "2";
    const capped = await describeCatalog("T1", { db: d2, model, fetchImage, redis: r1, now: () => Date.parse("2026-12-14T11:00:00Z") });
    delete process.env.VISUAL_DESCRIBE_DAILY_CAP;
    expect(capped).toMatchObject({ described: 0, capped: true });
  });
});

describe("runDescribeTick", () => {
  it("only tenants with an indexed store and a connected photo channel", async () => {
    const { runDescribeTick } = await import("../services/visual-match.service");
    const findMany = vi.fn(async () => [{ tenantId: "T1" }]);
    const rowsFor = vi.fn(async () => []);
    const db = { productIndex: { groupBy: async () => [{ tenantId: "T1" }, { tenantId: "T2" }], findMany: rowsFor }, channelAccount: { findMany } };
    const precomputeLines = vi.fn(async () => ({ candidates: 3, made: 3, capped: false }));
    await runDescribeTick({ db, redis: { get: async () => null, set: async () => "OK" }, precomputeLines, cardsEnabled: () => true });
    expect((findMany.mock.calls[0] as any)[0].where).toMatchObject({ tenantId: { in: ["T1", "T2"] }, channel: { in: ["INSTAGRAM", "MESSENGER", "WHATSAPP"] }, connectionStatus: "CONNECTED" });
    expect(rowsFor).toHaveBeenCalledTimes(1);
    expect((rowsFor.mock.calls[0] as any)[0].where.tenantId).toBe("T1");
    // Then the cards' button lines, only where channel cards can show (Instagram, Messenger), under the daily cap.
    expect((findMany.mock.calls[1] as any)[0].where).toMatchObject({ channel: { in: ["INSTAGRAM", "MESSENGER"] }, connectionStatus: "CONNECTED" });
    expect(precomputeLines).toHaveBeenCalledWith("T1", 500);
  });
});

describe("★ opt-in per tenant (Supervisor 12-14: messaging cards are opt-in)", () => {
  it("a tenant with cards off gets no description and no button lines; one with cards on gets both", async () => {
    const { runDescribeTick } = await import("../services/visual-match.service");
    const rowsFor = vi.fn(async () => []);
    const db = { productIndex: { groupBy: async () => [{ tenantId: "ON" }, { tenantId: "OFF" }], findMany: rowsFor }, channelAccount: { findMany: vi.fn(async () => [{ tenantId: "ON" }, { tenantId: "OFF" }]) } };
    const precomputeLines = vi.fn(async () => ({ candidates: 0, made: 0, capped: false }));
    await runDescribeTick({ db, redis: { get: async () => null, set: async () => "OK" }, precomputeLines, cardsEnabled: (t) => t === "ON" });
    expect(rowsFor.mock.calls.map((c: any) => c[0].where.tenantId)).toEqual(["ON"]);
    expect(precomputeLines.mock.calls.map((c: any) => c[0])).toEqual(["ON"]);
  });
  it("by default (MESSAGING_CARDS unset) nobody gets a vision call", async () => {
    const { runDescribeTick } = await import("../services/visual-match.service");
    const rowsFor = vi.fn(async () => []);
    const db = { productIndex: { groupBy: async () => [{ tenantId: "T1" }], findMany: rowsFor }, channelAccount: { findMany: vi.fn(async () => [{ tenantId: "T1" }]) } };
    const precomputeLines = vi.fn(async () => ({ candidates: 0, made: 0, capped: false }));
    const env = process.env.MESSAGING_CARDS;
    delete process.env.MESSAGING_CARDS;
    try { await runDescribeTick({ db, redis: { get: async () => null, set: async () => "OK" }, precomputeLines }); } finally { if (env !== undefined) process.env.MESSAGING_CARDS = env; }
    expect(rowsFor).not.toHaveBeenCalled();
    expect(precomputeLines).not.toHaveBeenCalled();
  });
});

describe("matchContent (on demand, F2.1)", () => {
  const contentDb = (row: any) => ({
    ...db,
    instagramContent: { findFirst: vi.fn(async () => row) },
    instagramContentMatch: { upsert: vi.fn(async () => ({})) },
  });
  it("★ a new item: proposals stored with the tenant, never overwriting a decision", async () => {
    const { matchContent } = await import("../services/visual-match.service");
    const d = contentDb({ id: "c1", mediaId: "m1", mediaType: "image", mediaUrl: "/api/uploads/x.jpg", caption: "black linen dress", _count: { matches: 0 } });
    const r = await matchContent("T1", "c1", { db: d, model: modelAnswering({ pick: "p1", confidence: "high" }), fetchImage, redis: redis() });
    expect(r).toMatchObject({ status: "matched", confidence: "high", proposals: 1 });
    const arg = (d.instagramContentMatch.upsert.mock.calls[0] as any)[0];
    expect(arg.where.tenantId).toBe("T1");
    expect(arg.create).toMatchObject({ tenantId: "T1", contentId: "c1", productRef: "p1", status: "proposed", confidence: "high" });
    expect(arg.update).toEqual({});
  });
  it("an outfit post: one proposal per item, each with its own item's certainty", async () => {
    const { matchContent } = await import("../services/visual-match.service");
    const d = contentDb({ id: "c2", mediaId: "m2", mediaType: "image", mediaUrl: "/api/uploads/o.jpg", caption: null, _count: { matches: 0 } });
    const item = (type: string) => ({ type, colours: [], cut: "", material: "", details: [], textOnItem: "" });
    const titles = Object.fromEntries(products.map((p) => [p.productId, p.title]));
    const model = vi.fn(async ({ messages }: any) => {
      const content = messages[0].content;
      if (!content.some((p: any) => typeof p.text === "string" && p.text.startsWith("Image C1"))) return { content: JSON.stringify({ items: [item("dress"), item("sneakers")], named: null }), inputTokens: 1, outputTokens: 1 };
      const dress = String(content[0].text).includes("this one: dress");
      const hit = content.find((p: any) => typeof p.text === "string" && p.text.startsWith("Image C") && p.text.includes(titles[dress ? "p1" : "p3"]));
      return { content: JSON.stringify({ pick: hit.text.match(/^Image (C\d+):/)[1], confidence: dress ? "medium" : "high", alternatives: [] }), inputTokens: 1, outputTokens: 1 };
    });
    const r = await matchContent("T1", "c2", { db: d, model, fetchImage, redis: redis() });
    expect(r).toMatchObject({ status: "matched", proposals: 2 });
    expect(d.instagramContentMatch.upsert.mock.calls.map((c: any) => [c[0].create.productRef, c[0].create.confidence])).toEqual([["p3", "high"], ["p1", "medium"]]);
  });
  it("an item already matched, or with no picture, costs no model call", async () => {
    const { matchContent } = await import("../services/visual-match.service");
    const model = vi.fn();
    expect(await matchContent("T1", "c1", { db: contentDb({ id: "c1", mediaId: "m1", mediaUrl: "/api/uploads/x.jpg", _count: { matches: 2 } }), model, fetchImage, redis: redis() })).toMatchObject({ status: "skipped", reason: "already_matched" });
    expect(await matchContent("T1", "c1", { db: contentDb({ id: "c1", mediaId: "m1", mediaType: "video", mediaUrl: "/api/uploads/v.mp4", thumbnailUrl: null, _count: { matches: 0 } }), model, fetchImage, redis: redis(), analyzeVideo: async () => ({ status: "no_ffmpeg" }) })).toMatchObject({ status: "skipped", reason: "video_no_ffmpeg" });
    expect(model).not.toHaveBeenCalled();
  });

  it("★ a reel (P3): its video is analysed once and its match proposed; without ffmpeg the cover picture is used", async () => {
    const { matchContent } = await import("../services/visual-match.service");
    const upserts: any[] = [];
    const db = (row: any) => ({ ...contentDb(row), instagramContentMatch: { upsert: async (a: any) => { upserts.push(a.create); return a.create; } } });
    const analyzeVideo = vi.fn(async () => ({ status: "ok", match: { confidence: "high", products: [{ storeKey: "woo", productId: "p9", title: "Cloud hoodie", imageUrl: null }], reason: "ok" } as any }));
    const reel = { id: "c1", mediaId: "r1", mediaType: "video", mediaUrl: "/api/uploads/r.mp4", thumbnailUrl: null, caption: "new", _count: { matches: 0 } };
    expect(await matchContent("T1", "c1", { db: db(reel), analyzeVideo, redis: redis() })).toMatchObject({ status: "matched", confidence: "high", proposals: 1 });
    expect(analyzeVideo).toHaveBeenCalledWith("T1", { url: "/api/uploads/r.mp4", cacheKey: "ig:r1" }, { caption: "new" });
    expect(upserts[0]).toMatchObject({ productRef: "p9", status: "proposed" });
    const model = vi.fn();
    const r = await matchContent("T1", "c1", { db: db({ ...reel, thumbnailUrl: "/api/uploads/cover.jpg" }), analyzeVideo: async () => ({ status: "no_ffmpeg" }), model, fetchImage, redis: redis() });
    expect(r.reason).not.toBe("video_no_ffmpeg");
  });
});

describe("★ the family rule's edges (Supervisor 12-14)", () => {
  it("two different models sharing a colour word in their titles stay two models, and a pick never moves across them", async () => {
    const rows = [
      { productId: "v", storeKey: "s", title: "Midnight blue velvet dress", visualText: "dress blue velvet", visualDesc: { colours: ["navy"] }, imageUrl: "https://x/v.jpg", permalink: null },
      { productId: "c", storeKey: "s", title: "Midnight black cotton shirt", visualText: "shirt black cotton", visualDesc: { colours: ["black"] }, imageUrl: "https://x/c.jpg", permalink: null },
      { productId: "r1", storeKey: "s", title: "Rose gold ring", visualText: "ring gold", visualDesc: { colours: ["gold"] }, imageUrl: "https://x/r1.jpg", permalink: null },
      { productId: "r2", storeKey: "s", title: "Rose gold necklace", visualText: "necklace gold", visualDesc: { colours: ["gold"] }, imageUrl: "https://x/r2.jpg", permalink: null },
    ];
    expect(familyKey("Midnight blue velvet dress")).not.toBe(familyKey("Midnight black cotton shirt"));
    expect(families(rows).size).toBe(0);
    // The model picks the navy dress for a black picture: no sibling, so it stays the dress, and not high.
    const model = vi.fn(async ({ messages }: any) => {
      const content = messages[0].content;
      if (!content.some((p: any) => typeof p.text === "string" && p.text.startsWith("Image C1"))) return { content: desc("dress", ["black"]), inputTokens: 1, outputTokens: 1 };
      const hit = content.find((p: any) => typeof p.text === "string" && p.text.includes("velvet dress"));
      expect(content.some((p: any) => typeof p.text === "string" && /same model/.test(p.text) && p.text.startsWith("Image C"))).toBe(false);
      return { content: JSON.stringify({ pick: hit.text.match(/^Image (C\d+):/)[1], confidence: "high", alternatives: [] }), inputTokens: 1, outputTokens: 1 };
    });
    const r = await matchProductFromImage("T1", { bytes: PNG }, {}, { model, fetchImage, db: { productIndex: { findMany: async () => rows } }, redis: redis() });
    expect(r.products[0].productId).toBe("v");
    expect(r.confidence).toBe("medium");
    expect(r.reason).not.toMatch(/the same model/);
  });

  it("a single-word title, or one that is only a colour and a kind, makes no model and is ranked as before", () => {
    expect(familyKey("Scarf")).toBe("");
    expect(familyKey("צעיף")).toBe("");
    expect(familyKey("Black scarf")).toBe("");
    const rows = [
      { productId: "s1", storeKey: "s", title: "Scarf", visualText: "scarf blue", imageUrl: "https://x/1.jpg" },
      { productId: "s2", storeKey: "s", title: "Scarf", visualText: "scarf red", imageUrl: "https://x/2.jpg" },
    ];
    expect(families(rows).size).toBe(0);
    const ranked = rankCandidates(rows, JSON.parse(desc("scarf", ["blue"])), "", 1);
    expect(ranked.map((c) => c.productId)).toEqual(["s1"]);
    expect(ranked[0].family).toBeUndefined();
  });

  it("★ a product with no gallery: described from its one photo, once, and not again when the gallery column arrives", async () => {
    const rows = [
      { id: "new", imageUrl: "https://shop.example/new.jpg", imageUrls: [], visualImageHash: null },
      { id: "old", imageUrl: "https://shop.example/old.jpg", imageUrls: null, visualImageHash: imageHash("https://shop.example/old.jpg") },
    ];
    const update = vi.fn(async () => ({}));
    const model = vi.fn(async (_: any) => ({ content: desc("scarf", ["blue"]), inputTokens: 1, outputTokens: 1 }));
    const out = await describeCatalog("T1", { db: { productIndex: { findMany: async () => rows, update } }, galleryReady: true, model, fetchImage, redis: redis(), now: () => Date.parse("2026-12-14T17:00:00Z") });
    expect(out).toMatchObject({ described: 1 });
    expect((update.mock.calls[0] as any)[0]).toMatchObject({ where: { id: "new" }, data: { visualImageHash: imageHash("https://shop.example/new.jpg") } });
    const content = (model.mock.calls[0] as any)[0].messages[0].content;
    expect(content.filter((p: any) => p.type === "image_url")).toHaveLength(1);
    expect(content[0].text).not.toMatch(/different sides/);
  });

  it("the vision model is the configured one, never a retired id", async () => {
    const { visualModel } = await import("../services/visual-match.service");
    expect(visualModel({ VISUAL_MATCH_MODEL: "gpt-5-mini" } as any)).not.toMatch(/^gpt-5-(mini|nano)/);
    expect(visualModel({} as any)).toBe("gpt-6-luna");
  });
});

describe("store photos for the comparison (2026-12-14: a live turn waits for the match)", () => {
  it("read all at once, and once an hour per photo", async () => {
    const { storePhoto } = await import("../services/visual-match.service");
    let n = 0;
    const slow = async (_u: string) => { n++; await new Promise((r) => setTimeout(r, 20)); return PNG; };
    const t0 = Date.now();
    await Promise.all(["https://s/1.jpg", "https://s/2.jpg", "https://s/3.jpg"].map((u) => storePhoto(u, slow)));
    expect(Date.now() - t0).toBeLessThan(55);
    await storePhoto("https://s/1.jpg", slow);
    expect(n).toBe(3);
  });
});

describe("a look: an outfit matched item by item (Omer 12-14)", () => {
  const item = (type: string, colours: string[]) => ({ type, colours, cut: "", material: "", details: [], textOnItem: "" });
  const titles = Object.fromEntries(products.map((p) => [p.productId, p.title]));
  /** Describes a dress and sneakers; each compare picks by the item it is asked about (answers[type], or none). */
  const lookModel = (answers: Record<string, { id: string; confidence: string } | null>, named: number | null = null) => {
    const prompts: string[] = [];
    const model = vi.fn(async ({ messages }: any) => {
      const content = messages[0].content;
      const text = String(content[0].text);
      if (!content.some((p: any) => typeof p.text === "string" && p.text.startsWith("Image C1"))) {
        return { content: JSON.stringify({ items: [item("dress (שמלה)", ["black (שחור)"]), item("sneakers (נעליים)", ["white (לבן)"])], named }), inputTokens: 1, outputTokens: 1 };
      }
      prompts.push(text);
      const kind = Object.keys(answers).find((k) => text.includes(`Match ONLY this one: ${k}`)) ?? (text.includes("match ONLY the main item") ? "main" : "");
      const a = answers[kind];
      const hit = a ? content.find((p: any) => typeof p.text === "string" && p.text.startsWith("Image C") && p.text.includes(titles[a.id])) : null;
      return { content: JSON.stringify(hit ? { pick: hit.text.match(/^Image (C\d+):/)[1], confidence: a!.confidence, alternatives: [] } : { pick: null, confidence: "none" }), inputTokens: 1, outputTokens: 1 };
    });
    return { model, prompts };
  };
  it("★ nothing named: every item is matched apart and comes back as a look, high items first, each its first product", async () => {
    const { model, prompts } = lookModel({ "dress": { id: "p1", confidence: "medium" }, "sneakers": { id: "p3", confidence: "high" } });
    const r = await matchProductFromImage("T1", { bytes: PNG }, { text: "יש לכם את זה?" }, { model, fetchImage, db, redis: redis() });
    expect(r.confidence).toBe("medium");
    expect(r.look?.map((l) => [l.item, l.confidence, l.products[0].productId])).toEqual([["sneakers (נעליים)", "high", "p3"], ["dress (שמלה)", "medium", "p1"]]);
    expect(r.products.map((p) => p.productId)).toEqual(["p3", "p1"]);
    // Two opinions per item.
    expect(prompts.length).toBe(4);
  });
  it("★ the customer names one item (\"the sneakers\"): only that item is matched, as before", async () => {
    const { model, prompts } = lookModel({ "sneakers": { id: "p3", confidence: "high" }, "dress": { id: "p1", confidence: "high" } }, 2);
    const r = await matchProductFromImage("T1", { bytes: PNG }, { text: "כמה עולות הנעליים?" }, { model, fetchImage, db, redis: redis() });
    expect(r.confidence).toBe("high");
    expect(r.products.map((p) => p.productId)).toEqual(["p3"]);
    expect(r.look).toBeUndefined();
    expect(prompts.length).toBe(2);
    expect(prompts.every((t) => t.includes("Match ONLY this one: sneakers"))).toBe(true);
  });
  it("only one item of the look is in the store: its own result, no look", async () => {
    const { model } = lookModel({ "dress": { id: "p1", confidence: "high" }, "sneakers": null });
    const r = await matchProductFromImage("T1", { bytes: PNG }, {}, { model, fetchImage, db, redis: redis() });
    expect(r.confidence).toBe("high");
    expect(r.products.map((p) => p.productId)).toEqual(["p1"]);
    expect(r.look).toBeUndefined();
  });
  it("no item of the look is in the store: none, with every item's compared products", async () => {
    const { model } = lookModel({});
    const r = await matchProductFromImage("T1", { bytes: PNG }, {}, { model, fetchImage, db, redis: redis() });
    expect(r.confidence).toBe("none");
    expect(r.look).toBeUndefined();
    expect((r.candidateIds ?? []).length).toBeGreaterThan(0);
  });
  it("a product found for two items counts once", () => {
    const c = (id: string) => ({ productId: id, storeKey: "s", title: id, imageUrl: null, permalink: null, score: 1 });
    const part = (conf: "high" | "medium", ids: string[], type: string) => ({ confidence: conf, products: ids.map(c), reason: "", described: item(type, []), candidates: 3, usage: { calls: 0, inputTokens: 0, outputTokens: 0, ms: 0 } });
    const usage = { calls: 0, inputTokens: 0, outputTokens: 0, ms: 0 };
    expect(lookResult([part("high", ["a"], "coat"), part("medium", ["a"], "blazer")], usage).look).toBeUndefined();
    const r = lookResult([part("medium", ["a", "b"], "coat"), part("high", ["a"], "shirt"), part("high", ["c"], "pants")], usage);
    expect(r.look?.map((l) => l.products.map((p) => p.productId))).toEqual([["a"], ["c"], ["b"]]);
    expect(r.products.map((p) => p.productId)).toEqual(["a", "c", "b"]);
  });
  it("★ a lesser item counts only when sure (12-14: an outfit's sweatpants were a \"possibly\" on 3 not-sold photos)", () => {
    const c = (id: string) => ({ productId: id, storeKey: "s", title: id, imageUrl: null, permalink: null, score: 1 });
    const part = (conf: "high" | "medium" | "none", ids: string[], type: string, reason = "") => ({ confidence: conf, products: ids.map(c), reason, described: item(type, []), candidates: 3, candidateIds: ["x"], usage: { calls: 0, inputTokens: 0, outputTokens: 0, ms: 0 } });
    const usage = { calls: 0, inputTokens: 0, outputTokens: 0, ms: 0 };
    // The main item not in the store, the lesser one unsure: none, as before the look.
    const none = lookResult([part("none", [], "hoodie", "Not the same hoodie."), part("medium", ["2375"], "sweatpants")], usage);
    expect(none.confidence).toBe("none");
    expect(none.reason).toBe("Not the same hoodie.");
    // The main item unsure, a lesser one unsure: the main item alone, no look.
    const main = lookResult([part("medium", ["j1", "j2"], "jacket"), part("medium", ["1802"], "jeans")], usage);
    expect(main.look).toBeUndefined();
    expect(main.products.map((p) => p.productId)).toEqual(["j1", "j2"]);
    // A lesser item that is sure: a look.
    expect(lookResult([part("medium", ["j1"], "jacket"), part("high", ["p9"], "pants")], usage).look?.length).toBe(2);
    // Only a lesser item, unsure: none, saying why.
    const lesser = lookResult([part("medium", [], "jacket"), part("medium", ["1802"], "jeans")], usage);
    expect(lesser.confidence).toBe("none");
  });
  it("cleanLook: an older single-item answer is one item; a named number out of range names none; no items is none", () => {
    expect(cleanLook(JSON.parse(desc("dress (שמלה)", ["black"])))!.items.length).toBe(1);
    expect(cleanLook({ items: [item("coat", []), item("bag", [])], named: 5 })!.named).toBeNull();
    expect(cleanLook({ items: [item("coat", []), item("bag", [])], named: 2 })!.named).toBe(1);
    expect(cleanLook({ items: [item("none", [])], named: null })!.items).toEqual([]);
    expect(itemLine(item("coat (מעיל)", ["beige (בז)"]))).toBe("coat (מעיל) (beige (בז))");
  });
  it("a picture with no item for sale: no compare at all", async () => {
    const model = vi.fn(async () => ({ content: JSON.stringify({ items: [], named: null }), inputTokens: 1, outputTokens: 1 }));
    const r = await matchProductFromImage("T1", { bytes: PNG }, {}, { model, fetchImage, db, redis: redis() });
    expect(r.reason).toBe("no_item_in_picture");
    expect(model).toHaveBeenCalledTimes(1);
  });
});

