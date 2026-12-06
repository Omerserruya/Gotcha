/**
 * 2026-12-06: (1) an undeclared size, stock, material or status this turn's sources back is supported, not a re-ask or
 * a hand-over (Omer: better a mistake from too little control than control that blocks correct answers); (2) order
 * reads with Hebrew prefixes, the courier, a contact given in reply to our ask, and order talk already on.
 */
import { describe, it, expect } from "vitest";
import { verifyTurn, undeclaredSupported, type V3Source } from "../services/reply-engine/v3/verify";
import { orderTurn } from "../services/reply-engine/gates";
import { refuseOrderRead } from "../services/reply-engine/engine";

const src = (m: Record<string, string | [V3Source["kind"], string, Partial<V3Source>?]>) =>
  new Map<string, V3Source>(Object.entries(m).map(([id, v]) => [id, Array.isArray(v) ? { id, kind: v[0], text: v[1], ...(v[2] ?? {}) } : { id, kind: "knowledge", text: v }]));

describe("claims: an undeclared fact the sources hold is supported", () => {
  const K1 = "משלוח עד הבית 49₪. פריטים גדולים: תוספת 150₪ עד 80 ס\"מ, 250₪ מעל 80 ס\"מ.";
  it("the Amazonas delivery cost: sizes and prices straight from the knowledge pass with no claim declared", () => {
    const v = verifyTurn({ reply: "המשלוח עד הבית עולה 49₪, ולפריט גדול יש תוספת של 150₪ עד 80 ס\"מ או 250₪ מעל 80 ס\"מ.", claims: [], sources: src({ K1 }), handoff: false });
    expect(v.failed.map((f) => f.reason)).toEqual([]);
    expect(v.ok).toBe(true);
  });
  it("a size no source holds still fails", () => {
    const v = verifyTurn({ reply: "המשלוח לפריטים עד 120 ס\"מ עולה 150₪.", claims: [], sources: src({ K1 }), handoff: false });
    expect(v.failed.map((f) => f.reason)).toContain("the reply states a size it did not declare as a claim with its source");
  });
  it("stock, material and status: backed by a read of the right kind, never by nothing or an action's echo", () => {
    const reply = "הכיסא במלאי.";
    expect(undeclaredSupported("stock", reply, src({ P1: ["product", "{\"name\":\"כיסא\",\"stock_status\":\"instock\"}"] }))).toBe(true);
    expect(undeclaredSupported("stock", reply, src({ K1: "שעות פתיחה 9-17" }))).toBe(false);
    expect(undeclaredSupported("stock", reply, src({ A1: ["tool", "woocommerce.update_order ok {}", { action: true, ok: true }] }))).toBe(false);
    expect(undeclaredSupported("material", "עשוי מעץ אלון.", src({ P1: ["product", "{\"name\":\"שולחן\",\"material\":\"עץ אלון\"}"] }))).toBe(true);
    expect(undeclaredSupported("status", "ההזמנה נשלחה.", src({ O1: ["tool", "woocommerce.get_order ok {\"status\":\"shipped\"}", { ok: true }] }))).toBe(true);
    expect(undeclaredSupported("status", "ההזמנה נשלחה.", src({ P1: ["product", "{\"name\":\"כיסא\"}"] }))).toBe(false);
  });
});

describe("order reads", () => {
  it("prefixed order words and the courier", () => {
    for (const t of ["בקשר להזמנה", "להזמנה שלי", "רציתי לשאול לגבי ההזמנה", "שההזמנה תגיע מחר?", "אז היא נמצאת אצל חברת השליחויות?", "השליח לא הגיע"]) {
      expect(orderTurn(t, null), t).toBe(true);
    }
  });
  it("a phone or email given in reply to our ask", () => {
    expect(orderTurn("0521234567", "מה מספר הטלפון שאיתו הוזמן?")).toBe(true);
    expect(orderTurn("dana@example.com", "אפשר את כתובת המייל של ההזמנה?")).toBe(true);
    expect(orderTurn("0521234567", "איזה צבע את מחפשת?")).toBe(false);
  });
  it("order talk already on: a follow-up need not say 'order'; a bare thanks never turns it on", () => {
    const history = [
      { direction: "INBOUND", body: "מה קורה עם ההזמנה שלי?" },
      { direction: "OUTBOUND", body: "ההזמנה שלך מספר 4512 נשלחה אתמול." },
    ];
    expect(orderTurn("והיא תגיע עד שישי?", history[1].body, history)).toBe(true);
    expect(orderTurn("תודה", history[1].body, history)).toBe(false);
    expect(orderTurn("יש לכם כיסאות בר?", null, [{ direction: "INBOUND", body: "שלום" }])).toBe(false);
    expect(refuseOrderRead("woocommerce.list_customer_orders", "והיא תגיע עד שישי?", history)).toBeNull();
    // The preload before the model stays on the message itself.
    expect(refuseOrderRead("woocommerce.list_customer_orders", "והיא תגיע עד שישי?", history, false)).toMatch(/^not_asked/);
  });
});

import { bindingFailure, sendableDespite } from "../services/reply-engine/v3/engine";
import { stockPolicyIn, computedSumBacked } from "../services/reply-engine/v3/verify";

describe("claims: a hand-over only for an invented fact that matters (Omer 2026-12-06)", () => {
  it("binding: a price, stock, status or action claim; an undeclared price/stock/status; a contradicted material; a done-action; a commitment, promotion, link or leak", () => {
    expect(bindingFailure({ claim: { kind: "stock" }, reason: "P1 does not say it is in stock" })).toBe(true);
    expect(bindingFailure({ claim: { kind: "action" }, reason: "the action \"x\" is backed by no action tool result" })).toBe(true);
    expect(bindingFailure({ reason: "the reply states a price it did not declare as a claim with its source" })).toBe(true);
    expect(bindingFailure({ reason: "the material the reply states is not the one the product's data gives" })).toBe(true);
    expect(bindingFailure({ reason: "the reply says something was done, and no tool did it" })).toBe(true);
    expect(bindingFailure({ reason: "style: source leak (\"K1\")" })).toBe(true);
  });
  it("never binding: length, the product's own name, the card's detail, a general fact, a service line, a size", () => {
    for (const reason of [
      "the reply is far longer than this business writes",
      "names a product with words its data does not have (\"x\"): call it by its own name",
      "the card already holds שם בעלת ההזמנה=x: do not ask for it again, use it",
      "the fact \"אם אין את המוצר באתר, ניתן לפנות בדוא״ל או בטלפון לשירות הלקוחות\" is not in K1",
      "the reply states a size it did not declare as a claim with its source",
    ]) expect(bindingFailure({ reason, claim: reason.startsWith("the fact") ? { kind: "fact" } : undefined }), reason).toBe(false);
    expect(sendableDespite({ ok: false, failed: [{ reason: "the reply is far longer than this business writes" }, { claim: { kind: "fact" }, reason: "the fact \"x\" is not in K1" }] })).toBe(true);
    expect(sendableDespite({ ok: false, failed: [{ reason: "the reply is far longer than this business writes" }, { claim: { kind: "price" }, reason: "the price 90 is not in P1" }] })).toBe(false);
  });
  it("stock from the knowledge: only the business's policy for everything, never one product", () => {
    expect(stockPolicyIn("כל המוצרים באתר נמצאים במלאי ונשלחים תוך 3 ימים.")).toBe(true);
    expect(stockPolicyIn("כיסא אורן במלאי.")).toBe(false);
    const v = verifyTurn({ reply: "כל מה שבאתר במלאי.", claims: [{ kind: "stock", value: "במלאי", sourceId: "K1" }], sources: src({ K1: "כל המוצרים באתר נמצאים במלאי." }), handoff: false });
    expect(v.ok).toBe(true);
  });
  it("a sum the reply worked out from figures in context; a fact read off her photo", () => {
    const sources = src({ O1: ["tool", "woocommerce.get_order ok {\"items\":[{\"qty\":2},{\"qty\":3},{\"qty\":1}]}", { ok: true }] });
    expect(computedSumBacked("quantity: 2 + 3 + 1 = 6", sources)).toBe(true);
    expect(computedSumBacked("quantity: 2 + 3 + 1 = 7", sources)).toBe(false);
    expect(computedSumBacked("quantity: 2 + 9 = 11", sources)).toBe(false);
    const photo = verifyTurn({ reply: "בצילום רואים שהקופה של Valuecard.", claims: [{ kind: "fact", value: "Powered by Valuecard", sourceId: "customer_photo" }], sources: src({ K1: "x" }), handoff: false, customerImage: true });
    expect(photo.failed.filter((f) => f.claim)).toEqual([]);
    const photoPrice = verifyTurn({ reply: "המחיר 90 ש״ח.", claims: [{ kind: "price", value: "90", sourceId: "customer_photo" }], sources: src({ K1: "x" }), handoff: false, customerImage: true });
    expect(photoPrice.failed.some((f) => f.claim?.kind === "price")).toBe(true);
  });
});
