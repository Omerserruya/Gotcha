/**
 * The Shopify bootstrap's launcher place (2026-12-07, &soul): the merchant's
 * distance from the side and the bottom, set in the widget's settings, used
 * to reach the code snippet only; on a Shopify store the bubble always sat
 * 22px in, under the store's own accessibility button.
 *
 * Drives the REAL gotcha-shopify-bootstrap.js in jsdom; the server is a
 * stubbed fetch, the chat bundle is never loaded.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";

const WIDGET_DIR = path.resolve(__dirname, "../../../../public/widget");
const SOURCE = fs.readFileSync(
  path.join(WIDGET_DIR, "gotcha-shopify-bootstrap.js"),
  "utf8",
);

function widget(launcher: Record<string, unknown>) {
  return {
    appearance: { primaryColor: "#d4ccbf", logoUrl: null, language: "he" },
    welcome: {
      headline: "Hi",
      subline: "",
      assistantName: "Noa",
      suggestedQuestions: [],
    },
    features: {},
    offline: { active: false },
    ux: {
      kind: "chat",
      look: "gotcha",
      launcher: { position: "right", iconUrl: null, ...launcher },
      welcome: { avatarUrl: null },
      proactive: { enabled: false },
    },
    brand: { name: "&SOUL", initial: "S" },
    promotions: [],
  };
}

const phone = (on: boolean) => {
  (window as any).matchMedia = vi.fn().mockImplementation((q: string) => ({
    matches: on && q.includes("max-width: 560px"),
    media: q,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }));
};

async function mount(launcher: Record<string, unknown>) {
  (globalThis as any).fetch = vi.fn(async (url: string) => {
    if (String(url).endsWith("/api/shopify-chat/bootstrap")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            session: { token: "s" },
            availability: "online",
            widget: widget(launcher),
          },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
  (0, eval)(SOURCE);
  for (let i = 0; i < 50 && !document.getElementById("gotcha-chat-root"); i++)
    await new Promise((r) => setTimeout(r, 5));
  const host = document.getElementById("gotcha-chat-root")!;
  expect(host).not.toBeNull();
  return host;
}

const place = (host: HTMLElement) => ({
  right: host.style.right,
  left: host.style.left,
  bottom: host.style.bottom,
  side: host.style.getPropertyValue("--gotcha-side"),
  up: host.style.getPropertyValue("--gotcha-bottom"),
});

beforeEach(() => {
  document.body.innerHTML = "";
  delete (window as any).__gotchaShopifyChatLoaded;
  localStorage.clear();
  sessionStorage.clear();
  (window as any).__gotchaShopifyChat = {
    shopDomain: "andsoul-test.myshopify.com",
    apiBase: "https://app.test",
    assetBase: "https://app.test",
  };
  phone(false);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("★★ the launcher's place on a Shopify store (gotcha-shopify-bootstrap.js)", () => {
  it("unset: design 7's 22px from the side and the bottom, as before", async () => {
    const host = await mount({});
    expect(place(host)).toEqual({
      right: "22px",
      left: "auto",
      bottom: "22px",
      side: "22px",
      up: "22px",
    });
  });

  it("a computer: the merchant's distances on the chosen side, and the panel's two variables", async () => {
    const host = await mount({
      position: "left",
      offsetSide: 40,
      offsetBottom: 200,
      mobileOffsetSide: 5,
      mobileOffsetBottom: 50,
    });
    expect(place(host)).toEqual({
      right: "auto",
      left: "40px",
      bottom: "200px",
      side: "40px",
      up: "200px",
    });
  });

  it("a phone: the phone's distances, on the phone's side", async () => {
    phone(true);
    const host = await mount({
      position: "left",
      mobilePosition: "right",
      offsetSide: 40,
      offsetBottom: 200,
      mobileOffsetSide: 5,
      mobileOffsetBottom: 50,
    });
    expect(place(host)).toEqual({
      right: "5px",
      left: "auto",
      bottom: "50px",
      side: "5px",
      up: "50px",
    });
  });

  it.each([
    [{ offsetBottom: 900 }, "200px"],
    [{ offsetBottom: -5 }, "0px"],
    [{ offsetBottom: "abc" }, "22px"],
    [{ offsetBottom: null }, "22px"],
    [{ offsetBottom: "" }, "22px"],
    [{ offsetBottom: 0 }, "0px"],
    [{ offsetBottom: 80.6 }, "81px"],
  ])(
    "clamped to the editor's 0-200, an unreadable value is 22px: %j -> %s",
    async (launcher, bottom) => {
      const host = await mount(launcher);
      expect(host.style.bottom).toBe(bottom);
      expect(host.style.getPropertyValue("--gotcha-bottom")).toBe(bottom);
    },
  );

  it("the pop-up sits inside the host, so it rises with the bubble", async () => {
    const host = await mount({ offsetBottom: 120 });
    const css = Array.from(host.shadowRoot!.querySelectorAll("style"))
      .map((s) => s.textContent)
      .join("");
    expect(css).toContain(".pop{position:absolute;bottom:68px;right:0;");
  });

  /*
   * Widget parity (16.12): the bootstrap ignored ux.launcher.size while the
   * code snippet honoured it. Both now size through the shared launcher core.
   */
  it("★ the merchant's size: the bubble, the pop-up above it, and the panel's variable", async () => {
    const host = await mount({ size: 72 });
    const css = Array.from(host.shadowRoot!.querySelectorAll("style"))
      .map((s) => s.textContent)
      .join("");
    expect(css).toContain(".ldr{position:relative;width:72px;height:72px;");
    expect(css).toContain(".pop{position:absolute;bottom:84px;right:0;");
    expect(host.style.getPropertyValue("--gotcha-size")).toBe("72px");
  });

  it.each([
    [null, "56px"],
    [48, "56px"],
    [30, "44px"],
    [200, "96px"],
  ])("size %s draws %s (unset and the old 48 are the design's 56; 44-96)", async (size, px) => {
    const host = await mount({ size });
    expect(host.style.getPropertyValue("--gotcha-size")).toBe(px);
  });
});
