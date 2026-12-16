// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";

/*
 * Widget parity (Supervisor 16.12): the Shopify pop-up against the code
 * snippet's, through the real gotcha-shopify-bootstrap.js.
 *
 * 1. The server's default minPageViews is 2. Applied to every trigger, it
 *    kept a "time on page" pop-up off every shopper's first page; the
 *    snippet showed it. Now only the page-views trigger counts page views.
 * 2. The deal strip (W9d) was drawn by the snippet's pop-up only.
 */

const WIDGET_DIR = path.resolve(__dirname, "../../../../public/widget");
const SOURCE = fs.readFileSync(path.join(WIDGET_DIR, "gotcha-shopify-bootstrap.js"), "utf8");

// packages/shared defaultProactive(), with the tenant's own choices on top.
const proactive = (over: Record<string, unknown>) => ({
  enabled: true, trigger: "time_on_page", delaySeconds: 0, mobileDelaySeconds: 0, minPageViews: 2,
  scrollPercent: 50, customEvent: "", title: "", message: "מחפשים מתנה?", actionLabel: "",
  autoOpen: false, playSound: false, maxPerSession: 1, maxPerVisitor: 3, cooldownHours: 24,
  includeUrls: [], excludeUrls: [], desktopEnabled: true, mobileEnabled: true,
  firstVisitOnly: false, returningVisitorOnly: false, respectBusinessHours: true,
  ...over,
});

function widget(p: Record<string, unknown>, promotions: unknown[] = []) {
  return {
    appearance: { primaryColor: "#1f1f1f", logoUrl: null, language: "he" },
    welcome: { headline: "", subline: "", assistantName: "Pandora", suggestedQuestions: [] },
    features: {},
    offline: { active: false },
    ux: { kind: "chat", look: "gotcha", launcher: { position: "right" }, welcome: { avatarUrl: null }, proactive: p },
    brand: { name: "Pandora", initial: "P" },
    promotions,
  };
}

async function mount(w: ReturnType<typeof widget>) {
  (globalThis as any).fetch = vi.fn(async (url: string) => {
    if (String(url).endsWith("/api/shopify-chat/bootstrap")) {
      return { ok: true, status: 200, json: async () => ({ data: { session: { token: "s" }, availability: "online", widget: w } }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
  (0, eval)(SOURCE);
  for (let i = 0; i < 50 && !document.getElementById("gotcha-chat-root"); i++) await new Promise((r) => setTimeout(r, 5));
  const host = document.getElementById("gotcha-chat-root")!;
  expect(host).not.toBeNull();
  // The delay (0s), then the typing step (0 with reduced motion).
  await new Promise((r) => setTimeout(r, 60));
  return host.shadowRoot!;
}

beforeEach(() => {
  document.body.innerHTML = "";
  delete (window as any).__gotchaShopifyChatLoaded;
  delete (window as any).__gotchaSiteChat;
  localStorage.clear();
  sessionStorage.clear();
  (window as any).__gotchaShopifyChat = { shopDomain: "parity.myshopify.com", apiBase: "https://app.test", assetBase: "https://app.test" };
  // A computer, with reduced motion: the pop-up's typing step takes no time.
  (window as any).matchMedia = vi.fn().mockImplementation((q: string) => ({
    matches: q.includes("prefers-reduced-motion"),
    media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
  }));
});

afterEach(() => vi.restoreAllMocks());

describe("★★ the Shopify pop-up matches the snippet's (widget parity)", () => {
  it("★ a time-on-page pop-up shows on the first page, with the server's default minPageViews 2", async () => {
    const root = await mount(widget(proactive({})));
    expect(root.querySelector(".pop")).not.toBeNull();
    expect(root.querySelector(".pop-m")?.textContent).toBe("מחפשים מתנה?");
  });

  it("the page-views trigger still waits for its page views", async () => {
    const root = await mount(widget(proactive({ trigger: "page_views" })));
    expect(root.querySelector(".pop")).toBeNull();
  });

  it("★ the deal strip under the merchant's message, its end date in the line", async () => {
    const root = await mount(
      widget(proactive({}), [{ code: "GIFT10", amount: 10, discountType: "percent", currency: "ILS", freeShipping: false, expiresAt: "2026-12-24T12:00:00Z" }]),
    );
    const deal = root.querySelector(".deal");
    expect(deal).not.toBeNull();
    expect(root.querySelector(".deal-l")?.textContent).toBe("מבצע פעיל");
    expect(root.querySelector(".deal-t")?.textContent).toBe("10% הנחה");
    expect(root.querySelector(".deal-s")?.textContent).toBe("קוד קופון GIFT10 · בתוקף עד 24.12");
    // After the message, never in place of it.
    expect(root.querySelector(".pop-m")?.compareDocumentPosition(deal!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("no coupons, no strip", async () => {
    const root = await mount(widget(proactive({})));
    expect(root.querySelector(".pop")).not.toBeNull();
    expect(root.querySelector(".deal")).toBeNull();
  });
});
