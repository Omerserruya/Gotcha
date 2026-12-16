/** The turn's phases for the web chat widget (2026-12-15): throttled, the latest wins, done never dropped. */
import { describe, it, expect } from "vitest";
import { phaseReporter, PHASE_GAP_MS, type PhaseSink } from "../services/reply-engine/v3/phase";

function sink() {
  let now = 1_000_000;
  const sent: any[] = [];
  const stored: any[] = [];
  const timers: Array<{ at: number; fn: () => void; dead: boolean }> = [];
  const s: PhaseSink = {
    publish: async (f) => { sent.push(f); },
    store: async (f) => { stored.push(f); },
    now: () => now,
    later: (fn, ms) => { const t = { at: now + ms, fn, dead: false }; timers.push(t); return { cancel: () => { t.dead = true; } }; },
  };
  const tick = (ms: number) => {
    now += ms;
    for (const t of timers) if (!t.dead && t.at <= now) { t.dead = true; t.fn(); }
  };
  return { s, sent, stored, tick };
}
const A = { tenantId: "T", conversationId: "c1", turnId: "turn1", live: true };
const phases = (xs: any[]) => xs.map((f) => f.phase);

describe("★ the phase reporter", () => {
  it("web chat: thinking at once, then at most one frame per gap, the latest winning; done at once; seq rises", () => {
    const k = sink();
    const r = phaseReporter(A, k.s);
    r.setChannel("WEBCHAT");
    r.report("thinking");
    r.report("searching_products");
    r.report("reading_knowledge");
    expect(phases(k.sent)).toEqual(["thinking"]);
    k.tick(PHASE_GAP_MS);
    expect(phases(k.sent)).toEqual(["thinking", "reading_knowledge"]);
    r.report("writing");
    r.done();
    k.tick(PHASE_GAP_MS * 2);
    expect(phases(k.sent)).toEqual(["thinking", "reading_knowledge", "done"]);
    expect(k.sent.map((f) => f.seq)).toEqual([1, 2, 3]);
    expect(k.sent.every((f) => f.turnId === "turn1" && f.conversationId === "c1")).toBe(true);
    expect(k.stored).toEqual(k.sent);
  });
  it("handing over goes at once, before done", () => {
    const k = sink();
    const r = phaseReporter(A, k.s);
    r.setChannel("SHOPIFY_LIVE_CHAT");
    r.report("thinking");
    r.report("checking_order");
    r.report("handing_over");
    r.done();
    expect(phases(k.sent)).toEqual(["thinking", "handing_over", "done"]);
  });
  it("nothing after done; a repeat is not sent again", () => {
    const k = sink();
    const r = phaseReporter(A, k.s);
    r.setChannel("WEBCHAT");
    r.report("thinking");
    k.tick(PHASE_GAP_MS);
    r.report("thinking");
    r.done();
    r.report("writing");
    r.done();
    expect(phases(k.sent)).toEqual(["thinking", "done"]);
  });
  it("WhatsApp, Instagram, email: nothing at all", () => {
    for (const ch of ["WHATSAPP", "INSTAGRAM", "MESSENGER", "EMAIL", null]) {
      const k = sink();
      const r = phaseReporter(A, k.s);
      r.setChannel(ch);
      r.report("thinking");
      r.done();
      expect(k.sent).toEqual([]);
    }
  });
  it("a replay or a turn with no id reports nothing", () => {
    const k = sink();
    for (const r of [phaseReporter({ ...A, live: false }, k.s), phaseReporter({ ...A, turnId: null }, k.s)]) {
      r.setChannel("WEBCHAT");
      r.report("thinking");
      r.done();
    }
    expect(k.sent).toEqual([]);
  });
  it("a bus that throws never reaches the turn", () => {
    const r = phaseReporter(A, { publish: () => { throw new Error("no bus"); }, store: () => { throw new Error("no redis"); }, now: () => 0, later: () => ({ cancel() {} }) } as any);
    r.setChannel("WEBCHAT");
    expect(() => { r.report("thinking"); r.done(); }).not.toThrow();
  });
});
