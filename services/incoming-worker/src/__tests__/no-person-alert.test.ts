/** "None" hand-over, the owner's alert (Omer, 2026-12-09): marked, alerted once per kind in the window, nobody assigned. */
import { describe, it, expect, vi } from "vitest";
vi.mock("./../services/notifications-emit", () => ({ emitEscalated: vi.fn() }));
import { alertNoPerson, ALERT_WINDOW_MS } from "../services/no-person-alert";

function db(existing: any[] = []) {
  const rows: any[] = [...existing];
  return {
    rows,
    updates: [] as any[],
    conversation: { findFirst: vi.fn(async () => ({ channel: "WHATSAPP" })), update: vi.fn(async function (this: any, a: any) { return a; }) },
    message: {
      findMany: vi.fn(async ({ where }: any) => rows.filter((r) => r.createdAt >= where.createdAt.gte)),
      create: vi.fn(async ({ data }: any) => { rows.push(data); return { id: `m${rows.length}`, ...data }; }),
    },
    auditLog: { create: vi.fn(async () => ({})) },
  };
}
const A = { tenantId: "T", conversationId: "C", kind: "asked_for_person" as const, aiAgentId: "AG", engine: "v3" };

describe("★ alertNoPerson", () => {
  it("marks the conversation, sends the hand-over alert with the no-person reason, assigns nobody", async () => {
    const d = db(); const emit = vi.fn(); const publish = vi.fn(async () => {});
    expect(await alertNoPerson(A, { db: d, emit, publish, now: () => 1_000_000_000 })).toBe(true);
    expect(d.rows[0]).toMatchObject({ messageType: "system", metadata: { systemEvent: "handover_unavailable", noPersonAlert: "asked_for_person" } });
    expect(emit).toHaveBeenCalledWith({ tenantId: "T", conversationId: "C", agentId: "AG", reason: "no_person:asked_for_person" });
    const updated = (d.conversation.update.mock.calls as any[]).map((c) => c[0].data);
    expect(updated).toEqual([{ lastMessageAt: expect.any(Date) }]);
    expect(JSON.stringify(updated)).not.toMatch(/assigned|WAITING|isHandedOver|handledBy/);
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ event: "conversation:updated", data: expect.objectContaining({ noPersonAlert: "asked_for_person" }) }));
  });
  it("once per kind in the window; another kind, or after the window, alerts again", async () => {
    const t = 1_000_000_000;
    const d = db([{ createdAt: new Date(t - 60_000), metadata: { systemEvent: "handover_unavailable", noPersonAlert: "asked_for_person" } }]);
    const emit = vi.fn(); const publish = vi.fn(async () => {});
    expect(await alertNoPerson(A, { db: d, emit, publish, now: () => t })).toBe(false);
    expect(await alertNoPerson({ ...A, kind: "damaged_item" }, { db: d, emit, publish, now: () => t })).toBe(true);
    expect(await alertNoPerson(A, { db: d, emit, publish, now: () => t + ALERT_WINDOW_MS })).toBe(true);
    expect(emit).toHaveBeenCalledTimes(2);
  });
});
