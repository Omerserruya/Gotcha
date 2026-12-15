import { describe, it, expect } from "vitest";
import { phaseFrame, toolPhase, storeLatestPhase, latestPhase, isVisitorPhase, VISITOR_PHASES } from "../visitor-phase";

describe("the web chat's phase frames (2026-12-15)", () => {
  it("the keys agreed with Frontend", () => {
    expect([...VISITOR_PHASES]).toEqual(["thinking", "searching_products", "checking_order", "looking_at_picture", "watching_video", "reading_knowledge", "writing", "handing_over", "done"]);
    expect(isVisitorPhase("writing")).toBe(true);
    expect(isVisitorPhase("Writing")).toBe(false);
  });
  it("a frame keeps only its own fields; anything else is no frame", () => {
    const f = phaseFrame({ conversationId: "c1", turnId: "t1", phase: "checking_order", seq: 3, at: "2026-12-15T10:00:00.000Z", channel: "conv:c1", tenantId: "T", tool: "woocommerce.get_order", args: { phone: "050" } });
    expect(f).toEqual({ conversationId: "c1", turnId: "t1", phase: "checking_order", seq: 3, at: "2026-12-15T10:00:00.000Z" });
    expect(phaseFrame({ conversationId: "c1", turnId: "t1", phase: "hacking", seq: 1 })).toBeNull();
    expect(phaseFrame({ conversationId: "", turnId: "t1", phase: "done", seq: 1 })).toBeNull();
    expect(phaseFrame({ conversationId: "c1", turnId: "t1", phase: "done", seq: -1 })).toBeNull();
    expect(phaseFrame(null)).toBeNull();
  });
  it.each([
    ["woocommerce.search_products", "searching_products"],
    ["shopify.get_product", "searching_products"],
    ["woocommerce.list_product_variations", "searching_products"],
    ["woocommerce.get_order", "checking_order"],
    ["shopify.track_shipment", "checking_order"],
    ["baldar.get_delivery", "checking_order"],
    ["search_knowledge", "reading_knowledge"],
    ["continue_on_whatsapp", null],
    ["monday.create_item", null],
  ])("%s → %s", (tool, want) => expect(toolPhase(tool)).toBe(want));

  it("polling: the latest frame while a turn runs, none after done, none for another conversation", async () => {
    const m = new Map<string, string>();
    const r: any = { set: async (k: string, v: string) => { m.set(k, v); return "OK"; }, del: async (k: string) => { m.delete(k); return 1; }, get: async (k: string) => m.get(k) ?? null };
    await storeLatestPhase({ conversationId: "c1", turnId: "t1", phase: "searching_products", seq: 2, at: "2026-12-15T10:00:00.000Z" }, r);
    expect(await latestPhase("c1", r)).toEqual({ turnId: "t1", phase: "searching_products", seq: 2, at: "2026-12-15T10:00:00.000Z" });
    expect(await latestPhase("c2", r)).toBeNull();
    await storeLatestPhase({ conversationId: "c1", turnId: "t1", phase: "done", seq: 3, at: "2026-12-15T10:00:01.000Z" }, r);
    expect(await latestPhase("c1", r)).toBeNull();
  });
  it("a slow or broken Redis is null at once, never an error", async () => {
    const slow: any = { get: () => new Promise(() => {}) };
    const t = Date.now();
    expect(await latestPhase("c1", slow)).toBeNull();
    expect(Date.now() - t).toBeLessThan(1000);
    expect(await latestPhase("c1", { get: async () => { throw new Error("down"); } } as any)).toBeNull();
    expect(await latestPhase("c1", { get: async () => "{not json" } as any)).toBeNull();
  });
});

describe("a Redis client that throws before its promise", () => {
  it("is null / a no-op, never an error (a stubbed client in a route's tests: r.get is not a function)", async () => {
    expect(await latestPhase("c1", {} as any)).toBeNull();
    await expect(storeLatestPhase({ conversationId: "c1", turnId: "t1", phase: "writing", seq: 1, at: "2026-12-15T10:00:00.000Z" }, {} as any)).resolves.toBeUndefined();
  });
});
