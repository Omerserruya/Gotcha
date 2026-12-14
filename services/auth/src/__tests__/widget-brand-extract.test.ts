/**
 * The widget's brand candidates from the merchant's home page (2026-11-11):
 * each source in its order, absolute URLs, formats the upload can never take
 * skipped, colours rejected or darkened for white text, and every extra fetch
 * through the SSRF guard (a stylesheet or a manifest on 169.254.169.254 or a
 * 10.x address is refused before any request leaves).
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  extractBrandCandidates,
  guardedTextFetch,
  normalizeColor,
  readableBrand,
  inkContrast,
  isNearWhiteOrBlack,
  buttonColor,
  renderedColors,
  dominantRendered,
  varUses,
  widgetLanguage,
  prefillWidgetFromScan,
  prefillContext,
  MIN_CONTRAST,
} from "../services/widget-brand-extract";

const ORIGIN = "https://shop.example";
const none = async () => null;

afterEach(() => vi.restoreAllMocks());

describe("logo", () => {
  it("apple-touch-icon, then sized icons (64px and up), then the manifest, the header logo, og:image; absolute URLs", async () => {
    const html = `<html lang="he"><head>
      <link rel="icon" href="/fav-32.png" sizes="32x32">
      <link rel="icon" href="/fav-192.png" sizes="192x192">
      <link rel="apple-touch-icon" href="/apple.png">
      <link rel="icon" href="/fav.svg">
      <link rel="shortcut icon" href="/favicon.ico">
      <link rel="manifest" href="/site.webmanifest">
      <meta property="og:image" content="https://cdn.shop.example/og.jpg">
      </head><body><header><a href="/"><img class="custom-logo" src="/wp-content/uploads/logo.png" alt="Shop"></a><img src="/cart.png"></header></body></html>`;
    const fetchText = async (url: string) => (url.endsWith("site.webmanifest") ? JSON.stringify({ icons: [{ src: "icons/512.png", sizes: "512x512" }] }) : null);
    const c = await extractBrandCandidates(ORIGIN, html, fetchText);
    expect(c.logos.map((l) => [l.source, l.url])).toEqual([
      ["apple-touch-icon", "https://shop.example/apple.png"],
      ["icon", "https://shop.example/fav-192.png"],
      ["manifest", "https://shop.example/icons/512.png"],
      ["header-img", "https://shop.example/wp-content/uploads/logo.png"],
    ]);
    // SVG and ICO are never candidates: the upload refuses them.
    expect(c.logos.some((l) => /\.(svg|ico)$/.test(l.url))).toBe(false);
    expect(c.language).toBe("he");
  });

  it("og:image is the last resort for the logo and the first for the hero", async () => {
    const html = `<head><meta property="og:image" content="/og.jpg"></head><body><div class="hero-banner"><img src="/banner.jpg" width="1600"><img src="/tiny.jpg" width="40"></div></body>`;
    const c = await extractBrandCandidates(ORIGIN, html, none);
    expect(c.logos.map((l) => l.url)).toEqual(["https://shop.example/og.jpg"]);
    expect(c.heroes.map((h) => h.url)).toEqual(["https://shop.example/og.jpg", "https://shop.example/banner.jpg"]);
  });
});

describe("what is never a candidate", () => {
  it("an inline SVG icon (the demo store's) and a stray-quoted href are dropped", async () => {
    const html = `<head><link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'><rect/></svg>"></head>`;
    const c = await extractBrandCandidates(ORIGIN, html, none);
    expect(c.logos).toEqual([]);
  });

  it("an http image on an https site is asked for over https", async () => {
    const c = await extractBrandCandidates(ORIGIN, `<head><meta property="og:image" content="http://shop.example/cdn/og.jpg"></head>`, none);
    expect(c.heroes[0]!.url).toBe("https://shop.example/cdn/og.jpg");
  });

  it("a password page gives nothing: its button colour is the platform's (Shopify #008060)", async () => {
    const html = `<html lang="en"><head><meta name="theme-color" content="#008060"><meta property="og:image" content="/og.png"></head>
      <body><form method="post" action="/password"><input type="password" name="password"></form><style>button{background:#008060}</style></body></html>`;
    const c = await extractBrandCandidates(ORIGIN, html, none);
    expect(c).toMatchObject({ logos: [], colors: [], heroes: [], language: "en", rejected: [{ reason: "gated_page" }] });
  });
});

describe("why a candidate was left out (the console preview shows it)", () => {
  it("svg, too small, near white, duplicate: each with its fixed reason", async () => {
    const html = `<head><link rel="icon" href="/a.svg"><link rel="icon" href="/b.png" sizes="16x16"><meta name="theme-color" content="#fefefe">
      <style>:root{--primary:#1d4ed8;--accent:#1d4ed8}</style></head>`;
    const c = await extractBrandCandidates(ORIGIN, html, none);
    expect(c.rejected.map((r) => [r.kind, r.reason])).toEqual([
      ["logo", "too_small"], ["logo", "svg_unsafe"], ["color", "near_white_or_black"], ["color", "duplicate"],
    ]);
  });
});

describe("colour", () => {
  it("theme-color first, then the manifest, what the buttons paint, then a declared variable nothing reads; near-white rejected", async () => {
    const html = `<head><meta name="theme-color" content="#ffffff"><link rel="manifest" href="/m.json"><link rel="stylesheet" href="/wp-content/themes/x/style.css">
      <style>:root{--color-primary:#0f766e}</style></head><body></body>`;
    const fetchText = async (url: string) =>
      url.endsWith("m.json") ? JSON.stringify({ theme_color: "#7e22ce" })
        : url.endsWith("style.css") ? ".btn{background:#b91c1c}.btn:hover{background:#000}button{background-color:#b91c1c}.footer{background:#c2410c}" : null;
    const c = await extractBrandCandidates(ORIGIN, html, fetchText);
    expect(c.colors.map((x) => [x.source, x.hex])).toEqual([
      ["manifest", "#7e22ce"],
      ["rendered", "#b91c1c"],
      ["css-variable", "#0f766e"],
    ]);
  });

  // Addict (2026-12-14): a black-and-white store; the buttons, the announcement bar and the cart count paint
  // var(--ink), the declared --accent brown is read three times.
  const ADDICT_CSS = `:root{--bg:#f7f5f0;--ink:#1b1a18;--accent:#8a6a4f;--line:#ddd7cd}
    .btn, .button, button.button{display:inline-flex;background:var(--ink);color:var(--bg)}
    .btn--outline{background:transparent;color:var(--ink)}
    .btn--light{background:var(--bg);color:var(--ink)}
    .btn:hover{background:var(--accent)}
    .announce{background:var(--ink);color:#eae6de}
    .site-header{background:rgba(247,245,240,.94)}
    .single_add_to_cart_button{background:var(--ink)}
    .cart-count{background:var(--ink)}
    a.link{color:var(--accent)} .price{color:var(--accent)} h1{color:var(--ink)}`;

  it("★ what the site paints wins over what it declares: a black-and-white store is black (Addict)", async () => {
    const html = `<head><link rel="stylesheet" href="/wp-content/themes/addict/assets/css/addict.css"></head><body></body>`;
    const c = await extractBrandCandidates(ORIGIN, html, async (u: string) => (u.endsWith("addict.css") ? ADDICT_CSS : null));
    expect(c.colors[0]).toMatchObject({ source: "rendered", hex: "#1b1a18", dominant: true });
    expect(c.colors.find((x) => x.hex === "#8a6a4f" || x.original === "#8a6a4f")?.dominant).toBeUndefined();
    // Cream text on it reads.
    expect(inkContrast(c.colors[0]!.hex)).toBeGreaterThanOrEqual(MIN_CONTRAST);
  });

  it("rendered colours resolve var(), skip hover and see-through, never count a near-white", () => {
    const r = renderedColors(ADDICT_CSS);
    expect(r[0]).toEqual({ hex: "#1b1a18", uses: 3 });
    expect(r.some((x) => x.hex === "#8a6a4f")).toBe(false);
    expect(r.some((x) => x.hex === "#f7f5f0")).toBe(false);
    expect(varUses(ADDICT_CSS, "accent")).toBe(3);
  });

  it("a rendered colour leads only when it is plainly the most painted (3 rules and twice the next)", () => {
    expect(dominantRendered([{ hex: "#111111", uses: 4 }, { hex: "#b91c1c", uses: 2 }])?.hex).toBe("#111111");
    expect(dominantRendered([{ hex: "#111111", uses: 4 }, { hex: "#b91c1c", uses: 3 }])).toBeNull();
    expect(dominantRendered([{ hex: "#111111", uses: 2 }])).toBeNull();
    expect(dominantRendered([])).toBeNull();
  });

  it("a near-black that is only body text is still no brand colour", async () => {
    const c = await extractBrandCandidates(ORIGIN, `<head><style>:root{--color-primary:#0a0a0a} body{color:#0a0a0a}</style></head>`, none);
    expect(c.colors).toEqual([]);
  });

  it("a brand the widget's own text reads on is kept as it is: yellow stays yellow (dark text)", () => {
    // drcomfort's button yellow: white fails, the widget's ink reads.
    expect(readableBrand("#ffe901")).toBe("#ffe901");
    expect(inkContrast("#ffe901")).toBeGreaterThanOrEqual(MIN_CONTRAST);
    for (const c of ["#38bdf8", "#f472b6", "#1d4ed8", "#0f766e"]) expect(readableBrand(c)).toBe(c);
  });

  it("only a mid tone neither cream nor ink reads on is darkened, same hue, until cream does", () => {
    for (const c of ["#777777", "#c0392b80".slice(0, 7), "#8a6a4f"]) {
      if (inkContrast(c) >= MIN_CONTRAST) continue;
      const d = readableBrand(c);
      expect(d).not.toBe(c);
      expect(inkContrast(d)).toBeGreaterThanOrEqual(MIN_CONTRAST);
      expect(d).not.toBe("#000000");
    }
    expect(inkContrast("#777777")).toBeLessThan(MIN_CONTRAST);
  });

  it("parses the colour forms a stylesheet uses; see-through is not a colour", () => {
    expect(normalizeColor("#ABC")).toBe("#aabbcc");
    expect(normalizeColor("#1d4ed8ff")).toBe("#1d4ed8");
    expect(normalizeColor("rgb(29, 78, 216)")).toBe("#1d4ed8");
    expect(normalizeColor("rgba(29,78,216,0.2)")).toBeNull();
    expect(normalizeColor("var(--x)")).toBeNull();
    expect(isNearWhiteOrBlack("#fafafa")).toBe(true);
    expect(isNearWhiteOrBlack("#0a0a0a")).toBe(true);
    expect(buttonColor(".site-header{background:#123}")).toBeNull();
  });
});

describe("the SSRF guard on every extra fetch", () => {
  it("a manifest or stylesheet on a metadata or private address is refused before any request", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    for (const url of ["http://169.254.169.254/latest/meta-data/", "http://10.0.0.5/style.css", "http://127.0.0.1/m.json", "http://[::1]/a.css"]) {
      expect(await guardedTextFetch(url, 1000)).toBeNull();
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("the extraction itself uses the guard by default", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const html = `<head><link rel="manifest" href="http://169.254.169.254/m.json"><link rel="stylesheet" href="http://10.1.2.3/theme.css"></head>`;
    const c = await extractBrandCandidates(ORIGIN, html);
    expect(spy).not.toHaveBeenCalled();
    expect(c.colors).toEqual([]);
  });

  it("a body past the cap is refused, not cut", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("x".repeat(5000), { status: 200, headers: { "content-length": "5000" } }));
    expect(await guardedTextFetch("https://93.184.216.34/big.css", 1000)).toBeNull();
  });
});

describe("language", () => {
  it("from the html lang, else from the letters", () => {
    expect(widgetLanguage(`<html lang="he-IL">`)).toBe("he");
    expect(widgetLanguage(`<html lang="en-US">`)).toBe("en");
    expect(widgetLanguage(`<html><body>${"שלום עולם ".repeat(40)}</body></html>`)).toBe("he");
    expect(widgetLanguage(`<html><body>hello</body></html>`)).toBeNull();
  });
});

describe("the hand-over", () => {
  it("sends the candidates and what the scan learned; a failure never throws", async () => {
    const sent: any[] = [];
    await prefillWidgetFromScan(
      { authorization: "Bearer a", origin: ORIGIN, candidates: { logos: [], colors: [{ hex: "#1d4ed8", original: "#1d4ed8", source: "theme-color" }], heroes: [], language: "he", rejected: [] }, report: { business: { name: "Shop", summary: "Scarves" }, brand: { voice: "warm" } } },
      async (auth, body) => { sent.push([auth, body]); return { status: "done" }; },
    );
    expect(sent[0][0]).toBe("Bearer a");
    expect(sent[0][1]).toMatchObject({ domain: ORIGIN, language: "he", colors: [{ hex: "#1d4ed8" }], context: { businessName: "Shop", summary: "Scarves", voice: "warm" } });
    await expect(prefillWidgetFromScan({ authorization: "x", origin: ORIGIN, candidates: null, report: null }, async () => { throw new Error("down"); })).resolves.toBeNull();
    expect(prefillContext(null)).toMatchObject({ businessName: null });
  });
});

describe("the preview's inputs", () => {
  it("a typed site becomes the https origin; junk is refused", async () => {
    const { previewOrigin, pageContext } = await import("../services/widget-brand-extract");
    expect(previewOrigin("shop.co.il/about?x=1")).toBe("https://shop.co.il");
    expect(previewOrigin("http://shop.co.il")).toBe("http://shop.co.il");
    expect(previewOrigin("localhost")).toBeNull();
    expect(previewOrigin("javascript:alert(1)")).toBeNull();
    expect(previewOrigin(42)).toBeNull();
    expect(pageContext({ html: `<meta name="description" content="Scarves">`, text: "Hand made", siteName: "Shop" })).toMatchObject({ businessName: "Shop", summary: "Scarves | Hand made" });
  });
});
