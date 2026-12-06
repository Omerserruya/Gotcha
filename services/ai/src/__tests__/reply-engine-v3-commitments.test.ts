/**
 * A commitment no tool or knowledge backs (2026-12-02, Omer, from a real turn: "tomorrow at 15:00 works" and "see you
 * tomorrow at 15:00" for a drop-off, with no calendar tool and nothing in the knowledge). Generic: no business's words.
 */
import { describe, it, expect } from "vitest";
import { commitmentIn, commitmentsIn, commitmentBacked } from "../services/reply-engine/v3/commitments";
import { verifyTurn, statesUndeclared } from "../services/reply-engine/v3/verify";
import { styleOnlyFailure } from "../services/reply-engine/v3/engine";

const ASK = "אפשר להביא אליכם את זה מחר בסביבות 15:00?";
const src = (entries: Record<string, { kind?: string; text: string; ok?: boolean; action?: boolean }>) =>
  new Map(Object.entries(entries).map(([id, v]) => [id, { id, kind: (v.kind ?? "knowledge") as any, text: v.text, ok: v.ok, action: v.action }]));

describe("what is a commitment", () => {
  it.each([
    ["כן, מחר ב-15:00 מסתדר", ASK],
    ["נתראה מחר ב-15:00", ASK],
    ["מעולה, מחר בשעה 15:00 סגור.", ASK],
    ["כן, אפשר מחר בסביבות 15:00.", ASK],
    ["נחכה לך ביום חמישי בבוקר.", ""],
    ["שמרתי לך את הכיסא האחרון.", ""],
    ["נשמור לך אותו עד סוף השבוע.", ""],
    ["נחזור אלייך מחר עד 12:00.", ""],
    ["ההזמנה תהיה מוכנה מחר בצהריים.", ""],
    ["Yes, tomorrow at 3pm works for us.", "can I drop it off tomorrow at 3pm?"],
    ["See you tomorrow at 15:00!", ""],
    ["I've reserved the last one for you.", ""],
    ["We'll call you back tomorrow.", ""],
  ])("commits: %s", (reply, said) => expect(commitmentsIn(reply, said).length).toBeGreaterThan(0));

  it.each([
    ["בסדר, אשמח לעזור.", ASK],
    ["מעולה, תודה!", ""],
    ["אפשר להזמין באתר.", ""],
    ["לפי מה שכתוב אצלנו, החנות פתוחה א-ה 9:00-18:00.", ASK],
    ["המבצע בתוקף עד מחר, אפשר להזמין באתר.", ""],
    ["המשלוח מגיע תוך 3 ימי עסקים.", ""],
    ["תקבלי את זה ב-50 ש״ח.", ""],
    ["נשמור על הפרטיות שלך.", ""],
    ["מתי נוח לך להגיע מחר?", ASK],
    ["כן, מחר ב-15:00 אפשר?", ASK],
    ["Sure, happy to help.", "can I come by?"],
    ["אפשר להחזיר אם משהו לא מתאים, ואנחנו כאן מהבוקר ועד הערב.", ""],
    ["מחר ב-15:00 לא מסתדר לנו.", ASK],
  ])("no commitment: %s", (reply, said) => expect(commitmentsIn(reply, said)).toEqual([]));

  it("a plain yes with a time counts only when she asked to come or set a time", () => {
    expect(commitmentIn("כן, מחר ב-15:00.", ASK)).toBeTruthy();
    expect(commitmentIn("כן, מחר ב-15:00.", "יש לכם את זה במלאי?")).toBeNull();
  });
});

describe("what backs it", () => {
  const S = "כן, מחר ב-15:00 מסתדר";
  it("nothing of this turn, or only her words: not backed", () => {
    expect(commitmentBacked(S, src({ K1: { text: "התקנה 400 ש״ח." } }), [])).toBe(false);
  });
  it("an action tool that succeeded, or a scheduling read that answered: backed", () => {
    expect(commitmentBacked(S, src({ T1: { kind: "tool", text: "schedule_meeting ok {\"start\":\"15:00\"}", ok: true, action: true } }), [])).toBe(true);
    expect(commitmentBacked(S, src({ T1: { kind: "tool", text: "check_availability ok {\"slots\":[\"15:00\"]}", ok: true, action: false } }), [])).toBe(true);
    expect(commitmentBacked(S, src({ T1: { kind: "tool", text: "schedule_meeting error x", ok: false, action: true } }), [])).toBe(false);
    expect(commitmentBacked(S, src({ T1: { kind: "tool", text: "search_products ok []", ok: true, action: false } }), [])).toBe(false);
  });
  it("a checked claim about that sentence: backed", () => {
    expect(commitmentBacked("נחכה לך מחר עד 18:00", src({}), [{ kind: "fact", value: "קבלת קהל א-ה עד 18:00" }])).toBe(true);
    expect(commitmentBacked("נחכה לך מחר עד 18:00", src({}), [{ kind: "price", value: "18" }])).toBe(false);
  });
});

describe("in verifyTurn", () => {
  it("today's turn: a claim-type reason (not style), and salvage finds the sentence", () => {
    const v = verifyTurn({ reply: "כן, מחר ב-15:00 מסתדר. נתראה!", claims: [], sources: src({ K1: { text: "התקנה 400 ש״ח." } }), handoff: false, customerSaid: ASK });
    expect(v.ok).toBe(false);
    const r = v.failed.map((f) => f.reason).find((x) => /commitment/.test(x))!;
    expect(r).toMatch(/^the reply states a commitment no tool or knowledge of this turn backs/);
    expect(styleOnlyFailure(v)).toBe(false);
    expect(statesUndeclared(r, "כן, מחר ב-15:00 מסתדר.")).toBe(true);
    expect(statesUndeclared(r, "נשמח לעזור.")).toBe(false);
  });
  it("a hand-over does not excuse a line that still promises", () => {
    const v = verifyTurn({ reply: "נתראה מחר ב-15:00.", claims: [], sources: src({}), handoff: true, customerSaid: ASK });
    expect(v.failed.some((f) => /commitment/.test(f.reason))).toBe(true);
  });
  it("the right answers pass: the hours as written, a person coordinates, or a booking tool did it", () => {
    const K = src({ K1: { text: "שעות פתיחה: א-ה 9:00-18:00." } });
    expect(verifyTurn({ reply: "לפי מה שכתוב אצלנו, החנות פתוחה א-ה 9:00-18:00.", claims: [{ kind: "fact", value: "א-ה 9:00-18:00", sourceId: "K1" }], sources: K, handoff: false, customerSaid: ASK }).failed.filter((f) => /commitment/.test(f.reason))).toEqual([]);
    expect(verifyTurn({ reply: "מישהו מהצוות יחזור אלייך לתאם את ההגעה.", claims: [], sources: K, handoff: true, customerSaid: ASK }).failed.filter((f) => /commitment/.test(f.reason))).toEqual([]);
    const T = src({ T1: { kind: "tool", text: "schedule_meeting ok {\"start\":\"2026-12-03T15:00\"}", ok: true, action: true } });
    expect(verifyTurn({ reply: "קבענו, מחר ב-15:00.", claims: [{ kind: "action", value: "schedule_meeting", sourceId: "T1" }], sources: T, handoff: false, customerSaid: ASK }).failed.filter((f) => /commitment/.test(f.reason))).toEqual([]);
  });
});

describe("the b8ad replay (2026-12-03): what the resolve round may take", async () => {
  const { resolvableHandoff, productToolCalled } = await import("../services/reply-engine/v3/engine");
  const { forbidsHandover, citedHandoverRule, readHandoverCheck, RULE_CHECK_SYSTEM, numberedRules } = await import("../services/reply-engine/v3/owner-rule-check");
  it("a price 'missing' on a store no tool searched this turn gets the round; after a product search it does not", () => {
    expect(resolvableHandoff("missing_fact: מחיר המוצר לא זמין בהקשר", { storeProducts: true, tools: [{ tool: "search_knowledge" }] })).toBe(true);
    expect(resolvableHandoff("missing_fact: מחיר המוצר לא זמין בהקשר", { storeProducts: true, tools: [{ tool: "woocommerce.list_products" }] })).toBe(false);
    expect(resolvableHandoff("missing_fact: מחיר המוצר לא זמין בהקשר", { tools: [] })).toBe(false);
    expect(resolvableHandoff("missing_fact: policy for a trade-in", { storeProducts: true, tools: [] })).toBe(false);
    expect(productToolCalled([{ tool: "shopify.search_products" }])).toBe(true);
  });
  it("a delivery 'missing' on a shipping ask gets the round", () => {
    expect(resolvableHandoff("missing_fact: whether the store delivers the item", { shippingAsk: true })).toBe(true);
    expect(resolvableHandoff("missing_fact: whether the store delivers the item", {})).toBe(false);
  });
  it("a rule that forbids a hand-over; a cited hand-over rule; the judge reads only what a rule forbids", () => {
    const rules = numberedRules({ rules: ["מחפשים בחנות. לא מנחשים, ולא מעבירים לנציג רק כי הלקוח שלח מידות.", "לא לתת הנחות"], handover: ["לקוח כועס"], never: [] });
    expect(forbidsHandover(rules[0])).toBe(true);
    expect(forbidsHandover(rules[1])).toBe(false);
    expect(forbidsHandover(rules[2])).toBe(false);
    expect(forbidsHandover({ id: "R9", source: "rule", n: 9, text: "Never hand over just because a size was given" })).toBe(true);
    expect(citedHandoverRule("owner rule 1: לקוח כועס", rules)?.id).toBe("H1");
    expect(citedHandoverRule("owner rule 4: x", rules)).toBeNull();
    expect(citedHandoverRule("owner_rule: x", rules)).toBeNull();
    expect(citedHandoverRule("owner_rule 1: tagging a story is not in the tools", rules)?.id).toBe("H1");
    expect(citedHandoverRule("owner_rule: 1 x", rules)?.id).toBe("H1");
    expect(readHandoverCheck("{\"applies\":false}")).toBe(false);
    expect(readHandoverCheck("nope")).toBeNull();
    expect(RULE_CHECK_SYSTEM).toMatch(/what TO do .* is never broken by a draft that does not do it/);
  });
});

describe("prod 2026-12-03, GOTCHA's own widget: an honesty-only rule is the claims check's, never the judge's", async () => {
  const { contentRules, honestyOnly } = await import("../services/reply-engine/v3/owner-rule-check");
  it.each([
    "תענה רק מה שאתה יודע ! לא לשקר",
    "לא לשקר",
    "תמיד לענות רק על מה שכתוב",
    "אסור להטעות את הלקוח",
    "Never lie to the customer",
    "Answer only what you know. Don't make things up.",
    "Be honest",
  ])("honesty only, not read by the judge: %s", (t) => {
    expect(honestyOnly(t)).toBe(true);
    expect(contentRules({ rules: [t], handover: [], never: [] } as any)).toEqual([]);
  });
  it.each([
    "לא לשקר לגבי זמני משלוח, לעולם לא להבטיח תאריך",
    "לא לתת הנחות",
    "Never quote a price for custom orders",
    "אל תגיד שיש משלוח חינם",
  ])("a rule with a topic is still read: %s", (t) => {
    expect(honestyOnly(t)).toBe(false);
    expect(contentRules({ rules: [t], handover: [], never: [] } as any).map((r) => r.id)).toEqual(["R1"]);
  });
});

describe("dev 2026-12-03, Demo 2: a conversation-flow rule is never 'a person decides'", async () => {
  const { CHECK_FIRST, personDecides, applyBrokenRules } = await import("../services/reply-engine/v3/owner-rule-check");
  it.each([
    "פתיחת שיחה: קודם להתרגש ולהתעניין בכלה, ולהציג שמלות רק אחרי שהיא מספרת מתי החתונה ואיזה סגנון",
    "רק לאחר שהכלה סיפרה מתי החתונה, להציע מידות",
    "Show products only after she tells you the occasion",
  ])("an order of the conversation, not the owner's check: %s", (t) => {
    expect(CHECK_FIRST.test(t)).toBe(false);
    expect(personDecides({ id: "R2", source: "rule", n: 2, text: t })).toBe(false);
  });
  it.each([
    "מחיר מיוחד רק אחרי שאבדוק",
    "הנחה רק לאחר אישור שלי",
    "התאמה אישית רק אחרי שהבעלים מאשר",
    "לא לתת הנחה בלי אישור שלי",
    "Discounts only after I check",
    "Custom orders only with approval",
  ])("the owner or a person checks first, still a person's: %s", (t) => {
    expect(personDecides({ id: "R1", source: "rule", n: 1, text: t })).toBe(true);
  });
  it("broken with nothing usable left: the re-ask, never a hand-over", () => {
    const rule = { id: "R2", source: "rule" as const, n: 2, text: "פתיחת שיחה: קודם להתרגש, ולהציג שמלות רק אחרי שהיא מספרת מתי החתונה" };
    const out = applyBrokenRules("RENA משלבת תחרה עם גזרת בת ים צמודה, ו-LIBI היא מיני צמודה.", [{ rule, sentences: ["RENA משלבת תחרה עם גזרת בת ים צמודה, ו-LIBI היא מיני צמודה."], needsPerson: personDecides(rule) }]);
    expect(out?.handoff).toBeNull();
    expect(out?.reask).toBe(true);
  });
});

describe("the e996f2445 replay (2026-12-03): a phone number is one number", async () => {
  const { checkClaim, phonesIn } = await import("../services/reply-engine/v3/verify");
  const K = src({ T1: { text: "דרכי קשר: WhatsApp - 052-123-4567 (תמיכה מהירה). טלפון - 03-555-1234 (שיחות, שעות פעילות 9:00-21:00)." } });
  it("the same phone in another form is in the source", () => {
    expect(phonesIn("+972 52-123-4567")).toEqual(["0521234567"]);
    expect(phonesIn("9721234")).toEqual([]);
    expect(checkClaim({ kind: "fact", value: "WhatsApp - 972521234567 (תמיכה מהירה); טלפון - 035551234 (שעות פעילות 9:00-21:00)", sourceId: "T1" } as any, K)).toBeNull();
    expect(checkClaim({ kind: "fact", value: "WhatsApp 052 1234567", sourceId: "T1" } as any, K)).toBeNull();
  });
  it("a phone the source does not hold still fails", () => {
    expect(checkClaim({ kind: "fact", value: "WhatsApp - 052-999-4567", sourceId: "T1" } as any, K)).toMatch(/is not in T1/);
    expect(checkClaim({ kind: "fact", value: "טלפון 03-555-1234, פתוח עד 23:00", sourceId: "T1" } as any, K)).toMatch(/is not in T1/);
  });
  it("a wa.me link in the source holds its number", () => {
    const L = src({ T1: { text: "כתבו לנו: https://wa.me/972521234567" } });
    expect(checkClaim({ kind: "fact", value: "כתבו לנו 052-123-4567", sourceId: "T1" } as any, L)).toBeNull();
  });
});

describe("dev 2026-12-03, GOTCHA Demo: a rule about how a name is written is never read by the judge", async () => {
  const { contentRules } = await import("../services/reply-engine/v3/owner-rule-check");
  it.each([
    "כשממליצים או אומרים שיש פריט: לכתוב תמיד את שם המוצר המלא בדיוק כמו בחנות, לא רק את שם הבד",
    "לא לקצר: שם המוצר המלא תמיד",
    "Always write the full product name, never just the fabric",
  ])("a name-writing rule: %s", (t) => {
    expect(contentRules({ rules: [t], handover: [], never: [] } as any)).toEqual([]);
  });
  it.each(["לא לכתוב מחירים בצ'אט", "לא לציין את שם הספק", "Never name a competitor"])("a content rule is still read: %s", (t) => {
    expect(contentRules({ rules: [t], handover: [], never: [] } as any).map((r) => r.id)).toEqual(["R1"]);
  });
});

describe("an owner rule for information not found (2026-12-05, prod replay of c0df2214b)", async () => {
  const { resolvableHandoff } = await import("../services/reply-engine/v3/engine");
  const { notFoundRule, notFoundRuleNumbers, notFoundHandover, numberedRules } = await import("../services/reply-engine/v3/owner-rule-check");
  it("reads a rule whose condition is information not found, and no other", () => {
    for (const t of ["כשהמידע שהלקוחה ביקשה לא נמצא בידע או בחנות", "אם אין לך מידע על המוצר", "When the answer is not in the knowledge, hand over", "if you don't know, pass it to a person"]) expect(notFoundRule(t), t).toBe(true);
    for (const t of ["a price goes to a person", "אם לקוח מבקש הצעת מחיר", "כשהלקוחה מסרה שם וטלפון: מעבירים לנציג עם סיכום", "לקוח כועס", "הלקוח שואל על מכשיר בלי מידות מדויקות"]) expect(notFoundRule(t), t).toBe(false);
  });
  it("the cited rule's number decides; an uncited owner_rule by its own words; other codes never", () => {
    const ns = notFoundRuleNumbers(numberedRules({ rules: [], handover: ["לקוח כועס", "כשהמידע לא נמצא בידע או בחנות"], never: [] }));
    expect(ns).toEqual([2]);
    expect(notFoundHandover("owner rule 2: x", ns)).toBe(true);
    expect(notFoundHandover("owner_rule 1: המידע לא נמצא", ns)).toBe(false);
    expect(notFoundHandover("owner_rule: the information is not found", ns)).toBe(true);
    expect(notFoundHandover("missing_fact: not found", ns)).toBe(false);
    expect(notFoundHandover("person_requested: wants a call", ns)).toBe(false);
  });
  it("gets the resolve round like a missing fact; other owner rules stay allowed", () => {
    expect(resolvableHandoff("owner rule 2: x", { notFoundRules: [2] })).toBe(true);
    expect(resolvableHandoff("owner rule 1: x", { notFoundRules: [2] })).toBe(false);
    expect(resolvableHandoff("owner rule 2: x", {})).toBe(false);
    expect(resolvableHandoff("owner rule 2: x", { notFoundRules: [2], ownerRuleHeld: true })).toBe(false);
  });
});
