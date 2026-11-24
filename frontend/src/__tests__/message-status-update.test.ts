/**
 * The legacy inbox's live "message:status" frame (ChatPanel): a status and a failure's reason as
 * before; a reply the v3 outbox did not send because a person took over (AI_NOT_OWNER) leaves the thread.
 */
import { describe, it, expect } from "vitest";
import { applyMessageStatus } from "@/lib/message-status-update";

const thread = () => [
  { id: "in", status: "READ", metadata: null },
  { id: "ai", status: "PENDING", metadata: { source: "ai_bot", engine: "v3" } },
  { id: "agent", status: "SENT", metadata: null },
];

describe("applyMessageStatus", () => {
  it("★ a reply gated with AI_NOT_OWNER leaves the open thread", () => {
    const next = applyMessageStatus(thread(), {
      conversationId: "C",
      messageId: "ai",
      status: "FAILED",
      error: "Not sent: the AI no longer owns this conversation (human)",
      sendError: { type: "AI_NOT_OWNER", retryable: false },
    });
    expect(next.map((m) => m.id)).toEqual(["in", "agent"]);
  });

  it("a real failure stays, with its reason", () => {
    const next = applyMessageStatus(thread(), {
      conversationId: "C",
      messageId: "ai",
      status: "FAILED",
      error: "outside the 24h window",
      sendError: { type: "REPLY_WINDOW_CLOSED" },
    });
    expect(next.map((m) => m.id)).toEqual(["in", "ai", "agent"]);
    expect(next[1]).toMatchObject({ status: "FAILED", errorMessage: "outside the 24h window", metadata: { source: "ai_bot", sendError: { type: "REPLY_WINDOW_CLOSED" } } });
  });

  it("a delivery tick updates the status and nothing else", () => {
    const before = thread();
    const next = applyMessageStatus(before, { conversationId: "C", messageId: "agent", status: "DELIVERED" });
    expect(next[2]).toEqual({ id: "agent", status: "DELIVERED", metadata: null });
    expect(next[0]).toBe(before[0]);
  });
});
