/**
 * The voice proof before prod (2026-11-24): replay-v2 --voice memory builds the
 * voice from the tenant's history in the replay process (nothing written), and
 * --judge asks a blind judge, on turns a person really answered, which reply
 * the business wrote, with the bot's emoji, length and openings set against
 * the business's real ones.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("../services/connectors", () => ({}));
vi.mock("../services/reply-engine/engine", () => ({ runReplyEngineTurn: vi.fn(), HANDOFF_LINE: { he: "x", en: "x" } }));

const P = vi.hoisted(() => ({ bp: null as any, tenant: null as any, writes: 0 }));
vi.mock("@chatcenter/shared", async () => {
  const actual = await vi.importActual<any>("@chatcenter/shared");
  return {
    ...actual,
    prisma: {
      businessProfile: { findUnique: async () => P.bp, update: async () => { P.writes++; return {}; } },
      tenant: { findUnique: async () => P.tenant },
    },
    withHistoricalRecords: async (fn: () => Promise<unknown>) => fn(),
  };
});
vi.mock("../services/historical-intelligence/stage-utils", () => ({ tenantPromptLanguage: async () => "he", languageDirective: () => "", recordEvent: async () => undefined }));

import { parseArgs, parseVoice, planReplay, planJudgeTurns, JUDGE_REPLY_WITHIN_MS } from "../scripts/replay-v2";
import { botIsA, judgeTurn, judgeUser, openingWord, tally, newTally, median, judgeRow, JUDGE_SYSTEM } from "../scripts/replay-voice-judge";
import { getCompanyContext, replayVoiceOverride } from "../services/company-context.service";
import { collectHumanVoice, learnVoice } from "../services/voice-learn";

beforeEach(() => { replayVoiceOverride.clear(); P.bp = null; P.tenant = null; P.writes = 0; });

describe("args", () => {
  it("--voice stored (default) or memory; anything else is refused; --judge is a flag", () => {
    expect(parseArgs(["--tenants", "a"])).toMatchObject({ voice: "stored", judge: false });
    expect(parseArgs(["--tenants", "a", "--voice", "memory", "--judge"])).toMatchObject({ voice: "memory", judge: true });
    expect(() => parseVoice("db")).toThrow();
  });
});

describe("★ the in-memory voice is used instead of the stored one, and only in that process", () => {
  it("the override replaces observedVoice; an empty one means no voice; without one the stored voice is read", async () => {
    P.bp = { organizationName: "ALEA", observedVoice: "- השתמשו בתבניות אוטומטיות לשעות פעילות" };
    expect((await getCompanyContext("t1"))?.observedVoice).toContain("תבניות אוטומטיות");
    replayVoiceOverride.set("t1", "- קצר וחם, היי בפתיחה");
    expect((await getCompanyContext("t1"))?.observedVoice).toBe("- קצר וחם, היי בפתיחה");
    replayVoiceOverride.set("t1", "");
    expect((await getCompanyContext("t1"))?.observedVoice).toBeNull();
    expect((await getCompanyContext("t2"))?.observedVoice).toContain("תבניות אוטומטיות");
  });

  it("collecting and learning write nothing; the model sees the people's replies' counts only", async () => {
    const rows: any[] = [];
    const T = Date.UTC(2026, 10, 1);
    for (let c = 0; c < 6; c++) {
      rows.push({ direction: "INBOUND", body: "היי, יש במלאי?", conversationId: `c${c}`, createdAt: new Date(T + c * 1e7), origin: "LIVE", senderName: "Dana", metadata: null, broadcastId: null, messageType: "text" });
      rows.push({ direction: "OUTBOUND", body: "שלום ותודה שפניתם. שירות הלקוחות שלנו סגור כרגע, נחזור בשעות הפעילות.", conversationId: `c${c}`, createdAt: new Date(T + c * 1e7 + 2000), origin: "LIVE", senderName: "ALEA", metadata: { source: "whatsapp_business_app" }, broadcastId: null, messageType: "text" });
      rows.push({ direction: "OUTBOUND", body: "היי! מה שלומך?", conversationId: `c${c}`, createdAt: new Date(T + c * 1e7 + 3000), origin: "LIVE", senderName: "AI Bot", metadata: { source: "ai_bot" }, broadcastId: null, messageType: "text" });
      for (let i = 0; i < 10; i++) rows.push({ direction: "OUTBOUND", body: i % 2 ? "בשמחה 🙂" : "כן יש, שולחת תמונות", conversationId: `c${c}`, createdAt: new Date(T + c * 1e7 + 600_000 + i * 60_000), origin: "LIVE", senderName: "ALEA", metadata: { source: "whatsapp_business_app" }, broadcastId: null, messageType: "text" });
    }
    const reads: any[] = [];
    const db = { message: { findMany: async (a: any) => { reads.push(a); return rows; } } };
    const human = await collectHumanVoice("t1", db);
    expect(reads[0].where.tenantId).toBe("t1");
    expect(human.stats.messagesAnalyzed).toBe(60);
    expect(human.excluded).toMatchObject({ auto_timing: 6, ai_bot: 6 });
    expect(human.replies.every((r) => !r.body.includes("סגור כרגע"))).toBe(true);
    const tooLittle = await learnVoice("t1", human, "replay_brand_voice", 100);
    expect(tooLittle).toEqual({ status: "too_little_writing", analysed: 60, required: 100 });
    expect(P.writes).toBe(0);
  });
});

describe("★ the real reply the judge compares with is a PERSON's", () => {
  it("what a person sent after the customer's message, not the AI's, an automation's or the app's automatic one", async () => {
    const at = (m: number) => new Date(Date.UTC(2026, 10, 10, 10, m));
    const d = {
      aIAgent: { findFirst: async () => ({ id: "noa" }) },
      conversation: { findMany: async () => [{ id: "c1", assignedAiAgentId: "maya" }] },
      message: { findMany: async () => [
        { id: "m1", direction: "INBOUND", body: "היי", createdAt: at(1) },
        { id: "m2", direction: "OUTBOUND", body: "שירות הלקוחות סגור כרגע", createdAt: at(1), senderName: "ALEA", metadata: { source: "whatsapp_business_app_auto" } },
        { id: "m3", direction: "OUTBOUND", body: "היי! מה מחפשים?", createdAt: at(2), senderName: "AI Bot", metadata: { source: "ai_bot" } },
        { id: "m4", direction: "OUTBOUND", body: "היי מותק 🙂 מה צריך?", createdAt: at(3), senderName: "ALEA", metadata: { source: "whatsapp_business_app" } },
        { id: "m5", direction: "OUTBOUND", body: "בודקת לך", createdAt: at(4), senderName: "dana@alea.test", metadata: null },
        { id: "m6", direction: "INBOUND", body: "שולחן", createdAt: at(5) },
        { id: "m7", direction: "OUTBOUND", body: "יש לנו כמה", createdAt: at(6), senderName: "AI Bot", metadata: { source: "ai_bot" } },
      ] },
      conversationHandover: { findMany: async () => [] },
    };
    const plan = (await planReplay(parseArgs(["--tenants", "t1"]), d)).get("t1")!;
    expect(plan[0].sentAfterHuman).toEqual(["היי מותק 🙂 מה צריך?", "בודקת לך"]);
    expect(plan[1].sentAfterHuman).toBeUndefined();
  });
});

describe("★ judge-only turns (Alea 2026-11-24: every turn with a person's reply was one live left to the person)", () => {
  const at = (m: number) => new Date(Date.UTC(2026, 10, 10, 10, m));
  const db = (msgs: any[], handovers: any[] = []) => ({
    aIAgent: { findFirst: async () => ({ id: "noa" }) },
    conversation: { findMany: async () => [{ id: "c1", assignedAiAgentId: "maya" }] },
    message: { findMany: async () => msgs, findFirst: async () => null },
    conversationHandover: { findMany: async () => handovers },
  });
  const handed = [{ toHandler: "human", at: at(0) }];
  const msgs = [
    { id: "m1", direction: "INBOUND", body: "יש לכם את השולחן בלבן?", createdAt: at(1) },
    { id: "m2", direction: "OUTBOUND", body: "כן! יש בלבן מט 🙂", createdAt: at(2), senderName: "dana@alea.test", metadata: null },
    { id: "m3", direction: "INBOUND", body: "מעולה", createdAt: at(3) },
  ];
  it("★ with --judge, a turn handed to a person who answered is planned judge-only", async () => {
    const plan = (await planReplay(parseArgs(["--tenants", "t1", "--judge"]), db(msgs, handed))).get("t1")!;
    expect(plan[0]).toMatchObject({ messageId: "m1", skip: "handed_over", judgeOnly: true, sentAfterHuman: ["כן! יש בלבן מט 🙂"] });
    // Nobody answered the second one: skipped as before, nothing to judge.
    expect(plan[1].judgeOnly).toBeUndefined();
  });
  it("without --judge it stays skipped", async () => {
    const plan = (await planReplay(parseArgs(["--tenants", "t1"]), db(msgs, handed))).get("t1")!;
    expect(plan[0].judgeOnly).toBeUndefined();
    expect(plan[0].skip).toBe("handed_over");
  });
  it("judge-only turns cost a model call: they count against the cap", async () => {
    const plan = (await planReplay(parseArgs(["--tenants", "t1", "--judge", "--cap", "1"]), db([...msgs, { id: "m4", direction: "OUTBOUND", body: "בכיף!", createdAt: at(4), senderName: "dana@alea.test" }], handed))).get("t1")!;
    expect(plan.filter((p) => p.judgeOnly)).toHaveLength(1);
  });
});

describe("★ the judge's own turns: the last N days, every message a person answered within 2 h", () => {
  const NOW = new Date(Date.UTC(2026, 10, 24, 12));
  const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
  const conv = (msgs: any[]) => ({
    conversation: { findMany: async () => [{ id: "c1", assignedAiAgentId: null }] },
    message: { findMany: async () => msgs },
  });
  const args = (o: string[] = []) => parseArgs(["--tenants", "t1", "--judge", "--judge-days", "30", ...o]);
  it("★ a person's reply within 2 h: a judge-only turn; the AI's, or one after 2 h, or a planned turn: not", async () => {
    const msgs = [
      { id: "i1", direction: "INBOUND", body: "יש בלבן?", createdAt: ago(600) },
      { id: "o1", direction: "OUTBOUND", body: "כן! יש 🙂", createdAt: ago(590), senderName: "dana@alea.test" },
      { id: "i2", direction: "INBOUND", body: "ומשלוח?", createdAt: ago(500) },
      { id: "o2", direction: "OUTBOUND", body: "עד שבוע", createdAt: ago(499), senderName: "AI Bot", metadata: { source: "ai_bot" } },
      { id: "i3", direction: "INBOUND", body: "תודה", createdAt: ago(400) },
      { id: "o3", direction: "OUTBOUND", body: "בכיף", createdAt: ago(400 - (JUDGE_REPLY_WITHIN_MS / 60_000) - 1), senderName: "dana@alea.test" },
      { id: "i4", direction: "INBOUND", body: "היי", createdAt: ago(100) },
      { id: "o4", direction: "OUTBOUND", body: "היי מותק", createdAt: ago(99), senderName: "ALEA", metadata: { source: "whatsapp_business_app" } },
    ];
    const out = await planJudgeTurns(conv(msgs), "t1", args(), "noa", new Set(["i4"]), NOW);
    expect(out).toEqual([expect.objectContaining({ messageId: "i1", judgeOnly: true, sentAfterHuman: ["כן! יש 🙂"], aiAgentId: "noa" })]);
  });
  it("--judge-cap bounds them; without --judge-days there are none", async () => {
    const msgs = Array.from({ length: 10 }, (_, k) => [
      { id: `i${k}`, direction: "INBOUND", body: "היי", createdAt: ago(1000 - k * 10) },
      { id: `o${k}`, direction: "OUTBOUND", body: "היי!", createdAt: ago(999 - k * 10), senderName: "dana@alea.test" },
    ]).flat();
    expect(await planJudgeTurns(conv(msgs), "t1", args(["--judge-cap", "3"]), "noa", new Set(), NOW)).toHaveLength(3);
    expect(parseArgs(["--tenants", "t1", "--judge"]).judgeDays).toBeNull();
  });
});

describe("★ the blind judge", () => {
  it("the order is fixed per turn, and both orders occur", () => {
    expect(botIsA("m1")).toBe(botIsA("m1"));
    const ids = Array.from({ length: 40 }, (_, i) => `msg-${i}`);
    const a = ids.filter(botIsA).length;
    expect(a).toBeGreaterThan(5);
    expect(a).toBeLessThan(35);
  });

  it("fooled means the judge picked the bot, whichever side it was on", async () => {
    const seen: any[] = [];
    const pickA = (async (x: any) => { seen.push(x); return { pick: "A" }; }) as any;
    const botFirst = ["x", "y", "z", "w", "v", "u"].find(botIsA)!;
    const personFirst = ["x", "y", "z", "w", "v", "u"].find((id) => !botIsA(id))!;
    expect(await judgeTurn({ tenantId: "t1", turnId: botFirst, customer: "היי", real: "היי מותק 🙂", bot: "שלום! איך אפשר לעזור?", call: pickA })).toEqual({ pick: "A", fooled: true });
    expect(await judgeTurn({ tenantId: "t1", turnId: personFirst, customer: "היי", real: "היי מותק 🙂", bot: "שלום! איך אפשר לעזור?", call: pickA })).toEqual({ pick: "A", fooled: false });
    expect(seen[0].user).toBe(judgeUser("היי", "שלום! איך אפשר לעזור?", "היי מותק 🙂"));
    expect(seen[1].user).toBe(judgeUser("היי", "היי מותק 🙂", "שלום! איך אפשר לעזור?"));
    // Blind: the judge is never told which is which.
    expect(seen[0].user).not.toMatch(/\b(bot|AI|person|human)\b/i);
    expect(JUDGE_SYSTEM).toMatch(/do not judge on facts/);
  });

  it("no verdict when the judge fails: not counted either way", async () => {
    expect(await judgeTurn({ tenantId: "t1", turnId: "m1", customer: "a", real: "b", bot: "c", call: (async () => null) as any })).toBeNull();
  });
});

describe("the style, bot against the business", () => {
  it("emoji share, median words, opening word", () => {
    const t = newTally();
    for (const x of ["היי! כן יש 🙂", "היי 😊 שולחת", "בשמחה", "  "]) tally(t, x);
    expect(t.replies).toBe(3);
    expect(t.withEmoji).toBe(2);
    expect(median(t.words)).toBe(3);
    expect(openingWord("היי!")).toBe("היי");
    expect(t.openings.get("היי")).toBe(2);
    const real = newTally(); tally(real, "היי מותק");
    expect(judgeRow("t1", "memory", 4, 1, t, real)).toBe("| t1 | memory | 4 | 25% | 67% / 0% | 3 / 2 | 0% / 0% | 0%:0% / 0%:0% | היי 2, בשמחה 1 / היי 1 |");
  });
  it("★ hedges and the address, bot against the business (2026-11-30, brand voice)", () => {
    const bot = newTally();
    for (const x of ["לפי המידע שיש לי, המוצר במלאי. תרצו להזמין?", "רגע אחד, בודקים", "יש במלאי, תרצי לראות?"]) tally(bot, x);
    expect(bot.hedges).toBe(2);
    expect(bot.plural).toBe(1);
    expect(bot.singular).toBe(1);
    const real = newTally(); for (const x of ["יש מותק, תרצי?", "כן"]) tally(real, x);
    expect(judgeRow("t1", "memory", 3, 1, bot, real)).toContain("| 67% / 0% | 33%:33% / 0%:50% |");
  });
});
