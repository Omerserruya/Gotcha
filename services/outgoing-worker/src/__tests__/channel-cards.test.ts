/**
 * ★ The v3 reply's product cards on Instagram and Messenger (2026-12-14): one try after the reply, never a throw.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("@chatcenter/shared", async (orig) => {
  const real = await orig<any>();
  return { prisma: {}, getOutboundAdapter: vi.fn(), decryptCredentials: vi.fn((s: string) => ({ accessToken: `dec:${s}` })), replyWindowFor: real.replyWindowFor, lastInboundAtForRecipient: vi.fn() };
});
import { sendChannelCards, channelCardsOf } from "../workers/channel-cards";

const cards = [{ title: "Nata", subtitle: "₪120 · במלאי", url: "https://shop.example/p/", button: "נטה 💙" }];
const job = { tenantId: "t1", channel: "INSTAGRAM", channelAccountId: "ca1", recipientExternalId: "igsid1", turnId: "turn1" };
let updates: any[];
const db = (account: any = { credentials: "enc", externalId: "ig1", isActive: true }) => ({
  channelAccount: { findFirst: vi.fn(async () => account) },
  message: { update: vi.fn(async (a: any) => { updates.push(a); return {}; }) },
});
beforeEach(() => { updates = []; vi.spyOn(console, "warn").mockImplementation(() => {}); });

describe("★ sendChannelCards", () => {
  it("sends the carousel with the account's credentials to the person; the row gets Meta's id", async () => {
    const send = vi.fn(async () => "mid.9");
    expect(await sendChannelCards(job, "row1", cards, { db: db(), adapterFor: () => ({ sendProductCards: send }) })).toBe("sent");
    expect(send).toHaveBeenCalledWith({ accessToken: "dec:enc" }, "ig1", "igsid1", cards);
    expect(updates).toEqual([{ where: { id: "row1" }, data: { externalMessageId: "mid.9" } }]);
  });
  it("Meta refuses, the account is off, no recipient, or the adapter throws: the row is FAILED with why, never a throw", async () => {
    expect(await sendChannelCards(job, "r1", cards, { db: db(), adapterFor: () => ({ sendProductCards: async () => null }) })).toBe("not_sent");
    expect(await sendChannelCards(job, "r2", cards, { db: db({ credentials: "e", externalId: "x", isActive: false }), adapterFor: () => ({}) })).toBe("not_sent");
    expect(await sendChannelCards({ ...job, recipientExternalId: null }, "r3", cards, { db: db(), adapterFor: () => ({}) })).toBe("not_sent");
    expect(await sendChannelCards(job, "r4", cards, { db: db(), adapterFor: () => ({ sendProductCards: async () => { throw new Error("boom"); } }) })).toBe("not_sent");
    expect(updates.map((u) => [u.where.id, u.data.status])).toEqual([["r1", "FAILED"], ["r2", "FAILED"], ["r3", "FAILED"], ["r4", "FAILED"]]);
    expect(updates[3].data.errorMessage).toContain("boom");
  });
  it("★ WhatsApp inside the 24-hour window: the cards go; past it: nothing is sent, the row is FAILED with why", async () => {
    const wa = { ...job, channel: "WHATSAPP", recipientExternalId: "972500000000" };
    const now = () => new Date("2026-12-14T12:00:00Z");
    const send = vi.fn(async () => "wamid.1");
    const inside = { db: db(), adapterFor: () => ({ sendProductCards: send }), now, lastInbound: async () => new Date("2026-12-14T11:00:00Z") };
    expect(await sendChannelCards(wa, "w1", cards, inside)).toBe("sent");
    expect(send).toHaveBeenCalledTimes(1);
    const outside = { db: db(), adapterFor: () => ({ sendProductCards: send }), now, lastInbound: async () => new Date("2026-12-13T11:00:00Z") };
    expect(await sendChannelCards(wa, "w2", cards, outside)).toBe("not_sent");
    expect(await sendChannelCards(wa, "w3", cards, { ...outside, lastInbound: async () => null })).toBe("not_sent");
    expect(send).toHaveBeenCalledTimes(1);
    expect(updates.filter((u) => u.data.status === "FAILED").map((u) => u.where.id)).toEqual(["w2", "w3"]);
    expect(updates.find((u) => u.where.id === "w2").data.errorMessage).toContain("24-hour WhatsApp window");
  });
  it("another channel or no cards: skipped, nothing read or written", async () => {
    const d = db();
    expect(await sendChannelCards({ ...job, channel: "WEBCHAT" }, "r", cards, { db: d })).toBe("skipped");
    expect(await sendChannelCards(job, "r", [], { db: d })).toBe("skipped");
    expect(d.channelAccount.findFirst).not.toHaveBeenCalled();
  });
  it("channelCardsOf reads the row's carousel", () => {
    expect(channelCardsOf({ channelCards: cards })).toEqual(cards);
    expect(channelCardsOf({ channelCards: [] })).toBeNull();
    expect(channelCardsOf(null)).toBeNull();
  });
});
