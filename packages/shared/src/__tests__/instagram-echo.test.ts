import { describe, it, expect } from "vitest";
import { instagramInboundAdapter as A } from "../channels/instagram.adapter";

/** Instagram echoes (2026-12-15): the business's own messages, mirrored back by Meta. */
const BIZ = "17841400000000000";
const CUST = "17840000000000001";
const fbShape = (message: any) => ({ object: "instagram", entry: [{ id: BIZ, time: 1, messaging: [{ sender: { id: BIZ }, recipient: { id: CUST }, timestamp: 1765792800000, message }] }] });
const igShape = (message: any) => ({ object: "instagram", entry: [{ id: BIZ, time: 1, changes: [{ field: "messages", value: { sender: { id: BIZ }, recipient: { id: CUST }, timestamp: "1765792800", message } }] }] });

describe("★ Instagram echoes", () => {
  it("an echo is the business's message to the customer, never an inbound one", () => {
    for (const body of [fbShape({ mid: "m1", text: "כן יש", is_echo: true, app_id: 555 }), igShape({ mid: "m1", text: "כן יש", is_echo: true })]) {
      expect(A.extractMessages(body)).toEqual([]);
      const [e] = A.extractOutboundEchoes!(body);
      expect(e).toMatchObject({ externalMessageId: "m1", channel: "INSTAGRAM", customerExternalId: CUST, businessExternalId: BIZ, content: { type: "text", text: "כן יש" } });
      expect(e.timestamp.toISOString()).toBe("2025-12-15T10:00:00.000Z");
    }
    expect(A.extractOutboundEchoes!(fbShape({ mid: "m1", text: "x", is_echo: true, app_id: 555 }))[0].appId).toBe("555");
  });
  it("the account is the sender on an echo, the recipient on a customer's message", () => {
    expect(A.resolveChannelAccountExternalId(fbShape({ mid: "m1", text: "x", is_echo: true }))).toBe(BIZ);
    expect(A.resolveChannelAccountExternalId(igShape({ mid: "m1", text: "x", is_echo: true }))).toBe(BIZ);
    const inbound = { object: "instagram", entry: [{ id: BIZ, messaging: [{ sender: { id: CUST }, recipient: { id: BIZ }, timestamp: 1, message: { mid: "m2", text: "hi" } }] }] };
    expect(A.resolveChannelAccountExternalId(inbound)).toBe(BIZ);
    expect(A.extractOutboundEchoes!(inbound)).toEqual([]);
  });
});
