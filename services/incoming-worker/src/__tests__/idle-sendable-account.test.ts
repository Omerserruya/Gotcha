/**
 * No idle message where nothing can carry it (2026-11-30, prod: idle reminders and closes on an inactive Instagram
 * account were queued and failed with no error text). The close itself still happens.
 */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", async (orig) => ({ ...((await orig()) as any), getOutboundAdapter: (ch: string) => (ch === "INSTAGRAM" || ch === "WHATSAPP" ? {} : null) }));
import { canSendOn } from "../workers/idle-conversation.worker";

describe("★ an account a message can go out on", () => {
  it("active with a sender: yes; inactive, missing, or no sender: no", () => {
    expect(canSendOn({ channel: "INSTAGRAM", isActive: true })).toBe(true);
    expect(canSendOn({ channel: "INSTAGRAM" })).toBe(true);
    expect(canSendOn({ channel: "INSTAGRAM", isActive: false })).toBe(false);
    expect(canSendOn({ channel: "SMS", isActive: true })).toBe(false);
    expect(canSendOn(null)).toBe(false);
  });
});
