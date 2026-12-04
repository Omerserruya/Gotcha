/**
 * The cards for the Supervisor's dev demo turns (2026-12-04), on the store's real Astra/Oasis titles: the named
 * collection's product, never another's (c14a4e3f turn 3); no card for a word inside a fuller name, and the one name
 * a unique word pair says (c352c094 turn 3).
 */
import { describe, it, expect } from "vitest";
import { pickCards } from "../services/reply-engine/v3/cards";

const T = ["Astra טייץ v עם פס סיליקון", "Astra טייץ סיליקון", "Astra טייץ מתרחב עם V אחורי", "Astra חזיית ספורט תומכת עם כתפיות דקות",
  "Astra גופייה קלאסית", "Astra טייץ קצר", "Oasis טייץ קלאסי", "Oasis טייץ מתרחב", "Oasis חזיית משולשים", "Oasis חזיית ספורט תומכת",
  "Oasis גופיית מעטפת", "Oasis טייץ קצר קלאסי", "Oasis ג׳קט", "Oasis אוברול קרוס"];
const pool = T.map((title, k) => ({ ref: String(1000 + k), title }));
const pick = (reply: string, incoming = "") => pickCards({ reply, shown: pool, catalogue: null, sources: new Map(), claims: [], hosts: new Set(), incoming, focus: null } as any).named;

describe("★ the demo's cards", () => {
  it("c14a4e3f turn 3: 'חזיית ספורט תומכת מבד Astra' is the Astra bra, never the Oasis one", () => {
    const n = pick("כן, יש גם גופייה קלאסית וגם חזיית ספורט תומכת מבד Astra, שתיהן בשחור ומתאימות להשלים את הטייץ לסט 🤍", "יש טופ מתאים לסט?");
    expect(n).toContain("Astra חזיית ספורט תומכת עם כתפיות דקות");
    expect(n).not.toContain("Oasis חזיית ספורט תומכת");
  });
  it("c352c094 turn 3: no card for 'סיליקון' inside the fuller name; 'V אחורי' is the flared one", () => {
    const n = pick("כן, יש כמה דגמי טייץ Astra. לאימוני כוח, ה-Astra טייץ V עם פס סיליקון אוסף ומחטב, והפסים עוזרים לשמור אותו במקום באימון. יש גם גזרת פלייר עם V אחורי, מבד רך ואוסף.");
    expect(n).toEqual(["Astra טייץ v עם פס סיליקון", "Astra טייץ מתרחב עם V אחורי"]);
  });
  it("the Oasis bra named with its own collection stays the Oasis bra", () => {
    expect(pick("ל-Oasis יש חזיית ספורט תומכת לאימונים עצימים.")).toEqual(["Oasis חזיית ספורט תומכת"]);
  });
  it("'טייץ סיליקון' alone, with no fuller name beside it, is still that product", () => {
    expect(pick("ה-Astra טייץ סיליקון הכי מחטב.")).toEqual(["Astra טייץ סיליקון"]);
  });
});

describe("★ the dev rerun's cards (b7e017f0e)", () => {
  it("cc92079b turn 3: 'יש לכם Astra טייץ?' ... 'טייץ עם פס סיליקון ... וטייץ מתרחב': both Astra leggings", () => {
    const n = pick("כן, יש כמה דגמי Astra שמתאימים לאימוני כוח, כולל טייץ עם פס סיליקון שמונע החלקה וטייץ מתרחב. הם מופיעים כאן לבחירה 🤍", "יש לכם Astra טייץ?");
    expect(n).toEqual(["Astra טייץ v עם פס סיליקון", "Astra טייץ מתרחב עם V אחורי"]);
  });
  it("c860855f turn 3: 'חזיית ספורט מאותו בד Astra, וגם גופייה קלאסית': the Astra bra and the Astra tank", () => {
    const n = pick("כן, יש טופ וחזיית ספורט מאותו בד Astra, וגם גופייה קלאסית.", "יש טופ מתאים לסט?");
    expect(n).toEqual(["Astra חזיית ספורט תומכת עם כתפיות דקות", "Astra גופייה קלאסית"]);
  });
  it("no collection named anywhere: the one product whose words are all said, as before", () => {
    expect(pick("יש לנו גם טייץ מתרחב.")).toEqual(["Oasis טייץ מתרחב"]);
  });
});

describe("★ bare collections after her product ask (dev rerun of 45e6f2351, Strongful ca2b6763 turn 2)", () => {
  const P = ["Lisse טייץ V", "Lisse טייץ מתרחב V", "Lisse חזיית ספורט", "Brush טייץ קלאסי", "Brush טייץ מתרחב", "Brush גופייה",
    "Astra טייץ v עם פס סיליקון", "Astra טייץ מתרחב עם V אחורי", "Astra גופייה קלאסית"].map((title, k) => ({ ref: String(2000 + k), title }));
  const pk = (reply: string, incoming: string, earlier: string[]) => pickCards({ reply, shown: P, catalogue: null, sources: new Map(), claims: [], hosts: new Set(), incoming, earlier, focus: null } as any).named;
  it("'Lisse ... Brush ... Astra' after 'מחפשת טייץ מתרחב': each collection's flared leggings", () => {
    expect(pk("ליומיום ולפילאטיס יתאימו במיוחד ה-Lisse הרך והאלסטי, או ה-Brush הנושם ומנדף הזיעה. ה-Astra גם ורסטילי, רך ואוסף ומחטב 🤍", "ליומיום ולפילאטיס", ["מחפשת טייץ מתרחב"]))
      .toEqual(["Lisse טייץ מתרחב V", "Brush טייץ מתרחב", "Astra טייץ מתרחב עם V אחורי"]);
  });
  it("no product type anywhere in her messages: no card for a bare collection", () => {
    expect(pk("ה-Lisse רך, ה-Brush נושם.", "ליומיום", ["היי"])).toEqual([]);
  });
});

describe("★ a bare collection, her words even: the plainest title (dev rerun of c5b7daf76, Strongful cb20e368 turn 1)", () => {
  it("'ה-Brush ... גם Oasis' for 'מחפשת טייץ לפילאטיס בשחור': the full-length leggings, not the shorts", () => {
    const n = pick("לפילאטיס בשחור, ה-Astra קליל, רך ומחטב. גם Oasis מתאים לפילאטיס, עם בד גמיש ונושם.", "מחפשת טייץ לפילאטיס בשחור");
    expect(n).toContain("Oasis טייץ קלאסי");
    expect(n).not.toContain("Oasis טייץ קצר קלאסי");
  });
});

describe("★ the live rerun of 4a1bcae81: cards", () => {
  // The turn's order puts the shorts first, as the store's search did.
  const P2 = ["Astra טייץ קצר", "Astra טייץ סיליקון", "Astra טייץ v עם פס סיליקון", "Astra טייץ מתרחב עם V אחורי", "Astra גופייה קלאסית", "Brush טייץ כיווצים", "Brush טייץ קצר כיווצים"]
    .map((title, k) => ({ ref: String(3000 + k), title }));
  const pk = (reply: string, incoming: string, earlier: string[] = []) => pickCards({ reply, shown: P2, catalogue: null, sources: new Map(), claims: [], hosts: new Set(), incoming, earlier, focus: null } as any).named;
  it("ccd27658 turn 1: 'Astra' for 'מחפשת טייץ לפילאטיס בשחור' is full length, not the shorts", () => {
    const n = pk("לפילאטיס Astra מתאים במיוחד: בד קליל, רך ומחטב.", "מחפשת טייץ לפילאטיס בשחור");
    expect(n).toHaveLength(1);
    expect(n[0]).not.toMatch(/קצר/);
  });
  it("she asks for shorts: the shorts", () => {
    expect(pk("לפילאטיס Astra מתאים במיוחד.", "מחפשת טייץ קצר לפילאטיס")).toEqual(["Astra טייץ קצר"]);
  });
  it("c11e6efa turn 3: 'דגם ה-V עם פסי הסיליקון ... במקום, והטייץ המתרחב עם V אחורי': both, and not the plain silicone", () => {
    const n = pick("כן, יש כמה דגמי טייץ Astra. לאימוני כוח, דגם ה-V עם פסי הסיליקון מחטב ועוזר לשמור על הטייץ במקום, והטייץ המתרחב עם V אחורי עשוי בד רך, אוסף ומחטב.", "יש לכם Astra טייץ?");
    expect(n).toEqual(["Astra טייץ v עם פס סיליקון", "Astra טייץ מתרחב עם V אחורי"]);
  });
  it("'במקום' before what it replaces still sets the clause aside", () => {
    expect(pick("במקום Oasis טייץ קלאסי, הייתי לוקחת Astra טייץ סיליקון.", "")).toEqual(["Astra טייץ סיליקון"]);
  });
});
