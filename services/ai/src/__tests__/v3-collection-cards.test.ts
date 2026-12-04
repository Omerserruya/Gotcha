/**
 * A collection's product by its kind (2026-12-03, dev, a sportswear store whose titles start with the collection:
 * "Astra טייץ סיליקון", "Lisse טייץ V", "Lisse טופ כיווצים"). Generic titles of that shape, no store's data.
 */
import { describe, it, expect } from "vitest";
import { pickCards, namedByCollection } from "../services/reply-engine/v3/cards";

const P = (ref: string, title: string) => ({ ref, title }) as any;
const POOL = [
  P("1", "Astra טייץ v עם פס סיליקון"), P("2", "Astra טייץ סיליקון"), P("3", "Astra גופייה קלאסית"), P("4", "Astra חזיית ספורט"),
  P("5", "Brush טייץ כיווצים"), P("6", "Brush טייץ קצר כיווצים"), P("7", "Brush גופייה עם מחשוף מרובע"),
  P("8", "Lisse טייץ V"), P("9", "Lisse טייץ מתרחב V"), P("10", "Lisse טופ כיווצים"), P("11", "Lisse גופיית כיווצים"),
  P("12", "Lisse שורט V"),
];
const pick = (reply: string, incoming: string, focus: any = null) =>
  pickCards({ reply, shown: POOL, claims: [], sources: new Map(), hosts: [], catalogue: [], focus, incoming } as any).refs.map((r) => r.productId);

describe("collection + kind", () => {
  // Her words even: the plainest title of each (2026-12-04, Strongful cb20e368: the shorts went before the full length).
  it("three collections named for a leggings ask: the plainest leggings of each, in the reply's order", () => {
    expect(pick("לפילאטיס בשחור הייתי ממליצה על Astra, Brush או Lisse, כולן בבד נושם.", "מחפשת טייץ לפילאטיס בשחור")).toEqual(["2", "5", "8"]);
  });
  it("the kind in the collection's own clause wins", () => {
    expect(pick("יש את הגופייה של Brush, ולטייץ הייתי הולכת על Lisse.", "מה מתאים לי?")).toEqual(["7", "8"]);
  });
  it("a collection with no kind anywhere: no card (which of seven?)", () => {
    expect(pick("שווה להציץ בקולקציית Lisse.", "מה חדש אצלכם?")).toEqual([]);
  });
  it("no collection named, the product in play is Lisse: the top and the tank by their kind, when each is one", () => {
    expect(pick("כן, יש טופ מאותו בד ובשחור, וגם הגופייה תשלים את הסט.", "יש טופ מתאים לסט?", P("8", "Lisse טייץ V"))).toEqual(["10", "11"]);
  });
  it("a kind with two candidates in the collection in play: no card", () => {
    expect(pick("יש עוד טייץ מאותו בד.", "יש עוד?", P("12", "Lisse שורט V"))).toEqual([]);
  });
  it("a clause that sets it aside names nothing", () => {
    expect(namedByCollection("לא הייתי לוקחת את Lisse לזה.", "טייץ", POOL, null)).toEqual([]);
  });
  it("a store with no collections: nothing from here", () => {
    const flat = [P("a", "טייץ שחור ארוך"), P("b", "גופייה לבנה"), P("c", "טופ ספורט")];
    expect(namedByCollection("יש טופ ספורט וטייץ", "טייץ", flat, null)).toEqual([]);
  });
});

describe("collection + kind: a true tie", () => {
  it("two listings under the very same name: no card", () => {
    const dup = [...POOL.slice(0, 4), P("2b", "Astra טייץ סיליקון"), ...POOL.slice(4)];
    expect(namedByCollection("לפילאטיס הייתי ממליצה על Astra.", "מחפשת טייץ", dup, null)).toEqual([]);
  });
});
