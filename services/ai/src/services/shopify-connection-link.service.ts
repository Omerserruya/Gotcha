/**
 * Binding a VERIFIED Shopify store to a GOTCHA workspace.
 *
 * Every path that finishes a Shopify install ends here, and this is the only
 * module that writes the connection. There are three such paths and they
 * differ only in HOW the workspace was established:
 *
 *   1. callback with an intent  - the merchant was signed in when they
 *                                 clicked Connect; the workspace came from
 *                                 their validated session before Shopify was
 *                                 ever involved.
 *   2. deferred claim           - the install began on Shopify; the merchant
 *                                 signed in afterwards and the workspace came
 *                                 from THAT validated session.
 *   3. reauthorization          - the workspace already owns this shop and is
 *                                 re-granting scopes.
 *
 * What is identical across all three, and is enforced here rather than at
 * each call site:
 *
 *   • the shop is already verified (Shopify signed it) - this module does not
 *     re-derive trust, it refuses to run without it;
 *   • a shop connected to ANOTHER workspace is never silently moved;
 *   • reconnecting the same shop to the same workspace updates one row and
 *     creates no second one.
 */

import {
  prisma,
  withCrossTenantAccess,
  normalizeShopifyShopDomain,
  encryptCredentials,
} from "@chatcenter/shared";
import { findCatalog, upsertConnection } from "./connector-connection.service";
import { refreshCapabilityState } from "./connectors/integration-framework";
import { reconcileAgentToolPermissions } from "./tool-permission-reconcile.service";
import { provisionStoreChat, releaseReplacedStoreChat } from "./shopify-chat-install.service";

/**
 * The scopes GOTCHA requests, in the ONE place that decides them.
 *
 * Moved out of the OAuth init route because two entry points now build an
 * authorize URL, and a scope list that lives at one of them is a list the
 * other silently disagrees with. The commentary below is the history of what
 * happens when this set is wrong - each entry was added after a live failure.
 *
 * Discount tools are on the GraphQL Discounts API, gated on read_discounts /
 * write_discounts. The price-rule scopes are kept for connections granted
 * before the REST->GraphQL migration: dropping a scope from the request does
 * not remove it from an existing grant, and keeping them costs nothing while
 * every store re-consents at its own pace.
 *
 * FULFILLMENT ORDERS, INVENTORY and CUSTOMER WRITES were once missing here.
 * A store connected through this flow read every order as unfulfilled,
 * answered "nothing has shipped" for orders in fulfillment, and offered to
 * cancel orders Shopify would refuse.
 *
 * `write_returns` and `write_order_edits` were on the not-requested list with
 * the note "no tool creates an RMA / edits an order". Both tools now exist,
 * and the note outliving the fact is how an exchange reached a live store and
 * failed at orderEditBegin with "Requires `write_order_edits` access scope" -
 * after eligibility passed, after the price was quoted, after a human
 * approved it. A scope list that is a comment about the past rather than a
 * statement about the tool surface fails exactly this way: silently, and only
 * at the last step.
 *
 * Deliberately NOT requested: write_fulfillments (no tool creates a
 * fulfillment), write_draft_orders and read_draft_orders (no draft-order tool
 * exists), and the third-party fulfillment-order scopes (only meaningful for
 * merchants using a 3PL - read_assigned_fulfillment_orders is requested for
 * that case, and a merchant without one loses nothing by granting it).
 */
export const SHOPIFY_OAUTH_SCOPES = [
  "read_orders", "write_orders",
  // Orders older than 60 days are invisible to read_orders alone, and a
  // customer asking about last season's order is an ordinary request.
  "read_all_orders",
  "read_customers", "write_customers",
  "read_merchant_managed_fulfillment_orders",
  "read_assigned_fulfillment_orders",
  "read_inventory",
  "read_price_rules", "write_price_rules",
  "write_discounts",
  "read_products",
  "read_returns", "write_returns",
  "write_order_edits",
  // The storefront chat's app proxy (/apps/gotcha-chat): an app version with [app_proxy] must declare it (2026-12-06).
  // Nothing compares a grant with this list (the connection test checks REQUIRED_SCOPES, tools their own scopes), so
  // a store that has not approved it yet shows no missing scope.
  "write_app_proxy",
].join(",");

/**
 * The scopes the authorize URL asks for through one app (2026-12-06). The official app: SHOPIFY_OAUTH_SCOPES. A
 * per-merchant custom app: the same, less SHOPIFY_CUSTOM_APP_SCOPE_EXCLUDE (comma separated; empty by default), for a
 * protected scope a new custom app has no approval for yet (read_all_orders), which its deployed version leaves out.
 */
export function shopifyOAuthScopesFor(kind: "official" | "custom" | string, env: NodeJS.ProcessEnv = process.env): string {
  if (kind !== "custom") return SHOPIFY_OAUTH_SCOPES;
  const drop = new Set(String(env.SHOPIFY_CUSTOM_APP_SCOPE_EXCLUDE ?? "").split(",").map((x) => x.trim()).filter(Boolean));
  if (!drop.size) return SHOPIFY_OAUTH_SCOPES;
  return SHOPIFY_OAUTH_SCOPES.split(",").filter((x) => !drop.has(x)).join(",");
}

export type LinkRefusal =
  | "catalog_missing"
  | "shop_taken"
  | "another_store_connected"
  | "shop_invalid";

export type LinkResult =
  | { ok: true; connectionId: string; reconnected: boolean; replacedShopDomain?: string }
  | {
      ok: false;
      reason: LinkRefusal;
      conflictingTenantId?: string;
      /** For `another_store_connected`: the store this workspace holds today. */
      currentShopDomain?: string;
    };

/**
 * The Shopify store this workspace already holds, if any.
 *
 * Scoped to ONE tenant - unlike `findShopOwner`, which asks the cross-tenant
 * ownership question. Returns the row even when DISCONNECTED, for the same
 * reason `findShopOwner` does: an uninstalled store keeps its ownership so a
 * reinstall lands back where it belongs.
 */
async function currentShopForTenant(
  tenantId: string,
  catalogId: string,
): Promise<{ connectionId: string; shopDomain: string | null } | null> {
  const row = await (prisma as any).tenantIntegration.findUnique({
    where: { tenantId_integrationId: { tenantId, integrationId: catalogId } },
    select: { id: true, status: true, config: true },
  });
  if (!row) return null;

  // A DISCONNECTED row does NOT count as holding a store.
  //
  // The row survives an uninstall on purpose - it keeps tenant ownership so a
  // reinstall lands back in the same workspace, which is what `findShopOwner`
  // relies on. But "does this workspace already have a store?" is a different
  // question from "who owns this shop", and answering the first one with a
  // dead row is wrong twice over:
  //
  //   • a workspace that uninstalled its store does not have one, and being
  //     told it must disconnect something it already disconnected is nonsense;
  //   • production has exactly this shape. The demo workspace carries a
  //     DISCONNECTED Shopify row, so anyone connecting a store there would
  //     have been asked to replace a store that is not connected - named out
  //     loud, on the screen an App Store reviewer would be looking at.
  //
  // Cross-tenant ownership is unaffected: `findShopOwner` still counts
  // DISCONNECTED rows, so a store cannot be taken by another workspace just
  // because it was uninstalled.
  if (String(row.status) === "DISCONNECTED") return null;

  return {
    connectionId: row.id,
    shopDomain: normalizeShopifyShopDomain((row.config as any)?.shopDomain) || null,
  };
}

/**
 * Which tenant, if any, already holds this shop.
 *
 * Reads across tenants deliberately and returns only ids - this is an
 * ownership question, not a data read, and the answer must never widen into
 * "here is the other workspace's connection".
 *
 * DISCONNECTED rows are still returned (a reinstall lands back in the same
 * workspace, and the billing-return page needs the owner), but a live row
 * wins when both exist. Whether a DISCONNECTED row BLOCKS another workspace
 * is `shopHeldElsewhere`'s question, and since 2026-10-29 it does not: a
 * store left behind could otherwise never be connected anywhere again (the
 * Shopify review store included). What claims it is a fresh Shopify install
 * the store's owner just authorized, never something a user typed.
 */
export async function findShopOwner(shopDomain: string): Promise<{
  tenantId: string;
  connectionId: string;
  status: string;
} | null> {
  const shop = normalizeShopifyShopDomain(shopDomain);
  if (!shop) return null;
  // Cross-tenant by necessity: "does any workspace already hold this shop?"
  // cannot be answered inside one tenant's scope. Same escape hatch the
  // app/uninstalled webhook uses to find the shop's owner.
  const rows = await withCrossTenantAccess(async () =>
    (prisma as any).tenantIntegration.findMany({
      where: { integration: { slug: "shopify" } },
      select: { id: true, tenantId: true, status: true, config: true },
    }),
  );
  // A store left DISCONNECTED in one workspace and connected in another has
  // two rows; the live one is the owner (2026-10-29).
  const matches = rows.filter(
    (r: any) => normalizeShopifyShopDomain((r.config as any)?.shopDomain) === shop,
  );
  const match = matches.find((r: any) => r.status !== "DISCONNECTED") ?? matches[0];
  if (!match) return null;
  return { tenantId: match.tenantId, connectionId: match.id, status: match.status };
}

/**
 * Another workspace still holds this store. A row it left DISCONNECTED does
 * not count: billing moves such a store to the workspace that claims it, and
 * the two must agree on what "taken" means (2026-10-29).
 */
export function shopHeldElsewhere(
  owner: { tenantId: string; status: string } | null,
  tenantId: string,
): boolean {
  return !!owner && owner.tenantId !== tenantId && owner.status !== "DISCONNECTED";
}

/**
 * Would connecting `shopDomain` here replace a different store? If so, which?
 *
 * Exists so a caller can ask BEFORE it spends something it cannot get back -
 * the deferred-claim route holds a single-use handle, and consuming it only to
 * discover the merchant must answer a yes/no question would force a reinstall
 * from Shopify to answer it.
 *
 * Returns null when there is nothing to replace: no connection yet, or the same
 * store reconnecting. `linkShopifyShopToTenant` repeats the check rather than
 * trusting this one - this is a question, not a permission.
 */
export async function pendingStoreReplacement(
  tenantId: string,
  shopDomain: string,
): Promise<string | null> {
  const shop = normalizeShopifyShopDomain(shopDomain);
  if (!shop) return null;
  const cat = await findCatalog("shopify");
  if (!cat) return null;
  const current = await currentShopForTenant(tenantId, cat.id);
  if (!current?.shopDomain || current.shopDomain === shop) return null;
  return current.shopDomain;
}

/**
 * The workspace's Shopify store as the claim prompt describes it (App Review 132211, 2026-11-22):
 * its domain and whether it is still connected (DISCONNECTED: uninstalled, attaching replaces nothing
 * live). Null when the workspace never had one. One tenant's own row.
 */
export async function currentStoreOf(tenantId: string): Promise<{ shopDomain: string; status: "CONNECTED" | "DISCONNECTED" } | null> {
  const cat = await findCatalog("shopify");
  if (!cat) return null;
  const row = await (prisma as any).tenantIntegration.findUnique({
    where: { tenantId_integrationId: { tenantId, integrationId: cat.id } },
    select: { status: true, config: true },
  });
  const shopDomain = normalizeShopifyShopDomain((row?.config as any)?.shopDomain);
  if (!row || !shopDomain) return null;
  return { shopDomain, status: String(row.status) === "DISCONNECTED" ? "DISCONNECTED" : "CONNECTED" };
}

/**
 * Write the verified installation into a workspace.
 *
 * `tenantId` must come from a validated session or a server-side intent.
 * There is no code path in which it is read from a query string, a body, or
 * the Shopify request - the shop identifies the STORE, never the workspace.
 */
export async function linkShopifyShopToTenant(input: {
  tenantId: string;
  shopDomain: string;
  credentials: {
    accessToken: string;
    refreshToken?: string;
    expiresAt?: string;
    scope?: string;
  };
  connectedBy?: string;
  /**
   * Permission to REPLACE a different store this workspace already holds.
   *
   * Defaults to false, and the default is the point. A workspace holds at most
   * one Shopify store - `tenantIntegration` is unique on
   * (tenantId, integrationId) - so connecting a second one necessarily
   * overwrites the first. That used to happen silently: the row's shopDomain
   * and token were replaced, the old store kept the app installed on Shopify's
   * side, and every AI answer quietly started reading a different catalogue.
   * The merchant was told "Connected" either way.
   *
   * So replacement is now a decision the merchant makes, not a side effect. The
   * caller re-submits with `allowReplace` after showing them which store they
   * are about to disconnect.
   */
  allowReplace?: boolean;
}): Promise<LinkResult> {
  const shop = normalizeShopifyShopDomain(input.shopDomain);
  if (!shop) return { ok: false, reason: "shop_invalid" };

  const cat = await findCatalog("shopify");
  if (!cat) return { ok: false, reason: "catalog_missing" };

  // Ownership check BEFORE the write. A store that belongs to another
  // workspace is not moved and not merged: the two workspaces may be two
  // different companies, and silently re-pointing a storefront's assistant is
  // not a decision this code gets to make. The merchant disconnects from the
  // owning workspace, or an operator resolves it explicitly.
  const owner = await findShopOwner(shop);
  if (shopHeldElsewhere(owner, input.tenantId)) {
    return { ok: false, reason: "shop_taken", conflictingTenantId: owner!.tenantId };
  }

  // The other direction: this workspace already holds a DIFFERENT store.
  // Reconnecting the SAME store is untouched by this and stays a plain update,
  // which is what makes reinstall and reauthorization work.
  const current = await currentShopForTenant(input.tenantId, cat.id);
  const replacing = current?.shopDomain && current.shopDomain !== shop ? current.shopDomain : null;
  if (replacing && !input.allowReplace) {
    return { ok: false, reason: "another_store_connected", currentShopDomain: replacing };
  }

  const row = await upsertConnection({
    tenantId: input.tenantId,
    catalogId: cat.id,
    status: "CONNECTED",
    credentialsBlob: encryptCredentials({
      accessToken: input.credentials.accessToken,
      refreshToken: input.credentials.refreshToken,
      expiresAt: input.credentials.expiresAt,
      scope: input.credentials.scope,
      shopDomain: shop,
      // A per-merchant custom app's connection (2026-11-22): its token refreshes with that app's credentials.
      ...((input.credentials as any).appClientId ? { appClientId: (input.credentials as any).appClientId } : {}),
    }),
    config: { shopDomain: shop },
    connectedBy: input.connectedBy,
  });

  // Proactive capability discovery: enumerate granted scopes NOW, so a store
  // connected with missing merchant approvals never exposes an unusable write
  // tool for even one turn before the first failure. Fire-and-forget - the
  // redirect must not wait on a Shopify roundtrip.
  void refreshCapabilityState({ tenantId: input.tenantId, slug: "shopify" })
    .then((r) => {
      if (r.missingScopes.length) {
        console.warn(`[shopify install] connected with missing scopes: ${r.missingScopes.join(",")}`);
      }
    })
    .catch((e: any) => console.warn("[shopify install] capability probe failed:", e?.message));

  // Reconcile existing AI employees' desired tool permissions: employees hired
  // BEFORE Shopify was connected were frozen with a partial tool set and never
  // re-granted this integration's tools. Additive/idempotent. Fire-and-forget.
  void reconcileAgentToolPermissions({ tenantId: input.tenantId, integrationSlug: "shopify" })
    .then((r) => {
      if (r.added.length) {
        console.log(`[shopify install] reconciled ${r.added.length} agent tool grant(s)`);
      }
    })
    .catch((e: any) => console.warn("[shopify install] tool-permission reconcile failed:", e?.message));

  // The storefront chat comes with the store (2026-10-30). Awaited so the
  // screen the merchant lands on already shows it, and never allowed to fail
  // the connect: a refusal is logged and kept for the status route.
  if (replacing) {
    await releaseReplacedStoreChat({ tenantId: input.tenantId, shopDomain: replacing })
      .catch((e: any) => console.warn("[shopify install] releasing the replaced store's chat failed:", e?.message));
  }
  await provisionStoreChat({ tenantId: input.tenantId, shopDomain: shop, userId: input.connectedBy })
    .catch((e: any) => console.warn("[shopify install] store chat provisioning failed:", e?.message));

  if (replacing) {
    // Worth a line in the log on its own: from here on, every Shopify answer
    // this workspace gives comes from a different catalogue, and "why did the
    // assistant start quoting the wrong products" is a question somebody will
    // eventually ask. The shop domain is a business identifier, not a secret -
    // no token, scope or handle is logged.
    console.log(
      `[shopify install] tenant=${input.tenantId} replaced store ${replacing} with ${shop}`,
    );
  }

  return {
    ok: true,
    connectionId: row.id,
    reconnected: Boolean(owner && owner.tenantId === input.tenantId),
    ...(replacing ? { replacedShopDomain: replacing } : {}),
  };
}

/**
 * Exchange an authorization code for an access token.
 *
 * `expiring: "1"` requests Shopify's expiring offline token (access token +
 * refresh token). Non-expiring tokens are rejected by the Admin API now; the
 * adapter's refreshTokens() keeps the pair rotated.
 *
 * The response is returned, never logged: an access token in a log line is a
 * token in every downstream log sink.
 */
export async function exchangeShopifyCode(input: {
  shop: string;
  code: string;
  clientId: string;
  clientSecret: string;
}): Promise<{
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  scope?: string;
} | null> {
  const res = await fetch(`https://${input.shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: input.clientId,
      client_secret: input.clientSecret,
      code: input.code,
      expiring: "1",
    }),
  });
  if (!res.ok) return null;
  const j: any = await res.json().catch(() => null);
  if (!j?.access_token) return null;
  return {
    accessToken: j.access_token,
    refreshToken: j.refresh_token,
    expiresAt: j.expires_in
      ? new Date(Date.now() + Number(j.expires_in) * 1000).toISOString()
      : undefined,
    scope: j.scope,
  };
}
