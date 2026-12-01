/**
 * Omer's second Smoovee test by voice (prod, 2026-12-01, 15:07-15:09Z): the base's width and depth were asked four
 * times (after "לא יודע הרגיל", after "מה אתה רציני תמי 4", after the photo the bot asked for), and "תמי 4" / "תמי 4
 * רגיל" were answered as an unknown model while the list says "תמי 4 Bubbles, Edge, Edge+, Primo, Family, Shabbat".
 * Generic: a fact the customer cannot give is never asked again (Omer: the best match instead, no hand-over); a family
 * named matches its listed models.
 */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, assertPublicUrl: vi.fn(async () => undefined) };
});
import { repeatedAsk, withoutRepeatedAsk, factWords, sameFact, DONT_KNOW } from "../services/reply-engine/v3/asked";

const ASK1 = "יש סמובי אלכסה, שמתאים לכמה דגמי תמי 4. כדי לוודא התאמה, מה רוחב ועומק בסיס המכשיר?";
const ASK2 = "תמי 4 רגיל לא מופיעות בהתאמות. מה רוחב ועומק הבסיס? או שתשלח תמונה?";
const ASK3 = "המשטח מתאים לדגמים Bubbles, Edge, Primo. מה רוחב ועומק בסיס המכשיר?";
const ASK4 = "אי אפשר לזהות מהתמונה. צריך את רוחב ועומק הבסיס, מה הם?";
const IN = (body: string, messageType = "text") => ({ direction: "INBOUND", body, messageType });
const OUT = (body: string) => ({ direction: "OUTBOUND", body });

describe("★ the four turns: the measurements are never asked a second time once the customer cannot give them", () => {
  const t1 = [IN("[Voice message]", "audio"), OUT(ASK1)];
  it("turn 1 (the first ask): allowed", () => {
    expect(repeatedAsk(ASK1, [IN("[Voice message]", "audio")])).toBeNull();
  });
  it("turn 2, after 'לא יודע הרגיל': the re-ask is caught (cannot give)", () => {
    expect(repeatedAsk(ASK2, [...t1, IN("לא יודע הרגיל")])).toMatchObject({ why: "cannot_give", times: 2 });
  });
  it("turn 3, after 'מה אתה רציני תמי 4': caught", () => {
    expect(repeatedAsk(ASK3, [...t1, IN("לא יודע הרגיל"), OUT(ASK2), IN("מה אתה רציני תמי 4")])).toMatchObject({ why: "cannot_give", times: 3 });
  });
  it("turn 4, after the photo the bot asked for: caught", () => {
    expect(repeatedAsk(ASK4, [...t1, IN("[Image]", "image")])).toMatchObject({ why: "sent_and_unresolved" });
    expect(repeatedAsk(ASK4, [...t1, IN("לא יודע הרגיל"), OUT(ASK2), IN("מה אתה רציני תמי 4"), OUT(ASK3), IN("[Image]", "image")])).not.toBeNull();
  });
  it("a fact asked twice already is not asked a third time, whatever was said", () => {
    expect(repeatedAsk(ASK3, [IN("תמי 4"), OUT(ASK1), IN("אוקיי"), OUT(ASK2), IN("רגע")])).toMatchObject({ why: "asked_twice" });
  });
  it("another question after 'לא יודע', or a reply with no question: allowed", () => {
    expect(repeatedAsk("איזה צבע המכשיר שלך?", [...t1, IN("לא יודע הרגיל")])).toBeNull();
    expect(repeatedAsk("סמובי אלכסה מתאימה לתמי 4.", [...t1, IN("לא יודע הרגיל")])).toBeNull();
  });
  it("the cut: only the repeated question goes", () => {
    expect(withoutRepeatedAsk("סמובי אלכסה מתאימה לתמי 4. מה רוחב ועומק הבסיס?", [...t1, IN("לא יודע הרגיל")])).toBe("סמובי אלכסה מתאימה לתמי 4.");
    expect(withoutRepeatedAsk("סמובי אלכסה מתאימה לתמי 4. איזה צבע?", [...t1, IN("לא יודע הרגיל")])).toBe("סמובי אלכסה מתאימה לתמי 4. איזה צבע?");
  });
  it("the pieces: 'don't know', the fact's words, the same fact", () => {
    expect(DONT_KNOW.test("לא יודע הרגיל")).toBe(true);
    expect(DONT_KNOW.test("I don't know")).toBe(true);
    expect(DONT_KNOW.test("יודע בדיוק")).toBe(false);
    expect(sameFact(factWords("מה רוחב ועומק בסיס המכשיר?"), factWords("צריך את רוחב ועומק הבסיס, מה הם?"))).toBe(true);
    expect(sameFact(factWords("מה רוחב ועומק בסיס המכשיר?"), factWords("איזה צבע תרצה?"))).toBe(false);
  });
});

