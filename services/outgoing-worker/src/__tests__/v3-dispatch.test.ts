/** Job name "v3-reply" goes to the v3 outbox; every other outgoing job takes the send exactly as before. */
import { describe, it, expect, vi } from "vitest";

const H = vi.hoisted(() => ({ v3: vi.fn(async () => "sent") }));
vi.mock("../workers/v3-outbox", () => ({ processV3Reply: H.v3 }));
vi.mock("../workers/broadcast.worker", () => ({ recordBroadcastResult: vi.fn(async () => undefined) }));
vi.mock("@chatcenter/shared", async () => {
  const actual = await vi.importActual<any>("@chatcenter/shared");
  return {
    ...actual,
    prisma: {
      channelAccount: { findUnique: vi.fn(async () => null) },
      message: { update: vi.fn(async () => ({})) },
    },
    createWorker: vi.fn(),
  };
});

import { outgoingDispatch } from "../workers/outgoing.worker";
import { prisma } from "@chatcenter/shared";

describe("outgoingDispatch", () => {
  it("routes v3-reply to the outbox and nothing else", async () => {
    await outgoingDispatch({ name: "v3-reply", data: { messageId: "M" } } as any);
    expect(H.v3).toHaveBeenCalledTimes(1);
    expect((prisma as any).channelAccount.findUnique).not.toHaveBeenCalled();
  });

  it("any other job name takes the normal send", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await outgoingDispatch({ name: "send", data: { tenantId: "T", channelAccountId: "x", messageId: "M", body: "hi", messageType: "text" } } as any);
    expect(H.v3).toHaveBeenCalledTimes(1);
    expect((prisma as any).channelAccount.findUnique).toHaveBeenCalledTimes(1);
  });
});
