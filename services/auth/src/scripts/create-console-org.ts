/**
 * Create an organization exactly as the console does (2026-12-06, Omer): POST /api/system/tenants, run from a shell.
 * The same schema (createTenantSchema), the same refusals (consoleBillingRefusal, checkConsoleCustomApp), the same
 * service (createTenantWithAdmin), and the same custom-app attach (attachConsoleCustomApp).
 *
 * Run inside the auth container, from /app/services/auth:
 *   npx tsx src/scripts/create-console-org.ts --dry-run \
 *     --name "<org name>" --owner-email <email> --owner-name "<name>" (--first-charge YYYY-MM-DD | --trial-days <n>) \
 *     [--slug <slug>] [--locale he|en] [--interval MONTHLY|ANNUAL] [--credits <n>] [--plan-version-id <id>] \
 *     [--shop-domain <x.myshopify.com> --client-id <id> (--install-link <url> | --link-file <path>) --secret-file <path>] \
 *     [--note "<commercial note>"]
 *
 *   --dry-run      validates everything (schema, billing quote with the date, custom-app checks, slug free) and
 *                  writes nothing.
 *   --credits      monthly credits override; absent = the plan's own.
 *   --plan-version-id  absent = the newest ACTIVE ai_workforce (billing's defaultPlanVersionId, as the console's).
 *   --secret-file  a file of KEY=VALUE lines with CLIENT_SECRET=...; must be mode 600 (or stricter). The secret is
 *                  never printed and never taken as an argument.
 *   --link-file    a mode-600 KEY=VALUE file with INSTALL_LINK=...; the link is not printed either.
 *   --trial-days   the first charge date as a trial length (billing resolves the date, as the console's trial field).
 *
 * A real run sends what the console's create sends: the owner's onboarding email. The install link is not emailed
 * at creation (console-custom-app.service).
 */
import { readFileSync, statSync } from "fs";
import { prisma } from "@chatcenter/shared";
import { createTenantSchema, consoleBillingRefusal } from "../routes/system";
import { createTenantWithAdmin } from "../services/tenant-creation.service";
import { checkConsoleCustomApp, attachConsoleCustomApp } from "../services/console-custom-app.service";
import { callBilling } from "../lib/billing-internal";

export interface Args {
  dryRun: boolean;
  name: string;
  slug: string;
  ownerEmail: string;
  ownerName: string;
  locale: string;
  firstCharge: string;
  trialDays: number | null;
  linkFile: string | null;
  interval: string;
  credits: number | null;
  planVersionId: string | null;
  note: string | null;
  shopDomain: string | null;
  clientId: string | null;
  installLink: string | null;
  secretFile: string | null;
}

/** A slug from the name: lowercase latin letters, digits and hyphens. Empty when the name has none (Hebrew). */
export function slugFrom(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50);
}

export function parseArgs(argv: string[]): Args {
  const a: Args = { dryRun: false, name: "", slug: "", ownerEmail: "", ownerName: "", locale: "he", firstCharge: "", trialDays: null, linkFile: null, interval: "MONTHLY", credits: null, planVersionId: null, note: null, shopDomain: null, clientId: null, installLink: null, secretFile: null };
  const val = (i: number, flag: string) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i];
    switch (f) {
      case "--dry-run": a.dryRun = true; break;
      case "--name": a.name = val(i++, f).trim(); break;
      case "--slug": a.slug = val(i++, f).trim(); break;
      case "--owner-email": a.ownerEmail = val(i++, f).trim(); break;
      case "--owner-name": a.ownerName = val(i++, f).trim(); break;
      case "--locale": a.locale = val(i++, f).trim(); break;
      case "--first-charge": a.firstCharge = val(i++, f).trim(); break;
      case "--interval": a.interval = val(i++, f).trim().toUpperCase(); break;
      case "--credits": {
        const n = Number(val(i++, f));
        if (!Number.isInteger(n)) throw new Error("--credits must be a whole number");
        a.credits = n;
        break;
      }
      case "--trial-days": {
        const n = Number(val(i++, f));
        if (!Number.isInteger(n) || n < 1) throw new Error("--trial-days must be a whole number of days");
        a.trialDays = n;
        break;
      }
      case "--link-file": a.linkFile = val(i++, f); break;
      case "--plan-version-id": a.planVersionId = val(i++, f).trim(); break;
      case "--note": a.note = val(i++, f); break;
      case "--shop-domain": a.shopDomain = val(i++, f).trim(); break;
      case "--client-id": a.clientId = val(i++, f).trim(); break;
      case "--install-link": a.installLink = val(i++, f).trim(); break;
      case "--secret-file": a.secretFile = val(i++, f); break;
      default: throw new Error(`unknown argument ${f}`);
    }
  }
  if (!a.slug) a.slug = slugFrom(a.name);
  return a;
}

/** One KEY from a mode-600 KEY=VALUE file. Throws without ever echoing the value. */
export function readKeyFile(path: string, key: string, flag: string, stat: (p: string) => { mode: number } = statSync, read: (p: string) => string = (p) => readFileSync(p, "utf8")): string {
  const mode = stat(path).mode & 0o777;
  if (mode & 0o077) throw new Error(`${flag} must be mode 600 (it is ${mode.toString(8)})`);
  for (const line of read(path).split(/\r?\n/)) {
    const m = line.match(new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=\\s*(.*)\\s*$`));
    if (m) {
      const v = m[1].replace(/^(['"])(.*)\1$/, "$2").trim();
      if (v) return v;
    }
  }
  throw new Error(`${flag} has no ${key} line`);
}

/** CLIENT_SECRET from the --secret-file. */
export function readSecretFile(path: string, stat?: (p: string) => { mode: number }, read?: (p: string) => string): string {
  return readKeyFile(path, "CLIENT_SECRET", "--secret-file", stat, read);
}

/** The custom app input, or null when no shop is given. All four parts or none. */
export function customAppInput(
  a: Args,
  readSecret: (p: string) => string = (p) => readSecretFile(p),
  readLink: (p: string) => string = (p) => readKeyFile(p, "INSTALL_LINK", "--link-file"),
) {
  if (a.installLink && a.linkFile) throw new Error("give --install-link or --link-file, not both");
  const parts = [a.shopDomain, a.clientId, a.installLink ?? a.linkFile, a.secretFile];
  if (parts.every((p) => !p)) return null;
  if (parts.some((p) => !p)) throw new Error("a custom app needs all of --shop-domain, --client-id, --install-link (or --link-file) and --secret-file");
  return { shopDomain: a.shopDomain, clientId: a.clientId, installLink: a.installLink ?? readLink(a.linkFile!), clientSecret: readSecret(a.secretFile!) };
}

/** The POST /api/system/tenants body the console would send. */
export function requestBody(a: Args, planVersionId: string, customApp: Record<string, unknown> | null) {
  return {
    name: a.name,
    slug: a.slug,
    adminEmail: a.ownerEmail,
    adminName: a.ownerName,
    locale: a.locale,
    billing: {
      planVersionId,
      billingInterval: a.interval,
      monthlyCreditsOverride: a.credits,
      ...(a.firstCharge ? { firstChargeAt: a.firstCharge } : { trialDays: a.trialDays }),
      ...(a.note ? { commercialNote: a.note } : {}),
    },
    ...(customApp ? { shopifyCustomApp: customApp } : {}),
  };
}

function mask(email: string): string {
  const [u, d] = email.split("@");
  return `${(u ?? "").slice(0, 1)}***@${d ?? ""}`;
}

export interface Deps {
  quote: (body: Record<string, unknown>) => Promise<{ ok: boolean; body: any }>;
  slugTaken: (slug: string) => Promise<boolean>;
  checkApp: typeof checkConsoleCustomApp;
  create: typeof createTenantWithAdmin;
  attach: typeof attachConsoleCustomApp;
  emailOutcome: (tenantId: string) => Promise<string>;
}

/** Wait (up to 60s) for the onboarding email's notification_logs row; "sent", "failed: ..." or "not seen". */
async function waitForOnboardingEmail(tenantId: string, timeoutMs = 60_000): Promise<string> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const row = await prisma.notificationLog.findFirst({ where: { tenantId, type: "onboarding_email" }, select: { status: true, error: true } });
    if (row) {
      await new Promise((r) => setTimeout(r, 3000));
      return row.status === "sent" ? "sent" : `failed: ${String(row.error ?? "").slice(0, 120)} (resend from the console)`;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return "not seen within 60s: check notification_logs, or resend from the console (POST /api/system/tenants/:id/resend-onboarding)";
}

const realDeps: Deps = {
  quote: (body) => callBilling("console-quote", body),
  slugTaken: async (slug) => !!(await prisma.tenant.findUnique({ where: { slug }, select: { id: true } })),
  checkApp: checkConsoleCustomApp,
  create: createTenantWithAdmin,
  attach: attachConsoleCustomApp,
  emailOutcome: (tenantId) => waitForOnboardingEmail(tenantId),
};

/** Returns the lines to print. Throws with a code on any refusal; writes nothing unless every check passes. */
export async function run(a: Args, deps: Deps = realDeps, readSecret?: (p: string) => string, readLink?: (p: string) => string): Promise<string[]> {
  const out: string[] = [];
  if (!a.firstCharge === !a.trialDays) throw new Error("give one of --first-charge YYYY-MM-DD or --trial-days <n>");
  const app = customAppInput(a, readSecret, readLink);

  // The plan and the terms, priced by billing with the date (the console's own pre-check).
  const q = await deps.quote({
    ...(a.planVersionId ? { planVersionId: a.planVersionId } : { defaultPlan: true }),
    billingInterval: a.interval, monthlyCreditsOverride: a.credits,
    ...(a.firstCharge ? { firstChargeAt: a.firstCharge } : { trialDays: a.trialDays }),
  });
  if (!q.ok) throw new Error(`billing refused the terms: ${q.body?.code ?? q.body?.error ?? "unknown"}`);
  const quote = q.body?.data ?? {};
  const planVersionId = a.planVersionId ?? quote?.plan?.id;
  if (!planVersionId) throw new Error("billing returned no plan");

  const body = requestBody(a, planVersionId, app);
  const parsed = createTenantSchema.safeParse(body);
  if (!parsed.success) throw new Error(`invalid: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const refused = consoleBillingRefusal(parsed.data.billing);
  if (refused) throw new Error(`billing selection refused: ${refused}`);
  if (await deps.slugTaken(parsed.data.slug)) throw new Error(`slug_taken: ${parsed.data.slug}`);

  let customApp = null as Awaited<ReturnType<typeof checkConsoleCustomApp>> | null;
  if (parsed.data.shopifyCustomApp) {
    customApp = await deps.checkApp(parsed.data.shopifyCustomApp);
    if (!customApp.ok) throw new Error(`custom app refused: ${customApp.code}`);
  }

  out.push(`org: ${parsed.data.name} (slug ${parsed.data.slug}), owner ${mask(parsed.data.adminEmail)}, locale ${parsed.data.locale}`);
  out.push(`plan: ${quote?.plan?.key ?? "?"} v${quote?.plan?.version ?? "?"} ${parsed.data.billing.billingInterval}, ${quote?.currency ?? ""} ${quote?.fullAmount ?? quote?.monthlyPrice ?? "?"}, credits ${quote?.includedCredits ?? "?"}, first charge ${quote?.firstChargeAt ?? a.firstCharge}${a.trialDays ? ` (${a.trialDays}-day trial)` : ""}`);
  out.push(customApp?.ok ? `custom app: ${customApp.value.shopDomain} client ${customApp.value.clientId} (secret from file, not shown)` : "custom app: none");
  if (a.dryRun) {
    out.push("DRY RUN: every check passed; nothing written.");
    return out;
  }

  const { billing, shopifyCustomApp: _omit, ...who } = parsed.data;
  const outcome = await deps.create({
    ...(who as any),
    billing: {
      planVersionId: billing.planVersionId,
      billingInterval: billing.billingInterval ?? "MONTHLY",
      chatVolumeOptionKey: billing.chatVolumeOptionKey ?? null,
      voiceVolumeOptionKey: billing.voiceVolumeOptionKey ?? null,
      monthlyCreditsOverride: billing.monthlyCreditsOverride ?? null,
      trialDays: billing.trialDays ?? null,
      firstChargeAt: billing.firstChargeAt ?? null,
      discount: billing.discount ?? null,
      mode: "CONSOLE_PLAN",
      commercialNote: billing.commercialNote,
    },
    actor: { type: "system", id: "create-console-org script" },
  });
  if (outcome.status !== 201 || !outcome.created) {
    out.push(`create returned ${outcome.status}: ${outcome.body?.code ?? outcome.body?.error ?? "unknown"}${outcome.created ? ` (tenant ${outcome.created.tenantId} exists)` : ""}`);
    return out;
  }
  out.push(`CREATED tenant ${outcome.created.tenantId}, owner user ${outcome.created.adminUserId}`);
  // The create starts the onboarding email, two audits and the nudge without awaiting them (the route's process lives
  // on). A script must not exit under them (2026-12-06: the first run's email never went out): wait for the email's
  // own log row, which is written after the send, then give the rest a moment.
  out.push(`onboarding email: ${await deps.emailOutcome(outcome.created.tenantId)}`);
  if (customApp?.ok) {
    const r = await deps.attach(outcome.created.tenantId, outcome.created.adminUserId, customApp.value, null);
    out.push(r.shopifyCustomApp ? `custom app attached: ${r.shopifyCustomApp.status}` : `custom app NOT saved (${r.shopifyCustomAppError ?? "unknown"}): attach it on the tenant's console page`);
  }
  return out;
}

if (require.main === module) {
  (async () => {
    try {
      const lines = await run(parseArgs(process.argv.slice(2)));
      for (const l of lines) console.log(l);
      await prisma.$disconnect().catch(() => undefined);
      process.exit(0);
    } catch (e: any) {
      console.error(`REFUSED: ${e?.message ?? e}`);
      await prisma.$disconnect().catch(() => undefined);
      process.exit(1);
    }
  })();
}
