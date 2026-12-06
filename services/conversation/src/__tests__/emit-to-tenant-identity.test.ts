/**
 * ★ The conversation service's direct socket emit carries the frame's identity (2026-12-01, I3: a customer had to
 * refresh to see her inbox list move). The client drops a frame it cannot attribute to its workspace; only the bus
 * copy got tenantId (socket-bridge withIdentity), so whenever the bus failed or lagged the list went stale.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({ emitted: [] as Array<{ room: string; event: string; data: any }>, published: [] as any[] }));
vi.mock("../lib/socket", () => ({ getIO: () => ({ to: (room: string) => ({ emit: (event: string, data: any) => { H.emitted.push({ room, event, data }); return true; } }) }) }));
vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, publishEvent: vi.fn(async (e: any) => { H.published.push(e); }) };
});

import { emitToTenant } from "../services/conversation.service";

beforeEach(() => { H.emitted = []; H.published = []; });

describe("★ emitToTenant", () => {
  it("the direct frame carries tenantId (and a message's id), to the tenant room", () => {
    emitToTenant("T1", "conversation:updated", { id: "c1", status: "OPEN" });
    expect(H.emitted).toEqual([{ room: "tenant:T1", event: "conversation:updated", data: { id: "c1", status: "OPEN", tenantId: "T1" } }]);
    emitToTenant("T1", "message:new", { conversationId: "c1", message: { id: "m9", body: "hi" } });
    expect(H.emitted[1].data).toMatchObject({ tenantId: "T1", messageId: "m9", conversationId: "c1" });
  });
  it("what the caller set is never overwritten, and the caller's object is not mutated; the bus copy is unchanged", () => {
    const data = { id: "c1", tenantId: "T1" };
    emitToTenant("T1", "conversation:updated", data);
    expect(data).toEqual({ id: "c1", tenantId: "T1" });
    const plain = { id: "c2" };
    emitToTenant("T1", "conversation:closed", plain);
    expect(plain).toEqual({ id: "c2" });
    expect(H.published[1]).toEqual({ event: "conversation:closed", tenantId: "T1", data: { id: "c2" } });
  });
});
