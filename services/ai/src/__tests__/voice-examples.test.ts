/**
 * Real examples of how the business writes (Omer, 2026-11-24: "אני רוצה שזה ירגיש אמיתי באמת").
 * Short, typical, the business's PEOPLE's, safe to show (no names, contacts, links, prices or numbers; no masculine
 * address; feminine only for an employee set to it), labelled style-only, and never copied into a reply.
 */
import { describe, it, expect } from "vitest";
import { VOICE_RENDERED_MAX, voiceEditError } from "@chatcenter/shared";
import {
  exampleSituation, safeExample, pickVoiceExamples, renderVoiceExamples, voiceLinesFor, examplesFromVoice, copiedExample,
  EXAMPLES_HEADER, COPY_RUN_WORDS, EXAMPLE_MAX_CHARS, voiceLengthLine, voiceMedianWords, tooLongForVoice, voiceGreetingShare, opensUnlikeVoice,
} from "../services/historical-intelligence/voice-examples";
import { renderObservedVoice } from "../services/historical-intelligence/brand-voice.stage";
import { voiceForPrompt, buildStablePrefix } from "../services/reply-engine/prompt";
import { gate3, correctionNote } from "../services/reply-engine/gates";
import { answersQuestion, endsTheExchange, voiceOpeningLine } from "../services/historical-intelligence/voice-examples";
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
      pair("יש בלבן?", "כן, תרצי שאשלח תמונה?"),
      pair("יש בשחור?", "כן, תרצי תמונה?"),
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
      { medianWords: 999, openingLine: "- Opening: " + "x".repeat(200) },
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

describe("★ the business's usual length as a target (Alea proof: the bot 12 words, the business 5)", () => {
  const five = Array.from({ length: 16 }, () => "מילה").join(" ");
  it("the voice states it, and it is read back", () => {
    expect(voiceLengthLine(5)).toBe("- Reply length: usually 5 words, rarely over 10.");
    expect(voiceLengthLine(0)).toBeNull();
    const v = renderObservedVoice({ summary: "קצר.", guidance: "- היי", emojiPalette: [] }, [], { medianWords: 5 });
    expect(v).toContain("- Reply length: usually 5 words, rarely over 10.");
    expect(voiceMedianWords(v)).toBe(5);
    expect(voiceMedianWords("- היי")).toBeNull();
    expect(voiceForPrompt(v, null)).toContain("Reply length: usually 5 words");
  });
  it("★ over 2N + 2 words: too long (Alea, N = 5: 12)", () => {
    const w = (n: number) => Array.from({ length: n }, () => "מילה").join(" ");
    expect(tooLongForVoice(w(13), 5)).toBe(true);
    expect(tooLongForVoice(w(12), 5)).toBe(false);
    expect(tooLongForVoice(w(23), 10)).toBe(true);
    expect(tooLongForVoice(w(22), 10)).toBe(false);
  });
  it("★ numbers, a list or products are exempt only when she asked for facts", () => {
    const long = `${five} 149 ₪`;
    expect(tooLongForVoice(long, 5, { incoming: "כמה עולה המשטח?" })).toBe(false);
    expect(tooLongForVoice(long, 5, { incoming: "היי, רציתי לשאול משהו" })).toBe(true);
    expect(tooLongForVoice(`${five}\n- שולחן\n- כיסא`, 5, { incoming: "אילו דגמים יש?" })).toBe(false);
    expect(tooLongForVoice(five, 5, { candidateCount: 2, incoming: "יש לכם שולחן בלבן?" })).toBe(false);
    expect(tooLongForVoice(five, 5, { candidateCount: 2, incoming: "תודה רבה" })).toBe(true);
    expect(tooLongForVoice(five, 5, { listAppended: true, incoming: "מה המחיר?" })).toBe(false);
  });
  it("a hand-over is never too long; no target, no check", () => {
    expect(tooLongForVoice(five, 5, { handedOff: true })).toBe(false);
    expect(tooLongForVoice(five, null)).toBe(false);
  });
  it("★ gate3 reads her message for the exemption: a long reply with a price, to a price question, is fine", () => {
    const reply = "היי! המשטח הקטן עולה 149 ₪ והגדול עולה 199 ₪, ושניהם מגיעים עם גלגלים ובסיס פרספקס";
    const codes = (incoming: string) => ((gate3({ ...G3, incomingMessage: incoming, reply, voiceMedianWords: 5 } as any).problems.find((p: any) => p.kind === "style") as any)?.codes ?? []);
    expect(codes("כמה עולה המשטח?")).not.toContain("too_long_for_voice");
    expect(codes("היי, רציתי לשאול משהו")).toContain("too_long_for_voice");
  });
  it("gate3 makes it a style re-ask with its note", () => {
    const v = gate3({ ...G3, reply: "היי! תודה רבה על הפנייה, שמחות מאוד שפנית אלינו היום ונשמח מאוד לעזור לך בכל שאלה שיש לך על המוצרים שלנו", voiceMedianWords: 5 } as any);
    expect((v.problems.find((p: any) => p.kind === "style") as any)?.codes).toContain("too_long_for_voice");
    expect(correctionNote([{ kind: "style", codes: ["too_long_for_voice"] }], "he")).toMatch(/Too long for this business/);
    const short = gate3({ ...G3, reply: "היי! מה בא לך לראות?", voiceMedianWords: 5 } as any);
    expect(((short.problems.find((p: any) => p.kind === "style") as any)?.codes ?? [])).not.toContain("too_long_for_voice");
  });
});

describe("★ the three bugs of the Alea examples run (2026-11-24)", () => {
  it("one text is never two situations' example", () => {
    const ex = pickVoiceExamples([
      pair("היי", "היי דנה מה שלומך? :)", true),
      pair("יש לכם את השולחן?", "היי רותם מה שלומך? :)"),
      pair("יש לכם את השולחן?", "כן, יש לנו אותו בשני גדלים"),
    ], 0);
    expect(ex.map((e) => e.text)).toEqual(["היי [name] מה שלומך? :)", "כן, יש לנו אותו בשני גדלים"]);
  });
  it("the same reply fitting two situations is used once; the next one takes its second best", () => {
    const ex = pickVoiceExamples([
      pair("וואו מהמם!", "בכיף, תהנו ממנו 🙂"),
      pair("תודה רבה", "בכיף, תהנו ממנו 🙂"),
      pair("תודה רבה", "תודה לכם, יום טוב"),
    ], 0.9);
    expect(ex).toEqual([{ situation: "enthusiasm", text: "בכיף, תהנו ממנו 🙂" }, { situation: "closing", text: "תודה לכם, יום טוב" }]);
  });
  it("★ a product or price example answers the question: a greeting alone does not", () => {
    expect(answersQuestion("יש לכם את השולחן בלבן?", "היי [name] מה שלומך? :)")).toBe(false);
    expect(answersQuestion("יש לכם את השולחן בלבן?", "כן! יש בלבן מט")).toBe(true);
    expect(answersQuestion("מה עובי החומר?", "החומר בעובי של כמה מילימטרים, חזק מאוד")).toBe(true);
    expect(pickVoiceExamples([pair("יש בלבן?", "היי [name] מה שלומך? :)")], 0)).toEqual([]);
  });
  it("★ a close ends the exchange; a question is no close", () => {
    expect(endsTheExchange("בכיף מאמי איזה חומר אתן רוצות?")).toBe(false);
    expect(endsTheExchange("בכיף, תהנו ממנו 🙂")).toBe(true);
    expect(endsTheExchange("אחלה")).toBe(false);
    expect(pickVoiceExamples([pair("תודה רבה", "בכיף מאמי איזה חומר אתן רוצות?")], 0)).toEqual([]);
  });
  it("★ feminine plural and \"מאמי\" are feminine: shown only to a feminine employee", () => {
    for (const t of ["בכיף מאמי, תהנו", "מה אתן מחפשות?", "בשמחה בנות, תכף שולחת", "נשמה, תכף מעדכנת", "מה אתן רוצות לראות?"]) expect(safeExample(t)?.feminine, t).toBe(true);
    expect(safeExample("בכיף, תהנו ממנו")?.feminine).toBe(false);
  });
});

describe("★ how the business opens, from its own replies", () => {
  const first = (t: string) => pair("היי, שאלה", t, true);
  const later = (t: string) => pair("ומה עם משלוח?", t, false);
  it("the first reply's greeting share, and how later replies open", () => {
    const pairs = [
      ...Array.from({ length: 8 }, () => first("היי דנה! מה שלומך?")), first("בוקר טוב, איך אפשר לעזור"), first("כן בטח"),
      ...Array.from({ length: 6 }, () => later("כן, יש משלוח")), ...Array.from({ length: 3 }, () => later("אפשר גם איסוף")), later("היי, תכף בודקת"),
    ];
    expect(voiceOpeningLine(pairs)).toBe("- Opening: the first reply in a conversation opens with a greeting (often with the customer's name) in 90% of conversations; later replies open straight with the answer (\"כן\", \"אפשר\"), with a greeting only 10% of the time.");
  });
  it("too little evidence: no line", () => {
    expect(voiceOpeningLine([first("היי"), later("כן")])).toBeNull();
  });
  it("in the voice, after the length line", () => {
    const v = renderObservedVoice({ summary: "קצר.", guidance: "- היי", emojiPalette: [] }, [], { medianWords: 5, openingLine: "- Opening: x" });
    expect(v.indexOf("- Opening: x")).toBeGreaterThan(v.indexOf("- Reply length"));
  });
});

describe("★ the business's opening habit reaches the prompt and is checked (Alea: 84%; the bot opened \"קיבלנו\")", () => {
  const OPEN = "- Opening: the first reply in a conversation opens with a greeting (often with the customer's name) in 84% of conversations; later replies open straight with the answer (\"כן\", \"אפשר\"), with a greeting only 6% of the time.";
  const voice = renderObservedVoice({ summary: "קצר וחם.", guidance: "- היי", emojiPalette: [] }, [], { medianWords: 5, openingLine: OPEN });
  it("the line is in the engine's prompt, and its share is read back", () => {
    const company = { organizationName: "ALEA", businessDescription: null, industry: null, websiteDomain: null, observedVoice: voice, address: null } as any;
    expect(buildStablePrefix({ agent: { name: "נועה", role: "support" }, company, locale: "he", skills: [], channel: "whatsapp", cardsChannel: false } as any)).toContain(OPEN);
    expect(voiceGreetingShare(voice)).toBe(84);
    expect(voiceGreetingShare("- היי")).toBeNull();
  });
  it("★ a first reply that opens without a greeting is re-asked; a greeting, a later reply or a hand-over is not", () => {
    expect(opensUnlikeVoice("קיבלנו את המידות, נבדוק ונחזור", 84, { isFirstReply: true })).toBe(true);
    expect(opensUnlikeVoice("היי! קיבלנו את המידות", 84, { isFirstReply: true })).toBe(false);
    expect(opensUnlikeVoice("בוקר טוב, קיבלנו", 84, { isFirstReply: true })).toBe(false);
    expect(opensUnlikeVoice("קיבלנו את המידות", 84, { isFirstReply: false })).toBe(false);
    expect(opensUnlikeVoice("קיבלנו את המידות", 84, { isFirstReply: true, handedOff: true })).toBe(false);
    expect(opensUnlikeVoice("קיבלנו את המידות", 40, { isFirstReply: true })).toBe(false);
  });
  it("gate3 adds the style code and the note names the habit", () => {
    const v = gate3({ ...G3, isFirstReply: true, reply: "קיבלנו את המידות, נבדוק ונחזור", voiceGreetingShare: 84 } as any);
    expect((v.problems.find((p: any) => p.kind === "style") as any)?.codes).toContain("voice_opening");
    expect(correctionNote([{ kind: "style", codes: ["voice_opening"] }], "he")).toMatch(/opens a conversation with a greeting/);
  });
});
