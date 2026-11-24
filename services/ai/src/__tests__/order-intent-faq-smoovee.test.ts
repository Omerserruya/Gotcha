/**
 * Smoovee prod 2026-11-24, conversation cmwniro8g005: "בוקר אור תוך כמה ימים מגיעים ההזמנות ? יש לי 2 בדרך", then
 * "אין מעקב באתר שלכפ". The order lookup was refused ("not_asked") and the bot asked for order numbers the phone
 * already finds; and it said there is "no fixed range" while the FAQ says 3-7 business days.
 */
import { describe, it, expect } from "vitest";
import { orderTurn, ORDER_ASK, rangeDeniedButKnown, gate3, correctionNote } from "../services/reply-engine/gates";
import { preloadOrderTool } from "../services/reply-engine/engine";
import { refuseOrderRead } from "../services/reply-engine/engine";
import { chunkDocument, faqChunks } from "../services/embedding.service";

const TURN1 = "בוקר אור תוך כמה ימים מגיעים ההזמנות ? יש לי 2 בדרך";
const TURN2 = "אין מעקב באתר שלכפ";

describe("★ her orders may be looked up", () => {
  it("both of her messages are about her orders", () => {
    expect(orderTurn(TURN1)).toBe(true);
    expect(orderTurn(TURN2)).toBe(true);
    expect(refuseOrderRead("woocommerce.list_customer_orders", TURN1, [])).toBeNull();
    expect(refuseOrderRead("woocommerce.list_customer_orders", TURN2, [])).toBeNull();
  });
  it.each([
    "ההזמנות שלי עוד לא הגיעו", "מתי מגיעים?", "יש לי 2 בדרך", "תוך כמה ימים זה מגיע?", "איפה המשלוח?", "לא הגיעה לי החבילה",
    "מה הסטטוס?", "עדיין לא קיבלתי", "הזמנתי לפני שבוע", "כמה זמן לוקח המשלוח?", "מה עם ההזמנות?", "יש לי שתי הזמנות פתוחות",
  ])("%s", (t) => {
    expect(ORDER_ASK.test(t)).toBe(true);
  });
  it("a thanks or a product question is still not an order turn", () => {
    expect(refuseOrderRead("woocommerce.list_customer_orders", "תודה רבה!", [])).toMatch(/^not_asked/);
    expect(orderTurn("יש לכם את הסמובי בשחור?")).toBe(false);
  });
});

const FAQ = `שאלות נפוצות
Q: תוך כמה זמן הסמובי מגיע אלי הביתה? A: המשלוחים יוצאים תוך יום עסקים, ומגיעים בין 3-7 ימי עסקים.
Q: מה עובי החומר? A: עובי החומר 2.2 - 2.5 מ"מ.
Q: אפשר להחזיר? A: כן, תוך 14 יום מהקבלה.
Q: יש איסוף עצמי? A: לא, רק משלוחים.`;

describe("★ an FAQ is one chunk per question with its answer", () => {
  it("the delivery question and its answer are one chunk, apart from the others", () => {
    const chunks = chunkDocument(FAQ);
    const delivery = chunks.find((c) => c.includes("תוך כמה זמן הסמובי מגיע"))!;
    expect(delivery).toContain("בין 3-7 ימי עסקים");
    expect(delivery).not.toContain("עובי החומר");
    expect(chunks.filter((c) => c.startsWith("Q:"))).toHaveLength(4);
  });
  it("Hebrew markers and question lines too; fewer than three questions is not an FAQ", () => {
    expect(faqChunks("שאלה: א? תשובה: 1\nשאלה: ב? תשובה: 2\nשאלה: ג? תשובה: 3")).toHaveLength(3);
    expect(faqChunks("תוך כמה זמן זה מגיע?\nבין 3-7 ימי עסקים.\nאפשר להחזיר?\nכן, תוך 14 יום.\nיש איסוף?\nלא.")).toEqual([
      "תוך כמה זמן זה מגיע? בין 3-7 ימי עסקים.", "אפשר להחזיר? כן, תוך 14 יום.", "יש איסוף? לא.",
    ]);
    expect(faqChunks("Q: אחת? A: כן.\nQ: שתיים? A: לא.")).toBeNull();
    expect(faqChunks("מדיניות המשלוחים שלנו: יוצא תוך יום, מגיע תוך שבוע.")).toBeNull();
  });
  it("a document with section breaks is still split by them first", () => {
    const chunks = chunkDocument(`תמי 4\nכיסא לתינוק\n\f\nתמי 5\nשולחן`);
    expect(chunks).toEqual(["תמי 4\nכיסא לתינוק", "תמי 5\nשולחן"]);
  });
});

describe("★ her orders are read before the model, when the store can find her", () => {
  const SURFACE = ["search_knowledge", "woocommerce.list_products", "woocommerce.list_customer_orders"];
  it("an order turn on WhatsApp, or with a known email", () => {
    expect(preloadOrderTool(SURFACE, TURN1, [], { channel: "WHATSAPP" })).toBe("woocommerce.list_customer_orders");
    expect(preloadOrderTool(SURFACE, TURN1, [], { channel: "WEBCHAT", email: "dana@x.com" })).toBe("woocommerce.list_customer_orders");
    expect(preloadOrderTool(["shopify.find_latest_order"], TURN1, [], { channel: "WHATSAPP" })).toBe("shopify.find_latest_order");
  });
  it("not on a thanks, not when nothing identifies her, not without the tool", () => {
    expect(preloadOrderTool(SURFACE, "תודה רבה!", [], { channel: "WHATSAPP" })).toBeNull();
    expect(preloadOrderTool(SURFACE, TURN1, [], { channel: "WEBCHAT", email: null })).toBeNull();
    expect(preloadOrderTool(["search_knowledge"], TURN1, [], { channel: "WHATSAPP" })).toBeNull();
  });
});

describe("★ \"no exact range\" never wins over a range the knowledge states", () => {
  const K = "Q: תוך כמה זמן הסמובי מגיע אלי הביתה? A: המשלוחים יוצאים תוך יום עסקים, ומגיעים בין 3-7 ימי עסקים.";
  it("her turn-1 reply, against the FAQ it had searched", () => {
    expect(rangeDeniedButKnown("זמני האספקה תלויים בחברת השילוח, ואין כאן טווח מדויק.", K)).toBe("בין 3-7 ימי עסקים");
    // The replay of a8776016, turn 1 and turn 2: a word between, and "צפי".
    expect(rangeDeniedButKnown("שתי ההזמנות הפעילות נשלחו עם יהב לוגיסטיקה. אין לי טווח ימים מדויק לגבי ההגעה.", K)).toBe("בין 3-7 ימי עסקים");
    expect(rangeDeniedButKnown("אין צפי הגעה מדויק, אפשר לעקוב לפי מספר המשלוח.", K)).toBe("בין 3-7 ימי עסקים");
    // A sentence about something else with "מדויק" is not it.
    expect(rangeDeniedButKnown("אין לי מספר מדויק של יחידות במלאי.", K)).toBeNull();
    // The live v2 reply's own words.
    expect(rangeDeniedButKnown("מועד האספקה לא מופיע אצלנו טווח קבוע", K)).toBe("בין 3-7 ימי עסקים");
    expect(rangeDeniedButKnown("לא מופיע אצלנו טווח קבוע לאספקה", K)).toBe("בין 3-7 ימי עסקים");
  });
  it("no range in the knowledge, or the reply gives the range: nothing", () => {
    expect(rangeDeniedButKnown("אין כאן טווח מדויק", "המשלוח בהתאם לחברת השילוח")).toBeNull();
    expect(rangeDeniedButKnown("בדרך כלל 3-7 ימי עסקים", K)).toBeNull();
  });
  it("gate3 sends it back with the range in the note", () => {
    const v = gate3({ reply: "זמני האספקה תלויים בחברת השילוח, ואין כאן טווח מדויק.", claims: [], cards: [], candidateCount: 0, tools: [], grounding: K, knowledge: K, locale: "he", incomingMessage: TURN1, isFirstReply: false, employeeGender: null, employeeName: "נועה", toolsOffered: ["respond"], shopFloor: true, handedOff: false, approvalPending: false } as any);
    expect(v.problems).toContainEqual({ kind: "range_in_knowledge", claims: ["בין 3-7 ימי עסקים"] });
    expect(correctionNote([{ kind: "range_in_knowledge", claims: ["בין 3-7 ימי עסקים"] }], "he")).toMatch(/בין 3-7 ימי עסקים/);
  });
});
