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

describe("★ the step's own hand-over message is the customer's line (2026-11-29, Omer)", () => {
  const at = src.indexOf("export async function escalateToHuman(");
  const body = src.slice(at, src.indexOf("\nexport ", at + 10) > 0 ? src.indexOf("\nexport ", at + 10) : undefined);
  it("★ it wins over the engine's fixed line and the generated one, and is read before the line is built", () => {
    expect(body).toMatch(/const stepLine = await Promise\.resolve\(\)\.then\(\(\) => handoverMessageFor\(tenantId, conversationId, aiAgentId \?\? null\)\)\.catch\(\(\) => null\);\n\s*let escalationMessage = stepLine \|\| reason\?\.customerLine\?\.trim\(\) \|\| await generateEscalationHandoff\(/);
  });
  it("★ outside the business hours the fixed outside-hours line still follows it", () => {
    const own = body.indexOf("let escalationMessage = stepLine");
    const closed = body.indexOf("escalationMessage = `${escalationMessage}\\n${line}`;");
    expect(own).toBeGreaterThan(-1);
    expect(closed).toBeGreaterThan(own);
  });
  it("it is never marked as written by the AI", () => {
    expect(body).toContain("aiGenerated: !stepLine && escalationMessage !== fallbackMessage,");
  });
});
