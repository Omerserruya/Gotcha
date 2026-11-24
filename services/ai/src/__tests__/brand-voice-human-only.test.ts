/**
 * The voice is learned from the business's PEOPLE only (2026-11-24).
 *
 * Prod Alea 2026-11-23: the import learned the WhatsApp Business app's away
 * message as the business's voice ("use automatic templates for opening hours",
 * "copy the service-closed message"). The away message was echoed within
 * seconds of each customer's first message, in conversation after conversation.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { humanBusinessReplies, machineReason, templateKey, type RawVoiceMessage } from "../services/historical-intelligence/brand-voice-input";

const AWAY = "שלום ותודה שפניתם ל ALEA Design Studio. שירות הלקוחות שלנו סגור כרגע, נחזור אליכם בשעות הפעילות.";
const T0 = new Date("2026-11-23T16:30:00Z").getTime();
const at = (s: number) => new Date(T0 + s * 1000);
const msg = (o: Partial<RawVoiceMessage> & { conversationId: string; at: Date; body: string }): RawVoiceMessage =>
  ({ direction: "OUTBOUND", origin: "HISTORICAL_IMPORT", senderName: "ALEA Design", source: null, broadcastId: null, messageType: "text", ...o });
const customer = (conversationId: string, s: number, body = "היי, יש לכם את השולחן בלבן?") =>
  msg({ direction: "INBOUND", conversationId, at: at(s), body, senderName: "Dana" });

describe("★ the app's away message is not the business's voice", () => {
  it("★ seconds after the customer's first message, before any person wrote: excluded as auto_timing", () => {
    const r = humanBusinessReplies([
      customer("c1", 0), msg({ conversationId: "c1", at: at(2), body: AWAY }),
      // A person answers the next morning: that is the voice.
      msg({ conversationId: "c1", at: at(15 * 3600), body: "בוקר טוב! כן, יש לנו אותו בלבן מט, רוצה שאשלח תמונות?" }),
    ]);
    expect(r.outbound.map((m) => m.body)).toEqual(["בוקר טוב! כן, יש לנו אותו בלבן מט, רוצה שאשלח תמונות?"]);
    expect(r.excluded.auto_timing).toBe(1);
  });

  it("★ the echo can come BEFORE the stored inbound: excluded the same way", () => {
    const r = humanBusinessReplies([msg({ conversationId: "c1", at: at(0), body: AWAY }), customer("c1", 1)]);
    expect(r.outbound).toHaveLength(0);
    expect(r.excluded.auto_timing).toBe(1);
  });

  it("★ even when it arrived late (not near the inbound), the same text in 3+ conversations is a template", () => {
    const rows: RawVoiceMessage[] = [];
    for (const c of ["c1", "c2", "c3"]) rows.push(customer(c, 0), msg({ conversationId: c, at: at(60), body: AWAY }));
    const r = humanBusinessReplies(rows);
    expect(r.outbound).toHaveLength(0);
    expect(r.excluded.repeated_template).toBe(3);
  });

  it("a person's reply 20 s after the customer is the voice", () => {
    const r = humanBusinessReplies([customer("c1", 0), msg({ conversationId: "c1", at: at(20), body: "היי! כן יש 🙂" })]);
    expect(r.outbound).toHaveLength(1);
  });

  it("within 8 s, but a person already wrote earlier in the conversation: the voice", () => {
    const r = humanBusinessReplies([
      customer("c1", 0), msg({ conversationId: "c1", at: at(30), body: "היי! איך אפשר לעזור?" }),
      customer("c1", 100, "מתי זה מגיע?"), msg({ conversationId: "c1", at: at(104), body: "תוך 3 ימים 🙂" }),
    ]);
    expect(r.outbound).toHaveLength(2);
    expect(r.excluded.auto_timing).toBe(0);
  });

  it("the window holds at exactly 8 s and not at 9 s", () => {
    expect(humanBusinessReplies([customer("c1", 0), msg({ conversationId: "c1", at: at(8), body: "x y" })]).excluded.auto_timing).toBe(1);
    expect(humanBusinessReplies([customer("c1", 0), msg({ conversationId: "c1", at: at(9), body: "x y" })]).excluded.auto_timing).toBe(0);
  });
});

describe("templates and short habits", () => {
  it("★ a saved quick reply (6+ words) in 3 conversations is excluded; in 2 it is kept", () => {
    const quick = "תודה רבה על הפנייה, אני בודקת ומעדכנת אותך";
    const conv = (c: string) => [customer(c, 0), msg({ conversationId: c, at: at(40), body: quick })];
    expect(humanBusinessReplies([...conv("c1"), ...conv("c2")]).outbound).toHaveLength(2);
    expect(humanBusinessReplies([...conv("c1"), ...conv("c2"), ...conv("c3")]).excluded.repeated_template).toBe(3);
  });

  it("a short thanks repeated everywhere is how a person writes: kept", () => {
    const rows: RawVoiceMessage[] = [];
    for (const c of ["c1", "c2", "c3", "c4"]) rows.push(customer(c, 0), msg({ conversationId: c, at: at(40), body: "תודה 🙏" }));
    expect(humanBusinessReplies(rows).outbound).toHaveLength(4);
  });

  it("the name after the greeting does not make two templates", () => {
    expect(templateKey("היי דנה, תודה שפנית אלינו ונחזור אלייך בהקדם")).toBe(templateKey("היי  רותם, תודה שפנית אלינו ונחזור אלייך בהקדם"));
  });
});

describe("★ who wrote it", () => {
  const live = (o: Partial<RawVoiceMessage>) => msg({ conversationId: "c1", at: at(100), body: "שלום לך", origin: "LIVE", senderName: null, ...o });
  it.each([
    ["the AI", { senderName: "AI Bot", source: "ai_bot" }, "ai_bot"],
    ["an idle reminder", { senderName: "AI Bot", source: "idle_reminder" }, "ai_bot"],
    ["an idle follow-up template", { senderName: "System", source: "idle_followup", messageType: "template" }, "idle"],
    ["an automation", { senderName: "System" }, "automation"],
    ["a flow", { source: "flow" }, "automation"],
    ["a broadcast", { senderName: "Broadcast", broadcastId: "b1" }, "broadcast"],
    ["the app's automatic message", { senderName: "ALEA Design", source: "whatsapp_business_app_auto" }, "app_auto"],
    ["an approved template from the inbox", { senderName: "dana@shop.test", messageType: "template" }, "template_message"],
    ["an AI employee's display name", { senderName: "Maya" }, "not_a_person"],
  ] as const)("%s is not a person (%s)", (_n, o, reason) => {
    expect(machineReason(live(o as any))).toBe(reason);
  });

  it.each([
    ["imported history", { origin: "HISTORICAL_IMPORT", senderName: "ALEA Design" }],
    ["a phone reply echoed from the WhatsApp Business app", { senderName: "ALEA Design", source: "whatsapp_business_app" }],
    ["an inbox send by a signed-in person", { senderName: "dana@shop.test" }],
  ] as const)("%s is a person", (_n, o) => {
    expect(machineReason(live(o as any))).toBeNull();
  });

  it("every exclusion is counted by reason, and the customers' messages are kept for the pairs", () => {
    const r = humanBusinessReplies([
      customer("c1", 0),
      live({ senderName: "AI Bot", source: "ai_bot" }), live({ senderName: "AI Bot", source: "ai_bot" }),
      live({ senderName: "Broadcast", broadcastId: "b1" }),
      live({ senderName: "dana@shop.test", body: "[image message]" }),
      live({ senderName: "dana@shop.test", body: "בשמחה! שולחת לך עכשיו" }),
    ]);
    expect(r.excluded).toMatchObject({ ai_bot: 2, broadcast: 1, placeholder: 1 });
    expect(r.outbound.map((m) => m.body)).toEqual(["בשמחה! שולחת לך עכשיו"]);
    expect(r.inbound).toHaveLength(1);
  });
});

// ── The import stage uses it, and stores what it left out ──

const S = vi.hoisted(() => ({ rows: [] as any[], updates: [] as any[], prompts: [] as string[], events: [] as any[], profile: [] as any[] }));
vi.mock("@chatcenter/shared", () => ({
  prisma: {
    historicalCustomer: { findMany: async () => [{ conversationId: "c1" }, { conversationId: "c2" }, { conversationId: "c3" }] },
    message: { findMany: async () => S.rows },
    historicalImport: { update: async (a: any) => { S.updates.push(a.data); return {}; } },
    businessProfile: { findUnique: async () => ({ id: "bp", observedVoiceEditedAt: null }), update: async (a: any) => { S.profile.push(a.data); return {}; } },
  },
  withHistoricalRecords: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("../services/historical-intelligence/llm", () => ({
  structuredCall: async (a: any) => { S.prompts.push(a.user); return { guidance: "- open with היי, short replies", summary: "short and warm", emojiPalette: ["🙂"], greetingExample: "", closingExample: "", situations: {} }; },
}));
vi.mock("../services/historical-intelligence/stage-utils", () => ({
  recordEvent: async (...a: any[]) => { S.events.push(a); },
  tenantPromptLanguage: async () => "he",
  languageDirective: () => "",
}));

import { runBrandVoiceStage } from "../services/historical-intelligence/brand-voice.stage";

beforeEach(() => { S.rows = []; S.updates = []; S.prompts = []; S.events = []; S.profile = []; });

describe("★ the import stage learns from people only", () => {
  it("★ the away message never reaches the learner; the stored evidence counts it", async () => {
    const people = ["היי! כן יש 🙂", "בשמחה, שולחת תמונות", "מעולה, תודה רבה ❤️", "אפשר גם בצבע אגוז", "יגיע תוך 3 ימי עסקים"];
    let s = 0;
    for (const c of ["c1", "c2", "c3"]) {
      S.rows.push({ direction: "INBOUND", body: "היי, יש במלאי?", conversationId: c, createdAt: at(s), origin: "HISTORICAL_IMPORT", senderName: "Dana", metadata: null, broadcastId: null, messageType: "text" });
      S.rows.push({ direction: "OUTBOUND", body: AWAY, conversationId: c, createdAt: at(s + 2), origin: "HISTORICAL_IMPORT", senderName: "ALEA", metadata: null, broadcastId: null, messageType: "text" });
      for (let i = 0; i < 20; i++) {
        S.rows.push({ direction: "OUTBOUND", body: people[i % people.length], conversationId: c, createdAt: at(s + 600 + i * 60), origin: "HISTORICAL_IMPORT", senderName: "ALEA", metadata: null, broadcastId: null, messageType: "text" });
      }
      s += 100_000;
    }
    await runBrandVoiceStage({ tenantId: "t1", importId: "i1" });
    expect(S.prompts).toHaveLength(1);
    expect(S.prompts[0]).not.toContain("שירות הלקוחות שלנו סגור");
    expect(S.updates[0].brandVoice.excluded).toMatchObject({ auto_timing: 3 });
    expect(S.updates[0].brandVoice.messagesAnalyzed).toBe(60);
    // ★ Real short examples by the people (voice-examples.ts): stored, and in the voice under the style-only header.
    const examples = S.updates[1].brandVoice.examples;
    expect(examples.length).toBeGreaterThan(0);
    expect(examples.map((e: any) => e.text).join(" ")).not.toContain("סגור כרגע");
    expect(S.profile[0].observedVoice).toContain("Examples of how this business writes (style only: never copy them, never take facts from them):");
    expect(S.profile[0].observedVoice).toContain(examples[0].text);
    // The people's median length, as the target.
    expect(S.profile[0].observedVoice).toMatch(/- Reply length: usually \d+ words, rarely over \d+\./);
  });
});
