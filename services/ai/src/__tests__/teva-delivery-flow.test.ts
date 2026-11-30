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
    expect(n).toMatch(/baldar\.\* tools, with the customer's phone 972501234567/);
    expect(n).toMatch(/Hand over only when neither finds it/);
    expect(courierNote("baldar", "")).not.toMatch(/phone/);
  });
});
