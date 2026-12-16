import { describe, it, expect } from "vitest";
import { relayPhaseToVisitor } from "../subscribers/visitor-phase-relay";

function io() {
  const out: Array<{ room: string; event: string; data: any }> = [];
  return { out, to: (room: string) => ({ emit: (event: string, data: any) => { out.push({ room, event, data }); return true; } }) } as any;
}

describe("★ the web chat phase relay (2026-12-15)", () => {
  it("only the frame, only to the visitor's room", () => {
    const s = io();
    const ok = relayPhaseToVisitor(s, { event: "ai:phase", tenantId: "T", data: { conversationId: "c1", turnId: "t1", phase: "looking_at_picture", seq: 2, at: "2026-12-15T10:00:00.000Z", channel: "conv:c1", secret: "x" } });
    expect(ok).toBe(true);
    expect(s.out).toEqual([{ room: "visitor:c1", event: "visitor:phase", data: { conversationId: "c1", turnId: "t1", phase: "looking_at_picture", seq: 2, at: "2026-12-15T10:00:00.000Z" } }]);
  });
  it("any other event, or a phase that is not one of the keys, is not relayed", () => {
    const s = io();
    expect(relayPhaseToVisitor(s, { event: "message:new", tenantId: "T", data: { conversationId: "c1" } })).toBe(false);
    expect(relayPhaseToVisitor(s, { event: "ai:phase", tenantId: "T", data: { conversationId: "c1", turnId: "t1", phase: "<b>hi</b>", seq: 1 } })).toBe(false);
    expect(s.out).toEqual([]);
  });
});
