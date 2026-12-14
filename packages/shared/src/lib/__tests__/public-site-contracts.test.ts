/**
 * Two things the public site got wrong that no unit test could have caught,
 * because both were about a browser rather than about a function.
 *
 * The tab icon: a black PNG at `media="(prefers-color-scheme: light)"` and a
 * white one at `dark` is correct markup, and Chrome ignores `media` on a
 * favicon link entirely. A visitor in dark mode got the black mark on a dark
 * tab strip while Firefox and Safari looked right, which is what made it read
 * as a caching problem rather than a browser difference. The fix is one SVG
 * carrying both colourways, so no browser has to choose between two files.
 *
 * The cookie banner: consent lived in localStorage, which is keyed by ORIGIN,
 * and this site is four origins. Answering the question on gotcha.co.il left
 * help.gotcha.co.il still asking. The fix is a cookie on the registrable
 * domain - and that domain has to be found by probing, because gotcha.co.il
 * has a two-label public suffix and "everything after the first dot" yields
 * `.co.il`, which browsers refuse outright.
 *
 * These assertions are static: they read the files and check the decisions are
 * still there. The behaviour itself is verified in a real browser against the
 * built export, which is the only place either question has a real answer.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

function repoRoot(): string {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    const pkg = path.join(dir, "package.json");
    if (fs.existsSync(pkg)) {
      try {
        if (JSON.parse(fs.readFileSync(pkg, "utf8")).workspaces) return dir;
      } catch { /* keep walking */ }
    }
    dir = path.dirname(dir);
  }
  throw new Error("workspace root not found");
}
const ROOT = repoRoot();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

/** Flat RGBA from a PNG, enough for the icons: 8-bit truecolour with alpha. */
function readPng(file: string): Buffer {
  const buf = fs.readFileSync(file);
  let pos = 8;
  let w = 0, h = 0;
  const idat: Buffer[] = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      if (data[8] !== 8 || data[9] !== 6) throw new Error(`${file}: expected 8-bit RGBA`);
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * 4;
  const out = Buffer.alloc(stride * h);
  let prev = Buffer.alloc(stride);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[p++];
    const line = Buffer.from(raw.subarray(p, p + stride));
    p += stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? line[x - 4] : 0;
      const b = prev[x];
      const c = x >= 4 ? prev[x - 4] : 0;
      if (f === 1) line[x] = (line[x] + a) & 255;
      else if (f === 2) line[x] = (line[x] + b) & 255;
      else if (f === 3) line[x] = (line[x] + ((a + b) >> 1)) & 255;
      else if (f === 4) {
        const q = a + b - c;
        const pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c);
        line[x] = (line[x] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
    }
    line.copy(out, y * stride);
    prev = line;
  }
  return out;
}

describe("the tab icon is one picture, in every size and every theme", () => {
  const LAYOUTS = [
    // Both of the landing's root layouts take this one object (see below).
    ["marketing", "landing/src/lib/site-metadata.ts", "/assets"],
    ["application", "frontend/src/app/layout.tsx", ""],
  ] as const;
  const SIZES = [16, 32, 48, 96];

  for (const [name, rel] of LAYOUTS) {
    it(`${name}: declares PNG icons`, () => {
      const src = read(rel);
      expect(src, "the icons are PNG").toMatch(/favicon-\$\{n\}\.png/);
      expect(src, "declared with their type").toMatch(/type:\s*"?'?image\/png/);
      expect(src, "and their sizes, so the browser picks rather than scales")
        .toMatch(/sizes:\s*`\$\{n\}x\$\{n\}`/);
      expect(src, "at the four sizes a browser asks for")
        .toContain(`[${SIZES.join(", ")}].map(`);
    });

    it(`${name}: versions the icon URLs`, () => {
      // Cloudflare caches them at the edge for four hours and keys on the whole
      // URL. Without a hash in the query, a new icon reaches the origin and the
      // visitor keeps the old one - which is most of why this took three goes.
      const src = read(rel);
      expect(src, "the stamp is generated beside the icons").toContain("ICON_VERSION");
      for (const file of ["favicon-${n}.png", "favicon.ico", "apple-touch-icon.png"]) {
        expect(src, `${file} must carry the version`).toContain(`${file}?v=\${ICON_VERSION}`);
      }
    });

    it(`${name}: offers no media-scoped icon`, () => {
      // Chrome ignores `media` on a favicon link, so a media-scoped icon is not
      // a preference - it is an extra file the browser may pick for reasons of
      // its own, and one of the two is always wrong for the tab it lands on.
      const icons = /icons:\s*\{[\s\S]*?\n  \},/.exec(read(rel));
      expect(icons, "the layout must still declare icons").not.toBeNull();
      expect(icons![0], "a favicon link's `media` is not honoured by Chrome")
        .not.toMatch(/prefers-color-scheme/);
    });
  }

  it("marketing: every root layout takes the shared icons", () => {
    // The landing has a root layout per design (2026-11-14). A layout that
    // declared its own metadata would drop the icons above on its pages.
    const layouts = ["landing/src/app/(site)/layout.tsx", "landing/src/app/(v8)/layout.tsx"];
    const app = path.join(ROOT, "landing/src/app");
    const found = fs.readdirSync(app, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(app, e.name, "layout.tsx")))
      .map((e) => `landing/src/app/${e.name}/layout.tsx`)
      .concat(fs.existsSync(path.join(app, "layout.tsx")) ? ["landing/src/app/layout.tsx"] : [])
      .sort();
    expect(found, "a new root layout must be added here").toEqual(layouts);
    for (const rel of layouts) {
      expect(read(rel), rel).toMatch(/export const metadata: Metadata = siteMetadata;/);
    }
  });

  it("every declared size exists, and is that size", () => {
    // Declaring 48x48 and shipping a scaled 32 is worse than not declaring it:
    // the browser trusts the attribute and picks the wrong file for the slot.
    for (const n of SIZES) {
      const png = fs.readFileSync(path.join(ROOT, `landing/public/assets/favicon-${n}.png`));
      expect(png.subarray(0, 8), `favicon-${n}.png must be a PNG`)
        .toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      expect([png.readUInt32BE(16), png.readUInt32BE(20)], `favicon-${n}.png must be ${n}x${n}`)
        .toEqual([n, n]);
    }
  });

  it("is the mark itself, on nothing", () => {
    // A tile in the accent was tried and was not what was asked for: the icon
    // is the supplied logo, and a background is a design decision that is not
    // this file's to make. The trade-off is accepted rather than designed
    // around - white reads on a dark tab strip and is faint on a light one.
    for (const n of SIZES) {
      const rgba = readPng(path.join(ROOT, `landing/public/assets/favicon-${n}.png`));
      let clear = 0;
      const inks = new Set<string>();
      for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i + 3] === 0) clear++;
        else if (rgba[i + 3] > 200) inks.add(`${rgba[i]},${rgba[i + 1]},${rgba[i + 2]}`);
      }
      expect(clear, `favicon-${n}.png must keep the mark's transparency`).toBeGreaterThan(0);
      expect([...inks], `favicon-${n}.png must be one flat colour`).toEqual(["255,255,255"]);
    }
  });

  it("carries no theme-aware icon at all", () => {
    // Chromium rasterises a favicon through a restricted path that applies
    // neither `media` on the link nor `prefers-color-scheme` inside an SVG: it
    // takes the light branch and paints the ink mark onto a dark tab strip.
    // Both earlier attempts were theme-aware and both came out black there, so
    // the SVG that carried the switch is gone rather than corrected.
    expect(
      fs.existsSync(path.join(ROOT, "landing/public/assets/favicon.svg")),
      "the theme-switching SVG was the bug, not the fix",
    ).toBe(false);
  });

  it("the application serves the same files, not copies that can drift", () => {
    // build-favicons.mjs writes both trees, so this cannot fall out of step by
    // someone forgetting the second copy.
    for (const n of [...SIZES]) {
      expect(
        fs.readFileSync(path.join(ROOT, `frontend/public/favicon-${n}.png`)),
        `favicon-${n}.png must be identical on both hosts`,
      ).toEqual(fs.readFileSync(path.join(ROOT, `landing/public/assets/favicon-${n}.png`)));
    }
  });
});

describe("one answer to the cookie question, across every hostname", () => {
  const consent = () => read("landing/src/lib/consent.ts");

  it("stores the decision in a cookie with an explicit domain", () => {
    expect(consent(), "localStorage is keyed by origin and this site is four of them")
      .toMatch(/document\.cookie\s*=\s*[^\n]*domain=/);
  });

  it("finds that domain by probing, not by slicing the hostname", () => {
    // `gotcha.co.il` has a two-label public suffix. Deriving the parent domain
    // by string surgery yields `.co.il`, browsers refuse it, and the cookie is
    // silently never set - which looks exactly like the bug being fixed.
    const src = consent();
    expect(src).toMatch(/document\.cookie\s*=\s*`[^`]*probe/i);
    expect(src, "a comment is not enough - the reason has to be in the code")
      .toMatch(/document\.cookie\.includes\(/);
  });

  it("prefers the cookie over the legacy localStorage record", () => {
    // Inside readConsent specifically. Comparing positions across the whole
    // file would only be comparing where the constants are declared.
    const body = /export function readConsent\(\)[\s\S]*?\n\}/.exec(consent());
    expect(body, "readConsent must exist").not.toBeNull();
    const cookieRead = body![0].indexOf("readCookie(NAME)");
    const legacyRead = body![0].indexOf("LEGACY_KEY");
    expect(cookieRead, "the cookie must be read").toBeGreaterThan(-1);
    expect(legacyRead, "the old record must still be honoured, once").toBeGreaterThan(-1);
    expect(cookieRead, "an old same-origin record must not shadow the shared one")
      .toBeLessThan(legacyRead);
  });

  it("names the cookie in both language versions of the Cookie Policy", () => {
    // The policy said the answer was kept in localStorage. It is a published
    // legal document, so the code moving is only half of the change.
    const name = /const NAME = '([^']+)'/.exec(consent());
    expect(name, "the consent cookie must have one name in one place").not.toBeNull();
    for (const lang of ["en", "he"]) {
      expect(read(`docs/legal/${lang}/cookie-policy.md`), `${lang} policy must name the cookie`)
        .toContain(name![1]);
    }
  });
});

/**
 * The phone follows the design; the desktop does not move.
 *
 * The mobile export finished four product-page sections and recropped the home
 * hero, and both show on desktop as well as on the phone. The desktop is signed
 * off as it stands, so those five are admitted below the design's breakpoint
 * and held off above it - and nothing else in the port is allowed to differ.
 *
 * Measured rather than asserted, in a browser, against the design served from
 * its own folder: at 393, 375 and 320 the built page is the same height as the
 * design to the pixel, and every one of the design's 93 mobile rules reaches at
 * least as many elements in the build as in the design. These assertions keep
 * the three mechanisms that make that true from being quietly removed.
 */
describe("the phone layout is wired to the design", () => {
  const expander = () => read("landing/tools/expand-style-selectors.mjs");
  const compiler = () => read("landing/tools/dc2jsx.mjs");

  it("gives the host the id the runtime gives it", () => {
    // support.js sets hostEl.id = "dc-root", and the design's fitMobile() walks
    // `#dc-root *` to stack pixel-sized columns and lift 10px labels. Without
    // the id that selector matched nothing and the phone came out ~700px short.
    expect(compiler()).toContain('name: \'id\', value: \'dc-root\'');
    for (const rel of ["landing/src/generated/Template.jsx", "landing/src/generated/Chrome.jsx"]) {
      expect(read(rel), `${rel} must carry the host id`).toContain('id="dc-root"');
    }
  });

  it("matches the flex shorthand the server renders", () => {
    // CSSOM serialises `flex: 1` as `flex: 1 1 0%`, which is what the design's
    // selector is written against; the server-rendered attribute still says
    // `flex:1`. 52 flex children on the home page alone.
    expect(expander()).toMatch(/function flexShorthand/);
    const css = read("landing/src/app/globals.css");
    expect(css, "the anchored suffix form must be emitted").toMatch(/\[style\$="flex:\s?1"\]/);
  });

  it("anchors that shorthand instead of matching it loosely", async () => {
    // A bare [style*="flex:1"] also hits flex:1 1 420px and flex:1.35, which
    // this rule never touches - the design's runtime spells those out in full,
    // so its own selector never sees them. Tested on the expander rather than
    // on the sheet, because the design has its OWN loose
    // `.m-norow > [style*="flex: 1"]`, which is reproduced faithfully and is a
    // different rule.
    const { expandStyleSelectors } = await import(
      path.join(ROOT, "landing/tools/expand-style-selectors.mjs")
    );
    const { css } = expandStyleSelectors('[style*="flex: 1 1 0"]{flex-basis:100% !important}');
    expect(css, "the suffix form catches the declaration when it is last").toContain('[style$="flex:1"]');
    expect(css, "and the `;` form when something follows it").toContain('[style*="flex:1;"]');
    const selectors = css.slice(0, css.indexOf("{"));
    expect(selectors, "never unanchored").not.toMatch(/\[style\*="flex:\s?1"\]/);
  });

  it("keeps the design's own mobile breakpoint", () => {
    // 820px in the design, so the freeze starts at 821 and there is no width
    // where both apply or neither does.
    expect(read("landing/design/GOTCHA Landing.dc.html")).toContain("@media (max-width: 820px)");
    expect(read("landing/src/app/site.css")).toContain("@media (min-width: 821px)");
  });
});
