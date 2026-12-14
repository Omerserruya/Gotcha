#!/usr/bin/env node
/**
 * Apply (or roll back) the rebrand of Authentik's own screens (29.11, aa8c1ae7).
 *
 *   AUTHENTIK_URL=https://auth-dev.gotcha.co.il AUTHENTIK_BOOTSTRAP_TOKEN=… \
 *     node scripts/authentik/apply-rebrand.mjs --dry-run
 *   … node scripts/authentik/apply-rebrand.mjs --backup ./authentik-brand-backup-dev.json
 *   … node scripts/authentik/apply-rebrand.mjs --rollback ./authentik-brand-backup-dev.json
 *
 * Apply:
 *   1. reads the brand (AUTHENTIK_BRAND_DOMAIN, default "authentik-default")
 *      and every listed flow's title;
 *   2. writes them to the backup file (refuses to overwrite one that exists);
 *   3. checks the new assets are served (the compose mounts are in place),
 *      unless --skip-asset-check;
 *   4. PATCHes the brand: branding_custom_css (scripts/authentik/custom.css),
 *      branding_logo, branding_favicon; then each listed flow's title;
 *   5. reads everything back and fails if any value is not what it sent.
 * --dry-run does 1 and 3 and prints what would change; nothing is written.
 * --rollback <file> PATCHes the brand and the titles back to the backup, and
 *   verifies them the same way.
 *
 * The token is never printed. A flow that does not exist is reported and
 * skipped, never created.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const BASE = (process.env.AUTHENTIK_URL || "").replace(/\/$/, "");
const TOKEN = process.env.AUTHENTIK_BOOTSTRAP_TOKEN || "";
const BRAND_DOMAIN = process.env.AUTHENTIK_BRAND_DOMAIN || "authentik-default";

/** Approved by Omer, 29.11 (English: Authentik's own labels are English). */
export const FLOW_TITLES = {
  "default-authentication-flow": "Sign in to GOTCHA",
  "default-source-authentication": "Sign in to GOTCHA",
  "default-source-enrollment": "Sign in to GOTCHA",
  "default-authenticator-totp-setup": "Set up two-step sign-in",
  "default-authenticator-static-setup": "Your recovery codes",
  "default-authenticator-webauthn-setup": "Set up a security key",
  "default-provider-authorization-implicit-consent": "Continue to %(app)s",
  "default-provider-authorization-explicit-consent": "Continue to %(app)s",
  "default-user-settings-flow": "Your details",
};

export const BRAND_FIELDS = {
  branding_logo: "/static/dist/assets/custom/gotcha-line-dark.png",
  branding_favicon: "/static/dist/assets/custom/gotcha-icon.svg",
};

/** The files the brand points at, mounted by docker-compose into authentik-server. */
export const ASSETS = [
  "/static/dist/assets/custom/gotcha-mark-light.png",
  "/static/dist/assets/custom/gotcha-line-dark.png",
  "/static/dist/assets/custom/gotcha-icon.svg",
];

function args(argv) {
  const out = { dryRun: false, rollback: null, backup: null, skipAssets: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--skip-asset-check") out.skipAssets = true;
    else if (a === "--force") out.force = true;
    else if (a === "--rollback") out.rollback = argv[++i];
    else if (a === "--backup") out.backup = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

async function api(path, options = {}) {
  const res = await fetch(`${BASE}/api/v3${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`${options.method || "GET"} ${path} -> ${res.status}`);
    err.status = res.status;
    err.body = text.slice(0, 300);
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

async function findBrand() {
  const list = await api(`/core/brands/?domain=${encodeURIComponent(BRAND_DOMAIN)}`);
  const brand = (list.results || []).find((b) => b.domain === BRAND_DOMAIN);
  if (!brand) throw new Error(`no brand with domain "${BRAND_DOMAIN}"`);
  return brand;
}

async function readFlows(slugs) {
  const flows = {};
  for (const slug of slugs) {
    try {
      const flow = await api(`/flows/instances/${encodeURIComponent(slug)}/`);
      flows[slug] = { title: flow.title };
    } catch (e) {
      if (e.status === 404) {
        console.log(`  · flow ${slug}: not on this install, skipped`);
        continue;
      }
      throw e;
    }
  }
  return flows;
}

async function checkAssets() {
  const missing = [];
  for (const path of ASSETS) {
    const res = await fetch(`${BASE}${path}`, { method: "GET" });
    if (!res.ok) missing.push(`${path} (${res.status})`);
  }
  if (missing.length) {
    throw new Error(
      `assets not served (recreate authentik-server with the new mounts first): ${missing.join(", ")}`,
    );
  }
  console.log(`  ✓ assets served: ${ASSETS.length}`);
}

/**
 * Authentik stores the custom CSS trimmed (dev, 29.11: 8706 chars sent, 8705
 * read back - the final newline). So the CSS is compared with line endings
 * unified and the ends trimmed; every other value must match exactly.
 */
export function sameValue(key, stored, sent) {
  if (key !== "branding_custom_css") return stored === sent;
  const norm = (v) => String(v ?? "").replace(/\r\n/g, "\n").trim();
  return norm(stored) === norm(sent);
}

function brandPatch(css) {
  return { branding_custom_css: css, ...BRAND_FIELDS };
}

async function patchAndVerify(brandUuid, brandValues, flowTitles) {
  await api(`/core/brands/${brandUuid}/`, { method: "PATCH", body: JSON.stringify(brandValues) });
  for (const [slug, title] of Object.entries(flowTitles)) {
    await api(`/flows/instances/${encodeURIComponent(slug)}/`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    });
  }
  // Read back: a 200 is not proof the value stuck.
  const brand = await api(`/core/brands/${brandUuid}/`);
  const wrong = Object.entries(brandValues)
    .filter(([key, value]) => !sameValue(key, brand[key], value))
    .map(([key]) => `brand.${key}`);
  const flows = await readFlows(Object.keys(flowTitles));
  for (const [slug, title] of Object.entries(flowTitles)) {
    if (flows[slug]?.title !== title) wrong.push(`flow ${slug}`);
  }
  if (wrong.length) throw new Error(`read back differs: ${wrong.join(", ")}`);
  console.log(`  ✓ brand and ${Object.keys(flowTitles).length} flow title(s) verified`);
}

export async function main(argv = process.argv.slice(2)) {
  const opts = args(argv);
  if (!BASE || !TOKEN) throw new Error("set AUTHENTIK_URL and AUTHENTIK_BOOTSTRAP_TOKEN");
  console.log(`→ ${BASE} (brand domain "${BRAND_DOMAIN}")`);

  if (opts.rollback) {
    const backup = JSON.parse(readFileSync(opts.rollback, "utf8"));
    if (backup.base !== BASE && !opts.force) {
      throw new Error(`backup is from ${backup.base}, not ${BASE} (pass --force to override)`);
    }
    console.log(`↺ rolling back from ${opts.rollback} (taken ${backup.takenAt})`);
    const titles = Object.fromEntries(Object.entries(backup.flows).map(([s, f]) => [s, f.title]));
    await patchAndVerify(backup.brand.brand_uuid, {
      branding_custom_css: backup.brand.branding_custom_css,
      branding_logo: backup.brand.branding_logo,
      branding_favicon: backup.brand.branding_favicon,
    }, titles);
    console.log("✓ rolled back");
    return;
  }

  const css = readFileSync(new URL("./custom.css", import.meta.url), "utf8");
  const brand = await findBrand();
  const flows = await readFlows(Object.keys(FLOW_TITLES));
  if (!opts.skipAssets) await checkAssets();

  const planned = brandPatch(css);
  const titles = Object.fromEntries(Object.keys(flows).map((s) => [s, FLOW_TITLES[s]]));
  for (const key of Object.keys(planned)) {
    const now = brand[key] ?? "";
    const next = planned[key];
    const say = key === "branding_custom_css" ? `${now.length} chars -> ${next.length} chars` : `${now} -> ${next}`;
    console.log(`  ${sameValue(key, now, next) ? "=" : "~"} brand.${key}: ${say}`);
  }
  for (const [slug, title] of Object.entries(titles)) {
    console.log(`  ${flows[slug].title === title ? "=" : "~"} flow ${slug}: "${flows[slug].title}" -> "${title}"`);
  }
  if (opts.dryRun) {
    console.log("(dry run: nothing written)");
    return;
  }

  const file = opts.backup || `./authentik-brand-backup-${new Date().toISOString().replace(/[:.]/g, "")}.json`;
  if (existsSync(file) && !opts.force) throw new Error(`backup ${file} exists; refusing to overwrite`);
  writeFileSync(
    file,
    JSON.stringify(
      {
        takenAt: new Date().toISOString(),
        base: BASE,
        brand: {
          brand_uuid: brand.brand_uuid,
          domain: brand.domain,
          branding_custom_css: brand.branding_custom_css ?? "",
          branding_logo: brand.branding_logo,
          branding_favicon: brand.branding_favicon,
        },
        flows,
      },
      null,
      2,
    ),
  );
  console.log(`  ✓ backup written: ${file}`);
  await patchAndVerify(brand.brand_uuid, planned, titles);
  console.log(`✓ applied. Roll back with: --rollback ${file}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(`✗ ${e.message}${e.body ? `\n  ${e.body}` : ""}`);
    process.exit(1);
  });
}
