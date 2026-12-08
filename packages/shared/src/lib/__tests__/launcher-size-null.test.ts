/** Launcher size null travels through both widgets' save (a merge) and their public payload (2026-12-08). */
import { describe, it, expect } from "vitest";
import { normalizeWebchatConfig } from "../webchat-widget";
import { normalizeShopifyLiveChatConfig } from "../shopify-live-chat";
import { publicUxConfig } from "../shopify-chat-ux";

describe("★ launcher size through save and init", () => {
  it("web chat: never chosen is null; a save without it keeps the stored value; null clears it", () => {
    const fresh = normalizeWebchatConfig(null);
    expect(fresh.ux.launcher.size).toBeNull();
    const chosen = normalizeWebchatConfig({ v: 2, ux: { launcher: { size: 64 } } }, fresh);
    expect(chosen.ux.launcher.size).toBe(64);
    const other = normalizeWebchatConfig({ v: 2, displayName: "Shop" }, chosen);
    expect(other.ux.launcher.size).toBe(64);
    const cleared = normalizeWebchatConfig({ v: 2, ux: { launcher: { size: null } } }, chosen);
    expect(cleared.ux.launcher.size).toBeNull();
    expect(publicUxConfig(cleared.ux).launcher.size).toBeNull();
  });
  it("Shopify chat: the same", () => {
    const fresh = normalizeShopifyLiveChatConfig({});
    expect(fresh.ux.launcher.size).toBeNull();
    const chosen = normalizeShopifyLiveChatConfig({ ux: { launcher: { size: 48 } } }, fresh);
    expect(normalizeShopifyLiveChatConfig({ enabled: false }, chosen).ux.launcher.size).toBe(48);
    expect(publicUxConfig(normalizeShopifyLiveChatConfig({ ux: { launcher: { size: null } } }, chosen).ux).launcher.size).toBeNull();
  });
});
