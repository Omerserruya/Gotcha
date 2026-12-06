/**
 * Learning a voice from LIVE conversations must never learn the bot's own, and
 * must count the people who answer from the phone (2026-11-24).
 *
 * Prod 2026-11-24: live-voice never ran for NE'A or Tehila (only a button
 * started it), and when pressed it counted only inbox sends ("@" senders), so a
 * reply typed on the WhatsApp Business app never counted. Alea's live replies
 * are 38 inbox sends and 20 phone echoes beside 33 of the AI's. It now uses the
 * import's pipeline (voice-learn.ts): the people's replies by the allow-list,
 * the real examples, a threshold of 30; and runs once on its own for a tenant
 * LIVE_VOICE_AUTO_TENANTS names that has no voice yet.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const structuredCallMock = vi.hoisted(() => vi.fn());
vi.mock("@chatcenter/shared", async () => ({
  ...(await vi.importActual<any>("@chatcenter/shared")),
  withHistoricalRecords: async (fn: () => any) => fn(),
}));
vi.mock("../services/historical-intelligence/llm", () => ({ structuredCall: structuredCallMock }));
vi.mock("../services/historical-intelligence/stage-utils", () => ({ tenantPromptLanguage: async () => "he", languageDirective: () => "", recordEvent: async () => undefined }));

import { learnVoiceFromLiveWriting, autoLearnVoices, autoVoiceTenants, LIVE_MIN_VOICE_MESSAGES } from "../services/live-voice.service";

const VOICE = { guidance: "- פותחים בהיי, תשובות קצרות", summary: "קצר וחם, עם אימוג'י מדי פעם.", emojiPalette: ["🙂"], greetingExample: "", closingExample: "", situations: {} };
const T0 = Date.UTC(2026, 10, 1);
const row = (o: any) => ({ direction: "OUTBOUND", origin: "LIVE", metadata: null, broadcastId: null, messageType: "text", createdAt: new Date(T0 + (o.at ?? 0)), ...o });

/** n replies by people (inbox and phone), each well after the customer's message, beside the AI's own. */
function rows(people: number, opts: { phone?: boolean; ai?: number } = {}) {
  const out: any[] = [];
  const bodies = ["היי! כן יש 🙂", "בשמחה, שולחת תמונות", "מעולה, תודה רבה", "אפשר גם בצבע אגוז", "בכיף, תכף בודקים"];
  for (let i = 0; i < people; i++) {
    const c = `c${i % 7}`;
    out.push(row({ direction: "INBOUND", body: "היי, יש במלאי?", conversationId: c, senderName: "Dana", at: i * 600_000 }));
    out.push(row({ body: bodies[i % bodies.length], conversationId: c, at: i * 600_000 + 60_000, ...(opts.phone && i % 2 ? { senderName: "ALEA", metadata: { source: "whatsapp_business_app" } } : { senderName: "dana@shop.test" }) }));
  }
  for (let i = 0; i < (opts.ai ?? 0); i++) out.push(row({ body: "היי! איך אפשר לעזור היום? אשמח לעזור בכל שאלה", conversationId: "c-ai", senderName: "AI Bot", metadata: { source: "ai_bot" }, at: i * 1000 }));
  return out;
}
function db(r: any[], profile: any = { id: "bp", observedVoiceEditedAt: null }) {
  const writes: any[] = [];
  return { writes, businessProfile: { findUnique: async () => profile, update: async (a: any) => { writes.push(a.data); return {}; } }, message: { findMany: async () => r } };
}

beforeEach(() => { structuredCallMock.mockReset(); structuredCallMock.mockResolvedValue(VOICE); });

describe("★ learned from the business's people only", () => {
  it("★ 179 of the AI's messages and 1 person's: nothing is learned (the bot's register is never the voice)", async () => {
    const d = db(rows(1, { ai: 179 }));
    const r = await learnVoiceFromLiveWriting("t1", d);
    expect(r).toMatchObject({ status: "too_little_writing", humanWritten: 1, required: LIVE_MIN_VOICE_MESSAGES });
    expect(r.machineWritten).toBe(179);
    expect(structuredCallMock).not.toHaveBeenCalled();
    expect(d.writes).toHaveLength(0);
  });

  it("★ phone replies count: 30 replies, half of them typed on the phone, are enough", async () => {
    const d = db(rows(30, { phone: true, ai: 33 }));
    const r = await learnVoiceFromLiveWriting("t1", d);
    expect(r.status).toBe("learned");
    expect(r.humanWritten).toBe(30);
    expect(d.writes[0].observedVoice).toContain("קצר וחם");
    // The model saw the people's counts, never the AI's opening line.
    expect(structuredCallMock.mock.calls[0][0].user).not.toContain("אשמח לעזור בכל שאלה");
  });

  it("29 is not enough", async () => {
    expect((await learnVoiceFromLiveWriting("t1", db(rows(29)))).status).toBe("too_little_writing");
  });

  it("the real examples are in the learned voice", async () => {
    const d = db(rows(35));
    const r = await learnVoiceFromLiveWriting("t1", d);
    expect(r.examples).toBeGreaterThan(0);
    expect(d.writes[0].observedVoice).toContain("Examples of how this business writes");
  });

  it("a hand-edited voice is never overwritten; no profile, nothing", async () => {
    const edited = db(rows(40), { id: "bp", observedVoiceEditedAt: new Date() });
    expect((await learnVoiceFromLiveWriting("t1", edited)).status).toBe("edited_by_hand");
    expect(edited.writes).toHaveLength(0);
    expect((await learnVoiceFromLiveWriting("t1", db(rows(40), null))).status).toBe("no_profile");
  });

  it("the model fails: nothing written", async () => {
    structuredCallMock.mockResolvedValue(null);
    const d = db(rows(40));
    expect((await learnVoiceFromLiveWriting("t1", d)).status).toBe("model_unavailable");
    expect(d.writes).toHaveLength(0);
  });
});

describe("★ once, on its own, only for the tenants listed", () => {
  it("LIVE_VOICE_AUTO_TENANTS: explicit ids only; empty or \"*\" is off", () => {
    expect(autoVoiceTenants({} as any)).toEqual([]);
    expect(autoVoiceTenants({ LIVE_VOICE_AUTO_TENANTS: "*" } as any)).toEqual([]);
    expect(autoVoiceTenants({ LIVE_VOICE_AUTO_TENANTS: "a, b" } as any)).toEqual(["a", "b"]);
  });
  it("a listed tenant with no voice is learned; one with a voice (learned or edited) is left alone", async () => {
    const learn = vi.fn(async () => ({ status: "learned", humanWritten: 31 } as any));
    const profiles: Record<string, any> = { a: { observedVoice: null, observedVoiceEditedAt: null }, b: { observedVoice: "- קצר", observedVoiceEditedAt: null }, c: { observedVoice: null, observedVoiceEditedAt: new Date() } };
    const d = { businessProfile: { findUnique: async (q: any) => profiles[q.where.tenantId] ?? null } };
    const r = await autoLearnVoices({ db: d, learn, tenants: ["a", "b", "c", "x"] });
    expect(r).toEqual([
      { tenantId: "a", status: "learned", humanWritten: 31 },
      { tenantId: "b", status: "has_voice" },
      { tenantId: "c", status: "has_voice" },
      { tenantId: "x", status: "no_profile" },
    ]);
    expect(learn).toHaveBeenCalledTimes(1);
  });
});
