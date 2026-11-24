/**
 * Real examples of how the business writes (Omer, 2026-11-24: "אני רוצה שזה ירגיש אמיתי באמת").
 * Short, typical, the business's PEOPLE's, safe to show (no names, contacts, links, prices or numbers; no masculine
 * address; feminine only for an employee set to it), labelled style-only, and never copied into a reply.
 */
import { describe, it, expect } from "vitest";
import { VOICE_RENDERED_MAX, voiceEditError } from "@chatcenter/shared";
import {
  exampleSituation, safeExample, pickVoiceExamples, renderVoiceExamples, voiceLinesFor, examplesFromVoice, copiedExample,
  EXAMPLES_HEADER, COPY_RUN_WORDS, EXAMPLE_MAX_CHARS,
} from "../services/historical-intelligence/voice-examples";
import { renderObservedVoice } from "../services/historical-intelligence/brand-voice.stage";
import { voiceForPrompt, buildStablePrefix } from "../services/reply-engine/prompt";
import { gate3, correctionNote } from "../services/reply-engine/gates";
import type { VoicePair } from "../services/historical-intelligence/brand-voice";

const G3 = { claims: [], cards: [] as string[], candidateCount: 0, tools: [], grounding: "", locale: "he" as const, incomingMessage: "המשטח הגיע שבור", isFirstReply: false, employeeGender: null, employeeName: "נועה", toolsOffered: ["respond"], shopFloor: true, handedOff: false, approvalPending: false };
const pair = (customer: string, agent: string, firstOfConversation = false): VoicePair => ({ customer, agent, firstOfConversation });

describe("the situation of the customer's message", () => {
  it.each([
    ["היי, רציתי לשאול על השולחן", true, "opening"],
    ["וואו זה מהמם!!", false, "enthusiasm"],
    ["יש לכם את זה בלבן?", false, "product"],
    ["כמה עולה המשטח?", false, "product"],
    ["המשטח הגיע שבור", false, "complaint"],
    ["תודה רבה!", false, "closing"],
    ["יש לכם בשחור?", false, "product"],
    ["יש בלבן?", false, "product"],
    ["אוקיי", false, null],
  ] as const)("%s -> %s", (c, first, sit) => {
    expect(exampleSituation(c, first)).toBe(sit);
  });
});

describe("★ an example is safe to show, or not used", () => {
  it("the name after a greeting is masked", () => {
    expect(safeExample("היי דנה, איזה כיף שפנית 🙂")?.text).toBe("היי [name], איזה כיף שפנית 🙂");
  });
  it.each([
    ["a price", "זה עולה 250 ₪ עם משלוח"],
    ["a price in words of currency", "המחיר הוא שלוש מאות ש\"ח"],
    ["a number", "יגיע תוך 3 ימי עסקים"],
    ["a link", "הנה הקישור https://alea.co.il/p/12"],
    ["a phone", "אפשר להתקשר 050-1234567"],
    ["an email", "שלחי לנו ל info@alea.co.il"],
    ["an order number", "ההזמנה #45821 בדרך"],
    ["the masculine", "תשלח לי תמונה ונבדוק"],
    ["a masculine endearment", "בכיף אחי, תכף בודקים"],
    ["one word", "בשמחה"],
    ["over 25 words", Array.from({ length: 26 }, () => "מילה").join(" ")],
  ])("%s: not used", (_n, text) => {
    expect(safeExample(text)).toBeNull();
  });
  it("feminine address is kept, marked", () => {
    expect(safeExample("תשלחי לי תמונה ונבדוק")).toEqual({ text: "תשלחי לי תמונה ונבדוק", feminine: true });
    expect(safeExample("בשמחה יקרה, שולחת לך עכשיו")).toEqual({ text: "בשמחה יקרה, שולחת לך עכשיו", feminine: true });
  });
  it("neutral stays neutral", () => {
    expect(safeExample("בשמחה! מה בא לך לראות?")).toEqual({ text: "בשמחה! מה בא לך לראות?", feminine: false });
  });
  it(`no example longer than ${EXAMPLE_MAX_CHARS} characters`, () => {
    expect(safeExample(Array.from({ length: 24 }, () => "ארוכהמאוד").join(" "))).toBeNull();
  });
});

describe("★ one TYPICAL example per situation", () => {
  it("the one closest to the median length, not the outlier; neutral before feminine", () => {
    const pairs = [
      pair("היי", "היי! איך אפשר לעזור? 🙂", true),
      pair("שלום", "היי, מה נשמע?", true),
      pair("היי", "היי היי! ברוכים הבאים לסטודיו, כאן כדי לעזור בכל שאלה על המוצרים שלנו והזמנות", true),
      pair("וואו מהמם", "תודה! שמחה שאהבת 🙂"),
      pair("יש לכם בשחור?", "כן, יש גם בשחור מט 🙂"),
      pair("יש בלבן?", "בטח, תרצי שאשלח תמונה?"),
      pair("הגיע שבור", "אוי, ממש מצטערות! שולחות לך חדש בהקדם"),
      pair("תודה רבה", "בכיף, תהני ממנו 🙂"),
    ];
    const ex = pickVoiceExamples(pairs, 0.6);
    expect(ex.map((e) => e.situation)).toEqual(["opening", "enthusiasm", "product", "complaint", "closing"]);
    expect(ex[0].text).not.toContain("ברוכים הבאים לסטודיו");
    expect(ex[2]).toEqual({ situation: "product", text: "כן, יש גם בשחור מט 🙂" });
    // "תהני" is feminine and the only close there is: kept, marked.
    expect(ex[4].feminine).toBe(true);
  });
  it("a neutral reply wins over a feminine one even when the feminine is closer to the median", () => {
    const ex = pickVoiceExamples([
      pair("יש בלבן?", "בטח, תרצי שאשלח תמונה?"),
      pair("יש בשחור?", "בטח, תרצי תמונה?"),
      pair("יש באפור?", "כן יש, שולחת לך תמונה של האפור עכשיו"),
    ], 0);
    expect(ex[0]).toEqual({ situation: "product", text: "כן יש, שולחת לך תמונה של האפור עכשיו" });
  });
  it("no evidence for a situation: no example for it; never more than 6", () => {
    expect(pickVoiceExamples([pair("היי", "היי! מה שלומך?", true)], 0)).toHaveLength(1);
    expect(pickVoiceExamples([], 0)).toEqual([]);
  });
});

describe("★ in the voice and the prompt", () => {
  const voice = renderObservedVoice(
    { summary: "קצר וחם.", guidance: "- פותחים בהיי", emojiPalette: ["🙂"] },
    [{ situation: "opening", text: "היי! איך אפשר לעזור? 🙂" }, { situation: "closing", text: "בכיף, תהני ממנו 🙂", feminine: true }],
  );
  it("under a header that says style only", () => {
    expect(voice).toContain(EXAMPLES_HEADER);
    expect(EXAMPLES_HEADER).toMatch(/style only: never copy them, never take facts from them/);
    expect(voice).toContain("- opening: היי! איך אפשר לעזור? 🙂");
  });
  it("★ a feminine example reaches only an employee that addresses customers in the feminine", () => {
    expect(voiceForPrompt(voice, null)).not.toContain("תהני");
    expect(voiceForPrompt(voice, "feminine")).toContain("תהני");
    expect(voiceForPrompt(voice, null)).toContain("היי! איך אפשר לעזור?");
    expect(voiceLinesFor(voice, null).join("\n")).toContain("- פותחים בהיי");
  });
  it("★ the engine's prompt passes the employee's setting through", () => {
    const company = { organizationName: "ALEA", businessDescription: null, industry: null, websiteDomain: null, observedVoice: voice, address: null } as any;
    const base = { agent: { name: "נועה", role: "support" }, company, locale: "he" as const, skills: [], channel: "whatsapp", cardsChannel: false };
    expect(buildStablePrefix({ ...base, customerAddress: null } as any)).not.toContain("תהני");
    expect(buildStablePrefix({ ...base, customerAddress: "feminine" } as any)).toContain("תהני");
  });
  it("read back from the voice text, for the guard", () => {
    expect(examplesFromVoice(voice)).toEqual(["היי! איך אפשר לעזור? 🙂", "בכיף, תהני ממנו 🙂"]);
    expect(examplesFromVoice("- פותחים בהיי")).toEqual([]);
  });
  it("a maximal voice with six maximal examples fits the editor", () => {
    const max = renderObservedVoice(
      { summary: "x".repeat(300), guidance: "y".repeat(1800), emojiPalette: Array.from({ length: 10 }, () => "z".repeat(16)), situations: Object.fromEntries(["opening", "price", "out_of_stock", "shipping", "complaint", "closing"].map((k) => [k, "w".repeat(300)])) },
      Array.from({ length: 6 }, () => ({ situation: "product" as const, text: "ש".repeat(EXAMPLE_MAX_CHARS), feminine: true as const })),
    );
    expect(max.length).toBeLessThanOrEqual(VOICE_RENDERED_MAX);
    expect(voiceEditError(max)).toBeNull();
    expect(renderVoiceExamples([])).toEqual([]);
  });
});

describe(`★ copying ${COPY_RUN_WORDS}+ consecutive words of an example is sent back`, () => {
  const ex = ["אוי, ממש מצטערות על זה! שולחות לך חדש בהקדם ומעדכנות"];
  it("8 consecutive words: copied; 7: not", () => {
    expect(copiedExample("אוי, ממש מצטערות על זה! שולחות לך חדש עכשיו.", ex)).toBe(ex[0]);
    expect(copiedExample("אוי, ממש מצטערות על זה! שולחות לך משהו אחר.", ex)).toBeNull();
    expect(copiedExample("היי", ex)).toBeNull();
  });
  it("gate3 makes it a problem, and the rewrite note says what to do", () => {
    const v = gate3({ ...G3, reply: "אוי, ממש מצטערות על זה! שולחות לך חדש בהקדם.", voiceExamples: ex } as any);
    expect(v.problems).toContainEqual({ kind: "copied_example", claims: ex });
    expect(correctionNote([{ kind: "copied_example", claims: ex }], "he")).toMatch(/write your own words/);
    const clean = gate3({ ...G3, reply: "מצטערות! נטפל בזה מיד.", voiceExamples: ex } as any);
    expect(clean.problems.some((p) => p.kind === "copied_example")).toBe(false);
  });
});
