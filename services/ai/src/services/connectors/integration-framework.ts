/**
 * Integration framework - shared adapter contract + helpers.
 *
 * Every concrete provider adapter (Stripe, HubSpot, Shopify, Airtable, etc.)
 * implements this interface. The dispatcher resolves the adapter for a
 * tool call, asks it to execute, and threads the result back to the LLM.
 *
 * Auth + token refresh + status updates flow through the helpers below so
 * each adapter stays small (one file, ~150-300 LOC of provider logic).
 */

import { PARCEL_TRACKING_RE } from "./shopify-order-identifier";
import { alertIntegration, checkFailing } from "./integration-alert";
import { auditLaneTag, isBackgroundLane } from "../run-lane";
import { prisma, encryptCredentials, decryptCredentials, isShopifyAuthorized, shopifyCapabilityForTool } from "@chatcenter/shared";
import type { ShopifyCapability } from "@chatcenter/shared";
import { withErrorCode, type KnownErrorCode } from "../../lib/error-code";

export interface ToolDefinition {
  /** Tool function name surfaced to the LLM (e.g. "stripe.refund_payment"). */
  name: string;
  /** What the tool does, plain English. */
  description: string;
  /** "Use this tool when …" - informs the model's selection. */
  whenToUse: string;
  /** "Do NOT call this tool when …" - guardrails. */
  whenNotToUse?: string;
  /** OpenAI function-calling parameters schema. */
  parameters: Record<string, unknown>;
  /** Free-text description of side effects (e.g. "creates a refund - irreversible"). */
  sideEffects?: string;
  /** Free-text idempotency notes (e.g. "uses (charge_id, amount) as key - safe to retry"). */
  idempotencyNotes?: string;
  /** "READ" | "WRITE" | "DELETE" | "ACTION". Drives permission filtering. */
  category: "READ" | "WRITE" | "DELETE" | "ACTION";
  /** "LOW" | "MEDIUM" | "HIGH". HIGH-risk tools default-require approval. */
  riskLevel: "LOW" | "MEDIUM" | "HIGH";
  /**
   * How much this tool matters when the surface must be cut, 0-100 (default 50).
   *
   * OpenAI hard-rejects more than 128 tools, so a merchant with many enabled
   * integrations loses some. That cut used to run alphabetically from the end,
   * which is unrelated to usefulness: on the Urban Supply store it silently
   * removed `shopify.variant_information`, so "do you have this in a 159?" -
   * one of the most common questions a shopper asks - had no tool behind it,
   * and the model answered with a generic catalogue dump instead.
   *
   * Higher survives. Reserve 90+ for the handful of tools a customer
   * conversation genuinely cannot work without.
   */
  priority?: number;
  /**
   * Provider OAuth scopes this tool needs (e.g. ["write_customers"]).
   * When a connection's known-missing scopes (config.missingScopes on the
   * TenantIntegration row) intersect these, the framework short-circuits
   * execution locally and the bot tool surface hides the tool - so the AI
   * never proposes an action the provider will 403 forever.
   */
  requiredScopes?: string[];
  /**
   * Declared for the catalog but NOT executable on this provider's REST API.
   *
   * A tool whose handler always throws must never reach a permission screen:
   * offering Autonomous / HITL / Disabled for something that can only ever
   * fail asks an admin to make a decision that has no effect, and the failure
   * only surfaces later as a raw provider error in front of a customer.
   */
  unsupported?: string;
}

export interface AdapterContext {
  tenantId: string;
  /** TenantIntegration row id - caller resolves this from slug. */
  tenantIntegrationId: string;
  /** Optional conversation/contact for audit + idempotency keys. */
  conversationId?: string;
  contactId?: string;
  /** The caller's scope ("customer" = the model's or the customer's read; "internal" or unset = our own code). */
  accessScope?: "internal" | "customer" | null;
  /** "prefetch": the reply engine's read ahead of a turn, bounded by the turn's wait (server code only, never args). */
  purpose?: "prefetch" | null;
}

export interface ProviderAdapter {
  /** Catalog slug, e.g. "stripe". */
  readonly slug: string;
  /** List the tools this adapter exposes. Static - same shape for every tenant. */
  tools(): ToolDefinition[];
  /**
   * (Optional) The only tools a customer conversation may run (bare names, e.g. "order_status"). When set, a
   * customer-scoped call (accessScope "customer") to any other tool of this adapter is refused before the adapter
   * runs, and the customer's tool list leaves it out. Calls our own code or a team member makes are unaffected.
   * Unset: no limit here (the adapter's own checks apply).
   */
  readonly customerTools?: readonly string[];
  /**
   * Execute a tool call. The framework guarantees:
   *   - tenant integration is CONNECTED
   *   - credentials are decrypted + accessToken is fresh (auto-refreshed if OAuth)
   *   - args are validated against the tool's parameters schema (best-effort)
   * The adapter returns a result the LLM can read. Errors throw - the dispatcher
   * catches and surfaces a structured failure to the model.
   */
  execute(opts: {
    ctx: AdapterContext;
    toolName: string;
    args: Record<string, unknown>;
    credentials: Record<string, any>;
    config: Record<string, any>;
  }): Promise<unknown>;
  /**
   * (Optional) Can this action still happen, given the provider's CURRENT
   * state? Consulted BEFORE an approval request is raised.
   *
   * Eligibility is provider knowledge, and checking it at execution time is
   * too late: a customer asked to cancel an order that was already cancelled,
   * and the pipeline dutifully told them "I'm handling your cancellation now",
   * raised an approval, and put a real decision in front of a real person for
   * an action that could not change anything. The same shape - propose,
   * approve, discover it was impossible - is how a fulfilled order burned an
   * approval before this existed.
   *
   * `call` runs another of this provider's READ tools through the normal
   * framework path (credentials, refresh, rate limit, audit), so the check
   * reconciles against live state rather than against what the model believed.
   *
   * Returning `alreadySatisfied` distinguishes "this cannot happen" from "this
   * has already happened" - the customer is owed different sentences, and only
   * the second one is good news.
   */
  precheckEligibility?(opts: {
    toolName: string;
    args: Record<string, unknown>;
    call: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
  }): Promise<{ eligible: true } | { eligible: false; reason: string; alreadySatisfied?: boolean }>;
  /**
   * (Optional) Prove the stored credential actually works, without needing a
   * tool call. This is the connection-lifecycle probe: `/test` and the OAuth
   * callbacks use it to decide CONNECTED vs ERROR.
   *
   * Why it exists: the fallback probe ("call the first READ tool with `{}`")
   * is wrong for any provider whose read tools have required arguments -
   * google_calendar.list_events demands from_iso/to_iso, so that provider
   * could never pass a test and was permanently marked ERROR. Adapters with
   * argument-hungry read tools should implement this with a cheap identity
   * call (e.g. `me {}`) instead.
   *
   * Returns `{ok:true}` when the provider accepted the credential, or
   * `{ok:false, error}` with a SAFE, user-facing reason (never a raw token or
   * full provider payload). Adapters that can enumerate their OAuth grants
   * additionally return `grantedScopes`/`missingScopes` so the framework can
   * persist capability state proactively (see refreshCapabilityState).
   */
  validate?(opts: {
    ctx: AdapterContext;
    credentials: Record<string, any>;
    config: Record<string, any>;
  }): Promise<{ ok: boolean; error?: string; /** A machine-readable refusal kind, sent to the client as the 422's `code`. */ code?: string; grantedScopes?: string[]; missingScopes?: string[] }>;
  /**
   * (Optional) This adapter's refreshTokens can also EXCHANGE a legacy
   * credential blob that has an accessToken but no refreshToken (one-way
   * provider-side migration). Lets a forced refresh reach refreshTokens even
   * without a refresh token.
   */
  readonly migratesLegacyCredentials?: boolean;
  /**
   * (Optional) Refresh OAuth tokens. Called by the framework when accessToken
   * is expired. Returns the new credentials blob - framework persists it.
   */
  refreshTokens?(credentials: Record<string, any>): Promise<{
    accessToken: string;
    refreshToken?: string;
    expiresAt?: Date;
    scope?: string;
  }>;
}

// ─── Connection helpers ──────────────────────────────────────

const TOKEN_REFRESH_BUFFER_MS = 60_000;

/** The provider slug that requires a Shopify-funded subscription. */
const SHOPIFY_SLUG = "shopify";

/**
 * Why a caller wants a connection.
 *
 * `data` (the default, and the fail-closed one) means the caller is about to
 * read, write, synchronize or render something through the provider. For
 * Shopify that requires an active Connector subscription.
 *
 * `install` means the caller is running the installation, OAuth or billing
 * handshake itself. Shopify App Review requires that a merchant be able to
 * complete the signed install and OAuth BEFORE subscribing - the plan is chosen
 * afterwards, on Shopify's hosted pricing page - so blocking these would make
 * the app impossible to install and impossible to review. They are allowed to
 * load the row, and they still cannot read merchant data with it, because every
 * data path asks for `data`.
 *
 * Defaulting to `data` is deliberate: a new call site that forgets to say what
 * it is doing gets the restrictive answer, not the permissive one.
 */
export type ConnectionPurpose = "data" | "install";

/**
 * Load the connected TenantIntegration row for a tenant + slug.
 * Returns null if not connected. Decrypts credentials.
 *
 * SHOPIFY IS GATED HERE, and this is the reason this function is the gate.
 * Selecting a provider and decrypting its credentials is the narrowest point
 * through which every Shopify read, write, sync and render must pass - the
 * adapter, the catalog service, the Inbox commerce context, the live-chat
 * services and the returns resolver all begin here. One check at this point is
 * worth more than a dozen scattered ones, and unlike them it cannot be
 * forgotten by the next feature.
 *
 * Denial returns `null`, which is a state every caller already handles, rather
 * than a throw that would turn a billing lapse into a 500.
 */
export async function loadConnection(opts: {
  tenantId: string;
  slug: string;
  purpose?: ConnectionPurpose;
  /**
   * WHICH Shopify entitlement this access needs.
   *
   * Required for Shopify data access. "Has any Shopify-funded row" is not
   * authorization: the Connector grants a SET, a plan may grant a subset, and a
   * merchant funded only for catalogue sync must not thereby read order history
   * or issue refunds. Omitting it on a Shopify data path DENIES rather than
   * falling back to the broad check, so a call site that has not decided which
   * capability it needs cannot accidentally get all of them.
   */
  capability?: ShopifyCapability;
}): Promise<{
  tenantIntegrationId: string;
  credentials: Record<string, any>;
  config: Record<string, any>;
  status: string;
  expiresAt: Date | null;
} | null> {
  // Load CONNECTED *or* ERROR integrations. An OAuth integration whose access
  // token merely expired latches to ERROR, but it is recoverable via its refresh
  // token - excluding ERROR here is what created the deadlock (ERROR → never
  // loaded → never refreshed → stays ERROR forever). We load it and let
  // ensureFreshToken / the 401-retry recover it. DISCONNECTED stays excluded.
  // Prefer a CONNECTED row when both somehow exist (CONNECTED < ERROR lexically).
  const ti = await (prisma as any).tenantIntegration.findFirst({
    where: {
      tenantId: opts.tenantId,
      status: { in: ["CONNECTED", "ERROR"] },
      integration: { slug: opts.slug },
    },
    orderBy: { status: "asc" },
    include: { integration: true },
  });
  if (!ti) return null;
  // The Shopify entitlement gate runs once a Shopify connection exists: a
  // workspace with no Shopify (WooCommerce only) is not "denied", it simply has
  // none, and must not log it on every turn (Tehila, 2026-11-02). Still before
  // any credential is read.
  if (opts.slug === SHOPIFY_SLUG && (opts.purpose ?? "data") === "data") {
    if (!opts.capability) {
      console.warn(
        `[integration-framework] shopify access denied for tenant ${opts.tenantId}: ` +
          `no capability declared. A Shopify data path must name the entitlement it needs.`,
      );
      return null;
    }
    if (!(await isShopifyAuthorized(opts.tenantId, opts.capability))) {
      // Deliberately not an error: a workspace whose Connector lapsed is in a
      // normal, recoverable commercial state, not a fault. The tenant id is
      // safe to log; no token, shop domain or subscription id is.
      console.info(
        `[integration-framework] shopify access denied for tenant ${opts.tenantId}: ` +
          `${opts.capability} is not funded by an active Shopify Connector subscription or grandfather grant`,
      );
      return null;
    }
  }
  let credentials: Record<string, any> = {};
  try {
    credentials = typeof ti.credentials === "string"
      ? decryptCredentials(ti.credentials)
      : (ti.credentials || {});
  } catch (err: any) {
    console.warn(`[integration-framework] failed to decrypt creds for ${opts.slug}:`, err?.message);
    credentials = {};
  }
  return {
    tenantIntegrationId: ti.id,
    credentials,
    config: ti.config || {},
    status: ti.status,
    expiresAt: credentials?.expiresAt ? new Date(credentials.expiresAt) : null,
  };
}

/**
 * Persist updated credentials for an integration. Encrypts before write.
 * Use this from refreshTokens flows - never write plaintext credentials.
 */
export async function persistCredentials(opts: {
  tenantIntegrationId: string;
  credentials: Record<string, any>;
}): Promise<void> {
  await (prisma as any).tenantIntegration.update({
    where: { id: opts.tenantIntegrationId },
    data: { credentials: encryptCredentials(opts.credentials) },
  });
}

/**
 * Update the connection status. Adapters call this when they detect an
 * unrecoverable auth failure so the marketplace card reflects reality and
 * the bot drops the tools next turn.
 */
/**
 * A store's firewall answered instead of the store (WooCommerce behind
 * Cloudflare's challenge, 2026-11-15): said on the connection as
 * lastError "[STORE_FIREWALL_CHALLENGE] ..." so the channels page can explain
 * it without probing. The status is NOT changed: the keys are fine, and a
 * challenge comes and goes. Written once while it holds; the next call that
 * reaches the store clears it.
 */
export const FIREWALL_ERROR_PREFIX = "[STORE_FIREWALL_CHALLENGE]";
const firewallFlagged = new Set<string>();
export async function noteFirewallChallenge(tenantIntegrationId: string, message: string): Promise<void> {
  if (!tenantIntegrationId || firewallFlagged.has(tenantIntegrationId)) return;
  const firewall = /firewall \(([a-z0-9]+)\)/.exec(message)?.[1] ?? "other";
  // Never the store call's problem: a note that cannot be written is only logged.
  try {
    await (prisma as any).tenantIntegration.update({
      where: { id: tenantIntegrationId },
      data: { lastError: `${FIREWALL_ERROR_PREFIX} firewall=${firewall}: the store's firewall answered instead of the store`, lastTestedAt: new Date() },
    });
    firewallFlagged.add(tenantIntegrationId);
  } catch (e: any) {
    console.warn("[integration-framework] firewall note failed:", e?.message);
  }
}
// Connections this process has checked for a stale note (one clear after a restart, then only when flagged).
const firewallChecked = new Set<string>();
export async function clearFirewallChallenge(tenantIntegrationId: string, tenantId: string): Promise<void> {
  if (!tenantIntegrationId) return;
  if (!firewallFlagged.has(tenantIntegrationId) && firewallChecked.has(tenantIntegrationId)) return;
  firewallFlagged.delete(tenantIntegrationId);
  firewallChecked.add(tenantIntegrationId);
  // Never a successful call's problem: a clear that cannot be written is only logged.
  try {
    await (prisma as any).tenantIntegration.updateMany({
      // The connection's own tenant in the where (2026-12-08, dev: the tenant guard refused an updateMany without it,
      // so a cleared firewall note never left the card). One row, never across tenants.
      where: { id: tenantIntegrationId, tenantId, lastError: { startsWith: FIREWALL_ERROR_PREFIX } },
      data: { lastError: null },
    });
  } catch (e: any) {
    console.warn("[integration-framework] firewall clear failed:", e?.message);
  }
}

/**
 * A used-up plan quota, visible to the owner (2026-11-30, Omer: an alert on Home and on the card): lastError carries the
 * QUOTA_EXCEEDED code and lastTestedAt is when it was seen; the status stays as it is. The next successful call clears
 * it. Never the call's problem: a note that cannot be written is only logged.
 */
/** The row before a write, to see a transition; null when it cannot be read (never the caller's problem). */
async function readBefore(id: string, select: Record<string, true>): Promise<any> {
  try { return await (prisma as any).tenantIntegration.findUnique({ where: { id }, select }); } catch { return null; }
}
const quotaFlagged = new Set<string>();
const quotaChecked = new Set<string>();
export async function noteQuotaLimit(tenantIntegrationId: string): Promise<void> {
  if (!tenantIntegrationId || quotaFlagged.has(tenantIntegrationId)) return;
  try {
    const before = await readBefore(tenantIntegrationId, { lastError: true });
    await prisma.tenantIntegration.update({ where: { id: tenantIntegrationId }, data: { lastError: withErrorCode("QUOTA_EXCEEDED"), lastTestedAt: new Date() } });
    quotaFlagged.add(tenantIntegrationId);
    quotaChecked.add(tenantIntegrationId);
    // Entering quota: the bell, once (2026-12-15).
    if (!String(before?.lastError ?? "").startsWith("[QUOTA_EXCEEDED]")) await alertIntegration(tenantIntegrationId, "quota");
  } catch (e: any) {
    console.warn("[integration-framework] quota note failed:", e?.message);
  }
}
export async function clearQuotaLimit(tenantIntegrationId: string, tenantId: string): Promise<void> {
  if (!tenantIntegrationId) return;
  // One clear per connection after a restart, then only when this process flagged it.
  if (!quotaFlagged.has(tenantIntegrationId) && quotaChecked.has(tenantIntegrationId)) return;
  quotaFlagged.delete(tenantIntegrationId);
  quotaChecked.add(tenantIntegrationId);
  try {
    // Scoped to the connection's tenant: the tenant guard refuses an updateMany without it (2026-12-08, dev).
    await prisma.tenantIntegration.updateMany({ where: { id: tenantIntegrationId, tenantId, lastError: { startsWith: "[QUOTA_EXCEEDED]" } }, data: { lastError: null } });
  } catch (e: any) {
    console.warn("[integration-framework] quota clear failed:", e?.message);
  }
}
export function __resetQuotaNotes() { quotaFlagged.clear(); quotaChecked.clear(); }

export async function setConnectionStatus(opts: {
  tenantIntegrationId: string;
  status: "CONNECTED" | "ERROR" | "DISCONNECTED";
  lastError?: string;
}): Promise<void> {
  const before = opts.status === "ERROR"
    ? await readBefore(opts.tenantIntegrationId, { status: true })
    : null;
  await (prisma as any).tenantIntegration.update({
    where: { id: opts.tenantIntegrationId },
    data: {
      status: opts.status,
      lastError: opts.lastError ?? null,
      lastTestedAt: new Date(),
      lastTestResult: opts.status === "CONNECTED",
    },
  });
  // Entering auth: the bell, once (2026-12-15).
  if (opts.status === "ERROR" && before && before.status !== "ERROR") await alertIntegration(opts.tenantIntegrationId, "auth");
}

/**
 * A failed token refresh, said cleanly. The provider's text can be a whole HTML
 * page (Shopify's 401, 2026-10-11), which was stored in lastError and carried
 * in every caller's reason. Now lastError is "[CODE] sentence", and the thrown
 * message keeps only the HTTP status beside it: "401" and "token" are what the
 * approval classifiers read (conversation toCustomerSafeReason, frontend-v2
 * dispatch failures), so they answer exactly as before. The raw text is logged.
 */
export function describeRefreshFailure(slug: string, err: unknown): { lastError: string; message: string } {
  const raw = String((err as { message?: string })?.message || err || "unknown");
  const status = /(?:^|\D)([45]\d\d)(?!\d)/.exec(raw)?.[1];
  const code: KnownErrorCode =
    /(?:\b|_)40[13]\b|unauthori[sz]ed|forbidden|invalid_grant|invalid_token|invalid_client|invalid_request/i.test(raw) ? "CREDENTIALS_INVALID"
    : /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|fetch failed|timed? ?out|(?:\b|_)5\d\d\b/i.test(raw) ? "CONNECTION_FAILED"
    : "TOKEN_REFRESH_FAILED";
  const clean = withErrorCode(code);
  return { lastError: clean, message: `Token refresh failed for ${slug}${status ? ` (${status})` : ""}: ${clean}` };
}

/**
 * Ensure access token is fresh; refresh when within the buffer. Returns
 * the credentials object the adapter should use for this call.
 */
export async function ensureFreshToken(opts: {
  tenantIntegrationId: string;
  credentials: Record<string, any>;
  adapter: ProviderAdapter;
  /** Refresh regardless of expiry buffer (used by the 401-retry path and to
   * recover an integration that latched to ERROR). */
  force?: boolean;
  /** Current integration status; when "ERROR", a successful refresh recovers
   * it to CONNECTED so the tool surfaces again next turn. */
  currentStatus?: string;
}): Promise<Record<string, any>> {
  const expiresAt = opts.credentials?.expiresAt ? new Date(opts.credentials.expiresAt) : null;
  // `expiresAt - now < buffer` is also true for an ALREADY-expired token
  // (negative diff), so an expired token refreshes on use, not just one nearing
  // expiry. `force` covers the case where we have no/garbled expiry or are
  // recovering from a 401.
  const needsRefresh = opts.force || (expiresAt ? expiresAt.getTime() - Date.now() < TOKEN_REFRESH_BUFFER_MS : false);
  // Without a refresh token the adapter normally can't rotate - EXCEPT
  // adapters that declare `migratesLegacyCredentials`: for those, a FORCED
  // refresh (401-retry / ERROR recovery) still reaches refreshTokens, which is
  // the seam where a legacy credential shape is exchanged in place (e.g.
  // Shopify's non-expiring → expiring token exchange).
  const canAttempt =
    !!opts.credentials.refreshToken ||
    (opts.force && !!opts.adapter.migratesLegacyCredentials && !!opts.credentials.accessToken);
  if (!needsRefresh || !opts.adapter.refreshTokens || !canAttempt) {
    return opts.credentials;
  }
  try {
    const fresh = await opts.adapter.refreshTokens(opts.credentials);
    const next = {
      ...opts.credentials,
      accessToken: fresh.accessToken,
      refreshToken: fresh.refreshToken || opts.credentials.refreshToken,
      expiresAt: fresh.expiresAt?.toISOString(),
      scope: fresh.scope || opts.credentials.scope,
    };
    await persistCredentials({ tenantIntegrationId: opts.tenantIntegrationId, credentials: next });
    // A refresh that reports its granted scope string proves those scopes are
    // now available - clear any of them from the known-missing capability
    // state so gated tools resurface.
    if (fresh.scope) {
      await clearMissingScopes(opts.tenantIntegrationId, fresh.scope).catch((err: any) =>
        console.warn(`[integration-framework] missing-scope clear failed for ${opts.adapter.slug}:`, err?.message));
    }
    // Self-heal: a successful refresh proves the integration works again.
    if (opts.currentStatus === "ERROR") {
      await setConnectionStatus({ tenantIntegrationId: opts.tenantIntegrationId, status: "CONNECTED" });
      console.log(`[integration-framework] recovered ${opts.adapter.slug} ERROR→CONNECTED via token refresh`);
    }
    return next;
  } catch (err: any) {
    // Only a refresh FAILURE (e.g. revoked/invalid refresh token) is a real,
    // unrecoverable error - a mere access-token expiry is handled above.
    const failure = describeRefreshFailure(opts.adapter.slug, err);
    console.warn(`[integration-framework] token refresh failed for ${opts.adapter.slug} raw:`, String(err?.message || err).slice(0, 2000));
    await setConnectionStatus({
      tenantIntegrationId: opts.tenantIntegrationId,
      status: "ERROR",
      lastError: failure.lastError,
    });
    throw new Error(failure.message);
  }
}

// Lenient 401/expiry detection (superset of the original `/401|unauthorized|
// invalid.*token/`). NB: a bare `\b401\b` does NOT match "hubspot_401" (an
// underscore is a word char, so there's no boundary before the digits) - match
// 401 as a substring instead, as adapters embed it in messages like that.
export function isAdapterAuthError(m: string): boolean {
  return /401|unauthorized|invalid.*token|token.*expired|expired.*token|expired_authentication|tokens? (?:are )?no longer accepted/i.test(m);
}

/**
 * Run a read that uses a connection's credentials outside executeAdapterTool (the product index sync, the store's
 * product events) with the same token care (2026-12-08, prod: Shopify expiring offline tokens last about an hour;
 * the sync and the events read the stored token as it was, so after an hour every read was a 401 and a store's copy
 * stopped being refreshed). Refresh when expired or near it (forced when the row is ERROR), the rotated token
 * persisted; one auth error refreshes once more and retries once.
 */
export async function withFreshCredentials<T>(
  conn: { tenantIntegrationId: string; credentials: Record<string, any>; status?: string },
  slug: string,
  fn: (credentials: Record<string, any>) => Promise<T>,
  deps: { adapter?: ProviderAdapter | null; ensure?: typeof ensureFreshToken } = {},
): Promise<T> {
  const adapter = deps.adapter !== undefined ? deps.adapter : getAdapter(slug);
  if (!adapter) return fn(conn.credentials);
  const ensure = deps.ensure ?? ensureFreshToken;
  const creds = await ensure({ tenantIntegrationId: conn.tenantIntegrationId, credentials: conn.credentials, adapter, force: conn.status === "ERROR", currentStatus: conn.status });
  try {
    return await fn(creds);
  } catch (err: any) {
    if (!isAdapterAuthError(String(err?.message ?? err))) throw err;
    const again = await ensure({ tenantIntegrationId: conn.tenantIntegrationId, credentials: creds, adapter, force: true, currentStatus: conn.status });
    return fn(again);
  }
}

// ─── Missing-scope capability state ─────────────────────────
//
// Some providers (Shopify) stay CONNECTED while the merchant never granted a
// specific OAuth scope - every call then fails with "requires merchant
// approval for <scope> scope" until the shop re-authorizes. Retrying is pure
// noise (HTTP + adapter.err audit spam every turn). We persist the
// known-missing scopes on the TenantIntegration row (config.missingScopes,
// no schema change) so that:
//   - executeAdapterTool short-circuits locally (no HTTP, no audit row);
//   - the bot tool surface drops tools that can never execute (ai-bot.service);
//   - the state self-heals when adapter.validate() passes (the /test route)
//     or a token refresh comes back with the scope granted.

const MISSING_SCOPE_RE = /requires merchant approval for (\w+) scope|missing[^"']*\bscope/i;

/** Read the known-missing scopes off a TenantIntegration config blob. */
export function missingScopesFromConfig(config: Record<string, any> | null | undefined): string[] {
  const v = config?.missingScopes;
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string" && s.length > 0) : [];
}

/** True when the tool declares a scope the connection is known to be missing. */
export function toolBlockedByMissingScopes(def: ToolDefinition, missing: string[]): boolean {
  if (!def.requiredScopes?.length || !missing.length) return false;
  return def.requiredScopes.some((s) => missing.includes(s));
}

/**
 * True when the provider itself says this tool can never run.
 *
 * ONE predicate, used by the tool SURFACE and by the approval precheck, because
 * having it in only the second place is what produced the failure it was
 * written for. `shopify.edit_order` declared `unsupported` from the day it was
 * added and was still offered to every agent that held it: the model picked it
 * for a colour swap on 2026-08-26, was refused at dispatch, and the customer
 * got handed to a human for something the store could do - the replacement
 * tool, `exchange_order_item`, simply had not been granted.
 *
 * A tool that cannot execute must not reach the model at all. Refusing it later
 * is refusing it after it has already shaped a promise to a customer.
 */
export function toolCannotExecute(
  def: ToolDefinition | null | undefined,
): def is ToolDefinition & { unsupported: string } {
  return typeof def?.unsupported === "string" && def.unsupported.length > 0;
}

/**
 * Parse a provider error into the scope(s) it proves missing. The named
 * capture wins; a generic "missing … scope" message falls back to the tool's
 * declared requiredScopes (the ones the failing call needed).
 */
export function extractMissingScopes(message: string, tool?: ToolDefinition): string[] {
  const m = MISSING_SCOPE_RE.exec(message || "");
  if (!m) return [];
  if (m[1]) return [m[1]];
  return tool?.requiredScopes ?? [];
}

/** Read-modify-write config.missingScopes. No-op when nothing changes. */
async function updateMissingScopes(
  tenantIntegrationId: string,
  mutate: (current: string[]) => string[],
): Promise<void> {
  const row = await (prisma as any).tenantIntegration.findUnique({
    where: { id: tenantIntegrationId },
    select: { config: true },
  });
  const cfg: Record<string, any> =
    row?.config && typeof row.config === "object" ? { ...row.config } : {};
  const current = missingScopesFromConfig(cfg);
  const next = Array.from(new Set(mutate(current)));
  if (next.length === current.length && next.every((s) => current.includes(s))) return;
  if (next.length) cfg.missingScopes = next;
  else delete cfg.missingScopes;
  await (prisma as any).tenantIntegration.update({
    where: { id: tenantIntegrationId },
    data: { config: cfg },
  });
}

/** Idempotent merge of newly-proven-missing scopes into config.missingScopes. */
export async function addMissingScopes(tenantIntegrationId: string, scopes: string[]): Promise<void> {
  if (!scopes.length) return;
  await updateMissingScopes(tenantIntegrationId, (cur) => [...cur, ...scopes]);
}

/**
 * Clear missing-scope state. With `grantedScope` (a provider scope string like
 * "read_orders,write_customers") only the scopes it proves granted are
 * removed; without it, everything clears (used after a fully-passing
 * adapter.validate() probe).
 */
export async function clearMissingScopes(tenantIntegrationId: string, grantedScope?: string): Promise<void> {
  const granted = grantedScope
    ? new Set(grantedScope.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))
    : null;
  await updateMissingScopes(tenantIntegrationId, (cur) =>
    granted ? cur.filter((s) => !granted.has(s)) : []);
}

// ─── Proactive capability discovery ─────────────────────────
//
// Missing scopes must be discovered BEFORE a customer request trips over
// them, not after. refreshCapabilityState() runs the adapter's validate()
// probe and persists a capability snapshot on the connection config:
//
//   config.capabilityState = {
//     grantedScopes: string[],   // what the provider says is granted
//     lastCheckedAt: ISO string, // freshness anchor
//     status: "ok" | "missing_scopes" | "error",
//   }
//   config.missingScopes stays the single enforcement source (surface gate +
//   pre-flight short-circuit read it).
//
// Trigger points: the OAuth callback right after connect/reconnect, the
// integration "/test" button, a token refresh whose scope string proves
// grants, and a freshness re-check fired from the bot tool surface when the
// snapshot is older than CAPABILITY_FRESHNESS_MS - so stale scope data is
// never trusted indefinitely.

export const CAPABILITY_FRESHNESS_MS = 6 * 60 * 60 * 1000; // 6h

export function capabilityStateFromConfig(
  config: Record<string, any> | null | undefined,
): { grantedScopes: string[]; lastCheckedAt: string | null; status: string | null } {
  const cs = config?.capabilityState;
  return {
    grantedScopes: Array.isArray(cs?.grantedScopes) ? cs.grantedScopes : [],
    lastCheckedAt: typeof cs?.lastCheckedAt === "string" ? cs.lastCheckedAt : null,
    status: typeof cs?.status === "string" ? cs.status : null,
  };
}

export function capabilityStateIsFresh(config: Record<string, any> | null | undefined): boolean {
  const { lastCheckedAt } = capabilityStateFromConfig(config);
  if (!lastCheckedAt) return false;
  const age = Date.now() - new Date(lastCheckedAt).getTime();
  return Number.isFinite(age) && age >= 0 && age < CAPABILITY_FRESHNESS_MS;
}

/**
 * Run the adapter's validate() probe and persist the capability snapshot.
 * Safe to fire-and-forget: failures record status:"error" without touching
 * the enforcement state (fail toward the last KNOWN state, never toward
 * silently trusting an unverified one).
 */
export async function refreshCapabilityState(opts: {
  /**
   * Catalog slug (TenantIntegration.integration.slug), which is also the
   * adapter registry key. There used to be an `adapterSlug` escape hatch for
   * the one adapter registered under a different name (postgres vs
   * postgresql); that adapter was renamed, because the divergence broke
   * loadConnection() everywhere the escape hatch was not threaded through.
   */
  tenantId: string;
  slug: string;
}): Promise<{ ok: boolean; missingScopes: string[] }> {
  const adapter = getAdapter(opts.slug);
  // purpose: "install" - this probes the CONNECTION (which scopes were
  // granted) and returns no merchant business data. It runs right after OAuth,
  // before any plan has been chosen, and the connect screen depends on it.
  const conn = await loadConnection({
    tenantId: opts.tenantId,
    slug: opts.slug,
    purpose: "install",
  });
  if (!adapter?.validate || !conn) return { ok: false, missingScopes: [] };
  let verdict: Awaited<ReturnType<NonNullable<ProviderAdapter["validate"]>>>;
  try {
    verdict = await adapter.validate({
      ctx: { tenantId: opts.tenantId, tenantIntegrationId: conn.tenantIntegrationId },
      credentials: conn.credentials,
      config: conn.config,
    });
  } catch (err: any) {
    verdict = { ok: false, error: err?.message || "validation threw" };
  }
  const missing = verdict.missingScopes ?? [];
  try {
    const row = await (prisma as any).tenantIntegration.findUnique({
      where: { id: conn.tenantIntegrationId },
      select: { config: true },
    });
    const cfg: Record<string, any> = row?.config && typeof row.config === "object" ? { ...row.config } : {};
    cfg.capabilityState = {
      grantedScopes: verdict.grantedScopes ?? capabilityStateFromConfig(cfg).grantedScopes,
      lastCheckedAt: new Date().toISOString(),
      status: verdict.ok ? "ok" : missing.length ? "missing_scopes" : "error",
    };
    // Enforcement state: a probe that ENUMERATED scopes is authoritative in
    // both directions. A probe that errored without enumeration keeps the
    // last known missingScopes untouched.
    if (verdict.grantedScopes || missing.length) {
      if (missing.length) cfg.missingScopes = missing;
      else delete cfg.missingScopes;
    } else if (verdict.ok) {
      delete cfg.missingScopes;
    }
    await (prisma as any).tenantIntegration.update({
      where: { id: conn.tenantIntegrationId },
      data: { config: cfg },
    });
  } catch (err: any) {
    console.warn(`[integration-framework] capability snapshot persist failed for ${opts.slug}:`, err?.message);
  }
  return { ok: !!verdict.ok, missingScopes: missing };
}

// ─── Rate limiter ────────────────────────────────────────────
//
// In-process token-bucket per (tenantId, providerSlug). Prevents runaway
// loops + protects tenant quotas. Defaults are deliberately generous (one
// call per second sustained, burst of 10) - provider 429s are still surfaced
// to the LLM as ok:false for it to back off.
//
// For multi-instance deployments this should move to Redis; today the bot
// runs as a single process so in-process is correct.

interface BucketState { tokens: number; lastRefillMs: number; }
const RATE_BUCKETS = new Map<string, BucketState>();
const RATE_CAPACITY = Number(process.env.ADAPTER_RATE_BURST ?? 10);
const RATE_REFILL_PER_MS = Number(process.env.ADAPTER_RATE_REFILL_PER_SEC ?? 1) / 1000;

function checkRateLimit(tenantId: string, slug: string): { allowed: boolean; retryAfterMs?: number } {
  const key = `${tenantId}:${slug}`;
  const now = Date.now();
  const b = RATE_BUCKETS.get(key) ?? { tokens: RATE_CAPACITY, lastRefillMs: now };
  // Refill since last check.
  const elapsed = now - b.lastRefillMs;
  b.tokens = Math.min(RATE_CAPACITY, b.tokens + elapsed * RATE_REFILL_PER_MS);
  b.lastRefillMs = now;
  if (b.tokens < 1) {
    RATE_BUCKETS.set(key, b);
    const retryAfterMs = Math.ceil((1 - b.tokens) / RATE_REFILL_PER_MS);
    return { allowed: false, retryAfterMs };
  }
  b.tokens -= 1;
  RATE_BUCKETS.set(key, b);
  return { allowed: true };
}

/**
 * A provider whose limit is per store and known gets its own bucket at that limit, and a call WAITS for a token
 * instead of being refused (2026-12-15, Support: 77 of one store's customer lookups and its search_products and
 * update_customer calls refused in 7 days by the 10-burst, 1-per-second default). Shopify's Admin REST limit is a
 * 40-request bucket leaking 2 a second per store and app, so the
 * bucket is 40 at 2 a second. Live calls wait up to LIVE_WAIT_MS; background calls (an import's lookups, the
 * per-inbound identity link) leave `reserve` tokens to live calls and wait up to BACKGROUND_WAIT_MS.
 */
interface StoreLimit { burst: number; perSec: number; reserve: number }
const STORE_LIMITS: Record<string, StoreLimit> = {
  shopify: {
    burst: Number(process.env.SHOPIFY_RATE_BURST ?? 40),
    perSec: Number(process.env.SHOPIFY_RATE_PER_SEC ?? 2),
    reserve: Number(process.env.SHOPIFY_RATE_LIVE_RESERVE ?? 20),
  },
};
export const LIVE_WAIT_MS = 8_000;
export const BACKGROUND_WAIT_MS = 120_000;

/** One token from a store's bucket, waiting for it when it is not there yet. Refused only past the wait. */
export async function acquireStoreToken(
  tenantId: string,
  slug: string,
  opts: { background?: boolean; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<{ allowed: boolean; retryAfterMs?: number; waitedMs: number }> {
  const limit = STORE_LIMITS[slug]!;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const key = `${tenantId}:${slug}`;
  const started = now();
  const floor = opts.background ? Math.min(limit.reserve, limit.burst - 1) : 0;
  const deadline = started + (opts.background ? BACKGROUND_WAIT_MS : LIVE_WAIT_MS);
  const refillPerMs = limit.perSec / 1000;
  for (;;) {
    const t = now();
    const b = RATE_BUCKETS.get(key) ?? { tokens: limit.burst, lastRefillMs: t };
    b.tokens = Math.min(limit.burst, b.tokens + (t - b.lastRefillMs) * refillPerMs);
    b.lastRefillMs = t;
    RATE_BUCKETS.set(key, b);
    if (b.tokens >= 1 + floor) {
      b.tokens -= 1;
      return { allowed: true, waitedMs: t - started };
    }
    const wait = Math.ceil((1 + floor - b.tokens) / refillPerMs);
    if (t + wait > deadline) return { allowed: false, retryAfterMs: wait, waitedMs: t - started };
    // Short steps, so a live call that arrives meanwhile is not queued behind a long background sleep.
    await sleep(Math.min(wait, 250));
  }
}
export const hasStoreLimit = (slug: string): boolean => !!STORE_LIMITS[slug];

// ─── Customer lookup cache ───────────────────────────────────
//
// The same customer is looked up on every inbound (the identity link), by the reply engine and by the import, and
// a store answered one prod tenant 2,721 phone lookups for about 1,000 numbers in 7 days (2026-12-15). A lookup's
// answer, found or not found, is kept for a while per store and value; any write to the store forgets them all, so
// a customer just created or changed is read fresh. A failed lookup is never kept.
const LOOKUP_TOOLS: Record<string, ReadonlySet<string>> = {
  shopify: new Set(["get_customer_by_phone", "get_customer_by_email"]),
};
export const LOOKUP_HIT_TTL_MS = 15 * 60_000;
export const LOOKUP_MISS_TTL_MS = 10 * 60_000;
const LOOKUP_MAX = 20_000;
const LOOKUPS = new Map<string, { value: unknown; until: number }>();

export function lookupCacheKey(tenantId: string, slug: string, toolName: string, args: Record<string, unknown>): string | null {
  if (!LOOKUP_TOOLS[slug]?.has(toolName)) return null;
  const v = String(args.phone ?? args.email ?? "").trim().toLowerCase();
  return v ? `${tenantId}:${slug}:${toolName}:${v}` : null;
}
export function cachedLookup(key: string, now = Date.now()): { value: unknown } | null {
  const e = LOOKUPS.get(key);
  if (!e) return null;
  if (e.until <= now) { LOOKUPS.delete(key); return null; }
  return { value: e.value };
}
export function rememberLookup(key: string, value: unknown, now = Date.now()): void {
  const found = value != null && !(Array.isArray(value) && value.length === 0);
  LOOKUPS.delete(key);
  LOOKUPS.set(key, { value, until: now + (found ? LOOKUP_HIT_TTL_MS : LOOKUP_MISS_TTL_MS) });
  // Oldest first out: a Map keeps insertion order.
  while (LOOKUPS.size > LOOKUP_MAX) LOOKUPS.delete(LOOKUPS.keys().next().value!);
}
/** Lookups on their way to the provider, by cache key: a second identical one waits for the first (it settles always). */
const LOOKUPS_INFLIGHT = new Map<string, Promise<void>>();
function sharedLookup(): { promise: Promise<void>; settle: () => void } {
  let settle!: () => void;
  const promise = new Promise<void>((r) => { settle = r; });
  return { promise, settle };
}
export const __lookupsInflight = () => LOOKUPS_INFLIGHT.size;
export function forgetLookups(tenantId: string, slug: string): void {
  const prefix = `${tenantId}:${slug}:`;
  for (const k of LOOKUPS.keys()) if (k.startsWith(prefix)) LOOKUPS.delete(k);
}

/** Test-only: drop all rate buckets. */
export function __resetRateLimits() { RATE_BUCKETS.clear(); QUOTA_PAUSES.clear(); LOOKUPS.clear(); LOOKUPS_INFLIGHT.clear(); }

/**
 * A provider that says the account's quota or billing limit is used up (2026-11-30, prod, GOTCHA: 184 airtable
 * list_records calls in a day answered 429 PUBLIC_API_BILLING_LIMIT_EXCEEDED, most in one hour) is not asked again
 * for a while: no call can succeed until the account's owner acts or the period rolls over. A plain rate limit (a
 * 429 without a quota word) is the provider's own short back-off and is left to the model's retry as before.
 */
const QUOTA_EXHAUSTED = /billing[_ ]?limit|quota[_ ]?exceeded|insufficient[_ ]?quota|plan[_ ]?limit|monthly[_ ]?limit|usage[_ ]?limit[_ ]?(?:reached|exceeded)/i;
export const QUOTA_PAUSE_MS = 60 * 60 * 1000;
const QUOTA_PAUSES = new Map<string, number>();
export function quotaExhausted(message: string): boolean { return QUOTA_EXHAUSTED.test(String(message ?? "")); }
export function quotaPausedFor(tenantId: string, slug: string, now = Date.now()): number {
  const until = QUOTA_PAUSES.get(`${tenantId}:${slug}`) ?? 0;
  if (until <= now) { QUOTA_PAUSES.delete(`${tenantId}:${slug}`); return 0; }
  return until - now;
}
export function pauseForQuota(tenantId: string, slug: string, now = Date.now()): void { QUOTA_PAUSES.set(`${tenantId}:${slug}`, now + QUOTA_PAUSE_MS); }

// ─── Audit log ───────────────────────────────────────────────

async function auditAdapterCall(opts: {
  tenantId: string;
  conversationId?: string;
  contactId?: string;
  toolFunctionName: string;
  args: Record<string, unknown>;
  ok: boolean;
  reason?: string;
  /**
   * WHICH KIND of not-ok, mirroring `executeAdapterTool`'s own return type.
   *
   * Without it this record collapses a guard doing its job and an integration
   * breaking into one `adapter.err`, and anything counting failures per
   * capability then reports a working HITL policy as a broken connector. The
   * distinction already exists at the return site; it was simply not written
   * down, so the reader had to guess from a free-form `reason` string.
   *
   * Absent on rows written before this field existed. A consumer must treat
   * missing as UNCLASSIFIED rather than assuming either kind.
   */
  failure?: "refused" | "errored";
  durationMs: number;
  /** A person the call is made for (the onboarding test's admin): they are the actor of record. */
  actingFor?: { userId: string; reason: string };
}): Promise<void> {
  try {
    await (prisma as any).auditLog?.create?.({
      data: {
        tenantId: opts.tenantId,
        actorType: opts.actingFor ? "user" : "ai",
        ...(opts.actingFor ? { actorId: opts.actingFor.userId } : {}),
        action: `adapter.${opts.ok ? "ok" : "err"}.${opts.toolFunctionName}`,
        targetType: opts.conversationId ? "conversation" : "tenant",
        targetId: opts.conversationId ?? opts.tenantId,
        metadata: {
          tool: opts.toolFunctionName,
          // Strip obvious secrets from args before persisting.
          args: scrubSecrets(opts.args),
          ok: opts.ok,
          reason: opts.reason,
          // Omitted entirely on success, and on the pre-existing rows that
          // predate this field - `undefined` does not survive into JSON, so
          // "absent" stays distinguishable from any value a reader might
          // otherwise infer.
          failure: opts.failure,
          durationMs: opts.durationMs,
          source: "integration-framework",
          ...(opts.actingFor ? { actingFor: opts.actingFor.userId, purpose: opts.actingFor.reason } : {}),
          ...auditLaneTag(),
        },
      },
    });
  } catch (err: any) {
    // Audit failures must never break tool dispatch.
    console.warn("[integration-framework] audit log failed:", err?.message);
  }
  // An errored call may tip the connection into "failing": the bell, once (2026-12-15). Throttled to one check per
  // connection per 5 minutes, and it never throws.
  if (opts.failure === "errored") {
    const slug = String(opts.toolFunctionName ?? "").split(".")[0];
    if (slug) await checkFailing(opts.tenantId, slug);
  }
}

function scrubSecrets(args: Record<string, unknown>): Record<string, unknown> {
  const SENSITIVE = /(password|secret|api[_-]?key|token|connection[_-]?string|consumer[_-]?secret)/i;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (SENSITIVE.test(k)) out[k] = "***";
    else if (typeof v === "string" && v.length > 200) out[k] = v.slice(0, 200) + "…";
    else out[k] = v;
  }
  return out;
}

// ─── Adapter registry ────────────────────────────────────────

const REGISTRY = new Map<string, ProviderAdapter>();

export function registerAdapter(adapter: ProviderAdapter): void {
  REGISTRY.set(adapter.slug, adapter);
}

/**
 * "<slug>.<tool>" as the dispatcher reads it: the adapter's slug, and the BARE tool name its execute() receives
 * ("baldar.list_recent_deliveries" -> "baldar", "list_recent_deliveries"). One place, so a test can hold every
 * adapter to it (2026-11-30: Baldar, Konimbo and Hyp switched on prefixed names and every call failed).
 */
export function splitToolName(toolFunctionName: string): { slug: string; toolName: string } | null {
  const dot = String(toolFunctionName ?? "").indexOf(".");
  if (dot < 0) return null;
  return { slug: toolFunctionName.slice(0, dot), toolName: toolFunctionName.slice(dot + 1) };
}

/** May a customer conversation run this tool? Only the adapter's customerTools when it lists them; else yes. */
export function customerMayRun(slug: string, toolName: string): boolean {
  const listed = REGISTRY.get(slug)?.customerTools;
  return !listed || listed.includes(toolName);
}

export function getAdapter(slug: string): ProviderAdapter | null {
  return REGISTRY.get(slug) ?? null;
}

/**
 * Declared priority for a dotted tool name ("shopify.variant_information"),
 * or the 50 default when the provider has not ranked it.
 *
 * Used only when the tool surface has to be truncated. Reading it from the
 * adapter keeps the ranking next to the tool it describes, rather than in a
 * list somewhere else that nobody updates when a tool is added.
 */
/**
 * Ask the provider whether an action is still possible, before a human is
 * asked to approve it.
 *
 * Fails OPEN: a precheck that errors, times out, or is not implemented returns
 * eligible. This gate exists to stop pointless approvals, and turning a
 * provider hiccup into a refused cancellation would be a worse failure than
 * the one it prevents.
 */
export async function precheckAdapterAction(opts: {
  tenantId: string;
  conversationId?: string;
  toolFunctionName: string;
  args: Record<string, unknown>;
}): Promise<{ eligible: true } | { eligible: false; reason: string; alreadySatisfied?: boolean }> {
  const split = splitToolName(opts.toolFunctionName);
  if (!split) return { eligible: true };
  const { slug, toolName } = split;
  const adapter = REGISTRY.get(slug);
  if (!adapter) return { eligible: true };

  // A tool the provider has DECLARED unsupported can never run, so it must
  // never reach a person's approval queue. The tool SURFACE now drops these
  // too, so in practice the model is never offered one; this stays as the
  // backstop for any caller that builds its own tool list. `shopify.edit_order` raised a
  // PENDING approval for a customer's address change and would have thrown
  // `unsupported_rest` the moment anyone approved it - the request was
  // impossible before it was ever made, and the merchant would have spent a
  // real decision discovering that.
  //
  // Generic on purpose: this holds for every adapter and every future tool
  // that degrades rather than implements.
  try {
    const def = adapter.tools().find((t) => t.name === opts.toolFunctionName);
    if (toolCannotExecute(def)) {
      return {
        eligible: false,
        reason:
          `${opts.toolFunctionName} is not supported by this integration: ${def.unsupported} ` +
          `Tell the customer plainly that this cannot be done from here, and offer the nearest thing that can - ` +
          `do not promise the change.`,
      };
    }
  } catch {
    /* tool introspection must never block a legitimate action */
  }

  if (!adapter.precheckEligibility) return { eligible: true };
  try {
    return await adapter.precheckEligibility({
      toolName,
      args: opts.args,
      call: async (t, a) => {
        const r = await executeAdapterTool({
          tenantId: opts.tenantId,
          conversationId: opts.conversationId,
          toolFunctionName: `${slug}.${t}`,
          args: a,
          accessScope: "internal",
        });
        if (!r.ok) throw new Error(r.reason);
        return r.result;
      },
    });
  } catch (err: any) {
    console.warn(`[framework] precheck for ${opts.toolFunctionName} failed open: ${err?.message}`);
    return { eligible: true };
  }
}

export function getToolPriority(dottedName: string): number {
  const dot = dottedName.indexOf(".");
  if (dot < 0) return 50;
  const adapter = REGISTRY.get(dottedName.slice(0, dot));
  if (!adapter) return 50;
  try {
    const def = adapter.tools().find((t) => t.name === dottedName);
    const p = def?.priority;
    return typeof p === "number" && Number.isFinite(p) ? p : 50;
  } catch {
    return 50;
  }
}

// ─── Adapter execution timeout ───────────────────────────────

/**
 * Every provider adapter issued a bare `fetch` with no timeout, so a hung
 * connection blocked the caller indefinitely - and the caller is a customer
 * conversation turn holding a worker. The custom-API path already did this
 * correctly (`custom-api.service.ts` aborts on `AbortSignal`); the adapters
 * simply never got it.
 *
 * This bounds the WAIT rather than cancelling the request. Threading an
 * AbortSignal into each provider's fetch would be the complete fix, but it
 * means touching all sixteen adapters and their differing HTTP clients; a
 * lingering socket is a far smaller problem than a conversation turn that
 * never returns. The stronger fix belongs with the per-adapter work, and the
 * distinction is stated here so nobody reads this as full cancellation.
 *
 * `ADAPTER_TIMEOUT_MS` overrides the default. Deliberately generous: Shopify
 * bulk reads and Salesforce SOQL are legitimately slow, and a timeout that
 * fires on healthy traffic is worse than none at all.
 *
 * NOTE: `CatalogTool.timeoutMs` is NOT consulted. That column, along with
 * `maxRetries`, `retryBackoffMs` and `circuitBreakerThreshold`, is read by
 * nothing in the codebase - populating it would create configuration that
 * appears to work and does not. See the remediation appendix; the columns
 * should be implemented or dropped, not quietly filled in.
 */
const DEFAULT_ADAPTER_TIMEOUT_MS = 30_000;

function adapterTimeoutMs(): number {
  const raw = Number(process.env.ADAPTER_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_ADAPTER_TIMEOUT_MS;
}

export async function withAdapterTimeout<T>(
  slug: string,
  toolName: string,
  work: Promise<T>,
): Promise<T> {
  const ms = adapterTimeoutMs();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`adapter_timeout_after_${ms}ms: ${slug}.${toolName}`)),
          ms,
        );
      }),
    ]);
  } finally {
    // Always clear: leaving it pending keeps the event loop alive for the full
    // duration on every successful call, which in a worker is a slow leak.
    if (timer) clearTimeout(timer);
  }
}

export function listAdapters(): ProviderAdapter[] {
  return [...REGISTRY.values()];
}

// ─── Tool execution wrapper ──────────────────────────────────

/** "My orders": tools that find the customer's orders by who the customer is, not by an order number. */
/**
 * Shopify without read_all_orders shows only the last 60 days of orders (2026-12-16, AMITTA: lookups of older
 * orders came back order_not_found and the AI said there was no such order). Known only when the grant was read.
 */
export const ORDER_OUTSIDE_WINDOW =
  "order_outside_window: this order may be older than 60 days, and this store's connection cannot read older orders. " +
  "Do not say the order does not exist. Tell the customer the team will check it, and hand the conversation over.";
export function outsideOrderWindow(config: unknown): boolean {
  const c = (config ?? null) as Record<string, any> | null;
  const fromState = capabilityStateFromConfig(c).grantedScopes;
  const raw: unknown[] = fromState.length ? fromState : Array.isArray(c?.grantedScopes) ? c!.grantedScopes : [];
  return raw.length > 0 && !raw.map(String).includes("read_all_orders");
}

const OWN_ORDERS_TOOLS = new Set(["woocommerce.list_customer_orders", "shopify.find_latest_order", "shopify.get_customer_orders"]);

/**
 * Top-level entry: dispatch a `<provider>.<tool>` call. Resolves the
 * adapter, loads the connection, refreshes tokens, executes, and returns
 * a structured result. The dispatcher in agent-tools.ts wraps the result
 * for the LLM.
 */
export async function executeAdapterTool(opts: {
  tenantId: string;
  conversationId?: string;
  contactId?: string;
  toolFunctionName: string; // "stripe.refund_payment"
  args: Record<string, unknown>;
  /**
   * WHO is this call on behalf of?
   *   "customer" - the LLM acting for the customer channel (autonomous bot).
   *     Protected customer/order tools are then AUTHORIZED against the
   *     conversation's authenticated channel identity - a denied lookup never
   *     reaches the model. This is the P0 cross-customer-disclosure fix.
   *   "internal" (default) - server-side/system/staff paths (identity link,
   *     post-conversation CRM, copilot behind authenticated membership,
   *     approval dispatch). Unchanged behavior.
   * The value comes from the CALLER's code path, never from tool args - an
   * AI-supplied "isAuthorized" can never influence it.
   */
  accessScope?: "internal" | "customer";
  /**
   * The person this call is made for, recorded as the actor on its audit row.
   * Set only by server code (the onboarding employee test), never from args.
   */
  actingFor?: { userId: string; reason: string };
  /**
   * The provider's answer as it came, for server code that reads fields a model must not see (the Hyp adapter reads
   * its payment id from a WooCommerce order's meta). Set only by server code, never from args.
   */
  keepRaw?: boolean;
  /**
   * "prefetch": the reply engine reads ahead of a turn (2026-12-09). An adapter may answer it from what it holds and
   * skip slow reads; the model's own call never carries it. Set only by server code, never from args.
   */
  purpose?: "prefetch";
}): Promise<
  | { ok: true; result: unknown }
  // `failure` says WHICH KIND of not-ok this is, set at each return site where
  // the answer is already known locally: a guard knows it is refusing, a catch
  // knows it broke. Callers cannot recover this from `reason` - the strings are
  // free-form and a new one added later would be silently misclassified by any
  // prefix match, which is the defect this field exists to prevent.
  //
  //   refused - a guard, a policy, a rate limit or a missing precondition
  //             declined. The product working correctly.
  //   errored - it was attempted and something broke (token refresh, provider
  //             5xx, transport). Only this kind is worth interrupting a human.
  //
  // Additive: every existing caller ignores it and none needed changing.
  | { ok: false; reason: string; failure: "refused" | "errored" }
> {
  const start = Date.now();
  const split = splitToolName(opts.toolFunctionName);
  if (!split) return { ok: false, failure: "refused", reason: `bad_tool_name:${opts.toolFunctionName}` };
  const { slug, toolName } = split;

  // ── Tools a customer conversation may run (2026-12-14) ──────────────────
  // An adapter that lists its customer tools refuses every other one to a customer-scoped call, in code: a
  // privacy rule in a tool's description is not a guard (Monday's find_items would read any row of the board).
  if (opts.accessScope === "customer" && !customerMayRun(slug, toolName)) {
    return { ok: false, failure: "refused", reason: `not_for_customers: ${slug}.${toolName} is not available in a customer conversation` };
  }

  // ── Cross-customer access guard (customer channel only) ─────────────────
  let guardIdentity: import("./customer-access-guard").RequesterIdentity | null = null;
  if (opts.accessScope === "customer" && (slug === "shopify" || slug === "woocommerce") && opts.conversationId) {
    const guard = await import("./customer-access-guard");
    // Self-scoped tools carry no selector in their schema, so there is nothing
    // to verify - only something to supply. Whatever the model sent that looks
    // like a selector is discarded here, before the adapter, and replaced with
    // the identity the channel authenticated.
    if (slug === "shopify" && guard.SELF_SCOPED_SHOPIFY_TOOLS.has(toolName)) {
      guardIdentity = await guard.resolveRequesterIdentity(opts.tenantId, opts.conversationId);
      const scoped = guardIdentity ? guard.applySelfScope(guardIdentity, opts.args as Record<string, any>) : null;
      if (!guardIdentity || !scoped) {
        return {
          ok: false,
          failure: "refused",
          reason:
            "access_denied: this conversation has no authenticated identity, so there is no profile to change. " +
            "Do not ask the customer to supply a customer id, phone or email as proof - it would not be accepted.",
        };
      }
      if (scoped.stripped.length) {
        await guard.recordSecurityDenial({
          tenantId: opts.tenantId,
          conversationId: opts.conversationId,
          channelSenderId: guardIdentity.channelSenderId,
          toolName,
          reason: `self_scope_selector_stripped:${scoped.stripped.join(",")}`,
          args: opts.args as Record<string, any>,
          provider: "shopify",
        });
      }
      opts.args = scoped.args;
    }
    if (guard.protectedToolsFor(slug)?.has(toolName)) {
      guardIdentity = await guard.resolveRequesterIdentity(opts.tenantId, opts.conversationId);
      if (!guardIdentity) {
        return { ok: false, failure: "refused", reason: "access_denied: requester identity could not be resolved for this conversation" };
      }
      // A blank selector is no selector (2026-12-16, AMITTA): dropped before anything judges it.
      opts.args = guard.withoutBlankSelectors(opts.args as Record<string, any>);
      // "Where is my order?" with no phone or email: the customer's OWN proven
      // ones, never asked for (2026-10-14; guest orders carry only these). Shopify's by-customer lookups too (12-16).
      if ((slug === "woocommerce" && toolName === "list_customer_orders") || (slug === "shopify" && guard.SHOPIFY_ORDERS_BY_CUSTOMER.has(toolName))) {
        opts.args = guard.withOwnOrderSelectors(guardIdentity, opts.args as Record<string, any>);
      }
      // Nothing proves who this customer is, and the tool would look them up by who they are: say so, and say what
      // to ask for (2026-12-15, Support's audit). Not a security event: the customer asked for their own orders.
      const a = opts.args as Record<string, any>;
      const noSelector = slug === "woocommerce"
        ? toolName === "list_customer_orders" && a?.phone == null && a?.email == null && a?.customer_id == null
        : OWN_ORDERS_TOOLS.has(`${slug}.${toolName}`) && guard.hasNoIdentity(guardIdentity);
      if (noSelector && opts.conversationId) {
        return { ok: false, failure: "refused", reason: guard.noIdentityReason(await guard.orderVerificationOn(opts.tenantId, opts.conversationId)) };
      }
      // An order opened by a pair is read, never changed (2026-12-15).
      const readOnly = guard.pairOnlyRefusal(guardIdentity, slug, toolName);
      if (readOnly) return { ok: false, failure: "refused", reason: readOnly };
      // A phone number given as the order number is never one (2026-12-15).
      const ref = (opts.args as any)?.order_id ?? (opts.args as any)?.order_number ?? (opts.args as any)?.order_name;
      // A parcel tracking number (RR123456789IL) is never an order number either (2026-12-16).
      if (ref != null && PARCEL_TRACKING_RE.test(String(ref).trim().replace(/[\s-]/g, ""))) {
        return {
          ok: false,
          failure: "refused",
          reason: "order_ref_is_tracking: that is a parcel tracking number, not an order number. Ask for the order number as it appears in the order confirmation; never use a tracking number as one.",
        };
      }
      if (ref != null && guard.phoneShapedOrderRef(ref)) {
        return {
          ok: false,
          failure: "refused",
          reason: "order_ref_is_phone: that is a phone number, not an order number. Ask for the order number as it appears in the order confirmation; never use a phone number as one.",
        };
      }
      // From a customer conversation a coupon is only ever a store credit for
      // one of their own orders, limited to its customer (the adapter sets
      // the restriction from the order). Never an open code anyone can use.
      if (slug === "woocommerce" && toolName === "create_coupon" && !String((opts.args as any)?.order_id ?? "").trim()) {
        return {
          ok: false,
          failure: "refused",
          reason: "store_credit_needs_order: in a customer conversation a coupon is a store credit for one of the customer's orders. Pass that order's order_id.",
        };
      }
      const pre = guard.checkArgsAllowed(guardIdentity, toolName, opts.args as Record<string, any>);
      if (!pre.allowed) {
        await guard.recordSecurityDenial({
          tenantId: opts.tenantId,
          conversationId: opts.conversationId,
          channelSenderId: guardIdentity.channelSenderId,
          toolName,
          reason: pre.reason,
          args: opts.args as Record<string, any>,
          provider: slug === "woocommerce" ? "woocommerce" : "shopify",
        });
        const ask = await guard.pairAskFor(guardIdentity, opts.tenantId, opts.conversationId);
        if (ask) return { ok: false, failure: "refused", reason: ask };
        return {
          ok: false,
          failure: "refused",
          reason:
            "access_denied_cross_customer: this chat may only access the customer's own records. " +
            "Do NOT reveal any of the requested data or confirm whether it exists. Offer to send a " +
            "verification code to the contact details already stored on that account, or to hand over to a human agent.",
        };
      }
    }
  }

  const adapter = getAdapter(slug);
  if (!adapter) return { ok: false, failure: "refused", reason: `unknown_provider:${slug}` };
  const toolDef = adapter.tools().find((t) => t.name === opts.toolFunctionName);
  if (!toolDef) {
    return { ok: false, failure: "refused", reason: `unknown_tool:${opts.toolFunctionName}` };
  }

  // The provider said the account's quota is used up: nothing is sent until the pause ends.
  const paused = quotaPausedFor(opts.tenantId, slug);
  if (paused > 0) return { ok: false, failure: "refused", reason: `quota_exhausted:${slug}:retry_after_ms=${paused}` };

  // A customer lookup answered a moment ago is answered again from memory: no provider call, no token.
  const lookupKey = lookupCacheKey(opts.tenantId, slug, toolName, opts.args ?? {});
  let cached = lookupKey ? cachedLookup(lookupKey) : null;
  // The same lookup already on its way (2026-12-15, support item 1): wait for its answer instead of a second call.
  // Kept per store and value; a failed one gives nothing and this call goes on its own.
  if (!cached && lookupKey) {
    const pending = LOOKUPS_INFLIGHT.get(lookupKey);
    if (pending) { await pending; cached = cachedLookup(lookupKey); }
  }
  const inflight = !cached && lookupKey && !LOOKUPS_INFLIGHT.has(lookupKey) ? sharedLookup() : null;
  if (inflight) LOOKUPS_INFLIGHT.set(lookupKey!, inflight.promise);
  try {

  // Rate limit BEFORE loading the connection - denial is cheap. A store with a known limit waits for its token.
  const rl = cached
    ? { allowed: true as const }
    : hasStoreLimit(slug)
      ? await acquireStoreToken(opts.tenantId, slug, { background: isBackgroundLane() })
      : checkRateLimit(opts.tenantId, slug);
  if (!rl.allowed) {
    const reason = `rate_limited:${slug}:retry_after_ms=${rl.retryAfterMs}`;
    await auditAdapterCall({
      tenantId: opts.tenantId, conversationId: opts.conversationId, contactId: opts.contactId,
      actingFor: opts.actingFor,
      toolFunctionName: opts.toolFunctionName, args: opts.args, ok: false, reason, failure: "refused",
      durationMs: Date.now() - start,
    });
    return { ok: false, failure: "refused", reason };
  }

  // Which Shopify entitlement this specific tool needs. An unmapped Shopify
  // tool yields null, which denies - a new Shopify tool must be classified
  // before it can run, rather than inheriting whatever the merchant happens to
  // have bought.
  const shopifyCapability =
    slug === SHOPIFY_SLUG ? shopifyCapabilityForTool(opts.toolFunctionName) : undefined;
  if (slug === SHOPIFY_SLUG && !shopifyCapability) {
    return { ok: false, failure: "refused", reason: "shopify_tool_not_classified" };
  }
  const conn = await loadConnection({
    tenantId: opts.tenantId,
    slug,
    capability: shopifyCapability ?? undefined,
  });
  if (!conn) {
    const reason = `not_connected:${slug}`;
    await auditAdapterCall({
      tenantId: opts.tenantId, conversationId: opts.conversationId, contactId: opts.contactId,
      actingFor: opts.actingFor,
      toolFunctionName: opts.toolFunctionName, args: opts.args, ok: false, reason, failure: "refused",
      durationMs: Date.now() - start,
    });
    return { ok: false, failure: "refused", reason };
  }

  // Capability gate: a scope the merchant never granted fails identically on
  // every retry - short-circuit locally with NO provider HTTP call and NO
  // audit row (a persisted adapter.err per bot turn was pure noise). The
  // state clears via adapter.validate() (the /test route) or a token refresh
  // whose scope string proves the grant arrived.
  const knownMissing = missingScopesFromConfig(conn.config);
  const blockedScopes = (toolDef.requiredScopes ?? []).filter((s) => knownMissing.includes(s));
  if (blockedScopes.length) {
    return {
      ok: false,
      failure: "refused",
      reason: `missing_scope:${blockedScopes[0]} - ${slug} connection needs re-authorization (merchant approval)`,
    };
  }

  // Proactively refresh on use. Force a refresh when the integration was ERROR
  // so a recoverable (expired-token) integration self-heals on first use.
  let fresh: Record<string, any>;
  try {
    fresh = await ensureFreshToken({
      tenantIntegrationId: conn.tenantIntegrationId,
      credentials: conn.credentials,
      adapter,
      force: conn.status === "ERROR",
      currentStatus: conn.status,
    });
  } catch (err: any) {
    // Refresh itself failed (revoked/invalid refresh token) - unrecoverable.
    const reason = (err?.message || "token_refresh_failed").slice(0, 240);
    await auditAdapterCall({
      tenantId: opts.tenantId, conversationId: opts.conversationId, contactId: opts.contactId,
      actingFor: opts.actingFor,
      toolFunctionName: opts.toolFunctionName, args: opts.args, ok: false, reason, failure: "errored",
      durationMs: Date.now() - start,
    });
    return { ok: false, failure: "errored", reason };
  }

  // A WooCommerce tool that names an order, in a customer conversation: the
  // order is fetched and must belong to the requester BEFORE the tool runs
  // (2026-10-13). For a write, the post-flight check would only see a change
  // that already happened (and a tool can now run without approval); for a
  // read of refunds, notes or tracking, the result carries no owner fields to
  // check. get_order itself is checked on its own result.
  if (slug === "woocommerce" && guardIdentity && opts.conversationId && toolName !== "get_order" && (opts.args as any)?.order_id != null) {
    const guard = await import("./customer-access-guard");
    let ownedOrder = false;
    try {
      const order = await adapter.execute({
        ctx: { tenantId: opts.tenantId, tenantIntegrationId: conn.tenantIntegrationId, conversationId: opts.conversationId, contactId: opts.contactId },
        toolName: "get_order",
        args: { order_id: (opts.args as any).order_id },
        credentials: fresh,
        config: conn.config,
      });
      ownedOrder = guard.wooOrderOwned(guardIdentity, order);
    } catch {
      ownedOrder = false;
    }
    if (!ownedOrder) {
      await guard.recordSecurityDenial({
        tenantId: opts.tenantId,
        conversationId: opts.conversationId,
        channelSenderId: guardIdentity.channelSenderId,
        toolName,
        reason: "write_order_not_owned",
        args: opts.args as Record<string, any>,
        provider: "woocommerce",
      });
      return {
        ok: false,
        failure: "refused",
        reason:
          "access_denied_cross_customer: this order could not be confirmed as the customer's own, so nothing was changed. " +
          "Do NOT reveal anything about it. Offer identity verification or a human agent.",
      };
    }
  }

  const runExecute = (creds: Record<string, any>) =>
    withAdapterTimeout(
      slug,
      toolName,
      adapter.execute({
        ctx: {
          tenantId: opts.tenantId,
          tenantIntegrationId: conn.tenantIntegrationId,
          conversationId: opts.conversationId,
          contactId: opts.contactId,
          // Who reads (2026-12-08): the product copy answers only the model's and the customer's reads; internal ones
          // (cross-sell, cards, cart checks) get the store's whole product.
          accessScope: opts.accessScope ?? null,
          purpose: opts.purpose ?? null,
        },
        toolName,
        args: opts.args,
        credentials: creds,
        config: conn.config,
      }),
    );
  const isAuthError = isAdapterAuthError;

  try {
    let result: unknown;
    try {
      result = cached ? cached.value : await runExecute(fresh);
    } catch (err: any) {
      const message = err?.message || "execution_failed";
      if (!isAuthError(message)) throw err;
      // Auth error on a fresh-looking token → the access token expired between
      // the proactive check and the call. Force one refresh + retry. Only if
      // THIS also fails do we mark the integration ERROR.
      console.warn(`[integration-framework] ${slug} auth error, refreshing + retrying once: ${message.slice(0, 120)}`);
      const refreshed = await ensureFreshToken({
        tenantIntegrationId: conn.tenantIntegrationId,
        credentials: fresh,
        adapter,
        force: true,
        currentStatus: conn.status,
      });
      result = await runExecute(refreshed);
    }
    if (!cached) {
      // A lookup's answer is kept; any write to the store forgets the store's lookups.
      if (lookupKey) rememberLookup(lookupKey, result);
      else if (toolDef.category !== "READ") forgetLookups(opts.tenantId, slug);
    }
    // Success. If the integration was ERROR and we never had to refresh (token
    // was already valid), recover the status now.
    if (conn.status === "ERROR" && !cached) {
      await setConnectionStatus({ tenantIntegrationId: conn.tenantIntegrationId, status: "CONNECTED" });
    }
    // A cached answer made no provider call: no adapter.ok row, which counts provider calls.
    if (!cached) await auditAdapterCall({
      tenantId: opts.tenantId, conversationId: opts.conversationId, contactId: opts.contactId,
      actingFor: opts.actingFor,
      toolFunctionName: opts.toolFunctionName, args: opts.args, ok: true,
      durationMs: Date.now() - start,
    });

    // ── Post-flight owner check (customer channel) ────────────────────────
    // The RESOLVED resource must belong to the requester: an order fetched by
    // number, a customer fetched by id, a list containing other customers.
    // Denied/foreign data never reaches the model; lists are filtered to the
    // requester's own entries.
    if (guardIdentity && opts.conversationId) {
      const guard = await import("./customer-access-guard");
      // Konimbo's order carries its owner's phone and email at the top level: the Woo check reads exactly those.
      const post = guard.checkResultAllowed(guardIdentity, toolName, result, slug === "woocommerce" || slug === "konimbo" ? "woocommerce" : "shopify");
      if (!post.allowed) {
        await guard.recordSecurityDenial({
          tenantId: opts.tenantId,
          conversationId: opts.conversationId,
          channelSenderId: guardIdentity.channelSenderId,
          toolName,
          reason: post.reason,
          args: opts.args as Record<string, any>,
          provider: slug === "woocommerce" ? "woocommerce" : "shopify",
        });
        const ask = await guard.pairAskFor(guardIdentity, opts.tenantId, opts.conversationId);
        if (ask) return { ok: false, failure: "refused", reason: ask };
        return {
          ok: false,
          failure: "refused",
          reason:
            "access_denied_cross_customer: the requested record belongs to a different customer. " +
            "Do NOT reveal any of its details or confirm what exists. Offer identity verification " +
            "to the contact details already stored on that account, or a human agent.",
        };
      }
      // An order opened by its number and the phone or email on it: never its personal details (2026-12-15).
      result = guard.redactPairOrder(guardIdentity, post.result, slug === "woocommerce" || slug === "konimbo" ? "woocommerce" : "shopify");
      // A guest order of theirs may carry another identifier of theirs (the
      // checkout email): link it the way any identifier is linked. Off the
      // reply's path.
      if (slug === "woocommerce") {
        void guard.linkFromWooOrders(opts.tenantId, opts.conversationId, guardIdentity, result);
      }
      // A self-scoped write may have changed the very identifier ownership is
      // compared against. Record the resolved Shopify customer id on the
      // contact so the next turn still recognises them - the controlled
      // reconciliation path, rather than the customer silently locking
      // themselves out of their own orders by correcting their phone number.
      if (
        guard.SELF_SCOPED_SHOPIFY_TOOLS.has(toolName) &&
        result && typeof result === "object" &&
        (result as any).customer_id
      ) {
        await guard.rememberShopifyCustomer(opts.tenantId, opts.conversationId, (result as any).customer_id);
      }
    }
    // Last gate before the result becomes prompt. `projectOrderForAgent`
    // whitelists the fields of an order, which is the right shape of fix and
    // is also a list somebody has to remember to update - every new tool is
    // another chance to forget. This catches whatever slipped: admin URLs,
    // checkout sessions, the `authenticate?key=` bearer link on an order
    // status page, and access tokens by prefix. A model that can see a
    // credential can repeat one.
    if (slug === "shopify") {
      const { redactPrivateShopifyData } = await import("./shopify-safe-output");
      result = redactPrivateShopifyData(result);
    }
    // A WooCommerce order's meta (payment token, card digits, the payment query string with the buyer's name) and its
    // private fields never become prompt; its invoice link is kept as invoice_url (2026-12-02, woo-safe-output.ts).
    if (slug === "woocommerce" && !opts.keepRaw) {
      const { redactPrivateWooData } = await import("./woo-safe-output");
      result = redactPrivateWooData(result);
    }
    // The store answered: a firewall note from an earlier call no longer holds.
    if (slug === "woocommerce") await clearFirewallChallenge(conn.tenantIntegrationId, opts.tenantId);
    // The provider answered: a used-up quota no longer holds.
    await clearQuotaLimit(conn.tenantIntegrationId, opts.tenantId);
    return { ok: true, result };
  } catch (err: any) {
    const message = err?.message || "execution_failed";
    // A merchant-approval / missing-scope provider error proves the scope is
    // not granted - persist it (idempotent merge) so the NEXT call
    // short-circuits locally instead of re-hitting the provider every turn.
    const provedMissing = extractMissingScopes(message, toolDef);
    if (provedMissing.length) {
      await addMissingScopes(conn.tenantIntegrationId, provedMissing).catch((e: any) =>
        console.warn(`[integration-framework] missing-scope persist failed for ${slug}:`, e?.message));
    }
    if (quotaExhausted(message)) {
      pauseForQuota(opts.tenantId, slug);
      await noteQuotaLimit(conn.tenantIntegrationId);
      console.warn(`[integration-framework] ${slug} quota exhausted for tenant ${opts.tenantId}: paused for ${QUOTA_PAUSE_MS / 60000} min`);
    }
    if (message.startsWith("store_firewall_challenge")) {
      await noteFirewallChallenge(conn.tenantIntegrationId, message);
    } else if (isAuthError(message)) {
      await setConnectionStatus({
        tenantIntegrationId: conn.tenantIntegrationId,
        status: "ERROR",
        lastError: message.slice(0, 200),
      });
    }
    // An order number Shopify does not find, on a grant without read_all_orders: it may simply be older than the
    // 60 days that grant can read (2026-12-16, AMITTA). Never "no such order".
    const reason = slug === "shopify" && /^order_not_found/.test(message) && outsideOrderWindow(conn.config)
      ? ORDER_OUTSIDE_WINDOW
      : message.slice(0, 240);
    await auditAdapterCall({
      tenantId: opts.tenantId, conversationId: opts.conversationId, contactId: opts.contactId,
      actingFor: opts.actingFor,
      toolFunctionName: opts.toolFunctionName, args: opts.args, ok: false, reason, failure: "errored",
      durationMs: Date.now() - start,
    });
    return { ok: false, failure: "errored", reason };
  }
  } finally {
    // The shared lookup always settles: a lookup that waited on this one makes its own call when it failed.
    if (inflight) { if (LOOKUPS_INFLIGHT.get(lookupKey!) === inflight.promise) LOOKUPS_INFLIGHT.delete(lookupKey!); inflight.settle(); }
  }
}

// ─── Idempotency key helper ─────────────────────────────────

/**
 * Deterministic idempotency key for a (tenant, conversation, tool, args)
 * tuple. Adapters use this for write tools to prevent double execution.
 */
export function idempotencyKey(opts: {
  tenantId: string;
  conversationId?: string;
  toolName: string;
  args: Record<string, unknown>;
}): string {
  const stable = JSON.stringify(stableSort(opts.args));
  // Cheap hash - good enough for provider idempotency keys.
  let h = 0;
  const input = `${opts.tenantId}:${opts.conversationId ?? "noconv"}:${opts.toolName}:${stable}`;
  for (let i = 0; i < input.length; i++) h = ((h << 5) - h + input.charCodeAt(i)) | 0;
  return `cc_${Math.abs(h).toString(36)}_${(opts.conversationId ?? "x").slice(-6)}`;
}

function stableSort(value: any): any {
  if (Array.isArray(value)) return value.map(stableSort);
  if (value && typeof value === "object") {
    return Object.keys(value)
      .sort()
      .reduce((acc, k) => { (acc as any)[k] = stableSort(value[k]); return acc; }, {} as Record<string, any>);
  }
  return value;
}
