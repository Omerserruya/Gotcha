/**
 * The one rule for "is this conversation still the AI's to answer" (2026-11-24, the prod Alea bug).
 * The v3 turn, the v3 outbox and the v2 pre-send check all call it.
 */
import { describe, it, expect, vi } from "vitest";
import { aiNotOwnedReason, aiStillOwns, aiOwnershipNow, AI_OWNERSHIP_SELECT } from "../ai-ownership";

const free = { isHandedOver: false, assignedAgentId: null, handledBy: "ai_agent", relevanceCategory: null, channelAccount: { relevanceFilterEnabled: true } };

describe("aiNotOwnedReason", () => {
  it("the AI's own conversation is the AI's", () => {
    expect(aiNotOwnedReason(free)).toBeNull();
    expect(aiStillOwns(free)).toBe(true);
    expect(aiStillOwns({ ...free, handledBy: null })).toBe(true);
    expect(aiStillOwns({ ...free, handledBy: "awaiting_approval" })).toBe(true);
  });

  it("each way a person has it", () => {
    expect(aiNotOwnedReason(null)).toBe("missing");
    expect(aiNotOwnedReason({ ...free, isHandedOver: true })).toBe("handed_over");
    expect(aiNotOwnedReason({ ...free, assignedAgentId: "u1" })).toBe("assigned");
    expect(aiNotOwnedReason({ ...free, handledBy: "human" })).toBe("human");
  });

  it("hidden by the relevance rule: a confident personal label, or a hand mark on a filter-off account", () => {
    expect(aiNotOwnedReason({ ...free, relevanceCategory: "personal", relevanceConfidence: 0.9 })).toBe("hidden");
    expect(aiNotOwnedReason({ ...free, relevanceCategory: "personal", relevanceConfidence: 0.9, channelAccount: { relevanceFilterEnabled: false } })).toBeNull();
    expect(aiNotOwnedReason({ ...free, relevanceCategory: "personal", relevanceOverriddenBy: "u1", channelAccount: { relevanceFilterEnabled: false } })).toBe("hidden");
    expect(aiNotOwnedReason({ ...free, relevanceCategory: "business", relevanceConfidence: 0.99 })).toBeNull();
  });
});

describe("aiOwnershipNow", () => {
  it("reads the one row, scoped by tenant, with the fields the rule needs", async () => {
    const findFirst = vi.fn(async () => ({ ...free, handledBy: "human" }));
    expect(await aiOwnershipNow("T", "C", { conversation: { findFirst } })).toBe("human");
    expect(findFirst).toHaveBeenCalledWith({ where: { id: "C", tenantId: "T" }, select: AI_OWNERSHIP_SELECT });
  });

  it("a failed read throws: the caller retries, it never sends unchecked", async () => {
    const findFirst = vi.fn(async () => { throw new Error("db down"); });
    await expect(aiOwnershipNow("T", "C", { conversation: { findFirst } })).rejects.toThrow("db down");
  });
});
