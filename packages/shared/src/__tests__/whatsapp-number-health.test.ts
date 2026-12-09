import { describe, it, expect, vi } from "vitest";

vi.mock("../lib/redis", () => ({ getRedis: () => ({ get: async () => null, set: async () => "OK" }) }));

import { healthFromGraph, numberHealthFor, outboundVerdict, numberHealthCacheKey } from "../lib/whatsapp-number-health";
import { paymentBlockFromStatus, paymentBlockKey } from "../lib/whatsapp-phone-handoff";

describe("WhatsApp number health", () => {
  it("Meta's health_status to a state and the BLOCKED codes", () => {
    expect(healthFromGraph({ health_status: { can_send_message: "AVAILABLE", entities: [{ entity_type: "PHONE_NUMBER", can_send_message: "AVAILABLE" }] } })).toEqual({ state: "available", codes: [] });
    expect(healthFromGraph({ health_status: { can_send_message: "LIMITED", entities: [{ entity_type: "WABA", can_send_message: "LIMITED", additional_info: ["x"] }] } })).toEqual({ state: "limited", codes: [] });
    expect(healthFromGraph({ health_status: { can_send_message: "BLOCKED", entities: [
      { entity_type: "WABA", can_send_message: "BLOCKED", errors: [{ error_code: 131031 }, { error_code: "368" }] },
      { entity_type: "BUSINESS", can_send_message: "BLOCKED", errors: [{ error_code: 131031 }] },
    ] } })).toEqual({ state: "blocked", codes: [131031, 368] });
    expect(healthFromGraph({})).toEqual({ state: "unknown", codes: [] });
    expect(healthFromGraph(null)).toEqual({ state: "unknown", codes: [] });
  });

  it("the verdict: blocked refuses all; a payment issue refuses a template and warns on text; limited warns", () => {
    const h = (state: any, paymentIssue = false) => ({ state, paymentIssue, codes: [] });
    expect(outboundVerdict(h("blocked"), "text")).toEqual({ refuse: "NUMBER_BLOCKED" });
    expect(outboundVerdict(h("available", true), "template")).toEqual({ refuse: "PAYMENT_ISSUE" });
    expect(outboundVerdict(h("available", true), "text")).toEqual({ warn: "PAYMENT_ISSUE" });
    expect(outboundVerdict(h("limited"), "template")).toEqual({ warn: "NUMBER_LIMITED" });
    expect(outboundVerdict(h("available"), "template")).toEqual({});
    expect(outboundVerdict(h("unknown"), "template")).toEqual({});
  });

  it("Meta is read once and cached; an unknown read is not cached; no token is unknown without a read", async () => {
    const store = new Map<string, string>();
    const cache = { get: async (k: string) => store.get(k) ?? null, set: async (k: string, v: string) => { store.set(k, v); return "OK"; } };
    const read = vi.fn(async () => ({ state: "limited" as const, codes: [] }));
    const deps = { cache, read, paymentBlocked: async () => false };
    expect(await numberHealthFor("T", { id: "a1", externalId: "pn1" }, "tok", deps)).toEqual({ state: "limited", paymentIssue: false, codes: [], noCredit: false, metaWarning: true, metaBlocked: false });
    expect(await numberHealthFor("T", { id: "a1", externalId: "pn1" }, "tok", deps)).toEqual({ state: "limited", paymentIssue: false, codes: [], noCredit: false, metaWarning: true, metaBlocked: false });
    expect(read).toHaveBeenCalledTimes(1);
    expect(store.has(numberHealthCacheKey("a1"))).toBe(true);
    const unknown = vi.fn(async () => ({ state: "unknown" as const, codes: [] }));
    await numberHealthFor("T", { id: "a2", externalId: "pn2" }, "tok", { cache, read: unknown, paymentBlocked: async () => true });
    expect(store.has(numberHealthCacheKey("a2"))).toBe(false);
    const none = vi.fn();
    expect(await numberHealthFor("T", { id: "a3", externalId: "pn3" }, null, { cache, read: none as any, paymentBlocked: async () => true })).toEqual({ state: "unknown", paymentIssue: true, codes: [], noCredit: true, metaWarning: false, metaBlocked: false });
    expect(none).not.toHaveBeenCalled();
  });
});

describe("the payment block from a delivery status (2026-12-09: any WhatsApp send)", () => {
  const io = () => {
    const m = new Map<string, string>();
    return { m, s: { read: async (t: string, k: string) => m.get(`${t}|${k}`) ?? null, write: async (t: string, k: string, v: string | null) => { if (v === null) m.delete(`${t}|${k}`); else m.set(`${t}|${k}`, v); } } };
  };
  const failed = { mapped: "FAILED", error: { code: 131042 } };

  it("an ordinary WhatsApp send that failed with 131042 marks its sending number", async () => {
    const { m, s } = io();
    expect(await paymentBlockFromStatus("T", { metadata: {} }, failed, new Date(), s, async () => "wa1")).toBe(true);
    expect(m.has(`T|${paymentBlockKey("wa1")}`)).toBe(true);
  });

  it("no number found, another code, or not failed: nothing", async () => {
    const { m, s } = io();
    expect(await paymentBlockFromStatus("T", { metadata: {} }, failed, new Date(), s)).toBe(false);
    expect(await paymentBlockFromStatus("T", { metadata: {} }, failed, new Date(), s, async () => null)).toBe(false);
    const lookup = vi.fn(async () => "wa1");
    expect(await paymentBlockFromStatus("T", { metadata: {} }, { mapped: "FAILED", error: { code: 131048 } }, new Date(), s, lookup)).toBe(false);
    expect(await paymentBlockFromStatus("T", { metadata: {} }, { mapped: "DELIVERED", error: null }, new Date(), s, lookup)).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
    expect(m.size).toBe(0);
  });

  it("the handoff template still names its own number", async () => {
    const { m, s } = io();
    const lookup = vi.fn(async () => "other");
    expect(await paymentBlockFromStatus("T", { metadata: { source: "website_phone_handoff", handoff: { channelAccountId: "wa9" } } }, failed, new Date(), s, lookup)).toBe(true);
    expect(m.has(`T|${paymentBlockKey("wa9")}`)).toBe(true);
    expect(lookup).not.toHaveBeenCalled();
  });
});
