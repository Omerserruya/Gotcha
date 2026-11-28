/**
 * The bot's hand-over event names its channel (2026-11-28, Teva web chat: the widget kept its typing dots). The
 * conversation service's visitor relay tells a widget only for SHOPIFY_LIVE_CHAT and WEBCHAT events; the event
 * escalateToHuman publishes after recordHandover had no channel, so it was dropped for both. The button routes
 * (embedded-chat /handoff) already carry it.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = readFileSync(join(__dirname, "../services/ai-bot.service.ts"), "utf8");

describe("★ the bot's hand-over event carries the channel", () => {
  it("the conversation:updated after recordHandover names sendContext.channel", () => {
    const at = src.indexOf("export async function escalateToHuman(");
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, src.indexOf("\nexport ", at + 10) > 0 ? src.indexOf("\nexport ", at + 10) : undefined);
    const ev = body.slice(body.indexOf("recordHandover("));
    const published = ev.slice(ev.indexOf('event: "conversation:updated"'), ev.indexOf('event: "conversation:updated"') + 400);
    expect(published).toMatch(/data: \{ id: conversationId, channel: sendContext\.channel, isHandedOver: true/);
  });
});
