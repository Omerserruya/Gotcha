import { describe, it, expect, vi, beforeEach } from "vitest";
import { whatsAppInboundAdapter } from "../whatsapp.adapter";

/**
 * Support gap 5 (2026-12-08): a reaction and a revoke are events on an earlier message. Prod's stored payloads:
 * reaction { message_id, emoji }, revoke { original_message_id }. They keep today's placeholder and raw for the case the
 * worker cannot find the message they name.
 */
const inbound = (message: Record<string, unknown>) => ({
  object: "whatsapp_business_account",
  entry: [{ id: "WABA", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "972500000001", phone_number_id: "PNID" }, contacts: [{ profile: { name: "C" }, wa_id: "972500000204" }], messages: [message] } }] }],
});
const echo = (message: Record<string, unknown>) => ({
  object: "whatsapp_business_account",
  entry: [{ id: "WABA", changes: [{ field: "smb_message_echoes", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "972500000001", phone_number_id: "PNID" }, message_echoes: [message] } }] }],
});

describe("★ WhatsApp reaction and revoke", () => {
  beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => {}); });
  it("★ a reaction names its message and emoji", () => {
    const [m] = whatsAppInboundAdapter.extractMessages(inbound({ from: "972500000204", id: "wamid.R", timestamp: "1794560466", type: "reaction", reaction: { message_id: "wamid.T", emoji: "👍" } }));
    expect(m.content.messageEvent).toEqual({ kind: "reaction", targetExternalId: "wamid.T", emoji: "👍" });
    expect(m.content.text).toBe("[reaction message]");
    expect(m.content.unsupported?.raw).toMatchObject({ reaction: { message_id: "wamid.T" } });
  });
  it("a removed reaction (no emoji) is an empty emoji", () => {
    const [m] = whatsAppInboundAdapter.extractMessages(inbound({ from: "972500000204", id: "wamid.R2", timestamp: "1794560466", type: "reaction", reaction: { message_id: "wamid.T" } }));
    expect(m.content.messageEvent).toEqual({ kind: "reaction", targetExternalId: "wamid.T", emoji: "" });
  });
  it("★ a revoke names the deleted message", () => {
    const [m] = whatsAppInboundAdapter.extractMessages(inbound({ from: "972500000204", id: "wamid.V", timestamp: "1794560466", type: "revoke", revoke: { original_message_id: "wamid.T" } }));
    expect(m.content.messageEvent).toEqual({ kind: "revoke", targetExternalId: "wamid.T" });
    expect(m.content.text).toBe("[revoke message]");
  });
  it("★ the Business App's delete, as an echo", () => {
    const echoes = whatsAppInboundAdapter.extractOutboundEchoes!(echo({ from: "972500000001", to: "972500000204", id: "wamid.E", timestamp: "1794560466", type: "revoke", revoke: { original_message_id: "wamid.T" } }));
    expect(echoes[0].content.messageEvent).toEqual({ kind: "revoke", targetExternalId: "wamid.T" });
  });
  it("a reaction or revoke naming nothing stays unmodelled", () => {
    const [m] = whatsAppInboundAdapter.extractMessages(inbound({ from: "972500000204", id: "wamid.X", timestamp: "1794560466", type: "revoke", revoke: {} }));
    expect(m.content.messageEvent).toBeUndefined();
    expect(m.content.text).toBe("[revoke message]");
  });
});
