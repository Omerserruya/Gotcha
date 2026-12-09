/** ux.cartNudge (item 5, 2026-12-09): the add-to-cart nudge's switch, off by default, travels to the widget. */
import { describe, it, expect } from "vitest";
import { defaultShopifyChatUx, normalizeShopifyChatUx, publicUxConfig } from "../shopify-chat-ux";
import { normalizeWebchatConfig, publicWebchatConfig } from "../webchat-widget";

describe("ux.cartNudge", () => {
  it("is off by default and for any config saved before it existed", () => {
    expect(defaultShopifyChatUx().cartNudge).toEqual({ enabled: false });
    expect(normalizeShopifyChatUx({ proactive: {} }).cartNudge).toEqual({ enabled: false });
  });

  it("only a real boolean switches it; a save without it keeps what was there; unknown keys dropped", () => {
    const on = normalizeShopifyChatUx({ cartNudge: { enabled: true, text: "<b>x</b>" } });
    expect(on.cartNudge).toEqual({ enabled: true });
    expect(normalizeShopifyChatUx({ cartNudge: { enabled: "yes" } }).cartNudge).toEqual({ enabled: false });
    expect(normalizeShopifyChatUx({ welcome: {} }, on).cartNudge).toEqual({ enabled: true });
    expect(normalizeShopifyChatUx({ cartNudge: { enabled: false } }, on).cartNudge).toEqual({ enabled: false });
  });

  it("the website widget's settings save it and its bootstrap carries it (the Shopify one too)", () => {
    const cfg = normalizeWebchatConfig({ v: 2, ux: { cartNudge: { enabled: true } } });
    expect(cfg.ux.cartNudge).toEqual({ enabled: true });
    expect((publicWebchatConfig(cfg, { offline: false }) as any).ux.cartNudge).toEqual({ enabled: true });
    expect(publicUxConfig(normalizeShopifyChatUx({ cartNudge: { enabled: true } })).cartNudge).toEqual({ enabled: true });
  });
});
