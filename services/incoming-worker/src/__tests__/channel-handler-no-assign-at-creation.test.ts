/**
 * The channel handler (2026-11-29): the AI still answers first. A conversation is never assigned to the account's
 * handler when it is created (an assigned conversation stops the bot); the handler is assigned only at the AI's
 * hand-over (escalateToHuman). Pinned at the source: the places that create a conversation never read the handler,
 * and the hand-over is the only caller of the handler assignment.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";

const SRC = join(__dirname, "..");
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  if (statSync(p).isDirectory()) return f === "__tests__" ? [] : files(p);
  return p.endsWith(".ts") ? [p] : [];
});
const HANDLER = /handlerUserId|activeChannelHandler|assignChannelHandler/;

describe("★ no assignment to the handler at conversation creation", () => {
  it("★ no file that creates a conversation reads the handler", () => {
    const creators = files(SRC).filter((p) => /conversation\.create\(|\.conversation\.create\(\{|tx\.conversation\.create/.test(readFileSync(p, "utf8")));
    expect(creators.length).toBeGreaterThan(3);
    for (const p of creators) expect([p, HANDLER.test(readFileSync(p, "utf8"))]).toEqual([p, false]);
  });
  it("★ the handler is assigned only by the AI's hand-over (escalateToHuman in ai-bot.service)", () => {
    const users = files(SRC).filter((p) => HANDLER.test(readFileSync(p, "utf8"))).map((p) => p.slice(SRC.length + 1));
    expect(users).toEqual(["services/ai-bot.service.ts"]);
    const src = readFileSync(join(SRC, "services/ai-bot.service.ts"), "utf8");
    const at = src.indexOf("assignChannelHandler(tenantId, conversationId)");
    expect(at).toBeGreaterThan(src.indexOf("export async function escalateToHuman("));
    expect(at).toBeGreaterThan(src.indexOf("await recordHandover({"));
  });
});
