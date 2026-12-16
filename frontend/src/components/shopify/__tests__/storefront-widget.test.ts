/**
 * Shopify Live Chat - the storefront widget itself.
 *
 * This drives the REAL `public/widget/gotcha-shopify-chat.js` inside
 * jsdom, because that file is the only part of the feature that runs on
 * a merchant's own page next to their theme. It ships without a bundler
 * or a framework, so a type checker cannot catch anything here: this is
 * the safety net.
 *
 * What matters most and is asserted below:
 *   - a hostile product title or message body can never become markup
 *   - Add to Cart posts the SERVER's variant id to the theme's own cart
 *   - a product with real options does not get one picked for the shopper
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/** The card's native selects (Omer, 15.12: every option but colour is one). */
const selects = (root: ParentNode) => Array.from(root.querySelectorAll("select.sel-s")) as HTMLSelectElement[];
/** The <option> that reads `text`; a sold-out one reads "text (Sold out)". */
const optionNamed = (root: ParentNode, text: string): HTMLOptionElement | null => {
  for (const s of selects(root)) for (const o of Array.from(s.options)) if (o.value && (o.textContent === text || o.textContent!.startsWith(text + " ("))) return o;
  return null;
};
/** Choose `text` the way a phone does: the select's value, then its change event. */
const choose = (root: ParentNode, text: string) => {
  const o = optionNamed(root, text);
  if (!o) throw new Error(`no option "${text}"`);
  const s = o.parentElement as HTMLSelectElement;
  s.value = o.value;
  s.dispatchEvent(new Event("change", { bubbles: true }));
};
/** A colour in the card's swatch row: a dot by its name, or the word drawn in its place. */
const swatch = (root: ParentNode, name: string) =>
  Array.from(root.querySelectorAll(".sws button")).find((b) => b.getAttribute("title") === name || b.textContent === name) as HTMLButtonElement;
/** A select's choosable lines, without the first line that names it. */
const optionTexts = (s: HTMLSelectElement) => Array.from(s.options).filter((o) => o.value).map((o) => o.textContent);
import fs from "fs";
import path from "path";

const WIDGET_SOURCE = fs.readFileSync(
  path.resolve(__dirname, "../../../../public/widget/gotcha-shopify-chat.js"),
  "utf8",
);

const SHOP = "demo-store.myshopify.com";

function makeProduct(overrides: Record<string, any> = {}) {
  return {
    productId: "111",
    handle: "cloud-pro",
    title: "Cloud Pro Runner",
    imageUrl: "https://cdn.shopify.com/s/files/1/x.jpg",
    productUrl: `https://${SHOP}/products/cloud-pro`,
    currency: "USD",
    price: "120.00",
    compareAtPrice: "150.00",
    available: true,
    published: true,
    selectedVariantId: null,
    optionNames: ["Size"],
    variants: [
      { variantId: "9001", title: "41", price: "120.00", compareAtPrice: "150.00", available: true, options: ["41"], requiresSellingPlan: false },
      { variantId: "9002", title: "42", price: "120.00", compareAtPrice: null, available: false, options: ["42"], requiresSellingPlan: false },
    ],
    reason: "Lighter cushioning.",
    ...overrides,
  };
}

interface Harness {
  app: any;
  shadow: ShadowRoot;
  post: ReturnType<typeof vi.fn>;
  fetchMock: ReturnType<typeof vi.fn>;
  storeData: Record<string, string>;
}

/**
 * Boot the widget the way a storefront does, then open it.
 *
 * A returning shopper is the interesting case for almost everything
 * here, so the harness seeds a conversation id and opens the panel; the
 * history comes back from the stubbed /conversation call.
 */
async function boot(
  options: {
    messages?: any[];
    features?: Record<string, boolean>;
    ux?: any;
    /** Merchant branding, so accent-colour behaviour can be tested with a real second brand. */
    appearance?: Record<string, any>;
    /** Wire the visitor mute control, which only renders when the host offers it. */
    sounds?: boolean;
    /** Settings-editor preview: renders everything, takes nothing (not even focus). */
    preview?: boolean;
    /** welcome.assistantName; "Maya" unless a test needs the server's default. */
    assistantName?: string;
    /** The bootstraps' widget.brand { name, initial } (Backend ef8ce568). */
    brand?: { name: string; initial: string } | null;
    /** A host that can start a fresh conversation (the code snippet). */
    resetConversation?: () => void;
    /** A host that can step its bubble aside for a docked panel (the code snippet). */
    onDock?: (docked: boolean) => void;
    /** A host that completes Add to cart its own way (the web chat's store, W9c). */
    addToCart?: (line: any) => Promise<{ cartPage: string | null }>;
    /** The server's word that a person has the conversation (on open). */
    isHandedOver?: boolean;
  } = {},
): Promise<Harness> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: "open" });
  const storeData: Record<string, string> = { session: "opaque-session-token", conversation: "conv1" };

  const post = vi.fn(async (path: string) => {
    if (path.endsWith("/conversation")) {
      return { data: { conversationId: "conv1", status: "OPEN", isHandedOver: options.isHandedOver ?? false, messages: options.messages ?? [] } };
    }
    if (path.endsWith("/cart/validate")) {
      // The server hands back the variant it is willing to stand behind.
      return { data: { variantId: "9001", quantity: 1, price: "120.00", currency: "USD", title: "Cloud Pro Runner", variantTitle: "41", productUrl: "https://x" } };
    }
    return { data: {} };
  });

  const fetchMock = vi.fn(async () => ({
    ok: true,
    json: async () => ({ items: [] }),
  })) as any;
  (globalThis as any).fetch = fetchMock;

  const state = {
    api: "https://api.gotcha.co.il",
    assets: "https://app.gotcha.co.il",
    context: { pageType: "product", productHandle: "cloud-pro", locale: "en" },
    availability: "online",
    store: {
      get: (k: string) => storeData[k] ?? null,
      set: (k: string, v: string) => { storeData[k] = v; },
      del: (k: string) => { delete storeData[k]; },
    },
    post,
    shadow,
    ...(options.preview ? { preview: true } : {}),
    ...(options.resetConversation ? { resetConversation: options.resetConversation } : {}),
    ...(options.onDock ? { onDock: options.onDock } : {}),
    ...(options.addToCart ? { addToCart: options.addToCart } : {}),
    setUnread: vi.fn(),
    onOpened: vi.fn(),
    onClosed: vi.fn(),
    // The mute button is offered only when the bootstrap can actually
    // mute anything, so the widget checks for these before rendering it.
    ...(options.sounds
      ? (() => {
          let muted = false;
          return {
            visitorMuted: () => muted,
            setVisitorMuted: (v: boolean) => { muted = v; },
          };
        })()
      : {}),
    widget: {
      appearance: {
        ...{
        primaryColor: "#111827",
        contrastColor: "#ffffff",
        logoUrl: null,
        avatarUrl: null,
        launcherIcon: "chat",
        launcherPosition: "right",
        cornerRadius: 20,
        language: "en",
        direction: "auto",
        showPoweredBy: true,
        },
        ...(options.appearance ?? {}),
      },
      welcome: {
        headline: "Hi there",
        subline: "Ask us anything.",
        // An AI employee's name. The English default ("Store Assistant") is never drawn: see "the AI's name".
        assistantName: options.assistantName ?? "Maya",
        suggestedQuestions: ["Which product is right for me?"],
      },
      offline: { active: false, message: "Away", behavior: "ai", formFields: [], consentRequired: false, consentText: "" },
      features: { humanHandoff: true, productMessaging: true, addToCart: true, ...(options.features ?? {}) },
      ux: options.ux,
      ...(options.brand !== undefined ? { brand: options.brand } : {}),
    },
  };

  const factory = (window as any).__gotchaShopifyChatApp;
  const app = factory(state);
  app.open();
  await new Promise((r) => setTimeout(r, 20));
  return { app, shadow, post, fetchMock, storeData };
}

beforeEach(() => {
  document.body.innerHTML = "";
  // jsdom has no matchMedia; the widget uses it to tell phone from desktop.
  (window as any).matchMedia = vi.fn().mockImplementation((q: string) => ({
    matches: false,
    media: q,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }));
  // eslint-disable-next-line no-eval
  (0, eval)(WIDGET_SOURCE);
});

afterEach(() => {
  vi.restoreAllMocks();
  // Tests that pose as a localized storefront install this global.
  delete (window as any).Shopify;
});

// ─── Rendering ──────────────────────────────────────────────

describe("welcome polish", () => {
  function css(shadow: ShadowRoot) {
    return Array.from(shadow.querySelectorAll("style")).map((n) => n.textContent ?? "").join("\n");
  }

  // (3) The touch target and the visible control are no longer the same
  // size. 44x44 stays because it is the accessibility floor for the
  // shopper's way out; the chip you can actually see is 30px, because at
  // 44 it was the loudest thing in the hero.
  it("keeps a 44px target while the visible chip is 30px", async () => {
    const sheet = css((await boot({ messages: [], ux: hero() })).shadow);
    expect(sheet).toContain(".x,.mute{width:44px;height:44px;min-width:44px;min-height:44px;");
    expect(sheet).toContain(".x::before,.mute::before{content:'';position:absolute;width:30px;height:30px;");
    expect(sheet).toContain(".x svg,.mute svg{position:relative;width:15px;height:15px;");
  });

  it("gives the chip its own contrast over a photograph", async () => {
    // A merchant's hero can be any colour; the way out must be legible on
    // all of them without being a black disc on a pale one.
    const sheet = css((await boot({ messages: [], ux: hero() })).shadow);
    expect(sheet).toContain(".panel[data-view='welcome'][data-hero='1'] .x::before{background:rgba(15,23,42,.32);");
    expect(sheet).toContain("backdrop-filter:blur(8px)");
    // ...and stays quiet everywhere else.
    expect(sheet).toContain(".x::before,.mute::before{content:'';position:absolute;width:30px;height:30px;border-radius:50%;");
    expect(sheet).toContain("background:rgba(15,23,42,.06);");
  });

  // (4) One scale, referenced by name, instead of a number per rule.
  it("declares a single spacing scale the layout refers to", async () => {
    const sheet = css((await boot({ messages: [] })).shadow);
    expect(sheet).toContain("--s1:4px;--s2:8px;--s3:12px;--s4:16px;--s5:20px;");
    expect(sheet).toContain("--pad:16px;");
    // The rules consume the scale rather than restating pixels.
    expect(sheet).toContain(".wel{display:flex;flex-direction:column;gap:var(--s3);");
    expect(sheet).toContain(".sug{display:flex;flex-direction:column;gap:var(--s1);}");
    expect(sheet).toContain("padding:var(--pad) var(--pad) var(--s4);");
  });

  it("★ design 7: the brand's disc hangs 56px over the cover's edge, with the green dot", async () => {
    const h = await boot({ messages: [], ux: hero(), brand: { name: "Urban Supply", initial: "U" } });
    const disc = h.shadow.querySelector(".gw .disc") as HTMLElement;
    expect(disc.previousElementSibling!.className).toBe("cv");
    expect(css(h.shadow)).toContain("width:100px;height:100px;margin:-56px auto 0;");
    expect(disc.querySelector(".disc-on")).toBeTruthy();
    // No logo: the brand's wordmark, sized by its longest word (frontend-v2 brandMark/logoFit).
    expect(disc.querySelector(".disc-wm")!.textContent).toBe("URBAN SUPPLY");
    expect(disc.querySelector(".disc-wm")!.getAttribute("data-fit")).toBe("m");
  });

  it("★ one logo: the disc draws appearance.logoUrl; a legacy welcome.avatarUrl still wins; an empty one is no logo", async () => {
    const logo = await boot({ messages: [], ux: hero(), appearance: { logoUrl: "https://cdn.example.com/logo.png" } });
    expect(logo.shadow.querySelector(".disc img")!.getAttribute("src")).toBe("https://cdn.example.com/logo.png");
    const legacy = await boot({
      messages: [],
      ux: { ...hero(), welcome: { avatarUrl: "https://cdn.example.com/legacy.png" } },
      appearance: { logoUrl: "https://cdn.example.com/logo.png" },
    });
    expect(legacy.shadow.querySelector(".disc img")!.getAttribute("src")).toBe("https://cdn.example.com/legacy.png");
    // "" is not a link to this page: the wordmark, never an <img> of the storefront's own URL.
    const empty = await boot({ messages: [], ux: hero(), appearance: { logoUrl: "" }, brand: { name: "Urban Supply", initial: "U" } });
    expect(empty.shadow.querySelector(".disc img")).toBeNull();
    expect(empty.shadow.querySelector(".disc-wm")!.textContent).toBe("URBAN SUPPLY");
  });

  it("★ a Hebrew wordmark is never letter-spaced; a Latin one keeps its tracking", async () => {
    const he = await boot({ messages: [], ux: hero(), brand: { name: "נועה", initial: "נ" } });
    const mark = he.shadow.querySelector(".disc-wm")!;
    expect(mark.textContent).toBe("נועה");
    expect(mark.getAttribute("data-script")).toBe("rtl");
    expect(css(he.shadow)).toContain(".disc-wm[data-script='rtl']{letter-spacing:0;}");
    const latin = await boot({ messages: [], ux: hero(), brand: { name: "Urban Supply", initial: "U" } });
    expect(latin.shadow.querySelector(".disc-wm")!.hasAttribute("data-script")).toBe(false);
  });

  it("★ design 7 opens on the questions: no title, the assistant's name under the disc", async () => {
    const h = await boot({ messages: [] });
    expect(h.shadow.querySelector(".wel-h")).toBeNull();
    expect(h.shadow.textContent).not.toContain("Hi there");
    expect(h.shadow.querySelector(".disc-nm")!.textContent).toBe("Maya");
  });

  it("gives the subtitle a measure so it breaks where a person would", async () => {
    expect(css((await boot({ messages: [] })).shadow)).toContain("max-width:34ch;");
  });

  // (5) Compact suggestions.
  it("sizes suggested questions compactly", async () => {
    const sheet = css((await boot({ messages: [] })).shadow);
    expect(sheet).toContain("border-radius:11px;padding:9px 12px;font:inherit;font-size:13.5px;line-height:1.35;");
    // Still a usable target.
    expect(sheet).toContain("min-height:38px;");
  });

  // (6) A long question wraps rather than being clipped or ellipsised.
  it("lets a long question wrap instead of clipping it", async () => {
    const sheet = css((await boot({ messages: [] })).shadow);
    expect(sheet).not.toMatch(/\.sug-b\{[^}"]*white-space:nowrap/);
    expect(sheet).not.toMatch(/\.sug-b\{[^}"]*text-overflow:ellipsis/);
    // align-items:center rather than a fixed height, so two lines fit.
    expect(sheet).toContain("display:flex;align-items:center;");
  });

  it("collapses a fourth question behind a quiet toggle", async () => {
    const h = await boot({
      messages: [],
      ux: { welcome: { suggestedQuestions: ["one", "two", "three", "four", "five"] } },
    });
    const shown = () => Array.from(h.shadow.querySelectorAll(".sug-b")).filter((b) => !(b as HTMLElement).hidden);
    expect(shown()).toHaveLength(3);

    const more = h.shadow.querySelector(".sug-more") as HTMLButtonElement;
    expect(more).toBeTruthy();
    expect(more.textContent).toBe("Show 2 more");

    more.click();
    // All of them reachable, and the toggle gets out of the way.
    expect(shown()).toHaveLength(5);
    expect(h.shadow.querySelector(".sug-more")).toBeNull();
  });

  it("shows no toggle when everything already fits", async () => {
    const h = await boot({ messages: [], ux: { welcome: { suggestedQuestions: ["one", "two", "three"] } } });
    expect(h.shadow.querySelector(".sug-more")).toBeNull();
    expect(h.shadow.querySelectorAll(".sug-b")).toHaveLength(3);
  });

  // (8, 9) Composer.
  it("defaults the composer to one line and bounds its growth", async () => {
    const sheet = css((await boot({ messages: [] })).shadow);
    expect(sheet).toContain("min-height:38px;");
    expect(sheet).toContain("max-height:104px;");
    expect(sheet).toContain(".ft{border-top:1px solid #f0f3f7;padding:var(--s2) var(--s3);");
    expect(sheet).toContain(".snd{width:38px;height:38px;");
  });

  it("keeps the composer a flex sibling of the scroll region, never an overlay", async () => {
    // An absolutely-positioned composer is how content ends up trapped
    // underneath it.
    const sheet = css((await boot({ messages: [] })).shadow);
    expect(sheet).toContain(".ft{border-top:1px solid #f0f3f7;");
    expect(sheet).toMatch(/\.ft\{[^}"]*(?!position:absolute)/);
    expect(sheet).toContain("flex:0 0 auto;}");
    expect(sheet).toContain(".bd{flex:1 1 auto;min-height:0;overflow-y:auto;");
  });

  it("respects the iOS safe area at the bottom of the composer", async () => {
    expect(css((await boot({ messages: [] })).shadow)).toContain("padding-bottom:calc(var(--s2) + env(safe-area-inset-bottom));");
  });

  // (10) Footer.
  it("keeps the footer row thin", async () => {
    const sheet = css((await boot({ messages: [] })).shadow);
    expect(sheet).toContain(".sub{display:flex;align-items:center;justify-content:space-between;gap:var(--s2);margin-top:var(--s1);}");
    expect(sheet).toContain(".pw{font-size:10.5px;");
    expect(sheet).toContain("font-size:11.5px;color:#64748b;");
  });

  // (13) The accent is the merchant's, and it lands on interaction rather
  // than on every border at rest.
  it("threads the merchant's accent through the interactive states", async () => {
    const h = await boot({ messages: [] });
    const sheet = css(h.shadow);
    // #111827 is this fixture's configured primaryColor.
    expect(sheet).toContain(".sug-b:hover{border-color:#111827;background:#1118270b;");
    expect(sheet).toContain(".snd{width:38px;height:38px;flex:0 0 auto;border-radius:10px;border:0;background:#111827;");
    expect(sheet).toContain(".ta:focus{outline:none;border-color:#111827;");
    // Neutral borders stay neutral and quiet.
    expect(sheet).toContain("border:1px solid #e8edf3;");
  });

  it("uses no hardcoded brand colour for the accent", async () => {
    // A different merchant, a different accent, everywhere it matters.
    const h = await boot({ messages: [], appearance: { primaryColor: "#7c3aed", contrastColor: "#ffffff" } });
    const sheet = css(h.shadow);
    expect(sheet).toContain("background:#7c3aed;");
    expect(sheet).toContain(".sug-b:hover{border-color:#7c3aed;");
    expect(sheet).not.toContain("#111827");
  });

  // (18) RTL.
  it("mirrors the close control and the toggle for RTL", async () => {
    const h = await boot({ messages: [], appearance: { language: "he", direction: "rtl" } });
    const sheet = css(h.shadow);
    expect(sheet).toContain("position:absolute;top:var(--s2);left:var(--s2);");
    // The toggle is NOT flipped by hand any more. In a COLUMN flex
    // container `align-self` runs along the inline axis, so `flex-start`
    // already resolves to the right in RTL; flipping it here as well was
    // a double flip that put the toggle opposite the questions it belongs
    // to. Asserting the un-flipped value is what keeps it un-flipped.
    expect(sheet).toContain(".sug-more{align-self:flex-start;");
    expect(sheet).not.toContain(".sug-more{align-self:flex-end;");
  });

  // (19) Every hero media type still lays out.
  for (const mediaType of ["image", "gif", "video"] as const) {
    it(`lays out a ${mediaType} cover at design 7's 168px, whatever height was configured`, async () => {
      const url = mediaType === "video" ? "https://cdn.example.com/c.mp4" : "https://cdn.example.com/h.jpg";
      const h = await boot({ messages: [], ux: { hero: { mediaType, mediaUrl: url, height: 124, mobileHeight: 108 } } });
      expect(h.shadow.querySelector(".cv")).toBeTruthy();
      expect(css(h.shadow)).toContain(".cv{position:relative;height:168px;");
      expect(h.shadow.querySelector(mediaType === "video" ? "video.cv-m" : "img.cv-m")).toBeTruthy();
    });
  }
});

describe("panel layout", () => {
  // The storefront panel is 640px tall. Every pixel the chrome takes is a
  // pixel the conversation does not get, and the welcome screen was
  // spending ~72px on a header that named an assistant the shopper had
  // not spoken to yet, above a 10px white gap, above the hero.
  function css(shadow: ShadowRoot) {
    return Array.from(shadow.querySelectorAll("style")).map((n) => n.textContent ?? "").join("\n");
  }

  it("gives the welcome screen no conversation header at all - when a hero owns the top edge", async () => {
    const { shadow } = await boot({ messages: [], ux: hero() });
    expect(shadow.querySelector(".panel")!.getAttribute("data-view")).toBe("welcome");
    expect(shadow.querySelector(".panel")!.getAttribute("data-hero")).toBe("1");
    expect(css(shadow)).toContain(".panel[data-view='welcome'][data-hero='1'] .hd{display:none;}");
  });

  it("★ a welcome with no image still has its cover, in the cover colour; the header waits for the conversation", async () => {
    // Design 7 always draws the cover: the plain colour stands in for a
    // missing image, so the tools on it are never on a bare strip.
    const { shadow } = await boot({ messages: [] });
    const panel = shadow.querySelector(".panel")!;
    expect(panel.getAttribute("data-view")).toBe("welcome");
    expect(panel.getAttribute("data-hero")).toBe("1");
    expect(shadow.querySelector(".cv")).toBeTruthy();
    expect(shadow.querySelector(".cv-m")).toBeNull();
    expect(css(shadow)).toContain("background:#F1ECE8;");
    expect(css(shadow)).toContain(".panel[data-look='gotcha'][data-view='welcome'] .hd{display:none;}");
  });

  it("gives the welcome screen a floor as well as a ceiling", async () => {
    // Hugging the content is right WITH a hero; without one the same rule
    // collapsed the card to about half its height, which reads as broken.
    const sheet = css((await boot({ messages: [] })).shadow);
    expect(sheet).toContain("min-height:min(430px, calc(100vh - 120px))");
    expect(sheet).toContain("max-height:min(640px, calc(100vh - 120px))");
  });

  it("switches to the conversation view once there are messages", async () => {
    const now = new Date().toISOString();
    const { shadow } = await boot({
      messages: [{ id: "a", direction: "OUTBOUND", body: "hello", messageType: "text", author: "A", authorKind: "ai", createdAt: now, commerce: null }],
    });
    expect(shadow.querySelector(".panel")!.getAttribute("data-view")).toBe("conversation");
    expect(shadow.querySelector(".hd")).toBeTruthy();
  });

  it("keeps the conversation header compact", async () => {
    // 44px of chrome, not 72. The avatar shrinks with it.
    const { shadow } = await boot({ messages: [] });
    const sheet = css(shadow);
    expect(sheet).toContain("min-height:44px;max-height:48px;");
    expect(sheet).toContain(".hd-av{width:30px;height:30px;");
  });

  it("truncates a long assistant name instead of wrapping the header", async () => {
    const { shadow } = await boot({ messages: [] });
    expect(css(shadow)).toContain("text-overflow:ellipsis;");
  });

  it("removes the white gap above the hero", async () => {
    // The gap was .wel's own padding-top surviving the hero's negative
    // margin. In the welcome view the hero owns the panel's top edge.
    const sheet = css((await boot({ messages: [], ux: hero() })).shadow);
    expect(sheet).toContain(".panel[data-view='welcome'][data-hero='1'] .bd{padding-top:0;}");
    expect(sheet).toContain(".panel[data-view='welcome'][data-hero='1'] .wel{padding-top:0;}");
    expect(sheet).toContain(".panel[data-view='welcome'][data-hero='1'] .hero{margin-top:0;");
  });

  it("takes the caret on open, but never in a preview", async () => {
    // The settings editor rebuilds this widget on every keystroke. Focusing
    // the composer here pulled the merchant's caret out of the field they
    // were typing in, one character at a time, so they had to click back
    // into the box per letter.
    const live = await boot({ messages: [] });
    await new Promise((r) => setTimeout(r, 120));
    const focusedLive = live.shadow.activeElement;

    document.body.innerHTML = "";
    const preview = await boot({ messages: [], preview: true });
    const before = preview.shadow.activeElement;
    await new Promise((r) => setTimeout(r, 120));

    expect(focusedLive).not.toBeNull();
    expect(preview.shadow.activeElement).toBe(before);
  });

  it("hangs the tools - minimise last - off the panel, not the header", async () => {
    // Otherwise hiding the header in the welcome view would take the only
    // way out with it.
    const { shadow } = await boot({ messages: [], ux: hero() });
    const x = shadow.querySelector('[data-act="close"]')!;
    const tools = x.parentElement as HTMLElement;
    expect(tools.className).toBe("tools");
    expect((tools.parentElement as HTMLElement).className).toContain("panel");
    expect(tools.lastElementChild).toBe(x);
  });

  it("does not stack the mute button on top of the close button", async () => {
    // They look identical and must not be positioned identically. Sharing
    // one class meant sharing `position:absolute`, which put the mute
    // button exactly on the close button on a live storefront.
    const h = await boot({
      messages: [],
      ux: { sounds: { enabled: true } },
      sounds: true,
    });
    const sheet = css(h.shadow);
    // The look is shared...
    expect(sheet).toContain(".x,.mute{width:44px;height:44px;");
    expect(sheet).toContain(".x::before,.mute::before{content:'';position:absolute;width:30px;height:30px;");
    // ...the placement is not. Only the close button leaves the flow.
    expect(sheet).toContain(".x{position:absolute;top:var(--s2);");
    expect(sheet).toContain(".mute{flex:0 0 auto;}");
    expect(sheet).not.toMatch(/\.mute\{[^}"]*position:absolute/);
  });

  it("reserves the close button's corner with logical padding", async () => {
    // A physical `padding-right` reserves the wrong corner in RTL, where
    // the close button is on the left - which is how the mute button ended
    // up underneath it again in Hebrew.
    const sheet = css((await boot({ messages: [] })).shadow);
    expect(sheet).toContain("padding-block:6px;padding-inline:14px 56px;");
    expect(sheet).not.toContain("padding:6px 56px 6px 14px");
  });

  it("gives the mute button its own stable hook", async () => {
    const h = await boot({ messages: [], ux: { sounds: { enabled: true } }, sounds: true });
    const mute = h.shadow.querySelector('[data-act="mute"]');
    const close = h.shadow.querySelector('[data-act="close"]');
    expect(mute).toBeTruthy();
    expect(close).toBeTruthy();
    expect(mute).not.toBe(close);
    // A verification script once clicked mute believing it was close.
    expect((mute as HTMLElement).className).not.toContain("x");
  });

  it("still closes from the welcome screen, where there is no header", async () => {
    const { shadow } = await boot({ messages: [], ux: hero() });
    const panel = shadow.querySelector(".panel") as HTMLElement;
    (shadow.querySelector('[data-act="close"]') as HTMLElement).click();
    expect(panel.getAttribute("data-state")).toBe("closed");
    expect(panel.hidden).toBe(true);
  });

  it("declares the close button's position exactly once", async () => {
    // Two `.x{...}` blocks in one stylesheet is not a style nit: the
    // second one said `position:relative`, which put a 44px close button
    // into the panel's column flow and opened a white gap above the hero.
    const sheet = css((await boot({ messages: [] })).shadow);
    const positions = (sheet.match(/\.x\{[^}]*position:/g) ?? []).length;
    expect(positions).toBe(1);
    expect(sheet).toContain("position:absolute;top:var(--s2);");
  });

  it("sizes the header with border-box so min-height means what it says", async () => {
    // Without it, min-height:44 plus padding and a border measured 57px.
    expect(css((await boot({ messages: [] })).shadow)).toContain("box-sizing:border-box;border-bottom:1px solid #eef1f5;min-height:44px;");
  });

  it("leaves room below the last suggestion so the composer cannot cover it", async () => {
    expect(css((await boot({ messages: [] })).shadow)).toContain("padding:var(--pad) var(--pad) var(--s4);");
  });
});

describe("welcome state", () => {
  it("shows a monogram when the merchant has not uploaded a logo", async () => {
    // A solid block of brand colour reads as a broken image.
    const { shadow } = await boot();
    const avatar = shadow.querySelector(".hd-av")!;
    expect(avatar.tagName).toBe("DIV");
    expect(avatar.textContent).toBe("M");
  });

  it("★ the AI's name: the employee's name, else the store's; never the English default (Supervisor, 15.12)", async () => {
    const now = new Date().toISOString();
    const reply = { id: "a", direction: "OUTBOUND", body: "one", messageType: "text", author: "Store Assistant", authorKind: "ai", createdAt: now, commerce: null };
    // Nothing named: the store's name, in the header, the panel's label and above the reply.
    const a = await boot({ messages: [reply], assistantName: "Store Assistant", brand: { name: "Pandora", initial: "P" } });
    expect(a.shadow.querySelector(".hd-nm")!.textContent).toBe("Pandora");
    expect(a.shadow.querySelector(".panel")!.getAttribute("aria-label")).toBe("Pandora");
    expect(Array.from(a.shadow.querySelectorAll(".who")).map((n) => n.textContent)).toEqual(["Pandora"]);
    expect(a.shadow.textContent).not.toContain("Store Assistant");
    // A name the server sends on the reply itself wins.
    document.body.innerHTML = "";
    const b = await boot({ messages: [{ ...reply, author: "מיה" }], assistantName: "Store Assistant", brand: { name: "Pandora", initial: "P" } });
    expect(Array.from(b.shadow.querySelectorAll(".who")).map((n) => n.textContent)).toEqual(["מיה"]);
    // No name and no store name: no label at all, never the default.
    document.body.innerHTML = "";
    const c = await boot({ messages: [reply], assistantName: "Store Assistant" });
    expect(c.shadow.querySelectorAll(".who")).toHaveLength(0);
    expect(c.shadow.querySelector(".panel")!.getAttribute("aria-label")).toBe("Chat");
    expect(c.shadow.textContent).not.toContain("Store Assistant");
  });

  it("labels only the first message of a run", async () => {
    // Repeating the assistant's name above every consecutive bubble
    // reads like several different people talking.
    const now = new Date().toISOString();
    const { shadow } = await boot({
      messages: [
        { id: "a", direction: "OUTBOUND", body: "one", messageType: "text", author: "Store Assistant", authorKind: "ai", createdAt: now, commerce: null },
        { id: "b", direction: "OUTBOUND", body: "two", messageType: "text", author: "Store Assistant", authorKind: "ai", createdAt: now, commerce: null },
        { id: "c", direction: "OUTBOUND", body: "three", messageType: "text", author: "dana", authorKind: "agent", createdAt: now, commerce: null },
      ],
    });
    const names = Array.from(shadow.querySelectorAll(".who")).map((n) => n.textContent);
    // The server's default author on an AI reply reads as the AI employee's name.
    expect(names).toEqual(["Maya", "dana"]);
  });

  it("renders the assistant's name and the suggested questions", async () => {
    const { shadow } = await boot();
    const text = shadow.textContent ?? "";
    expect(text).toContain("Which product is right for me?");
    expect(text).toContain("Maya");
  });

  it("marks the panel as a dialog with the assistant's name", async () => {
    const { shadow } = await boot();
    const panel = shadow.querySelector(".panel")!;
    expect(panel.getAttribute("role")).toBe("dialog");
    expect(panel.getAttribute("aria-label")).toBe("Maya");
    expect(panel.getAttribute("dir")).toBe("ltr");
  });

  it("switches to RTL for Hebrew", async () => {
    const { shadow } = await boot();
    // Re-boot with Hebrew: direction follows language when set to auto.
    document.body.innerHTML = "";
    const host = document.createElement("div");
    document.body.appendChild(host);
    const rtlShadow = host.attachShadow({ mode: "open" });
    const factory = (window as any).__gotchaShopifyChatApp;
    factory({
      api: "x", assets: "y", context: {}, availability: "online",
      store: { get: () => null, set: () => {}, del: () => {} },
      post: vi.fn(async () => ({ data: {} })),
      shadow: rtlShadow,
      widget: {
        appearance: { primaryColor: "#000000", contrastColor: "#ffffff", launcherPosition: "right", cornerRadius: 16, language: "he", direction: "auto", showPoweredBy: false },
        welcome: { headline: "שלום", subline: "", assistantName: "עוזר", suggestedQuestions: [] },
        offline: { active: false, message: "", behavior: "ai", formFields: [] },
        features: { humanHandoff: true, productMessaging: true, addToCart: true },
      },
    });
    expect(rtlShadow.querySelector(".panel")!.getAttribute("dir")).toBe("rtl");
    expect(rtlShadow.textContent).toContain("עוזר");
    expect(shadow).toBeTruthy();
  });

  it("hides the human-handoff link when the merchant disabled it", async () => {
    const { shadow } = await boot({ features: { humanHandoff: false } });
    const link = shadow.querySelector(".lnk") as HTMLElement;
    expect(link.hidden).toBe(true);
  });

  /*
   * ★★ "Talk to a person" says "connecting you" only when the handover
   * happened (2026-10-26). The website widget's adapter answered /handoff
   * locally with an empty success, so the visitor was told and nobody was.
   */
  describe("★★ talk to a person: handed over only when the server said so", () => {
    const press = async (h: Harness) => {
      (h.shadow.querySelector(".lnk") as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 20));
      return h.shadow.querySelector(".banner") as HTMLElement;
    };
    const answering = (h: Harness, handoff: () => Promise<unknown>) => {
      const original = h.post.getMockImplementation()!;
      h.post.mockImplementation((path: string, ...rest: unknown[]) =>
        path.endsWith("/handoff") ? handoff() : original(path, ...rest),
      );
    };

    it("handed over: the banner says the team is being connected", async () => {
      const h = await boot();
      answering(h, async () => ({ data: { handedOver: true } }));
      const banner = await press(h);
      expect(h.post.mock.calls.some(([p]) => String(p).endsWith("/handoff"))).toBe(true);
      expect(banner.hidden).toBe(false);
      expect(banner.getAttribute("data-kind")).toBe("info");
      expect(banner.textContent).toBe("Connecting you with someone from the team…");
    });

    it.each([
      ["403 (the button is off)", 403],
      ["404 (not this visitor's session)", 404],
    ])("★★ %s: the widget's error, never \"connecting you\"", async (_name, status) => {
      const h = await boot();
      answering(h, async () => {
        throw Object.assign(new Error("refused"), { status });
      });
      const banner = await press(h);
      expect(banner.hidden).toBe(false);
      expect(banner.getAttribute("data-kind")).toBe("err");
      expect(banner.textContent).toBe("Something went wrong. Try again.");
      expect(banner.textContent).not.toContain("Connecting you");
    });

    it("pressing again clears the error before it asks", async () => {
      const h = await boot();
      answering(h, async () => {
        throw new Error("refused");
      });
      await press(h);
      answering(h, async () => ({ data: { handedOver: true } }));
      const banner = await press(h);
      expect(banner.getAttribute("data-kind")).toBe("info");
    });
  });
});

// ─── Typing after a hand-over (Omer, 28.11) ─────────────────

describe("★★ once a person has the conversation, nothing says the bot is typing", () => {
  const dots = (h: Harness) => h.shadow.querySelector(".skb");
  const status = (h: Harness) => (h.shadow.querySelector(".hd-st span:last-child") as HTMLElement).textContent;
  const send = async (h: Harness, text: string) => {
    (h.shadow.querySelector("textarea") as HTMLTextAreaElement).value = text;
    h.shadow.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));
  };
  const history = [
    { id: "m1", direction: "INBOUND", body: "hi", messageType: "text", author: null, authorKind: "visitor", createdAt: "2026-11-28T17:00:00.000Z", commerce: null },
    { id: "m2", direction: "OUTBOUND", body: "Hello!", messageType: "text", author: null, authorKind: "ai", createdAt: "2026-11-28T17:00:05.000Z", commerce: null },
  ];

  it("with the bot: a message draws the waiting rows; the header keeps its subtitle (the control; demo2 15.12)", async () => {
    const h = await boot({ messages: history });
    await send(h, "one more question");
    expect(dots(h)).not.toBeNull();
    // The line in the chat says what the bot is doing; "Typing…" beside it said it twice.
    expect(status(h)).toBe("Replies right away");
  });

  it("★★ after \"talk to a person\": the next message draws no dots and no \"Typing…\"", async () => {
    const h = await boot({ messages: history });
    const original = h.post.getMockImplementation()!;
    h.post.mockImplementation((p: string, ...rest: unknown[]) =>
      String(p).endsWith("/handoff") ? Promise.resolve({ data: { handedOver: true } }) : original(p, ...rest),
    );
    (h.shadow.querySelector(".lnk") as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 20));
    await send(h, "are you there?");
    expect(dots(h)).toBeNull();
    expect(status(h)).toBe("Replies right away");
  });

  it("★★ a conversation the server says is with a person: no dots after a message", async () => {
    const h = await boot({ messages: history, isHandedOver: true });
    await send(h, "hello?");
    expect(h.post.mock.calls.some(([p]) => String(p).endsWith("/message"))).toBe(true);
    expect(dots(h)).toBeNull();
    expect(status(h)).toBe("Replies right away");
  });

  it("★★ the dots already showing go when a poll finds the conversation with a person", async () => {
    const h = await boot({ messages: history });
    // The poll after a send (1.5 s): the server says a person has it, with no new message.
    h.fetchMock.mockImplementation(async () => ({
      ok: true,
      json: async () => ({ data: { conversationId: "conv1", status: "WAITING", isHandedOver: true, messages: [] } }),
    }));
    await send(h, "still there?");
    expect(dots(h)).not.toBeNull();
    await new Promise((r) => setTimeout(r, 1700));
    expect(dots(h)).toBeNull();
    expect(status(h)).toBe("Replies right away");
  });
});

// ─── Escaping ───────────────────────────────────────────────

describe("untrusted content never becomes markup", () => {
  it("renders a hostile message body as text", async () => {
    // (case 52) The widget builds DOM from element factories; there is no
    // innerHTML interpolation anywhere for it to escape into.
    const { shadow } = await boot({
      messages: [
        { id: "m1", direction: "INBOUND", body: "<img src=x onerror=alert(1)>", messageType: "text", author: null, authorKind: "visitor", createdAt: new Date().toISOString(), commerce: null },
      ],
    });
    const bubble = shadow.querySelector(".bub")!;
    expect(bubble.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(shadow.querySelector("img[onerror]")).toBeNull();
  });

  it("renders a hostile product title as text", async () => {
    const { shadow } = await boot({
      messages: [
        {
          id: "m2",
          direction: "OUTBOUND",
          body: "here",
          messageType: "shopify_product",
          author: "Store Assistant",
          authorKind: "ai",
          createdAt: new Date().toISOString(),
          commerce: { addToCartEnabled: true, products: [makeProduct({ title: "<script>alert(1)</script>Shoe" })] },
        },
      ],
    });
    expect(shadow.querySelector("script")).toBeNull();
    expect(shadow.textContent).toContain("<script>alert(1)</script>Shoe");
  });

  it("refuses a javascript: product url", async () => {
    // (case 53)
    const { shadow } = await boot({
      messages: [
        {
          id: "m3",
          direction: "OUTBOUND",
          body: "here",
          messageType: "shopify_product",
          author: "AI",
          authorKind: "ai",
          createdAt: new Date().toISOString(),
          // eslint-disable-next-line no-script-url
          commerce: { addToCartEnabled: true, products: [makeProduct({ productUrl: "javascript:alert(1)" })] },
        },
      ],
    });
    // Every way to the product: the picture and the title. None may carry the script.
    const links = Array.from(shadow.querySelectorAll(".card-lk, .card-ti")) as HTMLElement[];
    expect(links).toHaveLength(2);
    links.forEach((l) => expect(l.getAttribute("href")).toBeNull());
    expect(shadow.querySelector("[href^='javascript' i]")).toBeNull();
  });
});

// ─── Product card behaviour ─────────────────────────────────

describe("product card", () => {
  async function cardHarness(product = makeProduct()) {
    return await boot({
      messages: [
        {
          id: "p1",
          direction: "OUTBOUND",
          body: "This one",
          messageType: "shopify_product",
          author: "Store Assistant",
          authorKind: "ai",
          createdAt: new Date().toISOString(),
          commerce: { addToCartEnabled: true, products: [product] },
        },
      ],
    });
  }

  it("does not pick a variant for a product that has real options", async () => {
    // (case 25) Add to Cart stays disabled until the shopper chooses.
    const { shadow } = await cardHarness();
    const add = Array.from(shadow.querySelectorAll("button")).find((b) => b.textContent === "Add to cart") as HTMLButtonElement;
    expect(add.disabled).toBe(true);
  });

  it("enables Add to Cart once an available option is chosen", async () => {
    const { shadow } = await cardHarness();
    choose(shadow, "41");
    const add = Array.from(shadow.querySelectorAll("button")).find((b) => b.textContent === "Add to cart") as HTMLButtonElement;
    expect(add.disabled).toBe(false);
  });

  it("disables a sold-out option instead of hiding it", async () => {
    // (case 26)
    const { shadow } = await cardHarness();
    const option = optionNamed(shadow, "42")!;
    expect(option.disabled).toBe(true);
    expect(option.textContent).toBe("42 (Sold out)");
  });

  it("no Add to Cart on a card nothing can be bought from (Smoovee 4057: variable, no variants read, available false)", async () => {
    const broken = makeProduct({ available: false, selectedVariantId: null, optionNames: ["Color"], variants: [] });
    const { shadow } = await cardHarness(broken);
    expect(Array.from(shadow.querySelectorAll("button")).some((b) => b.textContent === "Add to cart")).toBe(false);
    expect(Array.from(shadow.querySelectorAll("a")).some((a) => a.textContent === "View product")).toBe(true);
  });

  it("no Add to Cart when every option is sold out", async () => {
    const soldOut = makeProduct({
      available: false,
      variants: [
        { variantId: "9001", title: "41", price: "120.00", compareAtPrice: null, available: false, options: ["41"], requiresSellingPlan: false },
        { variantId: "9002", title: "42", price: "120.00", compareAtPrice: null, available: false, options: ["42"], requiresSellingPlan: false },
      ],
    });
    const { shadow } = await cardHarness(soldOut);
    expect(Array.from(shadow.querySelectorAll("button")).some((b) => b.textContent === "Add to cart")).toBe(false);
  });

  it("auto-selects the only variant of a single-variant product", async () => {
    const single = makeProduct({
      optionNames: [],
      variants: [{ variantId: "9001", title: "Default", price: "120.00", compareAtPrice: null, available: true, options: [], requiresSellingPlan: false }],
    });
    const { shadow } = await cardHarness(single);
    const add = Array.from(shadow.querySelectorAll("button")).find((b) => b.textContent === "Add to cart") as HTMLButtonElement;
    expect(add.disabled).toBe(false);
  });

  it("keeps Add to Cart out entirely when the plan or channel disallows it", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: "open" });
    const factory = (window as any).__gotchaShopifyChatApp;
    factory({
      api: "x", assets: "y", context: {}, availability: "online",
      store: { get: () => null, set: () => {}, del: () => {} },
      post: vi.fn(async () => ({ data: {} })),
      shadow,
      widget: {
        appearance: { primaryColor: "#000000", contrastColor: "#ffffff", launcherPosition: "right", cornerRadius: 16, language: "en", direction: "ltr", showPoweredBy: false },
        welcome: { headline: "Hi", subline: "", assistantName: "A", suggestedQuestions: [] },
        offline: { active: false, message: "", behavior: "ai", formFields: [] },
        features: { humanHandoff: true, productMessaging: false, addToCart: false },
      },
    });
    expect(Array.from(shadow.querySelectorAll("button")).some((b) => b.textContent === "Add to cart")).toBe(false);
  });

  it("lazy-loads product images", async () => {
    const { shadow } = await cardHarness();
    const img = shadow.querySelector(".card-im") as HTMLImageElement;
    expect(img.getAttribute("loading")).toBe("lazy");
  });

  it("shows the sale badge and struck-through original price", async () => {
    const { shadow } = await cardHarness();
    expect(shadow.querySelector(".pr-was")).toBeTruthy();
    // On the picture's corner since 03.12 (widget-async-parity.test.ts).
    expect(shadow.querySelector(".card-off")!.textContent).toBe("20% off");
  });

  // Smoovee 2026-11-14 21:26: the store prices by rules at render time, its
  // pages could not be read, and the full price was shown during a 37% sale.
  // Such a card carries priceOnSite and no number: the link says where it is.
  it("a price the store sets on its site: no number, no sale badge, a link to the product", async () => {
    const product = makeProduct({
      price: null, compareAtPrice: null, priceOnSite: true,
      variants: [{ variantId: "9001", title: "Default", price: null, compareAtPrice: null, available: true, options: [], requiresSellingPlan: false }],
      optionNames: [],
    });
    const { shadow } = await cardHarness(product);
    const site = shadow.querySelector(".pr-site") as HTMLAnchorElement;
    expect(site).toBeTruthy();
    expect(site.textContent).toBe("Current price on the site");
    expect(site.getAttribute("href")).toBe(`https://${SHOP}/products/cloud-pro`);
    expect(shadow.querySelector(".card-pr .pr")).toBeNull();
    expect(shadow.querySelector(".pr-was")).toBeNull();
    expect(shadow.querySelector(".card-off")).toBeNull();
    expect(shadow.querySelector(".card-pr")!.textContent).not.toMatch(/\$|120/);
  });

  // 2026-11-23: an in-stock WooCommerce product with no price (price on
  // request) came as available:false and read "Sold out". The server now
  // sends it in stock and not cartable (requiresSellingPlan), the shape
  // projectWooCommerce emits; this bundle must show neither label nor button.
  it("price on request: in stock, not cartable: no Sold out, no Add to Cart, no number", async () => {
    const product = makeProduct({
      price: null, compareAtPrice: null, available: true, optionNames: [], selectedVariantId: "9001",
      variants: [{ variantId: "9001", title: "Default", price: null, compareAtPrice: null, available: true, options: [], requiresSellingPlan: true }],
    });
    const { shadow } = await cardHarness(product);
    expect(shadow.querySelector(".tag-out")).toBeNull();
    expect(Array.from(shadow.querySelectorAll("button")).some((b) => b.textContent === "Add to cart")).toBe(false);
    expect(shadow.querySelector(".card-pr")!.textContent).not.toMatch(/\d/);
  });

  // Card task 2026-12-09 (Backend 6f670ba54, 8c0d4bbb8): a variable product's
  // lowest price comes with priceFrom, and a colour variant with swatch.hex.
  const ranged = (extra: Record<string, any> = {}) =>
    makeProduct({
      price: "80.00", compareAtPrice: null, priceFrom: true, optionNames: ["Colour"],
      variants: [
        { variantId: "9001", title: "Red", price: "80.00", compareAtPrice: null, available: true, options: ["Red"], requiresSellingPlan: false, swatch: { hex: "#C0392B" } },
        { variantId: "9002", title: "Navy", price: "95.00", compareAtPrice: null, available: true, options: ["Navy"], requiresSellingPlan: false, swatch: { hex: "url(x)" } },
        { variantId: "9003", title: "Print", price: "95.00", compareAtPrice: null, available: true, options: ["Print"], requiresSellingPlan: false },
      ],
      ...extra,
    });

  it("★ priceFrom: the word before the lowest price, one group; gone once a variant is chosen", async () => {
    const { shadow } = await cardHarness(ranged());
    const group = shadow.querySelector(".card-pr .pr-from-g") as HTMLElement;
    expect(group).toBeTruthy();
    expect(group.querySelector(".pr-from")!.textContent).toBe("From");
    expect(group.querySelector(".pr")!.textContent).toMatch(/80/);
    expect(group.getAttribute("dir")).toBe("ltr");
    swatch(shadow, "Navy").click();
    expect(shadow.querySelector(".pr-from")).toBeNull();
    expect(shadow.querySelector(".card-pr .pr")!.textContent).toMatch(/95/);
  });

  it("★ a chosen variant on sale: its exact price, its own strike and badge; before it, From and no strike (Backend 720e84cd7)", async () => {
    const { shadow } = await cardHarness(ranged({
      variants: [
        { variantId: "9001", title: "Red", price: "80.00", compareAtPrice: null, available: true, options: ["Red"], requiresSellingPlan: false },
        { variantId: "9002", title: "Navy", price: "76.00", compareAtPrice: "95.00", available: true, options: ["Navy"], requiresSellingPlan: false },
      ],
    }));
    expect(shadow.querySelector(".pr-from")).toBeTruthy();
    expect(shadow.querySelector(".pr-was")).toBeNull();
    expect(shadow.querySelector(".card-off")).toBeNull();
    swatch(shadow, "Navy").click();
    expect(shadow.querySelector(".pr-from")).toBeNull();
    expect(shadow.querySelector(".card-pr .pr")!.textContent).toMatch(/76/);
    expect(shadow.querySelector(".pr-was")!.textContent).toMatch(/95/);
    expect(shadow.querySelector(".card-off")!.textContent).toMatch(/20/);
    // And back to one that is not on sale: no strike, no badge.
    swatch(shadow, "Red").click();
    expect(shadow.querySelector(".pr-was")).toBeNull();
    expect(shadow.querySelector(".card-off")).toBeNull();
  });

  it("★ a chosen variant not on sale never wears the product's \"was\" (a false sale)", async () => {
    const { shadow } = await cardHarness(makeProduct({
      price: "180.00", compareAtPrice: "227.00", optionNames: ["Size"],
      variants: [
        { variantId: "9101", title: "S", price: "180.00", compareAtPrice: "227.00", available: true, options: ["S"], requiresSellingPlan: false },
        { variantId: "9102", title: "M", price: "200.00", compareAtPrice: null, available: true, options: ["M"], requiresSellingPlan: false },
      ],
    }));
    choose(shadow, "M");
    expect(shadow.querySelector(".card-pr .pr")!.textContent).toMatch(/200/);
    expect(shadow.querySelector(".pr-was")).toBeNull();
    expect(shadow.querySelector(".card-off")).toBeNull();
  });

  it("★ in Hebrew: the Hebrew word, and the group reads right to left", async () => {
    const { shadow } = await boot({
      appearance: { language: "he", direction: "rtl" },
      messages: [
        { id: "p1", direction: "OUTBOUND", body: "זה", messageType: "shopify_product", author: "x", authorKind: "ai",
          createdAt: new Date().toISOString(), commerce: { addToCartEnabled: true, products: [ranged()] } },
      ],
    });
    const group = shadow.querySelector(".card-pr .pr-from-g") as HTMLElement;
    expect(group.getAttribute("dir")).toBe("rtl");
    expect(group.querySelector(".pr-from")!.textContent).toBe("החל מ־");
    // The word first in the group, so in rtl it sits to the right of the price.
    expect(group.firstElementChild!.className).toBe("pr-from");
  });

  it("no priceFrom (or false): no word", async () => {
    for (const priceFrom of [undefined, false]) {
      const { shadow } = await cardHarness(ranged({ priceFrom }));
      expect(shadow.querySelector(".pr-from")).toBeNull();
      expect(shadow.querySelector(".card-pr .pr")!.textContent).toMatch(/80/);
    }
  });

  it("★ swatch.hex: one row of round dots; a colour with no plain hex is a neutral dot named by its label (Omer, 15.12)", async () => {
    const { shadow } = await cardHarness(ranged());
    const row = shadow.querySelector(".sws") as HTMLElement;
    expect(row.getAttribute("role")).toBe("group");
    expect(shadow.querySelectorAll(".chip, .sw-t")).toHaveLength(0);
    expect(selects(shadow)).toHaveLength(0);
    // In the store's order, every one a dot, none of them a word.
    expect(Array.from(row.querySelectorAll(".sw")).map((b) => b.getAttribute("aria-label"))).toEqual(["Red", "Navy", "Print"]);
    expect(Array.from(row.querySelectorAll(".sw")).map((b) => b.textContent)).toEqual(["", "", ""]);
    const fill = (name: string) => swatch(shadow, name).querySelector(".sw-c") as HTMLElement;
    expect(fill("Red").getAttribute("aria-hidden")).toBe("true");
    expect(fill("Red").style.backgroundColor).toBe("rgb(192, 57, 43)");
    expect(fill("Red").classList.contains("sw-none")).toBe(false);
    // "url(x)" is not a plain hex: never a style value; the neutral dot instead, its name on hover.
    expect(fill("Navy").style.backgroundColor).toBe("");
    expect(fill("Navy").classList.contains("sw-none")).toBe(true);
    expect(swatch(shadow, "Print").getAttribute("title")).toBe("Print");
    // No label line above the dots (Omer, 15.12): the ring on the chosen one says it.
    expect(shadow.querySelector(".opt-n")).toBeNull();
    swatch(shadow, "Red").click();
    expect(swatch(shadow, "Red").getAttribute("aria-pressed")).toBe("true");
  });

  const seven = (over: Record<string, any> = {}) =>
    makeProduct({
      optionNames: ["Colour"],
      variants: ["Silver", "Gold", "Rose", "Black", "White", "Grey", "Blue"].map((c, k) => ({
        variantId: `c${k}`, title: c, price: "120.00", compareAtPrice: null, available: true, options: [c], requiresSellingPlan: false, swatch: { hex: "#11223" + k },
      })),
      ...over,
    });

  it("★ seven colours: four dots and a \"+3\" that opens the whole row in place, focus on the first it opened", async () => {
    const { shadow } = await cardHarness(seven());
    const dots = () => Array.from(shadow.querySelectorAll(".sws .sw")).map((b) => b.getAttribute("aria-label"));
    expect(dots()).toEqual(["Silver", "Gold", "Rose", "Black"]);
    const more = shadow.querySelector(".sws .sw-more") as HTMLButtonElement;
    expect(more.textContent).toBe("+3");
    // "+3" read left to right: in a Hebrew row it would draw "3+".
    expect(more.getAttribute("dir")).toBe("ltr");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    more.click();
    expect(dots()).toEqual(["Silver", "Gold", "Rose", "Black", "White", "Grey", "Blue"]);
    expect(shadow.querySelector(".sw-more")).toBeNull();
    expect((shadow.activeElement as HTMLElement).getAttribute("aria-label")).toBe("White");
    // Opened stays opened through a pick.
    swatch(shadow, "Blue").click();
    expect(dots()).toHaveLength(7);
  });

  it("★ a single card is only a little larger than a carousel card, and four dots and \"+N\" fit inside it (Omer, demo2 15.12)", async () => {
    const { shadow } = await cardHarness(seven());
    const css = Array.from(shadow.querySelectorAll("style")).map((x) => x.textContent).join("");
    // 220, a bit bigger than the carousel's 200 (it was 230 with a tall picture), never wider than the column.
    expect(css).toMatch(/\.card\{[^}]*width:220px;max-width:100%;/);
    expect(css).toContain(".car-tr .card{width:200px;");
    // 4 dots of 32 + "+N" (28 + 2px margins) + four 4px gaps = 176, inside a 200 card's 178.
    expect(css).toMatch(/\.sws\{[^}]*gap:4px;/);
    expect(css).toMatch(/\.sw\{[^}]*width:32px;/);
  });

  it("★ never \"+1\"; and a chosen colour past the four opens the row", async () => {
    const five = makeProduct({ optionNames: ["Colour"], variants: seven().variants.slice(0, 5) });
    const a = await cardHarness(five);
    expect(a.shadow.querySelectorAll(".sws .sw")).toHaveLength(5);
    expect(a.shadow.querySelector(".sw-more")).toBeNull();
    const b = await cardHarness(seven({ selectedVariantId: "c6" }));
    expect(b.shadow.querySelectorAll(".sws .sw")).toHaveLength(7);
    expect(b.shadow.querySelector(".sw-more")).toBeNull();
  });

  it("a card without priceOnSite keeps its price, even when the flag is absent", async () => {
    const { shadow } = await cardHarness(makeProduct({ priceOnSite: undefined }));
    expect(shadow.querySelector(".pr-site")).toBeNull();
    expect(shadow.querySelector(".card-pr .pr")!.textContent).toMatch(/120/);
  });
});

// ─── Add to Cart ────────────────────────────────────────────

describe("add to cart", () => {
  it("posts the SERVER's variant id to the theme's own cart endpoint", async () => {
    // (cases 28, 31, 37) No Admin token is involved, and the browser's
    // idea of the variant is not what gets added.
    const { shadow, post, fetchMock } = await boot({
      messages: [
        {
          id: "p1",
          direction: "OUTBOUND",
          body: "This one",
          messageType: "shopify_product",
          author: "AI",
          authorKind: "ai",
          createdAt: new Date().toISOString(),
          commerce: { addToCartEnabled: true, products: [makeProduct({ selectedVariantId: "9001" })] },
        },
      ],
    });

    const add = Array.from(shadow.querySelectorAll("button")).find((b) => b.textContent === "Add to cart") as HTMLButtonElement;
    add.click();
    await new Promise((r) => setTimeout(r, 20));

    const validate = post.mock.calls.find((c) => String(c[0]).includes("/cart/validate"));
    expect(validate).toBeTruthy();

    const cartCall = fetchMock.mock.calls.find((c: any[]) => String(c[0]).includes("/cart/add.js")) as any[];
    expect(cartCall).toBeTruthy();
    expect(cartCall![1].credentials).toBe("same-origin");
    expect(JSON.parse(cartCall![1].body)).toEqual({ items: [{ id: 9001, quantity: 1 }] });
  });

  it("shows a safe message when the server refuses", async () => {
    // (case 35)
    const { shadow, post } = await boot({
      messages: [
        {
          id: "p1",
          direction: "OUTBOUND",
          body: "This one",
          messageType: "shopify_product",
          author: "AI",
          authorKind: "ai",
          createdAt: new Date().toISOString(),
          commerce: { addToCartEnabled: true, products: [makeProduct({ selectedVariantId: "9001" })] },
        },
      ],
    });
    post.mockImplementation(async (p: string) => {
      if (p.endsWith("/cart/validate")) {
        const err: any = new Error("variant_unavailable");
        err.status = 409;
        err.body = { error: "variant_unavailable", message: "That option is out of stock." };
        throw err;
      }
      return { data: {} };
    });

    const add = Array.from(shadow.querySelectorAll("button")).find((b) => b.textContent === "Add to cart") as HTMLButtonElement;
    add.click();
    await new Promise((r) => setTimeout(r, 20));

    expect(shadow.querySelector(".cart-err")!.textContent).toBe("That option is out of stock.");
  });

  it("never calls a Shopify Admin endpoint from the browser", async () => {
    const { shadow, fetchMock } = await boot({
      messages: [
        {
          id: "p1",
          direction: "OUTBOUND",
          body: "x",
          messageType: "shopify_product",
          author: "AI",
          authorKind: "ai",
          createdAt: new Date().toISOString(),
          commerce: { addToCartEnabled: true, products: [makeProduct({ selectedVariantId: "9001" })] },
        },
      ],
    });
    const add = Array.from(shadow.querySelectorAll("button")).find((b) => b.textContent === "Add to cart") as HTMLButtonElement;
    add.click();
    await new Promise((r) => setTimeout(r, 20));

    for (const call of fetchMock.mock.calls) {
      expect(String(call[0])).not.toMatch(/\/admin\/api\//);
      expect(JSON.stringify(call[1] ?? {})).not.toMatch(/X-Shopify-Access-Token|shpat_/);
    }
  });

  /** A card whose variant the server has already resolved. */
  async function addable(product?: Record<string, any>) {
    return await boot({
      messages: [
        {
          id: "p1",
          direction: "OUTBOUND",
          body: "This one",
          messageType: "shopify_product",
          author: "AI",
          authorKind: "ai",
          createdAt: new Date().toISOString(),
          commerce: {
            addToCartEnabled: true,
            products: [product ?? makeProduct({ selectedVariantId: "9001" })],
          },
        },
      ],
    });
  }

  function addButton(shadow: ShadowRoot) {
    return Array.from(shadow.querySelectorAll("button")).find(
      (b) => b.textContent === "Add to cart",
    ) as HTMLButtonElement;
  }

  it("shows the THEME's own reason when the storefront cart refuses", async () => {
    // The regression: this reason was read off Shopify's response, put on
    // the error, and then dropped, because the only branch that showed a
    // message required a status the storefront error never carried. Every
    // storefront-side refusal reached the shopper as "Something went
    // wrong. Try again." - which is what a merchant reported.
    const { shadow, fetchMock } = await addable();
    fetchMock.mockImplementation(async () => ({
      ok: false,
      json: async () => ({ description: "You can only add 1 Cloud Pro Runner to your cart." }),
    }));

    addButton(shadow).click();
    await new Promise((r) => setTimeout(r, 20));

    expect(shadow.querySelector(".cart-err")!.textContent).toBe(
      "You can only add 1 Cloud Pro Runner to your cart.",
    );
  });

  it("names the reason when the server answers with a code and no sentence", async () => {
    const { shadow, post } = await addable();
    post.mockImplementation(async (p: string) => {
      if (p.endsWith("/cart/validate")) {
        const err: any = new Error("add_to_cart_disabled");
        err.status = 403;
        err.body = { error: "add_to_cart_disabled" };
        throw err;
      }
      return { data: {} };
    });

    addButton(shadow).click();
    await new Promise((r) => setTimeout(r, 20));

    expect(shadow.querySelector(".cart-err")!.textContent).toBe(
      "Add to cart is switched off for this store right now.",
    );
  });

  it("still falls back to a generic sentence for an unrecognised failure", async () => {
    const { shadow, fetchMock } = await addable();
    fetchMock.mockImplementation(async () => {
      throw new Error("NetworkError");
    });

    addButton(shadow).click();
    await new Promise((r) => setTimeout(r, 20));

    expect(shadow.querySelector(".cart-err")!.textContent).toBe("Something went wrong. Try again.");
  });

  it("posts to the storefront's OWN cart root on a localized store", async () => {
    // A market or translated locale serves the cart under a prefix. The
    // bare "/cart/add.js" earns a 302, a redirected POST becomes a GET,
    // and the add fails for every shopper on that storefront.
    (window as any).Shopify = { routes: { root: "/en-il/" } };
    const { shadow, fetchMock } = await addable();

    addButton(shadow).click();
    await new Promise((r) => setTimeout(r, 20));

    const cartCall = fetchMock.mock.calls.find((c: any[]) => String(c[0]).includes("cart/add.js")) as any[];
    expect(cartCall![0]).toBe("/en-il/cart/add.js");

    const viewCart = Array.from(shadow.querySelectorAll("a")).find((a) => a.textContent === "View cart");
    expect(viewCart!.getAttribute("href")).toBe("/en-il/cart");
  });

  it("posts to the root cart on a store that has no locale prefix", async () => {
    const { shadow, fetchMock } = await addable();

    addButton(shadow).click();
    await new Promise((r) => setTimeout(r, 20));

    const cartCall = fetchMock.mock.calls.find((c: any[]) => String(c[0]).includes("cart/add.js")) as any[];
    expect(cartCall![0]).toBe("/cart/add.js");
  });

  /**
   * Several variants, nothing to choose between them: Shopify named the
   * only option "Title", so the projection drops it and `optionNames` is
   * empty. The server resolves the FIRST variant, which is sold out.
   */
  function titleOptionProduct() {
    return makeProduct({
      optionNames: [],
      selectedVariantId: "9001",
      variants: [
        { variantId: "9001", title: "Small", price: "120.00", compareAtPrice: null, available: false, options: [], requiresSellingPlan: false },
        { variantId: "9002", title: "Large", price: "120.00", compareAtPrice: null, available: true, options: [], requiresSellingPlan: false },
      ],
    });
  }

  it("falls back to a variant that can be bought when nothing is being chosen", async () => {
    // Opening on the server's sold-out first variant left the button
    // disabled on a product that was in stock in another size.
    const { shadow, post } = await addable(titleOptionProduct());
    const add = addButton(shadow);
    expect(add.disabled).toBe(false);

    add.click();
    await new Promise((r) => setTimeout(r, 20));

    // The variant the card asked the server to validate is the one that
    // can actually be bought, not the sold-out one it was handed.
    const validate = post.mock.calls.find((c) => String(c[0]).includes("/cart/validate")) as any[];
    expect(validate![1].variantId).toBe("9002");
  });

  it("gives a multi-variant product a picker even when its options are unnamed", async () => {
    // Without this the card was a dead end: no picker to change the
    // variant, and a disabled button nothing on the card could enable.
    const { shadow } = await addable(titleOptionProduct());
    expect(selects(shadow)).toHaveLength(1);
    expect(optionTexts(selects(shadow)[0])).toEqual(["Small (Sold out)", "Large"]);
    expect(optionNamed(shadow, "Small")!.disabled).toBe(true);
  });
});

// ─── Carousel + keyboard ────────────────────────────────────

describe("carousel", () => {
  async function carouselHarness() {
    return await boot({
      messages: [
        {
          id: "c1",
          direction: "OUTBOUND",
          body: "three options",
          messageType: "shopify_product_carousel",
          author: "AI",
          authorKind: "ai",
          createdAt: new Date().toISOString(),
          commerce: {
            addToCartEnabled: true,
            products: [
              // Multi-variant: the shopper still has a size to choose.
              makeProduct(),
              // Single variant, resolved: nothing left to decide.
              makeProduct({
                productId: "222",
                title: "Trail Light",
                optionNames: [],
                selectedVariantId: "9101",
                variants: [{ variantId: "9101", title: "Default", price: "98.00", compareAtPrice: null, available: true, options: [], requiresSellingPlan: false }],
              }),
              makeProduct({ productId: "333", title: "Road Max" }),
            ],
          },
        },
      ],
    });
  }

  it("renders each product and scrolls inside its own strip", async () => {
    // (cases 23, 62)
    const { shadow } = await carouselHarness();
    expect(shadow.querySelectorAll(".car-tr .card")).toHaveLength(3);
    expect(shadow.querySelector(".car-tr")).toBeTruthy();
  });

  it("is reachable and scrollable from the keyboard", async () => {
    // (case 60)
    const { shadow } = await carouselHarness();
    const strip = shadow.querySelector(".car-tr") as HTMLElement;
    expect(strip.getAttribute("tabindex")).toBe("0");
    strip.scrollLeft = 0;
    strip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(strip.scrollLeft).toBeGreaterThan(0);
  });

  it("does not put a variant picker on a shortlist entry", async () => {
    // A carousel is a choice BETWEEN products. Configuring one belongs
    // on the single card the shopper lands on after choosing, and at
    // 186px the picker plus quantity plus two buttons buries the
    // actions below the fold.
    const { shadow } = await carouselHarness();
    expect(shadow.querySelectorAll(".car-tr .chip")).toHaveLength(0);
    expect(shadow.querySelectorAll(".car-tr .qty")).toHaveLength(0);
  });

  it("offers Add to Cart only where there is nothing left to choose", async () => {
    const { shadow } = await carouselHarness();
    const cards = Array.from(shadow.querySelectorAll(".car-tr .card"));
    const labels = cards.map((c) =>
      Array.from(c.querySelectorAll(".btn")).map((b) => b.textContent),
    );
    // Card 1 has real sizes to pick: no Add to Cart that would pick one
    // for the shopper, but a way into the sizes (Omer, 2026-10-25).
    // One button (Omer, 15.12): the picture and title are the way to the product page.
    expect(labels[0]).toEqual(["Choose a size"]);
    expect(cards[0].querySelector("a.card-lk")!.getAttribute("href")).toBe(makeProduct().productUrl);
    // Cards 2 and 3 are single-variant: Add to Cart is honest there.
    expect(labels[1]).toContain("Add to cart");
  });

  it("★ \"Choose a size\" opens that card's sizes in place, and Add to Cart waits for one", async () => {
    const { shadow } = await carouselHarness();
    const first = shadow.querySelector(".car-tr .card")!;
    (first.querySelector("[data-act='choose-options']") as HTMLButtonElement).click();
    expect(selects(first)).toHaveLength(1);
    expect(optionTexts(selects(first)[0])).toHaveLength(2);
    expect(first.querySelector(".opts")!.getAttribute("data-need")).toBe("1");
    // The select's first line says what to pick; no second line above it saying the same.
    expect(selects(first)[0].options[0].textContent).toBe("Choose a size");
    expect(first.querySelector(".opt-l")).toBeNull();
    const add = Array.from(first.querySelectorAll("button")).find((b) => b.textContent === "Add to cart")!;
    expect(add.disabled).toBe(true);
    choose(first, "41");
    expect(first.querySelector(".opts")!.hasAttribute("data-need")).toBe(false);
    expect((Array.from(first.querySelectorAll("button")).find((b) => b.textContent === "Add to cart") as HTMLButtonElement).disabled).toBe(false);
    // The other cards are untouched.
    expect(selects(shadow.querySelectorAll(".car-tr .card")[2])).toHaveLength(0);
  });

  it("★ in Hebrew, by what the store asks for: size, colour, both, or an option", async () => {
    const words = async (optionNames: string[]) => {
      const { shadow } = await boot({
        appearance: { language: "he" },
        messages: [
          {
            id: "c9",
            direction: "OUTBOUND",
            body: "x",
            createdAt: new Date().toISOString(),
            commerce: { addToCartEnabled: true, products: [makeProduct({ optionNames }), makeProduct({ productId: "444", optionNames })] },
          },
        ],
      });
      const card = shadow.querySelector(".car-tr .card")!;
      const open = card.querySelector("[data-act='choose-options']") as HTMLButtonElement;
      const label = open.textContent;
      open.click();
      // What the opened card says: a select's first line, or the colour row's name (its group label; no line).
      const first = card.querySelector("select.sel-s option");
      return [label, first ? first.textContent : card.querySelector(".sws")!.getAttribute("aria-label")];
    };
    expect(await words(["Size"])).toEqual(["בחירת מידה", "בחירת מידה"]);
    // A list of combinations names everything it asks for.
    expect(await words(["Size", "Color"])).toEqual(["בחירת מידה", "בחרו מידה וצבע"]);
    // Colour alone is a row of swatches under its own name.
    expect(await words(["צבע"])).toEqual(["בחירת צבע", "צבע"]);
    expect(await words(["Material"])).toEqual(["בחירת אפשרות", "בחירת אפשרות"]);
  });

  it("no way in when nothing can be bought, or the store's cart is off", async () => {
    const soldOut = makeProduct({
      variants: makeProduct().variants.map((v: any) => ({ ...v, available: false })),
    });
    const { shadow } = await boot({
      messages: [{ id: "c8", direction: "OUTBOUND", body: "x", createdAt: new Date().toISOString(), commerce: { addToCartEnabled: true, products: [soldOut, makeProduct({ productId: "555" })] } }],
    });
    const cards = shadow.querySelectorAll(".car-tr .card");
    expect(cards[0].querySelector("[data-act='choose-options']")).toBeNull();
    expect(cards[1].querySelector("[data-act='choose-options']")).toBeTruthy();
    const off = await boot({
      messages: [{ id: "c7", direction: "OUTBOUND", body: "x", createdAt: new Date().toISOString(), commerce: { addToCartEnabled: false, products: [makeProduct(), makeProduct({ productId: "555" })] } }],
    });
    expect(off.shadow.querySelector("[data-act='choose-options']")).toBeNull();
  });

  it("★ a carousel card is 200 wide (Omer, 15.12; was two halves of the strip, 10-25), and a link button never outgrows its card", async () => {
    const { shadow } = await carouselHarness();
    const sheet = Array.from(shadow.querySelectorAll("style")).map((n) => n.textContent).join("");
    // The next card shows past the edge: the strip says it scrolls.
    expect(sheet).toContain(".car-tr>*{box-sizing:border-box;flex:0 0 200px;max-width:200px;");
    expect(sheet).toContain(".car-tr .card{width:200px;max-width:100%;}");
    expect(sheet).not.toContain("flex:0 0 186px");
    // Halves of a full-width strip, not of a shrink-to-fit one.
    expect(sheet).toContain(".car{position:relative;width:100%;");
    // An <a> is content-box by default: width:100% plus padding cut its edge.
    expect(sheet).toMatch(/\.btn\{box-sizing:border-box;/);
  });

  it("★ the fade and the arrows only while the strip has somewhere to go", async () => {
    const { shadow } = await carouselHarness();
    const car = shadow.querySelector(".car") as HTMLElement;
    const strip = shadow.querySelector(".car-tr") as HTMLElement;
    const size = (scroll: number, client: number) => {
      Object.defineProperty(strip, "scrollWidth", { configurable: true, value: scroll });
      Object.defineProperty(strip, "clientWidth", { configurable: true, value: client });
    };
    size(360, 360);
    strip.dispatchEvent(new Event("scroll"));
    expect(car.getAttribute("data-scroll")).toBe("0");
    expect(car.getAttribute("data-more")).toBe("0");
    size(545, 360);
    strip.scrollLeft = 0;
    strip.dispatchEvent(new Event("scroll"));
    expect([car.getAttribute("data-scroll"), car.getAttribute("data-more")]).toEqual(["1", "1"]);
    // Scrolled to the end (negative in RTL: the distance is what counts).
    strip.scrollLeft = -185;
    strip.dispatchEvent(new Event("scroll"));
    expect(car.getAttribute("data-more")).toBe("0");
    const sheet = Array.from(shadow.querySelectorAll("style")).map((n) => n.textContent).join("");
    expect(sheet).toContain(".car[data-more='1']::after{");
    expect(sheet).toContain(".car[data-scroll='0'] .car-nav{display:none;}");
  });

  it("★ in the GOTCHA look a disabled Add to cart is an outline, never the enabled beige", async () => {
    const { shadow } = await carouselHarness();
    const sheet = Array.from(shadow.querySelectorAll("style")).map((n) => n.textContent).join("");
    const enabled = sheet.indexOf(".panel[data-look='gotcha'] .btn-p{");
    const disabled = sheet.indexOf(".panel[data-look='gotcha'] .btn-p:disabled{background:#fff;");
    expect(enabled).toBeGreaterThan(-1);
    // Same specificity plus the pseudo-class, and after it: it wins.
    expect(disabled).toBeGreaterThan(enabled);
  });

  it("keeps Add to Cart on a shortlist entry whose first variant is sold out", async () => {
    // A carousel card has no picker, so opening on the server's sold-out
    // first variant did not disable the button - it removed it, and the
    // product looked unbuyable from chat while being in stock.
    const { shadow } = await boot({
      messages: [
        {
          id: "c2",
          direction: "OUTBOUND",
          body: "two options",
          messageType: "shopify_product_carousel",
          author: "AI",
          authorKind: "ai",
          createdAt: new Date().toISOString(),
          commerce: {
            addToCartEnabled: true,
            products: [
              makeProduct({
                optionNames: [],
                selectedVariantId: "9001",
                variants: [
                  { variantId: "9001", title: "Small", price: "120.00", compareAtPrice: null, available: false, options: [], requiresSellingPlan: false },
                  { variantId: "9002", title: "Large", price: "120.00", compareAtPrice: null, available: true, options: [], requiresSellingPlan: false },
                ],
              }),
              makeProduct({ productId: "333", title: "Road Max" }),
            ],
          },
        },
      ],
    });
    const first = shadow.querySelectorAll(".car-tr .card")[0];
    const labels = Array.from(first.querySelectorAll(".btn")).map((b) => b.textContent);
    expect(labels).toContain("Add to cart");
    // Still no picker on a shortlist entry.
    expect(shadow.querySelectorAll(".car-tr .chip")).toHaveLength(0);
  });

  it("gives its navigation buttons accessible names", async () => {
    const { shadow } = await carouselHarness();
    const navs = Array.from(shadow.querySelectorAll(".car-n"));
    expect(navs).toHaveLength(2);
    navs.forEach((n) => expect(n.getAttribute("aria-label")).toBeTruthy());
  });
});

// ─── Dismissal ──────────────────────────────────────────────

describe("dismissal", () => {
  it("closes on Escape rather than trapping the shopper in the widget", async () => {
    // (case 60) Escape and the close button both return them to the shop.
    const { shadow, app } = await boot();
    app.open();
    const panel = shadow.querySelector(".panel") as HTMLElement;
    panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(panel.hidden).toBe(true);
  });

  it("is not aria-modal, so the storefront behind it stays reachable", async () => {
    const { shadow } = await boot();
    expect((shadow.querySelector(".panel") as HTMLElement).getAttribute("aria-modal")).toBe("false");
  });
});

// ─── Motion, contrast, mobile ───────────────────────────────

describe("presentation preferences", () => {
  it("honours reduced motion, high contrast and forced colors", async () => {
    // (case 61)
    const { shadow } = await boot();
    const css = Array.from(shadow.querySelectorAll("style")).map((s) => s.textContent).join("\n");
    expect(css).toContain("prefers-reduced-motion: reduce");
    expect(css).toContain("prefers-contrast: more");
    expect(css).toContain("forced-colors: active");
  });

  it("goes full height on a phone and keeps the composer above the safe area", async () => {
    // (cases 58, 63)
    const { shadow } = await boot();
    const css = Array.from(shadow.querySelectorAll("style")).map((s) => s.textContent).join("\n");
    expect(css).toContain("max-width: 560px");
    expect(css).toContain("100dvh");
    expect(css).toContain("env(safe-area-inset-bottom)");
  });

  it("uses a 16px input on phones so iOS does not zoom the storefront", async () => {
    const { shadow } = await boot();
    const css = Array.from(shadow.querySelectorAll("style")).map((s) => s.textContent).join("\n");
    expect(css).toMatch(/\.ta\{[^}]*font-size:16px/);
  });
});

// ─── Opening and closing ─────────────────────────────────────
//
// The close button looked dead on a real storefront: the handler ran,
// state flipped, analytics fired, and the panel stayed on screen. The
// cause was CSS, not JavaScript - `el.hidden` is inert against an author
// rule that sets `display`, and a shadow root has no UA stylesheet of its
// own to lean on.
//
// jsdom does not implement the shadow-DOM cascade, so it CANNOT reproduce
// that: `getComputedStyle` here would have been green throughout the
// outage. The contract test below asserts the stylesheet carries the rule,
// which is the part jsdom can actually see; the visible behaviour is
// proved in a real browser instead.

describe("close and reopen", () => {
  it("ships a [hidden] rule, because .panel sets its own display", () => {
    expect(WIDGET_SOURCE).toMatch(/\[hidden\]\{display:none!important;?\}/);
    // The rule only matters because of this one:
    expect(WIDGET_SOURCE).toContain("display:flex;flex-direction:column;overflow:hidden;");
  });

  it("hides the panel and tells the bootstrap to restore the launcher", async () => {
    const h = await boot();
    const panel = h.shadow.querySelector(".panel") as HTMLElement;
    expect(panel.hidden).toBe(false);

    const close = h.shadow.querySelector('button[data-act="close"]') as HTMLButtonElement;
    close.click();

    expect(panel.hidden).toBe(true);
    // The launcher lives in the bootstrap, not here; closing must hand
    // control back or the shopper is left with no way in.
    expect((h as any).app).toBeTruthy();
  });

  it("carries an accessible label and is reachable by keyboard", async () => {
    const h = await boot();
    const close = h.shadow.querySelector('button[data-act="close"]') as HTMLButtonElement;
    // Design 7's chevron: it minimises the chat (the conversation stays).
    expect(close.getAttribute("aria-label")).toBe("Minimise");
    expect(close.tagName).toBe("BUTTON");
    expect(close.disabled).toBe(false);
  });

  it("Escape closes the panel", async () => {
    const h = await boot();
    const panel = h.shadow.querySelector(".panel") as HTMLElement;
    panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(panel.hidden).toBe(true);
  });

  it("keeps the visitor session and the conversation across close/reopen", async () => {
    const h = await boot({ messages: [{ id: "m1", direction: "OUTBOUND", body: "Hello", createdAt: new Date().toISOString() }] });
    const before = { session: h.storeData.session, conversation: h.storeData.conversation };

    h.app.close();
    h.app.open();
    await new Promise((r) => setTimeout(r, 20));

    // Closing is a view change, not the end of a conversation.
    expect(h.storeData.session).toBe(before.session);
    expect(h.storeData.conversation).toBe(before.conversation);
    const panel = h.shadow.querySelector(".panel") as HTMLElement;
    expect(panel.hidden).toBe(false);
  });

  it("does not mint a new visitor session when reopened", async () => {
    const h = await boot();
    const calls = () => h.post.mock.calls.filter((c: any[]) => String(c[0]).endsWith("/bootstrap")).length;
    const before = calls();
    h.app.close();
    h.app.open();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls()).toBe(before);
  });

  it("survives repeated open/close without stacking listeners", async () => {
    const h = await boot();
    const panel = h.shadow.querySelector(".panel") as HTMLElement;
    for (let i = 0; i < 5; i++) {
      h.app.close();
      h.app.open();
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(panel.hidden).toBe(false);
    // One panel, not six: reopening must not remount the widget.
    expect(h.shadow.querySelectorAll(".panel").length).toBe(1);
  });
});

// ─── Welcome hero ────────────────────────────────────────────
//
// The hero is the first thing a shopper sees, and it is built entirely
// from URLs a merchant pasted into a form. Every case below is really the
// same question: what happens when that URL is wrong?

function hero(overrides: Record<string, any> = {}) {
  return {
    hero: {
      mediaType: "image",
      mediaUrl: "https://cdn.example.com/hero.jpg",
      posterUrl: null,
      height: 180,
      mobileHeight: 148,
      focalPoint: "50% 40%",
      objectFit: "cover",
      overlayStrength: 0,
      fadeStrength: 60,
      cornerRadius: 0,
      avatarUrl: "https://cdn.example.com/avatar.png",
      avatarSize: 64,
      avatarOverlap: 28,
      backgroundColor: "#ffffff",
      textColor: "#0f172a",
      accentColor: "#111827",
      videoLoop: true,
      videoAutoplay: true,
      ...overrides,
    },
  };
}

describe("welcome hero", () => {
  it("renders an image cover above the disc and the questions", async () => {
    const h = await boot({ messages: [], ux: hero() });
    const img = h.shadow.querySelector(".cv .cv-m") as HTMLImageElement;
    expect(img).toBeTruthy();
    expect(img.tagName).toBe("IMG");
    expect(img.getAttribute("src")).toBe("https://cdn.example.com/hero.jpg");
    expect(img.style.objectPosition).toBe("50% 40%");
    // Decorative: it must not be announced to a screen reader.
    expect(img.getAttribute("alt")).toBe("");
  });

  it("renders a GIF the same way an image is rendered", async () => {
    const h = await boot({
      messages: [],
      ux: hero({ mediaType: "gif", mediaUrl: "https://cdn.example.com/loop.gif" }),
    });
    const img = h.shadow.querySelector(".cv .cv-m") as HTMLImageElement;
    expect(img.tagName).toBe("IMG");
    expect(img.getAttribute("src")).toContain(".gif");
  });

  it("renders video muted and inline, which is the only autoplayable form", async () => {
    const h = await boot({
      messages: [],
      ux: hero({ mediaType: "video", mediaUrl: "https://cdn.example.com/clip.mp4", posterUrl: "https://cdn.example.com/p.jpg" }),
    });
    const v = h.shadow.querySelector(".cv .cv-m") as HTMLVideoElement;
    expect(v.tagName).toBe("VIDEO");
    expect(v.muted).toBe(true);
    expect(v.hasAttribute("playsinline")).toBe(true);
    expect(v.getAttribute("poster")).toContain("p.jpg");
    expect(v.loop).toBe(true);
    // Nothing is fetched until the widget is actually open.
    expect(v.preload).toBe("none");
  });

  it("fades the cover into the widget over its last 96px, to the panel's own colour (--pbg)", async () => {
    const h = await boot({ messages: [], ux: hero() });
    expect(h.shadow.querySelector(".cv .cv-fd")).toBeTruthy();
    const sheet = (h.shadow.querySelector("style") as HTMLStyleElement).textContent ?? "";
    expect(sheet).toContain(".cv-fd{position:absolute;left:0;right:0;bottom:0;height:96px;");
    expect(sheet).toContain("rgba(var(--pbg),0) 0%,rgba(var(--pbg),.85) 62%,rgb(var(--pbg)) 100%");
  });

  it("the disc carries the merchant's logo when there is one, and its wordmark if the logo fails", async () => {
    const h = await boot({
      messages: [],
      ux: hero(),
      appearance: { logoUrl: "https://cdn.example.com/logo.png" },
      brand: { name: "Aviv & Co.", initial: "A" },
    });
    const img = h.shadow.querySelector(".disc img") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("https://cdn.example.com/logo.png");
    img.dispatchEvent(new Event("error"));
    expect(h.shadow.querySelector(".disc img")).toBeNull();
    expect(h.shadow.querySelector(".disc .disc-wm")!.textContent).toBe("AVIV & CO.");
  });

  it("no media: the plain cover, and the questions still there", async () => {
    const h = await boot({ messages: [], ux: { hero: { mediaType: "none", mediaUrl: null } } });
    expect(h.shadow.querySelector(".cv")).toBeTruthy();
    expect(h.shadow.querySelector(".cv-m")).toBeNull();
    expect(h.shadow.querySelectorAll(".q").length).toBe(1);
  });

  it("survives a config with no ux block at all", async () => {
    // An existing channel, configured long before any of this shipped.
    const h = await boot({ messages: [] });
    expect(h.shadow.querySelector(".gw .cv")).toBeTruthy();
    expect(h.shadow.querySelector(".cv-m")).toBeNull();
  });

  it("a cover image that fails to load leaves the plain cover, never a broken image", async () => {
    const h = await boot({ messages: [], ux: hero() });
    const img = h.shadow.querySelector(".cv .cv-m") as HTMLImageElement;
    img.dispatchEvent(new Event("error"));
    expect(h.shadow.querySelector(".cv-m")).toBeNull();
    expect(h.shadow.querySelector(".cv")).toBeTruthy();
  });
});

describe("welcome to conversation", () => {
  it("drops the hero once the shopper sends the first message", async () => {
    const h = await boot({ messages: [], ux: hero() });
    expect(h.shadow.querySelector(".cv")).toBeTruthy();

    const suggestion = h.shadow.querySelector(".sug-b") as HTMLButtonElement;
    suggestion.click();
    await new Promise((r) => setTimeout(r, 30));

    // Compact chat: the message list owns the space now.
    expect(h.shadow.querySelector(".cv")).toBeNull();
    expect(h.shadow.querySelector(".msgs")).toBeTruthy();
  });

  it("opens an existing conversation straight into compact chat", async () => {
    // Case 28: a returning shopper must never be shown marketing media
    // above their own messages.
    const h = await boot({
      messages: [{ id: "m1", direction: "OUTBOUND", body: "Hello again", createdAt: new Date().toISOString() }],
      ux: hero(),
    });
    expect(h.shadow.querySelector(".hero")).toBeNull();
    expect(h.shadow.querySelector(".msgs")).toBeTruthy();
  });

  it("does not remount the widget when transitioning", async () => {
    const h = await boot({ messages: [], ux: hero() });
    const panelBefore = h.shadow.querySelector(".panel");
    (h.shadow.querySelector(".sug-b") as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 30));
    // Same panel element: the view changed, the widget did not restart.
    expect(h.shadow.querySelector(".panel")).toBe(panelBefore);
  });
});

// ─── Deterministic close ─────────────────────────────────────
//
// The first fix relied on `[hidden]`, which is the weakest rule in the
// cascade and lost to `.panel{display:flex}`. The state attribute now
// owns visibility outright, so these assert the mechanism rather than
// the symptom.

describe("close is deterministic", () => {
  it("marks the panel closed in the attribute that owns display", async () => {
    const h = await boot();
    const panel = h.shadow.querySelector(".panel") as HTMLElement;
    expect(panel.getAttribute("data-state")).toBe("open");

    (h.shadow.querySelector('button[data-act="close"]') as HTMLButtonElement).click();

    expect(panel.getAttribute("data-state")).toBe("closed");
    // Both signals, so neither a missing UA sheet nor a future author
    // rule can leave a closed panel on screen.
    expect(panel.hidden).toBe(true);
  });

  it("ships a rule that hides a closed panel without relying on [hidden]", () => {
    expect(WIDGET_SOURCE).toMatch(/\.panel\[data-state='closed'\]\{display:none!important;?\}/);
  });

  it("is born closed rather than defaulting to visible", () => {
    expect(WIDGET_SOURCE).toContain('panel.setAttribute("data-state", "closed")');
  });

  it("reopens cleanly through the same mutator", async () => {
    const h = await boot();
    const panel = h.shadow.querySelector(".panel") as HTMLElement;
    h.app.close();
    expect(panel.getAttribute("data-state")).toBe("closed");
    h.app.open();
    await new Promise((r) => setTimeout(r, 20));
    expect(panel.getAttribute("data-state")).toBe("open");
    expect(panel.hidden).toBe(false);
  });

  it("stays closed across five cycles and keeps one panel", async () => {
    const h = await boot();
    for (let i = 0; i < 5; i++) {
      h.app.close();
      expect((h.shadow.querySelector(".panel") as HTMLElement).getAttribute("data-state")).toBe("closed");
      h.app.open();
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(h.shadow.querySelectorAll(".panel").length).toBe(1);
  });
});

describe("an explicit close is respected", () => {
  it("records that the shopper closed it", async () => {
    const h = await boot();
    expect(h.app.closedByVisitor()).toBe(false);
    (h.shadow.querySelector('button[data-act="close"]') as HTMLButtonElement).click();
    // The flag outlives the render, so nothing automatic may reopen.
    expect(h.app.closedByVisitor()).toBe(true);
  });

  it("does not set the flag when the widget closes itself", async () => {
    const h = await boot();
    h.app.close("internal");
    expect(h.app.closedByVisitor()).toBe(false);
  });

  it("exposes safe state for debugging and nothing else", async () => {
    const h = await boot();
    (h.shadow.querySelector('button[data-act="close"]') as HTMLButtonElement).click();
    const d = h.app.debugState();

    expect(d.state).toBe("CLOSED");
    expect(d.panelHidden).toBe(true);
    expect(d.panelDataState).toBe("closed");
    expect(d.closeClicks).toBe(1);
    expect(d.closedByVisitor).toBe(true);

    // Case 25: the debug surface must never become a leak.
    const body = JSON.stringify(d);
    for (const leak of ["t1", "session", "token", "tenant", "secret", "conversationId"]) {
      expect(body.toLowerCase()).not.toContain(leak.toLowerCase());
    }
  });
});

describe("close button ergonomics", () => {
  it("meets the 44x44 touch floor", () => {
    // Measured at 34x34 on a real storefront. It is the shopper's way
    // out of the widget; it should not be the fiddliest control in it.
    expect(WIDGET_SOURCE).toMatch(/\.x,\.mute\{width:44px;height:44px;min-width:44px;min-height:44px/);
  });

  it("is taken out of the panel's flow so it cannot push the hero down", () => {
    // It is a child of the panel (so it survives the header being hidden
    // in the welcome view). As a flex item of that column it would occupy
    // a 44px row - which is exactly the white gap that appeared above the
    // hero when a second `.x` rule reset it to position:relative.
    expect(WIDGET_SOURCE).toContain('".x{position:absolute;top:var(--s2);"');
    // ...and no other `.x` rule may quietly put it back into flow.
    const xRules = WIDGET_SOURCE.match(/\.x\{[^}"]*/g) ?? [];
    expect(xRules.some((r) => r.includes("position:relative"))).toBe(false);
  });

  it("has a visible focus style and a non-capturing icon", () => {
    // The ring goes on the visible chip, not on the 44px target - an
    // outline around the invisible hit area looks like a stray rectangle.
    expect(WIDGET_SOURCE).toContain('".x:focus-visible::before,.mute:focus-visible::before{outline:2px solid "');
    // The svg must not swallow the click and defeat the hit area.
    expect(WIDGET_SOURCE).toContain("stroke-width:2.1;stroke-linecap:round;pointer-events:none;}");
  });
});

// ─── Design 7 (live widget L2) ───────────────────────────────
describe("★★ design 7's panel (live widget L2)", () => {
  const sheetOf = (shadow: ShadowRoot) => (shadow.querySelector("style") as HTMLStyleElement).textContent ?? "";

  it("400 × min(680), radius 22, 96px up and 22px in, on design 7's cream 55% toward white (Omer, 03.12) - whatever corner radius was configured", async () => {
    const h = await boot({ appearance: { cornerRadius: 8 } });
    const sheet = sheetOf(h.shadow);
    // 96px up and 22px in at the launcher's default place (--gotcha-*, 22px).
    expect(sheet).toContain(".panel[data-look='gotcha']{bottom:calc(var(--gotcha-bottom, 22px) + var(--gotcha-size, 56px) + 18px);right:var(--gotcha-side, 22px);width:400px;");
    expect(sheet).toContain("height:min(680px, calc(100vh - var(--gotcha-size, 56px) - 42px - var(--gotcha-bottom, 22px)));border-radius:22px;");
    expect(sheet).toContain(".panel[data-look='gotcha']{--pbg:253,252,250;background:rgb(var(--pbg));");
  });

  it("the header: the brand's initial with the online dot, the name, and who answers", async () => {
    const h = await boot({ messages: [{ id: "m1", direction: "OUTBOUND", body: "Hello", createdAt: "2026-10-14T08:00:00Z" }], brand: { name: "Urban Supply", initial: "U" } });
    const av = h.shadow.querySelector(".hd .hd-av")!;
    expect(av.textContent).toBe("U");
    expect(av.querySelector(".hd-dot")).toBeTruthy();
    expect(h.shadow.querySelector(".hd-st")!.textContent).toBe("Replies right away");
  });

  it("★ one logo (Omer, 2026-10-25): the header draws appearance.logoUrl on white; a dead link falls back to the initial", async () => {
    const h = await boot({
      messages: [{ id: "m1", direction: "OUTBOUND", body: "Hello", createdAt: "2026-10-14T08:00:00Z" }],
      brand: { name: "Urban Supply", initial: "U" },
      appearance: { logoUrl: "https://cdn.example.com/logo.png" },
    });
    const av = h.shadow.querySelector(".hd .hd-av")!;
    const img = av.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("https://cdn.example.com/logo.png");
    expect(av.getAttribute("data-logo")).toBe("1");
    expect(av.querySelector(".hd-dot")).toBeTruthy();
    expect(sheetOf(h.shadow)).toContain(".panel[data-look='gotcha'] .hd-av[data-logo]{background:#fff;");
    img.dispatchEvent(new Event("error"));
    expect(av.querySelector("img")).toBeNull();
    expect(av.textContent).toBe("U");
    expect(av.hasAttribute("data-logo")).toBe(false);
    expect(av.querySelector(".hd-dot")).toBeTruthy();
  });

  it("while a reply is on its way the line in the chat says so, and the header keeps its subtitle (demo2 15.12)", async () => {
    const h = await boot({ messages: [] });
    (h.shadow.querySelector(".sug-b") as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 5));
    expect(h.shadow.querySelector(".onit")).not.toBeNull();
    expect(h.shadow.querySelector(".hd-st")!.textContent).toBe("Replies right away");
  });

  it("the visitor's bubble takes the ink that reads on the main colour; the assistant's reply is text", async () => {
    const h = await boot({ appearance: { primaryColor: "#f5e6c8", contrastColor: "#ffffff" } });
    const sheet = sheetOf(h.shadow);
    expect(sheet).toContain(".panel[data-look='gotcha'] .row[data-me='1'] .bub{background:#f5e6c8;color:#2B2622;");
    expect(sheet).toContain(".panel[data-look='gotcha'] .row[data-me='0'] .bub{background:none;");
    expect(sheet).toContain(".panel[data-look='gotcha'] .snd{width:34px;height:34px;border-radius:50%;background:#f5e6c8;color:#2B2622;}");
    expect(sheet).toContain(".panel[data-look='gotcha'] .snd:disabled{opacity:1;background:#E3DBD0;");
  });

  it("questions are rows with an arrow, none bordered as a chip", async () => {
    const h = await boot({ messages: [], ux: { welcome: { suggestedQuestions: ["One?", "Two?", " "] } } });
    const rows = Array.from(h.shadow.querySelectorAll(".qs .q")) as HTMLElement[];
    expect(rows.map((q) => q.textContent)).toEqual(["One?", "Two?"]);
    expect(rows[0]!.querySelector("svg")).toBeTruthy();
    expect(sheetOf(h.shadow)).toContain(".panel[data-look='gotcha'] .q:first-child{border-top:0;}");
  });

  it("★ New conversation, where the host can start one: the host forgets it and the welcome returns", async () => {
    const reset = vi.fn();
    const h = await boot({ messages: [{ id: "m1", direction: "OUTBOUND", body: "Hello", createdAt: "2026-10-14T08:00:00Z" }], resetConversation: reset });
    expect(h.shadow.querySelector(".panel")!.getAttribute("data-view")).toBe("conversation");
    const tools = Array.from(h.shadow.querySelectorAll(".tools > button")).map((b) => b.getAttribute("data-act"));
    expect(tools).toEqual(["new", "close"]);
    (h.shadow.querySelector('[data-act="new"]') as HTMLButtonElement).click();
    expect(reset).toHaveBeenCalledTimes(1);
    expect(h.shadow.querySelector(".panel")!.getAttribute("data-view")).toBe("welcome");
    expect(h.shadow.querySelector(".msgs")).toBeNull();
    // The next message asks for a fresh conversation, never the one just left.
    h.post.mockClear();
    (h.shadow.querySelector(".qs .q") as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 10));
    const conv = h.post.mock.calls.find((c) => String(c[0]).endsWith("/conversation"));
    expect(conv![1]).toEqual({ fresh: true });
  });

  it("a host that cannot start a fresh conversation is not offered one (the storefront)", async () => {
    const h = await boot({ messages: [] });
    expect(h.shadow.querySelector('[data-act="new"]')).toBeNull();
  });

  it("★ the composer (mockup 9): the photo button inside the field at the start, send at the end, grey until there is text", async () => {
    const h = await boot();
    const cmp = h.shadow.querySelector("form.cmp") as HTMLElement;
    const kids = Array.from(cmp.children).filter((c) => !(c as HTMLElement).hidden).map((c) => c.className);
    expect(kids[kids.length - 2]).toBe("ta");
    expect(kids[kids.length - 1]).toBe("snd");
    const send = h.shadow.querySelector(".snd") as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    const ta = h.shadow.querySelector("textarea") as HTMLTextAreaElement;
    ta.value = "hi";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    expect(send.disabled).toBe(false);
    const css = Array.from(h.shadow.querySelectorAll("style")).map((x) => x.textContent).join("");
    // No line above it; 16px text (no iOS zoom); four lines of 22px at most.
    expect(css).toContain(".panel[data-look='gotcha'] .ft{border-top:0;");
    expect(css).toMatch(/\.panel\[data-look='gotcha'\] \.ta\{[^}]*max-height:100px;line-height:22px;font-size:16px;/);
  });

  it("★ Powered by: the words and our logo, linked to gotcha.co.il", async () => {
    const h = await boot();
    const a = h.shadow.querySelector("a.pwl") as HTMLAnchorElement;
    expect(a.getAttribute("href")).toBe("https://gotcha.co.il");
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("dir")).toBe("ltr");
    expect(a.textContent).toBe("Powered by");
    expect(a.getAttribute("aria-label")).toBe("Powered by GOTCHA");
    expect(a.querySelector("img")!.getAttribute("src")).toBe("https://app.gotcha.co.il/widget/gotcha-line-dark.png");
    expect(a.hidden).toBe(false);
  });

  it("offline: no green dots", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: "open" });
    const app = (window as any).__gotchaShopifyChatApp({
      api: "x", assets: "y", context: {}, availability: "offline",
      store: { get: () => null, set: () => {}, del: () => {} },
      post: vi.fn(async () => ({ data: {} })),
      shadow,
      widget: {
        appearance: { primaryColor: "#000000", contrastColor: "#ffffff", launcherPosition: "right", language: "en", direction: "auto", showPoweredBy: true },
        welcome: { headline: "", subline: "", assistantName: "Ava", suggestedQuestions: [] },
        offline: { active: true, message: "Back at nine.", behavior: "ai", formFields: [] },
        features: { humanHandoff: false, productMessaging: false, addToCart: false },
      },
    });
    app.open();
    await new Promise((r) => setTimeout(r, 10));
    expect(shadow.querySelector(".hd-dot")).toBeNull();
    expect(shadow.querySelector(".disc-on")).toBeNull();
    expect(shadow.textContent).toContain("Back at nine.");
  });

  it("the WhatsApp look keeps its own panel: no cover, no disc, its ✕", async () => {
    const h = await boot({ messages: [], ux: { look: "whatsapp" } });
    expect(h.shadow.querySelector(".cv")).toBeNull();
    expect(h.shadow.querySelector(".tools")).toBeNull();
    expect(h.shadow.querySelector('[data-act="close"]')!.className).toBe("x");
  });
});

describe("★★ design 7's docking (live widget L3)", () => {
  const wide = (yes: boolean) => {
    (window as any).matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: q === "(min-width: 900px)" ? yes : false,
      media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
    }));
  };
  afterEach(() => {
    document.documentElement.style.paddingRight = "";
    document.documentElement.style.transition = "";
  });

  it("a host that can step its bubble aside offers it; the page makes 400px of room, and gets back exactly what it had", async () => {
    wide(true);
    document.documentElement.style.paddingRight = "7px";
    const onDock = vi.fn();
    const h = await boot({ messages: [], onDock });
    const dock = h.shadow.querySelector('[data-act="dock"]') as HTMLButtonElement;
    expect(dock.getAttribute("aria-label")).toBe("Dock to the side of the screen");
    expect(Array.from(h.shadow.querySelectorAll(".tools > button")).map((b) => b.getAttribute("data-act"))).toEqual(["dock", "close"]);
    dock.click();
    const panel = h.shadow.querySelector(".panel")!;
    expect(panel.getAttribute("data-docked")).toBe("1");
    expect(document.documentElement.style.paddingRight).toBe("400px");
    expect(dock.getAttribute("aria-pressed")).toBe("true");
    expect(dock.getAttribute("aria-label")).toBe("Undock");
    expect(onDock).toHaveBeenLastCalledWith(true);
    dock.click();
    expect(panel.hasAttribute("data-docked")).toBe(false);
    expect(document.documentElement.style.paddingRight).toBe("7px");
    expect(onDock).toHaveBeenLastCalledWith(false);
  });

  it("minimising a docked panel gives the page its room back", async () => {
    wide(true);
    const onDock = vi.fn();
    const h = await boot({ messages: [], onDock });
    (h.shadow.querySelector('[data-act="dock"]') as HTMLButtonElement).click();
    (h.shadow.querySelector('[data-act="close"]') as HTMLButtonElement).click();
    expect(document.documentElement.style.paddingRight).toBe("");
    expect(h.shadow.querySelector(".panel")!.hasAttribute("data-docked")).toBe(false);
    expect(onDock).toHaveBeenLastCalledWith(false);
  });

  it("a screen too narrow keeps the page beside it: no docking", async () => {
    wide(false);
    const onDock = vi.fn();
    const h = await boot({ messages: [], onDock });
    (h.shadow.querySelector('[data-act="dock"]') as HTMLButtonElement).click();
    expect(h.shadow.querySelector(".panel")!.hasAttribute("data-docked")).toBe(false);
    expect(document.documentElement.style.paddingRight).toBe("");
    expect(onDock).not.toHaveBeenCalled();
  });

  it("a host that cannot step its bubble aside is not offered it (the storefront)", async () => {
    wide(true);
    const h = await boot({ messages: [] });
    expect(h.shadow.querySelector('[data-act="dock"]')).toBeNull();
  });
});

describe("★ the panel sits above the launcher, wherever the host put it (Omer, 2026-11-24)", () => {
  it("both looks read --gotcha-bottom / --gotcha-side, with today's place as the fallback", async () => {
    const { shadow } = await boot({ messages: [] });
    const sheet = Array.from(shadow.querySelectorAll("style")).map((n) => n.textContent).join("");
    // The WhatsApp look (the base panel): 80px up and 16px in at the default 22.
    expect(sheet).toContain("position:fixed;bottom:calc(var(--gotcha-bottom, 22px) + var(--gotcha-size, 56px) + 2px);right:max(0px, calc(var(--gotcha-side, 22px) - 6px));");
    // Design 7: 96px up and 22px in at the default; a raised launcher shortens the panel.
    expect(sheet).toContain(".panel[data-look='gotcha']{bottom:calc(var(--gotcha-bottom, 22px) + var(--gotcha-size, 56px) + 18px);right:var(--gotcha-side, 22px);");
    expect(sheet).toContain("height:min(680px, calc(100vh - var(--gotcha-size, 56px) - 42px - var(--gotcha-bottom, 22px)))");
  });
});

describe("★★ Add to cart on a web chat's store (live widget L6, W9c)", () => {
  const card = {
    id: "w1",
    direction: "OUTBOUND",
    body: "This one",
    messageType: "woo_product",
    author: "AI",
    authorKind: "ai",
    createdAt: new Date().toISOString(),
    commerce: { addToCartEnabled: true, products: [makeProduct({ selectedVariantId: "9001", productUrl: "https://shop.example/product/runner/" })] },
  };
  const addBtn = (shadow: ShadowRoot) =>
    Array.from(shadow.querySelectorAll("button")).find((b) => b.textContent === "Add to cart") as HTMLButtonElement;

  it("the host completes the line with the server's answer; no Shopify cart, and no cart page it doesn't know", async () => {
    const addToCart = vi.fn(async () => ({ cartPage: null }));
    const { shadow, post, fetchMock } = await boot({ messages: [card], addToCart });
    addBtn(shadow).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(post.mock.calls.some((c) => String(c[0]).includes("/cart/validate"))).toBe(true);
    expect(addToCart).toHaveBeenCalledWith(expect.objectContaining({ variantId: "9001", quantity: 1 }));
    expect(fetchMock.mock.calls.some((c: any[]) => String(c[0]).includes("/cart/add.js"))).toBe(false);
    expect(shadow.textContent).toContain("Added to cart");
    expect(Array.from(shadow.querySelectorAll("a")).some((a) => a.textContent === "View cart")).toBe(false);
    expect(Array.from(shadow.querySelectorAll("button")).some((b) => b.textContent === "Keep shopping")).toBe(true);
  });

  it("★ a cart page the host names is offered after the add (a WooCommerce store's /cart/)", async () => {
    const addToCart = vi.fn(async () => ({ cartPage: "https://shop.example/cart/" }));
    const { shadow } = await boot({ messages: [card], addToCart });
    addBtn(shadow).click();
    await new Promise((r) => setTimeout(r, 20));
    const view = Array.from(shadow.querySelectorAll("a")).find((a) => a.textContent === "View cart")!;
    expect(view.getAttribute("href")).toBe("https://shop.example/cart/");
    expect(view.getAttribute("target")).toBe("_top");
  });

  it("★ a single card with nothing chosen says what to pick, in a select that reads as a choice", async () => {
    const { shadow } = await boot({
      messages: [{ ...card, commerce: { addToCartEnabled: true, products: [makeProduct({ optionNames: ["Size", "Colour"] })] } }],
    });
    expect(selects(shadow)[0].options[0].textContent).toBe("Pick a size and colour");
    // Said once, in the select: no label above it repeating it.
    expect(shadow.querySelectorAll(".opts .opt-l")).toHaveLength(0);
    expect(shadow.querySelector(".opts")!.getAttribute("data-need")).toBe("1");
    expect(addBtn(shadow).disabled).toBe(true);
    const sheet = Array.from(shadow.querySelectorAll("style")).map((n) => n.textContent).join("");
    expect(sheet).toContain(".opts[data-need='1'] .sel-s{border-color:");
    choose(shadow, "41");
    expect(shadow.querySelector(".opts")!.hasAttribute("data-need")).toBe(false);
  });

  it("the storefront keeps its cart page", async () => {
    const { shadow } = await boot({ messages: [card] });
    addBtn(shadow).click();
    await new Promise((r) => setTimeout(r, 20));
    const view = Array.from(shadow.querySelectorAll("a")).find((a) => a.textContent === "View cart")!;
    expect(view.getAttribute("href")).toBe("/cart");
  });

  describe("★★ an add that never answers says so (Teva Market, 2026-11-24)", () => {
    const BUSY = "The store did not answer. Please try again in a moment.";

    it("after 10 seconds: the store-did-not-answer line, and Add to cart can be pressed again", async () => {
      const addToCart = vi.fn(() => new Promise<{ cartPage: string | null }>(() => {}));
      const { shadow } = await boot({ messages: [card], addToCart });
      vi.useFakeTimers();
      try {
        addBtn(shadow).click();
        await vi.advanceTimersByTimeAsync(9900);
        expect(shadow.querySelector(".cart-err")).toBeNull();
        await vi.advanceTimersByTimeAsync(200);
        expect(shadow.querySelector(".cart-err")!.textContent).toBe(BUSY);
        expect(addBtn(shadow).disabled).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a validate that never answers: the same line", async () => {
      const { shadow, post } = await boot({ messages: [card], addToCart: vi.fn() as any });
      post.mockImplementation((p: string) =>
        String(p).includes("/cart/validate") ? new Promise(() => {}) : Promise.resolve({ data: {} }),
      );
      vi.useFakeTimers();
      try {
        addBtn(shadow).click();
        await vi.advanceTimersByTimeAsync(10100);
        expect(shadow.querySelector(".cart-err")!.textContent).toBe(BUSY);
      } finally {
        vi.useRealTimers();
      }
    });

    it("the store answers late: the card turns to added, never 'failed' over a line in the cart", async () => {
      let answer: (v: { cartPage: string | null }) => void = () => {};
      const addToCart = vi.fn(() => new Promise<{ cartPage: string | null }>((r) => { answer = r; }));
      const { shadow } = await boot({ messages: [card], addToCart });
      vi.useFakeTimers();
      try {
        addBtn(shadow).click();
        await vi.advanceTimersByTimeAsync(10100);
        expect(shadow.querySelector(".cart-err")!.textContent).toBe(BUSY);
        answer({ cartPage: null });
        await vi.advanceTimersByTimeAsync(10);
        expect(shadow.querySelector(".cart-err")).toBeNull();
        expect(shadow.textContent).toContain("Added to cart");
      } finally {
        vi.useRealTimers();
      }
    });

    it("a quick add stays added: the deadline does not fire later", async () => {
      const addToCart = vi.fn(async () => ({ cartPage: null }));
      const { shadow } = await boot({ messages: [card], addToCart });
      vi.useFakeTimers();
      try {
        addBtn(shadow).click();
        await vi.advanceTimersByTimeAsync(20000);
        expect(shadow.querySelector(".cart-err")).toBeNull();
        expect(shadow.textContent).toContain("Added to cart");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it.each([
    ["cart_disabled", "Add to cart is switched off for this store right now."],
    ["not_for_sale", "This product isn't for sale right now."],
    ["out_of_stock", "This one is sold out."],
    ["choose_variant", "Choose an option first."],
    ["variant_not_found", "That option isn't available anymore."],
    ["product_not_found", "That option isn't available anymore."],
    ["choose_on_product_page", "Opening the product page to choose the options."],
  ])("the store's refusal %s, in words", async (code, sentence) => {
    const { shadow, post } = await boot({ messages: [card], addToCart: vi.fn() as any });
    post.mockImplementation(async (p: string) => {
      if (String(p).includes("/cart/validate")) {
        // The web chat adapter's error: the code as the message, no body.
        const err: any = new Error(code);
        err.status = code === "cart_disabled" ? 403 : 422;
        throw err;
      }
      return { data: {} };
    });
    addBtn(shadow).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(shadow.querySelector(".cart-err")!.textContent).toBe(sentence);
  });
});

describe("★★ the visitor's language (live widget L7, W10)", () => {
  async function talk(h: Harness, said: string | null, texts: Record<string, string> = {}) {
    h.post.mockImplementation(async (p: string, body: any) => {
      if (String(p).endsWith("/conversation")) return { data: { conversationId: "conv1", status: "OPEN", isHandedOver: false, messages: [] } };
      if (String(p).endsWith("/message")) return { data: { messageId: "m1", locale: said } };
      if (String(p).endsWith("/texts")) return { data: { locale: body.locale, texts } };
      return { data: {} };
    });
    (h.shadow.querySelector(".qs .q") as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 30));
  }
  const textsCalls = (h: Harness) => h.post.mock.calls.filter((c) => String(c[0]).endsWith("/texts"));

  it("★ the answer says Hebrew: the panel turns Hebrew and right to left, once, and asks for the merchant's texts", async () => {
    const reset = vi.fn();
    const h = await boot({ messages: [], resetConversation: reset });
    await talk(h, "he", { "welcome.suggestedQuestions.0": "איזה מוצר מתאים לי?" });
    const panel = h.shadow.querySelector(".panel")!;
    expect(panel.getAttribute("lang")).toBe("he");
    expect(panel.getAttribute("dir")).toBe("rtl");
    expect(h.shadow.querySelector("textarea")!.getAttribute("placeholder")).toBe("כתבו הודעה…");
    expect(h.shadow.querySelector('[data-act="close"]')!.getAttribute("aria-label")).toBe("מזעור");
    expect(textsCalls(h)).toEqual([[expect.stringMatching(/\/texts$/), { locale: "he" }, "opaque-session-token"]]);
    // The tools move to the Hebrew corner: the stylesheet follows the direction.
    const sheet = (h.shadow.querySelector("style") as HTMLStyleElement).textContent ?? "";
    expect(sheet).toContain("display:flex;gap:6px;top:15px;left:12px;}");
    // The merchant's question, translated, where the welcome shows it.
    (h.shadow.querySelector('[data-act="new"]') as HTMLButtonElement).click();
    expect(h.shadow.querySelector(".qs .q .q-t")!.textContent).toBe("איזה מוצר מתאים לי?");
    // The assistant's name is never translated.
    expect(h.shadow.querySelector(".disc-nm")!.textContent).toBe("Maya");
  });

  it("a second Hebrew answer asks nothing again", async () => {
    const h = await boot({ messages: [] });
    await talk(h, "he");
    h.post.mockClear();
    (h.shadow.querySelector("textarea") as HTMLTextAreaElement).value = "עוד שאלה";
    h.shadow.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await new Promise((r) => setTimeout(r, 30));
    expect(textsCalls(h)).toHaveLength(0);
  });

  it("once: a later answer in the page's language does not switch it back", async () => {
    const h = await boot({ messages: [] });
    await talk(h, "he");
    h.post.mockImplementation(async (p: string) =>
      String(p).endsWith("/message") ? { data: { messageId: "m2", locale: "en" } } : { data: {} },
    );
    (h.shadow.querySelector("textarea") as HTMLTextAreaElement).value = "and in English?";
    h.shadow.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await new Promise((r) => setTimeout(r, 30));
    expect(h.shadow.querySelector(".panel")!.getAttribute("lang")).toBe("he");
    expect(textsCalls(h)).toHaveLength(1);
  });

  it("a merchant's fixed direction is kept; the words still change", async () => {
    const h = await boot({ messages: [], appearance: { direction: "ltr" } });
    await talk(h, "he");
    const panel = h.shadow.querySelector(".panel")!;
    expect(panel.getAttribute("lang")).toBe("he");
    expect(panel.getAttribute("dir")).toBe("ltr");
  });

  it("no word on the language, or the page's own: nothing changes", async () => {
    for (const said of [null, "en"]) {
      document.body.innerHTML = "";
      const h = await boot({ messages: [] });
      await talk(h, said);
      expect(h.shadow.querySelector(".panel")!.getAttribute("lang")).toBe("en");
      expect(textsCalls(h)).toHaveLength(0);
    }
  });
});

describe("a rule discount on a product with variants (Smoovee Alexa, prod 2026-11-08)", () => {
  // The card as prod's metadata had it: the product at the page's 147.55 / 227,
  // its variants at their full prices with no compareAtPrice.
  const alexa = (variants: any[]) => ({
    id: "w-alexa",
    direction: "OUTBOUND",
    body: "Alexa",
    messageType: "woo_product",
    author: "AI",
    authorKind: "ai",
    createdAt: new Date().toISOString(),
    commerce: {
      addToCartEnabled: true,
      products: [makeProduct({
        productId: "1433", title: "Alexa", currency: "ILS", price: "147.55", compareAtPrice: "227",
        selectedVariantId: null, optionNames: ["Colour"],
        productUrl: "https://shop.example/he/product/alexa/", variants,
      })],
    },
  });
  const pick = (shadow: ShadowRoot, title: string) => swatch(shadow, title).click();
  const priceText = (shadow: ShadowRoot) => shadow.querySelector(".card-pr")!.textContent;

  it("before: picking a colour jumps the card back to the full price, the discount gone", async () => {
    const { shadow } = await boot({ messages: [alexa([
      { variantId: "1501", title: "White", price: "227", compareAtPrice: null, available: true, options: ["White"], requiresSellingPlan: false },
      { variantId: "1502", title: "Bamboo", price: "237", compareAtPrice: null, available: true, options: ["Bamboo"], requiresSellingPlan: false },
    ])] });
    expect(priceText(shadow)).toContain("147.55");
    expect(shadow.querySelector(".pr-was")).toBeTruthy();
    pick(shadow, "White");
    expect(priceText(shadow)).toContain("227");
    expect(priceText(shadow)).not.toContain("147.55");
    expect(shadow.querySelector(".pr-was")).toBeNull();
  });

  it("with the server's variants carrying the same 35%: the picked colour keeps its discount", async () => {
    const { shadow } = await boot({ messages: [alexa([
      { variantId: "1501", title: "White", price: "147.55", compareAtPrice: "227", available: true, options: ["White"], requiresSellingPlan: false },
      { variantId: "1502", title: "Bamboo", price: "154.05", compareAtPrice: "237", available: true, options: ["Bamboo"], requiresSellingPlan: false },
    ])] });
    pick(shadow, "Bamboo");
    expect(priceText(shadow)).toContain("154.05");
    expect(shadow.querySelector(".pr-was")!.textContent).toContain("237");
    expect(shadow.querySelector(".card-off")!.textContent).toBe("35% off");
  });
});

// ─── One row per option, the chosen colour's picture, "N more" (Omer, 09.12) ───

describe("product card: compact options", () => {
  const COLOURS: Array<[string, string]> = [["Black", "#111111"], ["White", "#f5f5f5"], ["Navy", "#1f2a44"], ["Beige", "#d8c3a5"]];
  const SIZES = ["36", "37", "38", "39", "40", "41", "42"];
  const IMG: Record<string, string> = { White: "https://cdn.shopify.com/white.jpg", Navy: "http://cdn.shopify.com/navy.jpg" };

  function shoe(over: Record<string, any> = {}) {
    const variants: any[] = [];
    let n = 0;
    for (const [c, hex] of COLOURS) {
      for (const s of SIZES) {
        n += 1;
        variants.push({
          variantId: `v${n}`, title: `${c} / ${s}`, price: c === "Beige" ? "99.00" : "120.00", compareAtPrice: null,
          available: !(c === "White" && (s === "36" || s === "42")), options: [c, s], requiresSellingPlan: false,
          swatch: { hex }, ...(IMG[c] ? { imageUrl: IMG[c] } : {}),
        });
      }
    }
    return makeProduct({ optionNames: ["Color", "Size"], variants, price: "99.00", compareAtPrice: null, priceFrom: true, ...over });
  }

  async function harness(product: any) {
    return await boot({
      messages: [{
        id: "p1", direction: "OUTBOUND", body: "This one", messageType: "shopify_product", author: "Store Assistant", authorKind: "ai",
        createdAt: new Date().toISOString(), commerce: { addToCartEnabled: true, products: [product] },
      }],
    });
  }
  const dot = (sh: ShadowRoot, name: string) => sh.querySelector(`.sw[title="${name}"]`) as HTMLButtonElement;
  const opt = (sh: ShadowRoot, text: string) => optionNamed(sh, text) as HTMLOptionElement;
  const add = (sh: ShadowRoot) => Array.from(sh.querySelectorAll("button")).find((b) => b.textContent === "Add to cart") as HTMLButtonElement;
  const picture = (sh: ShadowRoot) => (sh.querySelector(".card-im") as HTMLImageElement).getAttribute("src");

  it("★ the dots come first, then the select, whatever order the store keeps its options in (Pandora 1425, demo2 15.12)", async () => {
    const flip = (p: any) => ({ ...p, optionNames: ["Size", "Color"], variants: p.variants.map((v: any) => ({ ...v, options: [v.options[1], v.options[0]] })) });
    const { shadow } = await harness(flip(shoe()));
    const rows = Array.from(shadow.querySelectorAll(".og")).map((r) => (r.querySelector(".sws") ? "dots" : r.querySelector("select") ? "select" : "?"));
    expect(rows).toEqual(["dots", "select"]);
    // Picks still land on the right option: a colour, then a size, makes the variant.
    dot(shadow, "Navy").click();
    const s = shadow.querySelector("select.sel-s") as HTMLSelectElement;
    s.value = "38";
    s.dispatchEvent(new Event("change", { bubbles: true }));
    expect(add(shadow).disabled).toBe(false);
  });

  it("★ selectedOptions: what the shopper named opens chosen, a whole one as the variant (demo2 15.12)", async () => {
    const a = await harness(shoe({ selectedOptions: { color: "Navy", Size: "38" } }));
    expect(dot(a.shadow, "Navy").getAttribute("aria-pressed")).toBe("true");
    expect((a.shadow.querySelector("select.sel-s") as HTMLSelectElement).value).toBe("38");
    expect(add(a.shadow).disabled).toBe(false);
  });

  it("★ selectedOptions: a part opens that part chosen; a value the card lacks is dropped, never guessed", async () => {
    const a = await harness(shoe({ selectedOptions: { Color: "Navy" } }));
    expect(dot(a.shadow, "Navy").getAttribute("aria-pressed")).toBe("true");
    expect((a.shadow.querySelector("select.sel-s") as HTMLSelectElement).value).toBe("");
    expect(add(a.shadow).disabled).toBe(true);
    document.body.innerHTML = "";
    const b = await harness(shoe({ selectedOptions: { Color: "Gold", Size: "38" } }));
    expect(b.shadow.querySelectorAll('.sw[aria-pressed="true"]')).toHaveLength(0);
    expect((b.shadow.querySelector("select.sel-s") as HTMLSelectElement).value).toBe("38");
  });

  it("4 colours x 7 sizes: two rows, 4 dots and a select of 7 sizes - never 28 combinations", async () => {
    const { shadow } = await harness(shoe());
    expect(shadow.querySelectorAll(".og")).toHaveLength(2);
    expect(shadow.querySelectorAll(".sws .sw")).toHaveLength(4);
    expect(shadow.querySelectorAll(".chip")).toHaveLength(0);
    expect(selects(shadow)).toHaveLength(1);
    expect(optionTexts(selects(shadow)[0])).toEqual(SIZES);
    // The first line names it and cannot be chosen; nothing is chosen for the shopper.
    expect(selects(shadow)[0].options[0].textContent).toBe("Choose a size");
    expect(selects(shadow)[0].options[0].disabled).toBe(true);
    expect(selects(shadow)[0].value).toBe("");
    expect(selects(shadow)[0].getAttribute("aria-label")).toBe("Size");
    // No label lines (Omer, 15.12): the dots' group and the select name themselves.
    expect(shadow.querySelectorAll(".opt-n, .opt-l")).toHaveLength(0);
    expect(shadow.querySelector(".sws")!.getAttribute("aria-label")).toBe("Color");
    expect((dot(shadow, "Navy").querySelector(".sw-c") as HTMLElement).style.backgroundColor).toBe("rgb(31, 42, 68)");
  });

  it("a colour alone chooses nothing; colour and size choose the exact variant, its price, and Add to cart", async () => {
    const { shadow } = await harness(shoe());
    dot(shadow, "Beige").click();
    expect(add(shadow).disabled).toBe(true);
    expect(dot(shadow, "Beige").getAttribute("aria-pressed")).toBe("true");
    choose(shadow, "40");
    expect(add(shadow).disabled).toBe(false);
    expect(shadow.querySelector(".pr-from")).toBeNull();
    expect(shadow.querySelector(".card-pr")!.textContent).toContain("$99");
    // Another colour keeps the size and resolves its own variant.
    dot(shadow, "Black").click();
    expect(opt(shadow, "40").selected).toBe(true);
    expect(shadow.querySelector(".card-pr")!.textContent).toContain("$120");
  });

  it("a value nothing in stock has with the other picks is struck and off; before a colour, every size is open", async () => {
    const { shadow } = await harness(shoe());
    expect(SIZES.every((s) => !opt(shadow, s).disabled)).toBe(true);
    dot(shadow, "White").click();
    expect(SIZES.filter((s) => opt(shadow, s).disabled)).toEqual(["36", "42"]);
    expect(opt(shadow, "36").textContent).toBe("36 (Sold out)");
    dot(shadow, "Black").click();
    choose(shadow, "42");
    expect(dot(shadow, "White").disabled).toBe(true);
    expect(dot(shadow, "Navy").disabled).toBe(false);
  });

  it("the chosen colour's own picture leads; no picture of its own, or not https, keeps the main one", async () => {
    const { shadow } = await harness(shoe());
    const main = "https://cdn.shopify.com/s/files/1/x.jpg";
    expect(picture(shadow)).toBe(main);
    dot(shadow, "White").click();
    expect(picture(shadow)).toBe(IMG.White);
    choose(shadow, "38");
    expect(picture(shadow)).toBe(IMG.White);
    dot(shadow, "Black").click();
    expect(picture(shadow)).toBe(main);
    dot(shadow, "Navy").click();
    expect(picture(shadow)).toBe(main);
  });

  it("a variant with a picture of its own shows it, over its colour's", async () => {
    const p = shoe();
    const whiteFortyOne = p.variants.find((v: any) => v.title === "White / 41");
    whiteFortyOne.imageUrl = "https://cdn.shopify.com/white-41.jpg";
    const { shadow } = await harness(p);
    dot(shadow, "White").click();
    choose(shadow, "41");
    expect(picture(shadow)).toBe("https://cdn.shopify.com/white-41.jpg");
  });

  it("the server's chosen variant opens pressed in both rows", async () => {
    const { shadow } = await harness(shoe({ selectedVariantId: "v10" }));
    expect(dot(shadow, "White").getAttribute("aria-pressed")).toBe("true");
    expect(opt(shadow, "38").selected).toBe(true);
    expect(add(shadow).disabled).toBe(false);
  });

  it("a value in two rows (a Woo variation in its own order): one select of the 28 variants", async () => {
    const p = shoe();
    p.variants[3].options = ["39", "Black"];
    const { shadow } = await harness(p);
    expect(shadow.querySelectorAll(".og")).toHaveLength(0);
    expect(shadow.querySelectorAll(".chip")).toHaveLength(0);
    expect(selects(shadow)).toHaveLength(1);
    expect(optionTexts(selects(shadow)[0])).toHaveLength(28);
  });

  it("a variant missing a value (Woo 'any'): no rows", async () => {
    const p = shoe();
    p.variants[0].options = ["Black"];
    const { shadow } = await harness(p);
    expect(shadow.querySelectorAll(".og")).toHaveLength(0);
  });

  const sizes12 = (over: Record<string, any> = {}) =>
    makeProduct({
      optionNames: ["Size"],
      variants: Array.from({ length: 12 }, (_, k) => ({
        variantId: `s${k}`, title: `EU ${35 + k}`, price: "120.00", compareAtPrice: null, available: true, options: [`EU ${35 + k}`], requiresSellingPlan: false,
      })),
      ...over,
    });

  it("one option with 12 values: all 12 in one select, nothing hidden behind a \"more\"", async () => {
    const { shadow } = await harness(sizes12());
    expect(selects(shadow)).toHaveLength(1);
    expect(optionTexts(selects(shadow)[0])).toEqual(Array.from({ length: 12 }, (_, k) => `EU ${35 + k}`));
    expect(shadow.querySelector(".chip-more")).toBeNull();
    choose(shadow, "EU 46");
    expect(selects(shadow)[0].value).toBe("s11");
    expect(add(shadow).disabled).toBe(false);
  });

  // A live message (the server's cross-sell after an add) rebuilds the list: the card must come back as it was.
  async function withSocket(run: (push: (id: string) => Promise<void>) => Promise<void>) {
    const handlers: Record<string, any> = {};
    (window as any).io = vi.fn(() => ({ on: (ev: string, fn: any) => { handlers[ev] = fn; }, io: { on: vi.fn() }, connected: false, disconnect: vi.fn(), close: vi.fn() }));
    try {
      await run(async (id) => {
        expect(typeof handlers["visitor:message"]).toBe("function");
        handlers["visitor:message"]({
          conversationId: "conv1",
          message: { id, direction: "OUTBOUND", body: "More you may like", messageType: "text", author: "Store Assistant", authorKind: "ai", createdAt: new Date().toISOString(), commerce: null },
        });
        await new Promise((r) => setTimeout(r, 20));
      });
    } finally {
      delete (window as any).io;
    }
  }

  it("a new message after Add to cart keeps \"Added to cart\" and the picks; one goes in (no stepper, Omer 15.12)", async () => {
    await withSocket(async (push) => {
      const { shadow } = await harness(shoe());
      dot(shadow, "White").click();
      choose(shadow, "40");
      add(shadow).click();
      await new Promise((r) => setTimeout(r, 20));
      expect(shadow.textContent).toContain("Added to cart");
      await push("x2");
      expect(shadow.textContent).toContain("More you may like");
      expect(shadow.textContent).toContain("Added to cart");
      expect(dot(shadow, "White").getAttribute("aria-pressed")).toBe("true");
      expect(opt(shadow, "40").selected).toBe(true);
      expect(shadow.querySelector(".qty")).toBeNull();
      expect(picture(shadow)).toBe(IMG.White);
    });
  });

  it("an add that finishes after the list was rebuilt confirms on the card on screen", async () => {
    await withSocket(async (push) => {
      const { shadow } = await harness(shoe());
      let release!: () => void;
      (globalThis as any).fetch = vi.fn(() => new Promise((resolve) => { release = () => resolve({ ok: true, json: async () => ({ items: [] }) }); }));
      dot(shadow, "Black").click();
      choose(shadow, "38");
      add(shadow).click();
      await new Promise((r) => setTimeout(r, 20));
      await push("x2");
      expect(shadow.textContent).not.toContain("Added to cart");
      release();
      // Waits for the add's own chain (the cart read after it), not a fixed 20ms: under a
      // full-file run that chain outlasted it and the test failed on a correct widget.
      for (let k = 0; k < 100 && !shadow.textContent!.includes("Added to cart"); k++) await new Promise((r) => setTimeout(r, 20));
      expect(shadow.textContent).toContain("Added to cart");
    });
  });

  it("a carousel card that opened its options stays open through a new message", async () => {
    await withSocket(async (push) => {
      const two = { ...shoe(), productId: "222", title: "Second" };
      const { shadow } = await boot({
        messages: [{ id: "c1", direction: "OUTBOUND", body: "Two", messageType: "shopify_product", author: "Store Assistant", authorKind: "ai", createdAt: new Date().toISOString(), commerce: { addToCartEnabled: true, products: [shoe(), two] } }],
      });
      expect(shadow.querySelectorAll(".og")).toHaveLength(0);
      (Array.from(shadow.querySelectorAll(".card button")).find((b) => b.textContent === "Choose a size") as HTMLButtonElement).click();
      expect(shadow.querySelectorAll(".og")).toHaveLength(2);
      await push("x2");
      expect(shadow.querySelectorAll(".og")).toHaveLength(2);
    });
  });

  it("the server's chosen value opens chosen in the select", async () => {
    const { shadow } = await harness(sizes12({ selectedVariantId: "s10" }));
    expect(selects(shadow)[0].value).toBe("s10");
    expect(selects(shadow)[0].hasAttribute("data-empty")).toBe(false);
  });
});
