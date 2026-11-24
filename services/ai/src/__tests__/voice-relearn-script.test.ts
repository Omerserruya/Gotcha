/**
 * The one-tenant voice re-learn (Alea first, 2026-11-24): a dry run that writes nothing and saves what it would
 * write; a write that applies exactly that reviewed result, to the tenant it was made for, never over a hand edit,
 * keeping the voice it replaces for a rollback.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const structuredCallMock = vi.hoisted(() => vi.fn());
vi.mock("@chatcenter/shared", async () => ({ ...(await vi.importActual<any>("@chatcenter/shared")), withHistoricalRecords: async (fn: () => any) => fn() }));
vi.mock("../services/historical-intelligence/llm", () => ({ structuredCall: structuredCallMock }));
vi.mock("../services/historical-intelligence/stage-utils", () => ({ tenantPromptLanguage: async () => "he", languageDirective: () => "", recordEvent: async () => undefined }));

import { parseRelearnArgs, dryRun, writeVoice } from "../scripts/voice-relearn";

const T0 = Date.UTC(2026, 10, 1);
function rows(n: number) {
  const out: any[] = [];
  for (let i = 0; i < n; i++) {
    out.push({ direction: "INBOUND", body: "היי, יש לכם בלבן?", conversationId: `c${i % 9}`, createdAt: new Date(T0 + i * 600_000), origin: "LIVE", senderName: "Dana", metadata: null, broadcastId: null, messageType: "text" });
    out.push({ direction: "OUTBOUND", body: i % 2 ? "כן! יש בלבן 🙂" : "היי, כן יש", conversationId: `c${i % 9}`, createdAt: new Date(T0 + i * 600_000 + 120_000), origin: "LIVE", senderName: "dana@alea.test", metadata: null, broadcastId: null, messageType: "text" });
  }
  return out;
}
const VOICE = { guidance: "- קצר, פותחים בהיי", summary: "קצר וחם.", emojiPalette: ["🙂"], greetingExample: "", closingExample: "", situations: {} };

beforeEach(() => { structuredCallMock.mockReset(); structuredCallMock.mockResolvedValue(VOICE); });

describe("args", () => {
  it("one explicit tenant; --write only with --from (the reviewed file)", () => {
    expect(() => parseRelearnArgs([])).toThrow(/--tenant/);
    expect(() => parseRelearnArgs(["--tenant", "a,b"])).toThrow(/--tenant/);
    expect(() => parseRelearnArgs(["--tenant", "*"])).toThrow(/--tenant/);
    expect(() => parseRelearnArgs(["--tenant", "t1", "--write"])).toThrow(/--from/);
    expect(parseRelearnArgs(["--tenant", "t1"])).toEqual({ tenant: "t1", write: false, from: null, out: "/tmp/voice-t1.json" });
  });
});

describe("★ the dry run writes nothing", () => {
  it("counts, examples and the voice text, with a db that can only read", async () => {
    const db = { message: { findMany: async () => rows(60) } };
    const r = await dryRun("t1", db);
    expect(r).toMatchObject({ tenantId: "t1", status: "learned", peoplesReplies: 60 });
    expect(r.text).toContain("קצר וחם");
    expect(r.text).toContain("- Reply length: usually");
    expect(Array.isArray(r.examples)).toBe(true);
  });
});

describe("★ the write applies the reviewed result only", () => {
  const learned = async () => dryRun("t1", { message: { findMany: async () => rows(60) } });
  const db = (profile: any, imp: any = { id: "imp1", brandVoice: { messagesAnalyzed: 12 } }) => {
    const w: any = { profile: [], imp: [] };
    return { w, businessProfile: { findUnique: async () => profile, update: async (a: any) => { w.profile.push(a.data); return {}; } }, historicalImport: { findFirst: async () => imp, update: async (a: any) => { w.imp.push(a.data); return {}; } } };
  };
  it("★ writes exactly the file's voice; the replaced voice is kept for a rollback", async () => {
    const r = await learned();
    const d = db({ observedVoice: "- השתמשו בתבניות אוטומטיות לשעות פעילות", observedVoiceEditedAt: null });
    expect(await writeVoice("t1", r, d)).toEqual({ written: true, import: "imp1" });
    expect(d.w.profile).toEqual([{ observedVoice: r.text }]);
    expect(d.w.imp[0].brandVoice).toMatchObject({ previousObservedVoice: "- השתמשו בתבניות אוטומטיות לשעות פעילות", previousBrandVoice: { messagesAnalyzed: 12 }, relearnedAt: r.at, examples: r.examples });
  });
  it("another tenant's file, a dry run that learned nothing, a hand-edited voice, no profile: nothing written", async () => {
    const r = await learned();
    const ok = { observedVoice: null, observedVoiceEditedAt: null };
    const d1 = db(ok);
    expect((await writeVoice("t2", r, d1)).written).toBe(false);
    const d2 = db(ok);
    expect((await writeVoice("t1", { ...r, status: "too_little_writing", text: null }, d2)).written).toBe(false);
    const d3 = db({ observedVoice: "- שלי", observedVoiceEditedAt: new Date() });
    expect(await writeVoice("t1", r, d3)).toMatchObject({ written: false, why: expect.stringMatching(/edited by hand/) });
    const d4 = db(null);
    expect((await writeVoice("t1", r, d4)).written).toBe(false);
    for (const d of [d1, d2, d3, d4]) { expect(d.w.profile).toEqual([]); expect(d.w.imp).toEqual([]); }
  });
  it("no import: the profile alone is written", async () => {
    const r = await learned();
    const d = db({ observedVoice: null, observedVoiceEditedAt: null }, null);
    expect(await writeVoice("t1", r, d)).toEqual({ written: true, import: null });
    expect(d.w.imp).toEqual([]);
  });
});
