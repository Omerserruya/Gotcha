#!/usr/bin/env node
/**
 * Content-hash the storefront widget so a cache can never serve a stale
 * one.
 *
 * The bug this exists to make impossible: the Liquid carried a hand-typed
 * `?v=20260729`, four commits then changed the bundle without touching
 * it, and every browser that had already fetched that URL kept the old
 * code for the four hours of its max-age. Verification never caught it
 * because the test page invented a fresh `?v=` each run - a URL no cache
 * had ever seen.
 *
 * The shape that cannot rot:
 *
 *   bootstrap   stable URL, `no-cache` -> revalidated on every page load,
 *               304 when unchanged, so it is always current and costs
 *               almost nothing.
 *   chat bundle content-hashed filename, `immutable` -> cached forever,
 *               and a new build is a NEW URL by construction.
 *
 * The bootstrap carries the hashed bundle name baked in, so the pair can
 * never disagree: whichever bootstrap you have names the exact bundle it
 * was built against.
 *
 * Run: node scripts/widget/build-widget.mjs [--check]
 *   --check  verify the build output is current without writing (CI).
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import process from "node:process";

const ROOT = path.resolve(new URL("../..", import.meta.url).pathname);
const DIR = path.join(ROOT, "frontend/public/widget");
const BOOTSTRAP = path.join(DIR, "gotcha-shopify-bootstrap.js");
const CHAT_SRC = path.join(DIR, "gotcha-shopify-chat.js");
// The code snippet's UI (adapter, bubble, pop-up). chatcenter-widget.js is a
// fixed-name stub that a CDN can pin; it loads this by the manifest's name.
const SITE_SRC = path.join(DIR, "gotcha-site.js");
const MANIFEST = path.join(DIR, "widget-manifest.json");
const LIQUID = path.join(ROOT, "shopify-app/extensions/gotcha-chat/blocks/gotcha_chat.liquid");

const checkOnly = process.argv.includes("--check");

function hash(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12);
}

// The launcher core (widget parity, 16.12): one source, inlined into every
// scope of the two loaders that draws a launcher or pop-up, between its own
// markers. Before the hashes, so a change to it is a new site script name.
const CORE = path.join(ROOT, "scripts/widget/launcher-core.js");
const coreSource = fs.readFileSync(CORE, "utf8").trim();
const CORE_BLOCK = /\/\* @launcher-core: inlined[\s\S]*?\/\* @launcher-core:end \*\//g;
function inlineCore(file, text, expected) {
  const found = (text.match(CORE_BLOCK) || []).length;
  if (found !== expected) {
    console.error(`✗ ${path.basename(file)} has ${found} launcher-core blocks, expected ${expected}.`);
    process.exit(1);
  }
  return text.replace(CORE_BLOCK, () => coreSource);
}
const siteRaw = fs.readFileSync(SITE_SRC, "utf8");
const siteInlined = inlineCore(SITE_SRC, siteRaw, 2);

const chatSource = fs.readFileSync(CHAT_SRC);
const chatHash = hash(chatSource);
const chatName = `gotcha-shopify-chat.${chatHash}.js`;
const siteSource = Buffer.from(siteInlined);
const siteHash = hash(siteSource);
const siteName = `gotcha-site.${siteHash}.js`;

// The bootstrap names the bundle it was built against. Rewriting this
// constant is what ties the two halves together.
const MARKER = /var CHAT_BUNDLE = "[^"]*";/;
let bootstrapSource = fs.readFileSync(BOOTSTRAP, "utf8");
const bootstrapRaw = bootstrapSource;
bootstrapSource = inlineCore(BOOTSTRAP, bootstrapSource, 1);
if (!MARKER.test(bootstrapSource)) {
  console.error(
    "✗ gotcha-shopify-bootstrap.js has no `var CHAT_BUNDLE = \"...\";` line.\n" +
      "  The build cannot tie the bootstrap to its bundle without it.",
  );
  process.exit(1);
}
// ...and the site script, for the WhatsApp kind it draws on a storefront too.
const SITE_MARKER = /var SITE_BUNDLE = "[^"]*";/;
if (!SITE_MARKER.test(bootstrapSource)) {
  console.error("✗ gotcha-shopify-bootstrap.js has no `var SITE_BUNDLE = \"...\";` line.");
  process.exit(1);
}
const nextBootstrap = bootstrapSource
  .replace(MARKER, `var CHAT_BUNDLE = "${chatName}";`)
  .replace(SITE_MARKER, `var SITE_BUNDLE = "${siteName}";`);
const bootstrapHash = hash(Buffer.from(nextBootstrap));

// The theme block names the exact bootstrap it was built against, for the
// same reason the bootstrap names its chat bundle.
//
// This is what makes the chain immune to caches we do not control: the
// edge in front of dev.gotcha.co.il rewrites the bootstrap's `no-cache`
// to `max-age=14400` regardless of what the origin sends, so a stable
// bootstrap URL can be four hours stale in a shopper's browser with
// nothing we can do about it. A content-addressed URL cannot be stale,
// because new bytes are a new URL.
const LIQUID_MARKER = /gotcha-shopify-bootstrap\.js\?b=[0-9a-f]{12}|gotcha-shopify-bootstrap\.js\?b=BOOTSTRAP_HASH/;
let liquidSource = fs.readFileSync(LIQUID, "utf8");
if (!LIQUID_MARKER.test(liquidSource)) {
  console.error(
    "✗ gotcha_chat.liquid does not reference the bootstrap with a `?b=` stamp.\n" +
      "  Without it the theme can serve a cached bootstrap indefinitely.",
  );
  process.exit(1);
}
const nextLiquid = liquidSource.replace(
  LIQUID_MARKER,
  `gotcha-shopify-bootstrap.js?b=${bootstrapHash}`,
);

// Previous bundles stay served (2026-11-08): installed themes and edge caches
// can hold an older bootstrap for hours, and it names the bundle it was built
// with. Deleting that file 404s the chat on live stores. The manifest keeps
// the last few names of each kind; only files beyond them are dropped.
const KEEP_PREVIOUS = 11;
const prior = fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, "utf8")) : {};
// Bundles a known cached bootstrap still names, kept whatever the rotation
// says (2026-12-02: each release pushed fd5d86cae08b out of the last N and
// the build had to be hand-restored three times in one day).
const PINNED = {
  // cached bootstrap 3695cc8212d0 still loads it (2026-11-08)
  chat: ["gotcha-shopify-chat.fd5d86cae08b.js"],
  // Every site script stays served (Supervisor 16.12, the widget parity
  // build): the rotation would drop the oldest each build.
  site: ["gotcha-site.462a873622ee.js", "gotcha-site.0e775ace0e03.js"],
};
const keepList = (kind, current) => {
  const before = [prior[kind], ...((prior.previous && prior.previous[kind]) || [])].filter((n) => typeof n === "string" && n && n !== current);
  const recent = [...new Set(before)].slice(0, KEEP_PREVIOUS);
  return [...recent, ...PINNED[kind].filter((n) => n !== current && !recent.includes(n))];
};
const previous = { chat: keepList("chat", chatName), site: keepList("site", siteName) };

const manifest = {
  chat: chatName,
  chatHash,
  site: siteName,
  siteHash,
  bootstrapHash,
  previous,
  // Deliberately no timestamp: a rebuild with identical bytes must produce
  // an identical manifest, or `--check` becomes noise in CI.
};

if (checkOnly) {
  const problems = [];
  if (nextBootstrap !== bootstrapRaw) problems.push("bootstrap does not reference the current chat bundle and site script hashes, or its launcher core is stale");
  if (siteInlined !== siteRaw) problems.push("gotcha-site.js carries a stale launcher core");
  if (!fs.existsSync(path.join(DIR, chatName))) problems.push(`missing hashed bundle ${chatName}`);
  const onDisk = fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, "utf8")) : null;
  if (!fs.existsSync(path.join(DIR, siteName))) problems.push(`missing hashed site script ${siteName}`);
  if (!onDisk || onDisk.chat !== chatName || onDisk.site !== siteName) problems.push("widget-manifest.json is stale");
  if (nextLiquid !== liquidSource) problems.push("the theme block does not reference the current bootstrap hash");
  for (const f of [...((onDisk && onDisk.previous && onDisk.previous.chat) || []), ...((onDisk && onDisk.previous && onDisk.previous.site) || [])]) {
    if (!fs.existsSync(path.join(DIR, f))) problems.push(`a previous bundle an old bootstrap may still load is missing: ${f}`);
  }
  if (problems.length) {
    console.error("✗ widget build is out of date:");
    for (const p of problems) console.error("   • " + p);
    console.error("\n  Run: node scripts/widget/build-widget.mjs");
    process.exit(1);
  }
  console.log(`✓ widget build current (chat ${chatName})`);
  process.exit(0);
}

// Drop only bundles older than the kept previous ones, so the directory does
// not grow forever and no bundle an old bootstrap names disappears.
const keep = new Set([chatName, siteName, ...previous.chat, ...previous.site]);
for (const f of fs.readdirSync(DIR)) {
  if (/^gotcha-(?:shopify-chat|site)\.[0-9a-f]{12}\.js$/.test(f) && !keep.has(f)) {
    fs.unlinkSync(path.join(DIR, f));
  }
}

fs.writeFileSync(path.join(DIR, chatName), chatSource);
fs.writeFileSync(path.join(DIR, siteName), siteSource);
fs.writeFileSync(SITE_SRC, siteInlined);
fs.writeFileSync(BOOTSTRAP, nextBootstrap);
fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + "\n");
fs.writeFileSync(LIQUID, nextLiquid);

console.log(`✓ chat bundle   ${chatName}`);
console.log(`✓ site script   ${siteName}`);
console.log(`✓ bootstrap     references it (hash ${bootstrapHash})`);
console.log(`✓ manifest      ${path.relative(ROOT, MANIFEST)}`);
console.log(`✓ theme block   loads bootstrap?b=${bootstrapHash}`);
