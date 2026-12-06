/**
 * The newest message is answered first, and a detail already given is not asked again (2026-12-04, Supervisor's dev
 * demo: Strongful ca100be1 turn 3, Medina cb3c1f64 turn 8).
 */
import { describe, it, expect } from "vitest";
import { aboutIncoming, cutLosesNewest, asksForGiven } from "../services/reply-engine/v3/newest-ask";

describe("★ a cut never leaves a leftover in place of the newest answer", () => {
  const incoming = "מה שעות הפתיחה בגלילות?";
  const hours = "שעות הפתיחה בגלילות לא מופיעות במידע שיש לי.";
  const exchange = "אפשר להחליף דרך פורטל ההחלפות וההחזרות באתר, ההחלפה הראשונה בחינם.";
  it("the hours sentence is about the newest message, the exchange is not", () => {
    expect(aboutIncoming(hours, incoming)).toBe(true);
    expect(aboutIncoming(exchange, incoming)).toBe(false);
  });
  it("★ Strongful turn 3: cutting the hours and keeping the exchange loses the newest ask", () => {
    expect(cutLosesNewest([hours, exchange], [exchange], incoming)).toBe(true);
  });
  it("a cut that keeps an answer to the newest message is fine", () => {
    const opens = "הסניף בגלילות פתוח עד 22:00.";
    expect(cutLosesNewest([opens, "השעה המדויקת בשישי לא מצוינת.", exchange], [opens, exchange], "מה שעות הפתיחה בגלילות? ובשישי?")).toBe(false);
  });
  it("a cut of a sentence about something else is fine", () => {
    expect(cutLosesNewest(["משלוח 14.90.", "זמן ההחלפה לא מצוין."], ["משלוח 14.90."], "כמה עולה משלוח?")).toBe(false);
  });
});

describe("★ a detail already given is not asked again", () => {
  const facts = { "מועד החתונה": "ספטמבר הבא", "סגנון": "תחרה ומחוך", "_v3.openQuestion": "x" };
  it("★ Medina turn 8: the wedding date, asked as 'תאריך החתונה'", () => {
    expect(asksForGiven("תודה, נועם 🤍 כדי להעביר את פרטי התיאום לנציגה, מה תאריך החתונה המשוער שלך?", facts)).toEqual({ key: "מועד החתונה", value: "ספטמבר הבא" });
  });
  it("a confirmation that carries the value, or a request for another one, is not a re-ask", () => {
    expect(asksForGiven("החתונה בספטמבר הבא, נכון?", facts)).toBeNull();
    expect(asksForGiven("יש עוד סגנון שתרצי לראות?", facts)).toBeNull();
  });
  it("a question about something not on the card, or no question at all", () => {
    expect(asksForGiven("באיזה סטודיו נוח לך, אשדוד או תל אביב?", facts)).toBeNull();
    expect(asksForGiven("מועד החתונה ספטמבר הבא, מעולה.", facts)).toBeNull();
    expect(asksForGiven("מה מספר הטלפון שלך?", {})).toBeNull();
  });
});

import { promisesProducts, asksToSee } from "../services/reply-engine/v3/newest-ask";
import { productsFromRecords } from "../services/reply-engine/v3/engine";
describe("★ 'here are' products with none named (Medina turn 4)", () => {
  const titles = ["שמלת כלה COCO", "שמלת כלה DANIELLA"];
  it("'הנה עוד שמלות' beside dress titles", () => {
    expect(promisesProducts("וואו, בטח! הנה עוד שמלות עם תחרה ומחוך, כולל דגם נסיכה רומנטי.", titles)).toMatch(/^הנה עוד שמלות/);
  });
  it("a generic plural: 'הנה כמה דגמים'", () => expect(promisesProducts("הנה כמה דגמים שיכולים להתאים.", [])).not.toBeNull());
  it("not products: 'הנה הפרטים', 'הנה הקישור'", () => {
    expect(promisesProducts("הנה הפרטים של ההזמנה שלך.", titles)).toBeNull();
    expect(promisesProducts("הנה הקישור לפורטל ההחלפות.", titles)).toBeNull();
  });
});

import { asksSomething } from "../services/reply-engine/v3/newest-ask";
describe("★ the leftover guard is for a message that asks (dev rerun, Medina ccf5d0f0 turn 8)", () => {
  it("a name and a phone ask nothing: no guard", () => {
    expect(asksSomething("נועם כהן 0541112222")).toBe(false);
    expect(cutLosesNewest(["נועם, תודה על הפרטים.", "החתונה בספטמבר."], ["החתונה בספטמבר."], "נועם כהן 0541112222")).toBe(false);
  });
  it("questions, with or without a mark", () => {
    expect(asksSomething("מה שעות הפתיחה בגלילות")).toBe(true);
    expect(asksSomething("יש לכם במידה M")).toBe(true);
    expect(asksSomething("ספטמבר הבא")).toBe(false);
  });
});

import { offersSearch } from "../services/reply-engine/v3/engine";
describe("★ an offer to search is no answer (dev rerun, c860855f turn 3)", () => {
  it.each(["כן, יש טופ וגופייה. אפשר לחפש לך אחד מהם בשחור?", "רוצה שאבדוק אם יש במידה M?", "Want me to check the sizes?"])("%s", (r) => expect(offersSearch(r)).toBe(true));
  it.each(["חיפשתי ויש בשחור במידה M.", "באיזה צבע לחפש?", "רוצה לראות עוד דגמים?"])("not: %s", (r) => expect(offersSearch(r)).toBe(false));
});

import { variantUnread } from "../services/reply-engine/v3/engine";
describe("★ a colour called missing with no variations read (dev rerun of c5b7daf76, Strongful cb20e368 turn 3)", () => {
  it.each(["לגבי הצבע השחור, הוא לא מופיע במידע שמצאתי עבור החלקים העליונים של Oasis.", "אין לי מידע על המידות של הגופייה.", "The colour black is not listed in the information for these tops."])("%s", (r) => expect(variantUnread(r)).toBe(true));
  it.each(["יש בשחור במידה M.", "המשלוח לא מופיע באתר.", "אין מידע על זמני המשלוח.", "יש קמח תורמוס במשקל, לבן מתוק לא מופיע.", "בנדנה בצבע ג׳ינס לא מופיעה, יש בפוקסיה."])("not: %s", (r) => expect(variantUnread(r)).toBe(false));
});

describe("★ 'here are' with names-only titles (live rerun of 4a1bcae81, Medina c16e62a7 turn 4)", () => {
  const titles = ["LIEL", "COCO", "DANIELLA"];
  it("the dresses shown 'here' with no name", () => expect(promisesProducts("הנה עוד שמלות עם תחרה ומחוך, כולל דגם עם צווארון גבוה ודגם סטרפלס.", titles)).toBeTruthy());
  it.each(["הנה הפרטים לתיאום:", "הנה שעות הפעילות של הסטודיו.", "הנה כמה סניפים קרובים."])("not information: %s", (r) => expect(promisesProducts(r, titles)).toBeNull());
});

describe("asksToSee (2026-12-05, dev 3x replay of 99914b2db)", () => {
  it("a request to be shown products", () => {
    for (const t of ["אפשר לראות שמלות?", "תראי לי טייצים שחורים", "אפשר גם לראות עוד?", "רוצה לראות דגמים", "show me some dresses", "can I see the black ones?"]) expect(asksToSee(t), t).toBe(true);
  });
  it("not a question about one, an order or the hours", () => {
    for (const t of ["כמה זה עולה?", "מתי אתם פתוחים?", "איפה ההזמנה שלי?", "יש במידה M?", "ראיתי את זה באתר", "יש תמונה לכל גוון?", "יש לכם תמונות?", "any photos of the back?", "what time do you open?"]) expect(asksToSee(t), t).toBe(false);
  });
});

describe("productsFromRecords", () => {
  it("the products a product read returned, by id and name; other tools and failed reads give none", () => {
    const recs = [
      { tool: "woocommerce.list_products", outcome: "ok", content: JSON.stringify({ ok: true, result: [{ id: 1137, name: "COCO", permalink: "https://x/coco" }, { id: 2, title: "AVY" }] }) },
      { tool: "woocommerce.get_order", outcome: "ok", content: JSON.stringify({ ok: true, result: [{ id: 9, name: "order" }] }) },
      { tool: "shopify.search_products", outcome: "error", content: "{}" },
      { tool: "woocommerce.list_products", outcome: "ok", content: "not json" },
    ];
    expect(productsFromRecords(recs)).toEqual([{ ref: "1137", title: "COCO", url: "https://x/coco", handle: null }, { ref: "2", title: "AVY", url: null, handle: null }]);
  });
});


describe("a colour or size answered by a variation value (2026-12-05)", async () => {
  const { variationValues, namesValue, variantAskKinds } = await import("../services/reply-engine/v3/engine");
  it("reads the option values of a variations read, in each store's shape; nothing from other tools or failures", () => {
    const recs = [
      { tool: "woocommerce.list_product_variations", outcome: "ok", content: JSON.stringify({ ok: true, result: [{ id: 1, attributes: [{ name: "צבע", option: "מוקה" }] }, { id: 2, attributes: { Color: "Black", Size: "L" } }] }) },
      { tool: "shopify.get_variants", outcome: "ok", content: JSON.stringify({ ok: true, result: [{ option1: "Sand", selectedOptions: [{ name: "Size", value: "XL" }] }] }) },
      { tool: "woocommerce.list_products", outcome: "ok", content: JSON.stringify({ ok: true, result: [{ id: 3, attributes: [{ option: "Red" }] }] }) },
      { tool: "woocommerce.list_product_variations", outcome: "error", content: "{}" },
    ];
    expect(variationValues(recs).sort()).toEqual(["Black", "L", "Sand", "XL", "מוקה"].sort());
  });
  it("by the kind she asked: a colour ask takes colour values (and unnamed ones), a size ask size values", () => {
    const recs = [{ tool: "woocommerce.list_product_variations", outcome: "ok", content: JSON.stringify([{ attributes: [{ name: "צבע", option: "מוקה" }, { name: "מידה", option: "XXS" }] }, { attributes: { Size: "L", Material: "Cotton" } }]) }];
    expect(variantAskKinds("יש בחום?")).toEqual(["colour"]);
    expect(variantAskKinds("יש במידה M?")).toEqual(["size"]);
    expect(variantAskKinds("יש בשחור במידה L?").sort()).toEqual(["colour", "size"]);
    expect(variantAskKinds("מתי זה מגיע?")).toEqual([]);
    expect(variationValues(recs, ["colour"]).sort()).toEqual(["Cotton", "מוקה"].sort());
    expect(variationValues(recs, ["size"]).sort()).toEqual(["Cotton", "L", "XXS"].sort());
  });
  it("names a value as a whole word, a Hebrew prefix letter allowed", () => {
    expect(namesValue("יש במוקה", ["מוקה"])).toBe(true);
    expect(namesValue("Yes, in black.", ["Black"])).toBe(true);
    expect(namesValue("יש בשחורה", ["שחור"])).toBe(false);
    expect(namesValue("Blackberry", ["Black"])).toBe(false);
  });
  it("cutLosesNewest: a sentence left that answers in the data's words keeps the reply", () => {
    const before = ["כן, יש במוקה.", "לא מצוין אם מוקה נחשב לגוון חום."];
    const after = ["כן, יש במוקה."];
    expect(cutLosesNewest(before, after, "יש בחום?")).toBe(true);
    expect(cutLosesNewest(before, after, "יש בחום?", (x) => namesValue(x, ["מוקה"]))).toBe(false);
  });
});
