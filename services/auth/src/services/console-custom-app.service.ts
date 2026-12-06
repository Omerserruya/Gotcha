/**
 * A Shopify custom app attached when the console creates a workspace (2026-12-06, Omer).
 *
 * The console already made the store's custom app (client id, secret, install link); creating the workspace with it
 * writes the same record the console's link route writes (packages/shared lib/shopify-custom-app.ts), marked
 * origin "console". The install link is NOT emailed at creation: the owner has no way in yet. It goes out once, when
 * the owner accepts the invite (routes/setup-link.ts), and the record remembers it (linkEmailedAt).
 *
 * The input is checked with the SAME shared checks as the link route, before anything is created.
 */
import {
  prisma,
  listCustomAppRecords,
  readCustomAppRecord,
  writeCustomAppRecord,
  sealClientSecret,
  customAppShopDomain,
  checkCustomAppCredentials,
  customAppConflict,
  installLinkExpiry,
  customAppLinkUsable,
  type CustomAppRecord,
  type CustomAppInputCode,
  type CustomAppConflictCode,
} from "@chatcenter/shared";
import { sendShopifyCustomAppEmail } from "./notification.service";

export type ConsoleCustomAppCode = CustomAppInputCode | CustomAppConflictCode;

export interface ConsoleCustomAppInput {
  shopDomain: string;
  clientId: string;
  clientSecret: string;
  installLink: string;
  linkExpiresAt?: unknown;
}

/** What the 201 says about it: never the secret, never the link. */
export interface ConsoleCustomAppSummary {
  status: "link_sent";
  shopDomain: string;
  clientId: string;
  linkExpiresAt: string;
  origin: "console";
  linkEmailedAt: null;
}

/** The console's block, checked before the workspace exists. Nothing is written here. */
export async function checkConsoleCustomApp(raw: unknown): Promise<{ ok: true; value: ConsoleCustomAppInput } | { ok: false; code: ConsoleCustomAppCode }> {
  const r: any = raw && typeof raw === "object" ? raw : {};
  const shopDomain = customAppShopDomain(r.shopDomain);
  if (!shopDomain) return { ok: false, code: "invalid_shop_domain" };
  const creds = checkCustomAppCredentials(r);
  if (!creds.ok) return creds;
  // The new workspace has no record yet: every other live record counts.
  const conflict = customAppConflict(await listCustomAppRecords(), { tenantId: null, clientId: creds.clientId, shopDomain });
  if (conflict) return { ok: false, code: conflict };
  return { ok: true, value: { shopDomain, clientId: creds.clientId, clientSecret: creds.clientSecret, installLink: creds.installLink, linkExpiresAt: r.linkExpiresAt } };
}

/**
 * Write the record for a workspace that was just created. Never throws: a failure answers not_saved (the workspace
 * exists; the console can attach the app through the link route).
 */
export async function attachConsoleCustomApp(
  tenantId: string,
  adminUserId: string,
  input: ConsoleCustomAppInput,
  actorId?: string | null,
  now: Date = new Date(),
): Promise<{ shopifyCustomApp: ConsoleCustomAppSummary | null; shopifyCustomAppError?: "not_saved" }> {
  try {
    const record: CustomAppRecord = {
      status: "link_sent",
      shopDomain: input.shopDomain,
      requestedAt: now.toISOString(),
      requestedBy: adminUserId,
      clientId: input.clientId,
      clientSecretEnc: sealClientSecret(input.clientSecret),
      installLink: input.installLink,
      linkExpiresAt: installLinkExpiry(input.linkExpiresAt, now),
      linkSentAt: null,
      origin: "console",
      linkEmailedAt: null,
    };
    await writeCustomAppRecord(tenantId, record, actorId ?? undefined);
    return {
      shopifyCustomApp: {
        status: "link_sent",
        shopDomain: record.shopDomain,
        clientId: input.clientId,
        linkExpiresAt: record.linkExpiresAt!,
        origin: "console",
        linkEmailedAt: null,
      },
    };
  } catch (err: any) {
    // The error's name or code only: a driver message may echo the written value.
    console.error(`[console-custom-app] record not saved tenant=${tenantId} reason=${err?.code ?? err?.name ?? "unknown"}`);
    return { shopifyCustomApp: null, shopifyCustomAppError: "not_saved" };
  }
}

/** Who gets an install link: every active admin of the workspace, and the asker when not one; one address once. */
export async function installLinkRecipients(tenantId: string, userId?: string | null): Promise<string[]> {
  const admins = await prisma.user.findMany({
    where: { tenantId, role: "ADMIN", isActive: true },
    select: { email: true },
    orderBy: { createdAt: "asc" },
  });
  const asker = userId
    ? await prisma.user.findFirst({ where: { id: String(userId), tenantId, isActive: true }, select: { email: true } })
    : null;
  const seen = new Set<string>();
  const recipients: string[] = [];
  for (const e of [...admins.map((a: any) => a.email), asker?.email]) {
    const k = String(e ?? "").trim().toLowerCase();
    if (k && !seen.has(k)) { seen.add(k); recipients.push(String(e).trim()); }
  }
  return recipients;
}

/** The workspace's email language, as the custom-app emails take it. */
export function customAppEmailLocale(defaultLocale: unknown): "he" | "en" {
  return String(defaultLocale ?? "").toLowerCase().startsWith("he") ? "he" : "en";
}

/**
 * The owner accepted the invite: a console-made link that was never emailed and is still usable goes out now (the
 * same install_link email the console's link route sends), and the record is stamped so it goes out once.
 * Never throws into the setup flow. True when it was sent.
 */
export async function sendConsoleLinkOnAcceptance(tenantId: string, now: Date = new Date()): Promise<boolean> {
  try {
    const record = await readCustomAppRecord(tenantId);
    if (!record || record.origin !== "console" || record.linkEmailedAt || !customAppLinkUsable(record, now.getTime())) return false;
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { name: true, defaultLocale: true } });
    if (!tenant) return false;
    const recipients = await installLinkRecipients(tenantId, record.requestedBy);
    if (!recipients.length) return false;
    for (const to of recipients) {
      await sendShopifyCustomAppEmail({
        kind: "install_link",
        tenantId,
        tenantName: tenant.name,
        shopDomain: record.shopDomain,
        to,
        locale: customAppEmailLocale(tenant.defaultLocale),
        installLink: record.installLink ?? undefined,
        expiresAt: record.linkExpiresAt ?? undefined,
      });
    }
    await writeCustomAppRecord(tenantId, { ...record, linkEmailedAt: now.toISOString() });
    console.log(`[console-custom-app] install link emailed on acceptance tenant=${tenantId} recipients=${recipients.length}`);
    return true;
  } catch (err: any) {
    // The error's name or code only: a mail error may echo an address.
    console.error(`[console-custom-app] install link not emailed tenant=${tenantId} reason=${err?.code ?? err?.name ?? "unknown"}`);
    return false;
  }
}
