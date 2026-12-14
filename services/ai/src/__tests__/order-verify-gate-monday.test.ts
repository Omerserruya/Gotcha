/**
 * The v3 order verification gate serves a Monday order's challenge (2026-12-13): the Monday tool opens it, and
 * the code typed back is checked here even on a workspace with no store. An order number alone still opens a
 * challenge only for a store (the Monday tool knows the boards; the gate does not).
 */
import { describe, it, expect, vi } from "vitest";
import { orderVerifyGate, type OrderGateDeps } from "../services/reply-engine/v3/order-verify-gate";

const base = {
  tenantId: "t1", conversationId: "c1", channel: "WEBCHAT", enabled: true,
  storePlatform: null, lastOut: "", locale: "he" as const,
};

function deps(over: Partial<OrderGateDeps> = {}): OrderGateDeps {
  return {
    latest: vi.fn(async () => null as any),
    confirm: vi.fn(async () => "verified" as const),
    start: vi.fn(async () => "requested" as const),
    granted: vi.fn(async () => false),
    ...over,
  };
}

describe("order verification gate, a Monday challenge", () => {
  it("a code against a live Monday challenge is checked with no store connected", async () => {
    const d = deps({ latest: vi.fn(async () => ({ scope: "order:monday:1002", state: "live" }) as any) });
    const out = await orderVerifyGate({ ...base, incoming: "483920" }, d);
    expect(out).toEqual({ kind: "verified", scope: "order:monday:1002" });
    expect(d.confirm).toHaveBeenCalledWith("t1", "c1", "483920");
  });

  it("\"yes\" to a new code reopens the same Monday order", async () => {
    const d = deps({ latest: vi.fn(async () => ({ scope: "order:monday:1002", state: "spent" }) as any) });
    const out = await orderVerifyGate({ ...base, incoming: "כן", lastOut: "הקוד כבר לא בתוקף. לשלוח קוד חדש?" }, d);
    expect(out.kind).toBe("reply");
    expect(d.start).toHaveBeenCalledWith(expect.objectContaining({ provider: "monday", ref: "1002" }));
  });

  it("an order number with no store opens nothing here", async () => {
    const d = deps();
    const out = await orderVerifyGate({ ...base, incoming: "מה הסטטוס של הזמנה 100234?" }, d);
    expect(out).toEqual({ kind: "none", why: "no_store" });
    expect(d.start).not.toHaveBeenCalled();
  });
});
