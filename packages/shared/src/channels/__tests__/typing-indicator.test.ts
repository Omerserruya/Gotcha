/**
 * "Typing..." at a v3 turn's start (2026-11-23): WhatsApp rides on the read receipt of the customer's message,
 * Messenger and Instagram send sender_action typing_on. A failure is false, never a throw: a turn must not
 * stop because the indicator could not be shown. Meta is never reached: axios is a double.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("axios", () => {
  const post = vi.fn();
  return { default: { post }, post };
});

import axios from "axios";
import { whatsAppOutboundAdapter } from "../whatsapp.adapter";
import { messengerOutboundAdapter } from "../messenger.adapter";
import { instagramOutboundAdapter } from "../instagram.adapter";

const post = (axios as any).post as ReturnType<typeof vi.fn>;
const creds = { accessToken: "tok" } as any;

beforeEach(() => {
  post.mockReset();
  post.mockResolvedValue({ data: { success: true } });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("sendTypingIndicator", () => {
  it("WhatsApp: marks the customer's message read with typing_indicator, on the number's messages edge", async () => {
    expect(await whatsAppOutboundAdapter.sendTypingIndicator!(creds, "PNID", "972500000000", "wamid.IN")).toBe(true);
    const [url, body, cfg] = post.mock.calls[0];
    expect(url).toMatch(/\/PNID\/messages$/);
    expect(body).toEqual({ messaging_product: "whatsapp", status: "read", message_id: "wamid.IN", typing_indicator: { type: "text" } });
    expect(cfg.headers.Authorization).toBe("Bearer tok");
  });

  it("WhatsApp without the inbound's wamid: nothing is called, false", async () => {
    expect(await whatsAppOutboundAdapter.sendTypingIndicator!(creds, "PNID", "972500000000")).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it("Messenger and Instagram: sender_action typing_on to the customer", async () => {
    expect(await messengerOutboundAdapter.sendTypingIndicator!(creds, "PAGE", "PSID")).toBe(true);
    expect(post.mock.calls[0][1]).toEqual({ recipient: { id: "PSID" }, sender_action: "typing_on" });
    expect(await instagramOutboundAdapter.sendTypingIndicator!(creds, "IGID", "IGSID")).toBe(true);
    expect(post.mock.calls[1][0]).toMatch(/\/me\/messages$/);
    expect(post.mock.calls[1][1]).toEqual({ recipient: { id: "IGSID" }, sender_action: "typing_on" });
  });

  it("a provider error is false on every channel, never a throw", async () => {
    post.mockRejectedValue(Object.assign(new Error("boom"), { response: { data: { error: { code: 100 } } } }));
    expect(await whatsAppOutboundAdapter.sendTypingIndicator!(creds, "PNID", "x", "wamid.IN")).toBe(false);
    expect(await messengerOutboundAdapter.sendTypingIndicator!(creds, "PAGE", "PSID")).toBe(false);
    expect(await instagramOutboundAdapter.sendTypingIndicator!(creds, "IGID", "IGSID")).toBe(false);
  });
});
