/**
 * "My order has not arrived" (2026-11-30, prod, Teva): flagged "a damaged or broken item" (the stop-use line, a forced
 * hand-over) before the order or the courier was looked up. Damage is damage only; a delivery question with a courier
 * connected is told to look up the order, then the courier, and to hand over only when neither finds it.
 */
import { describe, it, expect } from "vitest";
import { damagedItem } from "../services/reply-engine/gates";
import { DELIVERY_ASK, COURIER_SLUGS, courierNote } from "../services/reply-engine/v3/engine";

const TEVA = "יש לי הזמנה, עדיין לא קיבלתי אותה, ההזמנה מתאריך 18/11/26, מס הזמנה 2611180";

describe("★ damage is damage only", () => {
  it("non-arrival and lateness are not damage", () => {
    for (const t of [TEVA, "ההזמנה לא הגיעה", "זה באיחור של שבוע", "the order never arrived"]) expect(damagedItem(t), t).toBe(false);
  });
  it("a broken, torn or missing-part item still is", () => {
    for (const t of ["המוצר הגיע שבור", "חסר חלק בקופסה", "הגיע פגום", "it arrived damaged", "it doesn't work"]) expect(damagedItem(t), t).toBe(true);
  });
});

describe("★ a delivery question with a courier connected", () => {
  it("Baldar is a courier (business-roles: shipping)", () => {
    expect(COURIER_SLUGS).toContain("baldar");
  });
  it("the cue: not arrived, where is it, when will it come; not a product question", () => {
    for (const t of [TEVA, "איפה החבילה שלי?", "מתי יגיע המשלוח?", "where is my order?"]) expect(DELIVERY_ASK.test(t), t).toBe(true);
    for (const t of ["יש לכם קמח תורמוס?", "כמה עולה משלוח?"]) expect(DELIVERY_ASK.test(t), t).toBe(false);
  });
  it("the note: the order first, then the courier with her phone; a person only when neither finds it", () => {
    const n = courierNote("baldar", "972501234567");
    expect(n).toMatch(/find the order/);
    expect(n).toMatch(/baldar\.\* tools with the order number as the reference, the customer's phone 972501234567 and their name/);
    expect(n).toMatch(/some couriers' records carry no phone/);
    expect(n).toMatch(/With a status or a date from the courier: answer with it, no hand-over/);
    expect(n).toMatch(/Hand over too when neither finds it/);
    expect(courierNote("baldar", "")).not.toMatch(/the customer's phone/);
  });
});

describe("★ the hand-over declared as an action is no failed claim on a turn that hands over (replay of Teva's turn)", () => {
  it("skipped only when the turn hands over, and only for the hand-over itself", async () => {
    const { verifyTurn, HANDOFF_ACTION } = await import("../services/reply-engine/v3/verify");
    const sources = new Map<string, any>([["T1", { id: "T1", kind: "tool", text: "baldar.list_recent_deliveries ok {...}", action: false, ok: true }]]);
    const claims: any[] = [{ kind: "action", value: "handoff", sourceId: "T1" }];
    expect(verifyTurn({ reply: "אני מעבירה לנציג.", claims, sources, handoff: true }).ok).toBe(true);
    expect(verifyTurn({ reply: "אני מעבירה לנציג.", claims, sources, handoff: false }).ok).toBe(false);
    // A real action claimed with no action tool still fails on a hand-over turn.
    expect(verifyTurn({ reply: "ביטלתי את ההזמנה.", claims: [{ kind: "action", value: "cancelled the order", sourceId: "T1" }], sources, handoff: true }).ok).toBe(false);
    for (const v of ["handoff", "hand over", "escalated", "העברה לנציג", "transferred to a person"]) expect(HANDOFF_ACTION.test(v), v).toBe(true);
    for (const v of ["cancelled", "sent the link", "שלחתי קישור"]) expect(HANDOFF_ACTION.test(v), v).toBe(false);
  });
});

describe("★ a delivery the courier cannot close hands over beside what was found (replay of Teva's turn on 04605781)", () => {
  it("no record, or a status that went wrong: a person acts; a status or a date: no hand-over", async () => {
    const { courierLeavesHerStuck } = await import("../services/reply-engine/v3/engine");
    expect(courierLeavesHerStuck(['{"from":"2026-11-16","to":"2026-11-30","count":40,"deliveries":[]}'])).toBe("no_record");
    expect(courierLeavesHerStuck(['{"found":false,"delivery_number":"544778"}'])).toBe("no_record");
    expect(courierLeavesHerStuck(['{"deliveries":[{"num":"2","status":"הוחזר לשולח"}]}'])).toBe("went_wrong");
    expect(courierLeavesHerStuck(['{"deliveries":[{"num":"2","status":"נמסר","date":"2026-11-26"}]}'])).toBeNull();
    expect(courierLeavesHerStuck(['{"deliveries":[{"num":"2","status":"בדרך ללקוח"}]}'])).toBeNull();
    // The tool asked for her phone: no evidence either way.
    expect(courierLeavesHerStuck(['{"count":40,"deliveries":[],"note":"pass the customer\'s phone or name to see their deliveries"}'])).toBeNull();
    expect(courierLeavesHerStuck([])).toBeNull();
    // A phone-only search on records that carry no phone: no verdict.
    expect(courierLeavesHerStuck(['{"count":40,"deliveries":[],"note":"these delivery records carry no phone, so a phone cannot find them: pass the customer\'s order number as the reference, or their name"}'])).toBeNull();
  });
  it("the note says so", () => {
    expect(courierNote("baldar", "972501234567")).toMatch(/no record of the order, or its status is returned, failed or stuck: say what you found AND set handoff to "needs_human_action/);
    expect(courierNote("baldar", "")).toMatch(/order number as the reference/);
  });
});

describe("★ still in the warehouse days after the order is stuck; a reply that says handling is needed hands over (replay of Teva's turn on 7194c41d)", () => {
  const WAREHOUSE = '{"deliveries":[{"status":"במחסן","date":"2026-11-19 09:00","StatusName":"במחסן"}]}';
  it("more than 3 working days after the order: went wrong; a fresh order: a normal answer", async () => {
    const { courierLeavesHerStuck, workdaysBetween } = await import("../services/reply-engine/v3/engine");
    const now = Date.parse("2026-11-30T12:00:00Z");
    expect(courierLeavesHerStuck([WAREHOUSE], { orderDate: new Date("2026-11-18T10:00:00Z"), now })).toBe("went_wrong");
    expect(courierLeavesHerStuck([WAREHOUSE], { orderDate: new Date("2026-11-29T10:00:00Z"), now })).toBeNull();
    expect(courierLeavesHerStuck([WAREHOUSE], {})).toBeNull();
    // Friday and Saturday are not working days.
    expect(workdaysBetween(new Date("2026-11-26T10:00:00Z"), new Date("2026-11-30T10:00:00Z"))).toBe(2);
  });
  it("the order's date from the store read, else the courier row", async () => {
    const { orderDateOf } = await import("../services/reply-engine/v3/engine");
    expect(orderDateOf(['{"id":9002,"number":"2611180","date_created":"2026-11-18T10:21:00"}'], [WAREHOUSE])?.toISOString().slice(0, 10)).toBe("2026-11-18");
    expect(orderDateOf([], [WAREHOUSE])?.toISOString().slice(0, 10)).toBe("2026-11-19");
    expect(orderDateOf([], [])).toBeNull();
  });
  it("a reply that says handling or a check is needed", async () => {
    const { SAYS_HANDLING_NEEDED } = await import("../services/reply-engine/v3/engine");
    for (const t of ["ההזמנה עדיין במחסן, ולכן נדרש טיפול.", "צריך לטפל בזה.", "זה דורש בדיקה.", "This needs attention."]) expect(SAYS_HANDLING_NEEDED.test(t), t).toBe(true);
    for (const t of ["ההזמנה נמסרה ב-26.11.", "אפשר לבדוק את המידות בטבלה.", "הטיפול במוצר: לנגב במטלית.", "צריך בדיקה לפי המידות של בסיס המכשיר, רוחב ועומק בסנטימטרים."]) expect(SAYS_HANDLING_NEEDED.test(t), t).toBe(false);
    expect(SAYS_HANDLING_NEEDED.test("המשלוח עדיין במחסן, נדרשת בדיקה להמשך הטיפול.")).toBe(true);
  });
});

describe("★ the order's date is the earliest known; a failed lookup is never the customer's news (run 2 on f87c93c1)", () => {
  it("the date she wrote, the store's, the courier's: the earliest", async () => {
    const { orderDateOf, customerOrderDate } = await import("../services/reply-engine/v3/engine");
    const now = new Date("2026-11-30T12:00:00Z");
    expect(customerOrderDate("ההזמנה מתאריך 18/11/26, מס הזמנה 2611180", now)?.toISOString().slice(0, 10)).toBe("2026-11-18");
    expect(customerOrderDate("הזמנתי ב-18.11", now)?.toISOString().slice(0, 10)).toBe("2026-11-18");
    expect(customerOrderDate("מתי יגיע?", now)).toBeNull();
    const courier = ['{"deliveries":[{"date":"2026-11-29 09:00","ExeTime":"2026-11-29 09:00"}]}'];
    expect(orderDateOf([], courier, "ההזמנה מתאריך 18/11/26")?.toISOString().slice(0, 10)).toBe("2026-11-18");
    expect(orderDateOf([], courier, "")?.toISOString().slice(0, 10)).toBe("2026-11-29");
  });
  it("failure talk about our own lookups", async () => {
    const { TOOL_FAILURE_TALK } = await import("../services/reply-engine/v3/engine");
    for (const t of ["המשלוח מופיע במחסן, ובדיקת הפרטים נכשלה.", "בבדיקת המעקב התקבלה שגיאה", "לא הצלחתי לבדוק את זה", "The check failed."]) expect(TOOL_FAILURE_TALK.test(t), t).toBe(true);
    for (const t of ["המשלוח מופיע במחסן.", "ההזמנה נמסרה ב-26.11.", "אם התשלום נכשל, אפשר לנסות שוב בקופה."]) expect(TOOL_FAILURE_TALK.test(t), t).toBe(false);
  });
});

describe("★ on a delivery question only a moving delivery is an answer (81b6d6b8 x3: the status words did not match)", () => {
  it("received, handled, warehouse, delivered-but-not-received: a person; out for delivery or on its way: an answer", async () => {
    const { courierLeavesHerStuck } = await import("../services/reply-engine/v3/engine");
    const row = (status: string) => [`{"count":1,"deliveries":[{"status":"${status}","StatusName":"${status}","DeliveryNumber":"541"}]}`];
    for (const s of ["נקלט", "בטיפול", "ממתין לשיבוץ", "במחסן", "נמסר", ""]) expect(courierLeavesHerStuck(row(s), { deliveryAsk: true }), s).toBe("went_wrong");
    for (const s of ["יצא לחלוקה", "בדרך אליך", "בחלוקה", "Out for delivery"]) expect(courierLeavesHerStuck(row(s), { deliveryAsk: true }), s).toBeNull();
    // Without a delivery question nothing changes: received is no verdict.
    expect(courierLeavesHerStuck(row("נקלט"), {})).toBeNull();
  });
});

describe("★ Teva's real stages: collected is moving unless old; received and warehouse hand over", () => {
  it("by the stage the adapter names", async () => {
    const { courierLeavesHerStuck } = await import("../services/reply-engine/v3/engine");
    const row = (stage: string, status: string) => [`{"count":1,"deliveries":[{"status":"${status}","stage":"${stage}","StatusName":"${status}"}]}`];
    const now = Date.parse("2026-11-30T12:00:00Z");
    expect(courierLeavesHerStuck(row("collected", "נאסף"), { deliveryAsk: true, orderDate: new Date("2026-11-27T10:00:00Z"), now })).toBeNull();
    expect(courierLeavesHerStuck(row("collected", "נאסף"), { deliveryAsk: true, orderDate: new Date("2026-11-18T10:00:00Z"), now })).toBe("went_wrong");
    expect(courierLeavesHerStuck(row("received", "נקלט במערכת"), { deliveryAsk: true })).toBe("went_wrong");
    expect(courierLeavesHerStuck(row("warehouse", "במחסן"), { deliveryAsk: true })).toBe("went_wrong");
  });
});
