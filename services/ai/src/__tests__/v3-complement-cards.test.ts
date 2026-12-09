/**
 * ★ Card task b (2026-12-09): a "what goes with it" turn never cards the product itself or another of its kind.
 */
import { describe, it, expect } from "vitest";
import { COMPLEMENT_ASK, complementRefs, kindOfTitle } from "../services/reply-engine/v3/cards";

const pool = [
  { ref: "1", title: "Lisse טייץ V" },
  { ref: "2", title: "Lisse טופ כיווצים" },
  { ref: "3", title: "Astra טייץ סיליקון" },
  { ref: "4", title: "Astra גופייה" },
  { ref: "5", title: "Lisse טייץ קצר" },
];

describe("★ COMPLEMENT_ASK", () => {
  it("asks for what goes with it", () => {
    for (const s of ["מה מתאים לזה?", "עם מה לשלב את הטייץ?", "יש טופ מאותו סט?", "מה הולך עם זה", "what goes with this?", "something to complete the look"]) expect(COMPLEMENT_ASK.test(s)).toBe(true);
  });
  it("not a plain question about the product", () => {
    for (const s of ["מה המחיר?", "יש במידה M?", "זה מתאים לריצה?", "do you have it in black?"]) expect(COMPLEMENT_ASK.test(s)).toBe(false);
  });
});

describe("★ complementRefs", () => {
  it("the kind: the word after a shared collection", () => {
    expect(kindOfTitle("Lisse טייץ V", pool)).toBe("טייץ");
    expect(kindOfTitle("Astra גופייה", pool)).toBe("גופיי");
  });
  it("drops the anchor and its kind, keeps the rest in order", () => {
    const r = complementRefs([{ productId: "1" }, { productId: "3" }, { productId: "2" }, { productId: "4" }, { productId: "5" }], pool[0], pool);
    expect(r.refs).toEqual([{ productId: "2" }, { productId: "4" }]);
    expect(r.dropped).toEqual(["1", "3", "5"]);
  });
  it("no anchor: unchanged; a slug ref is kept", () => {
    expect(complementRefs([{ productId: "1" }], null, pool).refs).toEqual([{ productId: "1" }]);
    expect(complementRefs([{ handle: "x" }, { productId: "1" }], pool[0], pool).refs).toEqual([{ handle: "x" }]);
  });
});

import { pickCards, subClauses } from "../services/reply-engine/v3/cards";

describe("★ dev Strongful 2026-12-09: the cards are the products the reply names", () => {
  const titles = ["Second Skin חולצה ארוכה", "Second Skin חזיית משולשים", "Second Skin גופייה כתפיות מתכווננות", "Brush גופייה עם מחשוף מרובע", "Brush טייץ", "Lisse טייץ V", "Lisse טופ כיווצים", "Astra טייץ סיליקון"];
  const p = titles.map((t, i) => ({ ref: String(i + 1), title: t }));
  const reply = "להשלמת החולצה, Second Skin חזיית משולשים או גופייה עם כתפיות מתכווננות יתאימו: שתיהן מאותו בד רך וקליל.";
  it("a two-word collection: the kind is the word after it", () => {
    expect(kindOfTitle("Second Skin חולצה ארוכה", p)).toBe("חולצ");
    expect(kindOfTitle("Second Skin חזיית משולשים", p)).toBe("חזיי");
    expect(kindOfTitle("Lisse טייץ V", p)).toBe("טייץ");
  });
  it("a pair inside another product's longer match names nothing; the anchor's kind drops nothing named", () => {
    const pick = pickCards({ reply, shown: p, claims: [], sources: new Map(), hosts: new Set(), catalogue: null, focus: p[0], incoming: "מה מתאים לזה?" });
    expect(pick.named).toEqual(["Second Skin חזיית משולשים", "Second Skin גופייה כתפיות מתכווננות"]);
    expect(complementRefs(pick.refs, p[0], p).refs).toEqual([{ productId: "2" }, { productId: "3" }]);
  });
});

describe("★ dev 390px 2026-12-09: the noun before the collection still gets its card", () => {
  const titles = ["Second Skin חולצה שקופה", "Second Skin חזיית משולשים", "Second Skin שורט", "Second Skin גופייה כתפיות מתכווננות", "Brush גופייה עם מחשוף מרובע", "Lisse טייץ V", "Lisse טופ כיווצים"];
  const p = titles.map((t, i) => ({ ref: String(i + 1), title: t }));
  it("both products the reply names are carded, the anchor's kind none", () => {
    const reply = "לחולצה השקופה והאוורירית יתאימו פריטים מאותו בד: חזיית Second Skin עדינה מתחתיה, או שורט Second Skin ללוק תואם ונינוח.";
    const pick = pickCards({ reply, shown: p, claims: [], sources: new Map(), hosts: new Set(), catalogue: null, focus: p[0], incoming: "מה מתאים לזה?" });
    // The anchor ("לחולצה השקופה") is named too; the complement filter takes it out.
    expect(pick.named).toEqual(expect.arrayContaining(["Second Skin חזיית משולשים", "Second Skin שורט"]));
    expect(complementRefs(pick.refs, p[0], p).refs).toEqual([{ productId: "2" }, { productId: "3" }]);
  });
  it("a clause with the collection and no kind names nothing", () => {
    const pick = pickCards({ reply: "כל קולקציית Second Skin עשויה מאותו בד רך.", shown: p, claims: [], sources: new Map(), hosts: new Set(), catalogue: null, focus: null, incoming: "ממה זה עשוי?" });
    expect(pick.named).toEqual([]);
  });
});

describe("★ dev ddbb058e8 2026-12-09: three complement turns after the shirt was added to the cart", () => {
  const titles = ["Second Skin חולצה ארוכה", "Second Skin חזיית משולשים", "Second Skin שורט", "Second Skin גופייה כתפיות מתכווננות", "Brush גופייה עם מחשוף מרובע", "Brush טייץ", "Lisse טייץ V", "Lisse טופ כיווצים"];
  const p = titles.map((t, i) => ({ ref: String(i + 1), title: t }));
  const shirt = p[0];
  const cards = (reply: string) => complementRefs(pickCards({ reply, shown: p, claims: [], sources: new Map(), hosts: new Set(), catalogue: null, focus: null, incoming: "מה מתאים לזה?" }).refs, shirt, p).refs.map((r) => p.find((x) => x.ref === r.productId)!.title);
  it("v3a turn 1 (cmxg73r0): the bra only, never the shirt", () => {
    expect(cards("לחולצה הארוכה Second Skin מתאימה חזיית המשולשים מאותו בד, למראה אחיד ורך 🤍")).toEqual(["Second Skin חזיית משולשים"]);
  });
  it("v3b (cmxg75mk): the bra and the Second Skin tank; not the shirt, not Brush by 'גופייה עם'", () => {
    expect(cards("לחולצה הארוכה יתאימו פריטים אחרים מאותו בד Second Skin: חזיית המשולשים למראה עדין, או הגופייה עם הכתפיות המתכווננות. שתיהן רכות ונעימות, ומשלימות את הלוק בלי להוסיף עוד חולצה."))
      .toEqual(["Second Skin חזיית משולשים", "Second Skin גופייה כתפיות מתכווננות"]);
  });
  it("v3a turn 2 (cmxg77ix): the tank and the bra, never the shirt", () => {
    expect(cards("לחולצה הארוכה השקופה יתאימו פריטים מאותו בד מתחתיה: גופיית Second Skin לכתפיות עדינות, או חזיית המשולשים למראה מינימלי.").sort())
      .toEqual(["Second Skin גופייה כתפיות מתכווננות", "Second Skin חזיית משולשים"].sort());
  });
  it("two different products of one kind named in one clause both stay", () => {
    const n = pickCards({ reply: "יש את Astra טייץ סיליקון או Oasis טייץ קלאסי.", shown: [{ ref: "a", title: "Astra טייץ סיליקון" }, { ref: "b", title: "Oasis טייץ קלאסי" }, { ref: "c", title: "Astra גופייה" }, { ref: "d", title: "Oasis גופייה" }], claims: [], sources: new Map(), hosts: new Set(), catalogue: null, focus: null, incoming: "" }).named;
    expect(n).toEqual(["Astra טייץ סיליקון", "Oasis טייץ קלאסי"]);
  });
});

describe("★ dev v4a 2026-12-09: two mentions joined by \"או\" in one clause", () => {
  const titles = ["Second Skin בגד גוף חוטיני", "Second Skin חזיית משולשים", "Second Skin חולצה ארוכה", "Second Skin שורט", "Second Skin גופייה כתפיות מתכווננות", "Brush גופייה עם מחשוף מרובע", "Lisse טייץ V"];
  const p = titles.map((t, i) => ({ ref: String(i + 1), title: t }));
  it("the tank and the bra both carded, the shirt dropped", () => {
    const reply = "הכי מתאים לסט הוא פריט אחר מאותו בד: גופיית Second Skin או חזיית Second Skin, שתיהן רכות ועדינות ומשתלבות עם החולצה הארוכה.";
    const pick = pickCards({ reply, shown: p, claims: [], sources: new Map(), hosts: new Set(), catalogue: null, focus: null, incoming: "מה מתאים לזה?" });
    expect(complementRefs(pick.refs, p[2], p).refs.map((r) => p.find((x) => x.ref === r.productId)!.title).sort())
      .toEqual(["Second Skin גופייה כתפיות מתכווננות", "Second Skin חזיית משולשים"].sort());
  });
  it("subClauses splits at או / וגם only", () => {
    expect(subClauses("גופיית X או חזיית X, ורוד וגם שחור").map((c) => c.text.trim())).toEqual(["גופיית X", "חזיית X", "ורוד", "שחור"]);
  });
});

describe("★ dev v5c 2026-12-09 (cmxg81ej1): bare kinds resolve inside the anchor's collection", () => {
  const titles = ["Second Skin חולצה ארוכה", "Second Skin חזיית משולשים", "Second Skin שורט", "Second Skin גופייה כתפיות מתכווננות", "Second Skin בגד גוף חוטיני",
    "Oasis חזיית משולשים", "Oasis גופיית מעטפת", "Oasis חזיית ספורט תומכת", "Oasis טייץ קלאסי", "Shell חזיית ספורט", "Brush גופייה עם מחשוף מרובע", "Brush חזיית X בגב",
    "Lisse גופיית כיווצים", "Lisse חזיית קולר עם כתפיות דקות", "Astra גופייה קלאסית", "Astra חזיית ספורט תומכת עם כתפיות דקות", "Soft Rib גופייה מחשוף סגור"];
  const p = titles.map((t, i) => ({ ref: String(i + 1), title: t }));
  const reply = "לחולצה הארוכה יתאימו פריטים אחרים מאותו בד: חזיית המשולשים עדינה ורכה, או גופיית הכתפיות למראה שכבות קליל.";
  const run = (anchor: any) => pickCards({ reply, shown: p, claims: [], sources: new Map(), hosts: new Set(), catalogue: null, focus: null, incoming: "מה מתאים לזה?", anchor });
  it("the Second Skin bra and tank, never Oasis", () => {
    const refs = complementRefs(run(p[0]).refs, p[0], p).refs.map((r) => p.find((x) => x.ref === r.productId)!.title);
    expect(refs.sort()).toEqual(["Second Skin גופייה כתפיות מתכווננות", "Second Skin חזיית משולשים"].sort());
  });
  it("no anchor: \"חזיית המשולשים\" is in two lines, so no card for it, never one line's guess", () => {
    expect(run(null).named).not.toContain("Oasis חזיית משולשים");
    expect(run(null).named).not.toContain("Second Skin חזיית משולשים");
  });
});
