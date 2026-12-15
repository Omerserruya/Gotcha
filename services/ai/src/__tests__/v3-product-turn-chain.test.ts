/**
 * ★ v3's product turn chain (2026-12-14, Backend-Team's conditions): Shopify, then the widget's Woo, then Instagram and
 * Messenger. The first that answers wins: a widget turn never asks the DM cards, so no conversation gets two card turns.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
const H = vi.hoisted(() => ({ shopify: null as any, woo: null as any, dm: null as any }));
vi.mock("../services/shopify-chat-turn.service", async (orig) => ({ ...(await orig<any>()), prepareShopifyTurn: vi.fn(async () => H.shopify) }));
vi.mock("../services/woo-chat-turn.service", async (orig) => ({ ...(await orig<any>()), prepareWebchatCommerceTurn: vi.fn(async () => H.woo) }));
vi.mock("../services/messaging-cards-turn.service", () => ({ prepareMessagingCardsTurn: vi.fn(async () => H.dm) }));
import { defaultProductTurn } from "../services/reply-engine/v3/engine";
import { prepareMessagingCardsTurn } from "../services/messaging-cards-turn.service";
import { prepareWebchatCommerceTurn } from "../services/woo-chat-turn.service";

beforeEach(() => { H.shopify = null; H.woo = null; H.dm = null; vi.clearAllMocks(); });

describe("★ defaultProductTurn", () => {
  it("a widget turn (Woo answers): the DM cards are never asked", async () => {
    H.woo = { staged: [], tag: "woo" };
    expect(await defaultProductTurn("t1", "c1")).toEqual({ staged: [], tag: "woo" });
    expect(prepareMessagingCardsTurn).not.toHaveBeenCalled();
  });
  it("a Shopify chat: neither Woo nor the DM cards are asked", async () => {
    H.shopify = { staged: [], tag: "shopify" };
    expect((await defaultProductTurn("t1", "c1") as any).tag).toBe("shopify");
    expect(prepareWebchatCommerceTurn).not.toHaveBeenCalled();
    expect(prepareMessagingCardsTurn).not.toHaveBeenCalled();
  });
  it("an Instagram DM: the DM cards answer; a WhatsApp turn: nothing (null), no card turn", async () => {
    H.dm = { staged: [], tag: "dm" };
    expect((await defaultProductTurn("t1", "c1") as any).tag).toBe("dm");
    H.dm = null;
    expect(await defaultProductTurn("t1", "c2")).toBeNull();
  });
  it("a throw anywhere is no card turn, never a failed reply", async () => {
    vi.mocked(prepareMessagingCardsTurn).mockRejectedValueOnce(new Error("db down"));
    expect(await defaultProductTurn("t1", "c1")).toBeNull();
  });
});
