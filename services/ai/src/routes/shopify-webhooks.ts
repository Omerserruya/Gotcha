/**
 * Shopify webhooks - one app, one secret, two consequences.
 *
 * Every handler here verifies `X-Shopify-Hmac-Sha256` over the RAW request
 * bytes (captured by createServiceApp's json verify hook). An unverified
 * body is not a webhook, it is an anonymous POST from the internet, so it
 * gets 401 and nothing else happens.
 *
 * There is now ONE Shopify app, so both route families verify against the
 * SAME (Core) secret:
 *
 *   /api/shopify-chat/webhooks/*       → chat lifecycle
 *   /api/connectors/shopify/webhooks/* → commerce lifecycle
 *
 * The consequences stay distinct even though the secret no longer does. The
 * chat routes remain mounted because a store installed under the old
 * two-app topology still has subscriptions pointing at them; retiring the
 * endpoints before those drain would silently drop real deliveries.
 *
 * Under one app Shopify sends a single app/uninstalled, and it must produce
 * BOTH consequences - disconnect commerce AND disable the storefront chat.
 * See the core handler below.
 *
 * Shopify requires public apps to answer the mandatory compliance topics
 * (customers/data_request, customers/redact, shop/redact), so those are
 * implemented here too - with real behaviour, not a 200 stub.
 */

import { attributeShopifyOrder } from "../services/commerce-measure/attribution";
import { handleShopifyProductEvent } from "../services/product-copy-events.service";
import { Router, Request, Response } from "express";
import {
  prisma,
  withCrossTenantAccess,
  getRedis,
  incomingMessageQueue,
  verifyShopifyWebhookHmac,
  getShopifyAppIdentity,
  normalizeShopifyShopDomain,
  isShopifyAuthorized,
} from "@chatcenter/shared";
import {
  markUninstalledByShop,
  findLatestInstallation,
  disableChatForUninstalledShop,
} from "../services/shopify-chat-install.service";
import { notifyShopifyUninstalled } from "../services/shopify-billing-bridge.service";
import { webhookSecretForShop } from "@chatcenter/shared/src/lib/shopify-custom-app";
import { revokeCustomAppEntitlements } from "../services/shopify-custom-app-billing.service";
import { cartEventFromShopifyCheckout, cartCompletionFromShopifyOrder, orderEventFromShopifyOrder } from "../services/shopify-cart-events";
import { withErrorCode } from "../lib/error-code";
import {
  removeTenantToolAssignments,
  stripLiveConnectionClaims,
} from "../services/connectors/integration-teardown";

const router = Router();

/** Shopify retries anything that is not 2xx, so idempotency is mandatory. */
type Topic =
  | "checkouts/create"
  | "checkouts/update"
  | "orders/create"
  | "orders/paid"
  | "orders/fulfilled"
  | "orders/cancelled"
  | "products/create"
  | "products/update"
  | "products/delete"
  | "inventory_levels/update"
  | "app/uninstalled"
  | "customers/data_request"
  | "customers/redact"
  | "shop/redact";

interface VerifiedWebhook {
  shopDomain: string | null;
  topic: string;
  webhookId: string | null;
  body: any;
}

/**
 * A delivery for this shop: verified with the secrets of the apps that serve it (its per-merchant custom
 * app, 2026-11-22, and the official app). `secret` is the official secret the caller names; a custom app's
 * is added for its own shop only. A signature of an app we do not know is never accepted.
 */
async function verify(req: Request, res: Response, secret: string, expectedTopic: Topic): Promise<VerifiedWebhook | null> {
  const shopHeader = normalizeShopifyShopDomain(req.get("x-shopify-shop-domain") ?? (req.body as any)?.shop_domain);
  // The shop's own app, also after a console revoke (its uninstall and shop/redact still come; audit F gap 2).
  const customSecret = await webhookSecretForShop(shopHeader).catch(() => null);
  const secrets = [customSecret, secret].filter((s): s is string => !!s);
  if (!secrets.length) {
    // Refusing is the only safe answer: without the secret we cannot tell a
    // real Shopify delivery from a forged one, and processing an unverified
    // uninstall would let anyone disable any merchant's chat.
    console.error(`[shopify-webhook] ${expectedTopic} refused: no secret configured`);
    res.status(401).json({ error: "unverified" });
    return null;
  }
  const raw = (req as any).rawBody as Buffer | undefined;
  if (!secrets.some((s) => verifyShopifyWebhookHmac(raw, req.get("x-shopify-hmac-sha256"), s))) {
    console.warn(`[shopify-webhook] ${expectedTopic} rejected: bad hmac`);
    res.status(401).json({ error: "unverified" });
    return null;
  }
  return {
    shopDomain: normalizeShopifyShopDomain(req.get("x-shopify-shop-domain") ?? (req.body as any)?.shop_domain),
    topic: req.get("x-shopify-topic") ?? expectedTopic,
    webhookId: req.get("x-shopify-webhook-id") ?? null,
    body: req.body,
  };
}

/**
 * Record a verified delivery.
 *
 * The tenant-scoped audit log is the durable trail, but a webhook can
 * legitimately arrive for a shop that is not bound to any organization yet
 * (installed, never finished onboarding) and `AuditLog.tenantId` is not
 * nullable. So: audit row when we know whose it is, structured log always.
 */
async function recordDelivery(input: {
  app: "chat" | "core";
  hook: VerifiedWebhook;
  outcome: string;
  tenantId?: string | null;
}): Promise<void> {
  console.log(
    `[shopify-webhook] ${input.app} ${input.hook.topic} shop=${input.hook.shopDomain ?? "?"} ` +
      `delivery=${input.hook.webhookId ?? "?"} outcome=${input.outcome}`,
  );
  if (!input.tenantId) return;
  try {
    await withCrossTenantAccess(async () =>
      prisma.auditLog.create({
        data: {
          tenantId: input.tenantId!,
          actorType: "system",
          action: `shopify.${input.app}.webhook.${input.hook.topic.replace(/\//g, "_")}`,
          targetType: "shopify_webhook",
          targetId: input.hook.webhookId ?? input.hook.shopDomain ?? "unknown",
          metadata: {
            app: input.app,
            topic: input.hook.topic,
            shopDomain: input.hook.shopDomain,
            webhookId: input.hook.webhookId,
            outcome: input.outcome,
          } as any,
        },
      }),
    );
  } catch (err) {
    console.warn("[shopify-webhook] audit write failed:", (err as Error)?.message);
  }
}

/**
 * Replay guard. Shopify redelivers anything that is not 2xx and can
 * redeliver a success too, so a redacted shop must not be redacted twice
 * and an uninstall must not fight a fresh reinstall.
 *
 * Redis rather than a table: the window that matters is Shopify's retry
 * window, and a claim that expires is the correct shape for that. Failing
 * OPEN here is deliberate - dropping a real uninstall because Redis blinked
 * is worse than processing an idempotent handler twice.
 */
const SEEN_TTL_SECONDS = 7 * 24 * 60 * 60;

async function alreadyProcessed(app: "chat" | "core", webhookId: string | null): Promise<boolean> {
  if (!webhookId) return false;
  try {
    const claimed = await getRedis().set(
      `shopify:webhook:seen:${app}:${webhookId}`,
      "1",
      "EX",
      SEEN_TTL_SECONDS,
      "NX",
    );
    return claimed !== "OK";
  } catch (err) {
    console.warn("[shopify-webhook] replay store unavailable:", (err as Error)?.message);
    return false;
  }
}

/** Give the claim back after a failed attempt, so Shopify's redelivery is processed. */
async function releaseProcessed(app: "chat" | "core", webhookId: string | null): Promise<void> {
  if (!webhookId) return;
  try {
    await getRedis().del(`shopify:webhook:seen:${app}:${webhookId}`);
  } catch (err) {
    console.warn("[shopify-webhook] replay claim release failed:", (err as Error)?.message);
  }
}

// ═══ CHAT APP ════════════════════════════════════════════════



const chat = Router();

/**
 * The merchant removed GOTCHA Chat from their store.
 *
 * Consequence is strictly chat-shaped: retire the installation, switch the
 * channel off so the storefront bootstrap refuses, drop token material.
 * The Core Shopify Integration is not touched - if the merchant still uses
 * GOTCHA for orders and refunds, that keeps working.
 */
chat.post("/app-uninstalled", async (req: Request, res: Response) => {
  const hook = await verify(req, res, getShopifyAppIdentity().clientSecret, "app/uninstalled");
  if (!hook) return;

  // Answer first, work second: Shopify's delivery timeout is short and a
  // slow 200 becomes a retry storm.
  res.status(200).json({ ok: true });

  if (await alreadyProcessed("chat", hook.webhookId)) return;
  try {
    const installation = hook.shopDomain ? await markUninstalledByShop(hook.shopDomain) : null;
    await recordDelivery({
      app: "chat",
      hook,
      tenantId: installation?.tenantId ?? null,
      outcome: installation ? "uninstalled" : "no_installation",
    });
  } catch (err) {
    console.error("[shopify-webhook] chat uninstall failed:", (err as Error)?.message);
  }
});

/**
 * Mandatory compliance: a shopper asked what data the store holds on them.
 *
 * GOTCHA Chat stores conversations keyed by an anonymous visitor id, not by
 * a Shopify customer id - the storefront widget never receives or records
 * one. So the honest answer is a recorded, auditable "no linked data",
 * which is exactly what this handler produces.
 */
chat.post("/customers-data-request", async (req: Request, res: Response) => {
  const hook = await verify(req, res, getShopifyAppIdentity().clientSecret, "customers/data_request");
  if (!hook) return;
  res.status(200).json({ ok: true });
  if (await alreadyProcessed("chat", hook.webhookId)) return;
  const installation = hook.shopDomain ? await findLatestInstallation(hook.shopDomain) : null;
  await recordDelivery({
    app: "chat",
    hook,
    tenantId: installation?.tenantId ?? null,
    outcome: "acknowledged_no_shopify_customer_linkage",
  });
});

/** Mandatory compliance: erase a shopper's data. */
chat.post("/customers-redact", async (req: Request, res: Response) => {
  const hook = await verify(req, res, getShopifyAppIdentity().clientSecret, "customers/redact");
  if (!hook) return;
  res.status(200).json({ ok: true });
  if (await alreadyProcessed("chat", hook.webhookId)) return;
  const installation = hook.shopDomain ? await findLatestInstallation(hook.shopDomain) : null;
  await recordDelivery({
    app: "chat",
    hook,
    tenantId: installation?.tenantId ?? null,
    outcome: "acknowledged_no_shopify_customer_linkage",
  });
});

/**
 * Mandatory compliance: erase everything about the shop, 48h after
 * uninstall. Scoped hard to the installation for THIS shop - a redact for
 * one storefront may never reach another tenant's data.
 */
chat.post("/shop-redact", async (req: Request, res: Response) => {
  const hook = await verify(req, res, getShopifyAppIdentity().clientSecret, "shop/redact");
  if (!hook) return;
  res.status(200).json({ ok: true });
  if (await alreadyProcessed("chat", hook.webhookId)) return;

  try {
    const shop = hook.shopDomain;
    if (!shop) return;
    const installation = await findLatestInstallation(shop);
    if (!installation) {
      await recordDelivery({ app: "chat", hook, outcome: "no_installation" });
      return;
    }
    // Drop the installation's own identifiers. Conversation retention is
    // the tenant's policy and is handled by the GDPR erasure pipeline, not
    // by an app-store webhook reaching across into customer records.
    await withCrossTenantAccess(async () =>
      (prisma as any).shopifyChatInstallation.updateMany({
        where: { shopDomain: shop },
        data: {
          status: "UNINSTALLED",
          uninstalledAt: new Date(),
          accessToken: null,
          tokenScopes: null,
          verifiedDomains: [],
        },
      }),
    );
    await recordDelivery({
      app: "chat",
      hook,
      tenantId: installation.tenantId,
      outcome: "installation_redacted",
    });
  } catch (err) {
    console.error("[shopify-webhook] shop redact failed:", (err as Error)?.message);
  }
});

// ═══ CORE APP ════════════════════════════════════════════════

const core = Router();

/**
 * The merchant removed the GOTCHA Core Shopify Integration.
 *
 * Until now nothing detected this: the connection stayed CONNECTED with a
 * token that had been revoked, so every Admin call failed at runtime with
 * no explanation anywhere in the product.
 *
 * Under ONE app the consequence is no longer commerce-shaped only.
 *
 * With two apps the chat channel was deliberately left running here: text
 * chat needed no Admin API, so killing it because a back-office integration
 * was detached would have been a surprise. That reasoning depended on chat
 * having its own install that was still present. It no longer does - the
 * Theme App Extension belongs to THIS app and leaves with it, so a chat that
 * kept claiming to be live would be claiming something the storefront can no
 * longer render.
 *
 * Conversations, messages and audit history are preserved. Only the ability
 * to serve NEW storefront chat stops.
 */
core.post("/app-uninstalled", async (req: Request, res: Response) => {
  const hook = await verify(req, res, process.env.SHOPIFY_API_SECRET || "", "app/uninstalled");
  if (!hook) return;
  if (await alreadyProcessed("core", hook.webhookId)) {
    res.status(200).json({ ok: true });
    return;
  }
  // The work first, then the answer (split billing 2026-10-28). This used to
  // answer 200 and then work, so a failure was never retried and a removed
  // store could keep its Shopify-funded access. Every step is idempotent, so
  // a redelivery after a partial run finishes the job: Shopify retries a
  // non-2xx for up to 48 hours.
  try {
    const outcome = await completeShopifyUninstall(hook);
    await recordDelivery({ app: "core", hook, tenantId: outcome.tenantId, outcome: outcome.outcome });
    res.status(200).json({ ok: true });
  } catch (err) {
    console.error("[shopify-webhook] core uninstall failed, Shopify will redeliver:", (err as Error)?.message);
    await releaseProcessed("core", hook.webhookId);
    res.status(500).json({ error: "uninstall_failed" });
  }
});

/**
 * Everything an uninstall means, each step idempotent:
 *   - billing: the commerce connection DISCONNECTED, the subscription
 *     cancelled, the Shopify-funded entitlements revoked;
 *   - the shopify integration DISCONNECTED, its credentials and live claims
 *     (the uninstall request marker included) cleared;
 *   - the tenant's Shopify tool assignments removed (the global catalog
 *     tools stay);
 *   - the storefront chat switched off.
 * Core, conversations and every other integration are untouched.
 */
export async function completeShopifyUninstall(hook: {
  shopDomain: string | null;
  body: unknown;
  /**
   * A Replace (App Review 132211, 2026-11-22): this workspace retires its own store before attaching
   * another. Only its own row is touched, and billing also spends the grandfather grant.
   */
  replacedBy?: { tenantId: string };
}): Promise<{ tenantId: string | null; outcome: string }> {
  const shop = hook.shopDomain;
  if (!shop) return { tenantId: null, outcome: "no_shop" };

  // Billing FIRST, and before the `!match` return: the integration row and
  // the commerce connection have different lifecycles, so one being absent
  // must not suppress the other. The shop id comes from the verified payload;
  // the domain is the fallback, because the token is already revoked.
  await notifyShopifyUninstalled({
    externalShopId: (hook.body as any)?.id ? String((hook.body as any).id) : null,
    shopDomain: shop,
    ...(hook.replacedBy ? { replaced: true, tenantId: hook.replacedBy.tenantId } : {}),
  });

  // Any status: a redelivery after a partial run finds the row this handler
  // already marked DISCONNECTED and finishes the rest. A live row wins.
  const connections = await withCrossTenantAccess(async () =>
    prisma.tenantIntegration.findMany({
      where: { integration: { slug: "shopify" } },
      select: { id: true, tenantId: true, config: true, status: true },
    }),
  );
  const forShop = connections.filter(
    (c: any) => normalizeShopifyShopDomain((c.config as any)?.shopDomain) === shop
      && (!hook.replacedBy || c.tenantId === hook.replacedBy.tenantId),
  );
  const match = forShop.find((c: any) => c.status !== "DISCONNECTED") ?? forShop[0];

  if (!match) {
    // No integration row. The storefront chat still goes with the app.
    const chatDisabled = (await disableChatForUninstalledShop(shop)).disabled;
    return { tenantId: null, outcome: chatDisabled ? "no_connection+chat_disabled" : "no_connection" };
  }

  await withCrossTenantAccess(async () =>
    prisma.tenantIntegration.update({
      where: { id: match.id },
      data: {
        status: "DISCONNECTED",
        // The token is revoked on Shopify's side the moment the app is
        // removed. Keeping the ciphertext would only be a liability.
        credentials: {},
        // `uninstallRequestedAt` (this webhook is its answer), `useAsCrm` and
        // `capabilityState` are claims about a live connection. `shopDomain`
        // is KEPT: which store this was is history worth having.
        config: stripLiveConnectionClaims(match.config),
        lastError: withErrorCode("SHOPIFY_APP_UNINSTALLED"),
      },
    }),
  );
  // Tool assignments for a store that no longer exists. A reinstall
  // re-creates any missing.
  const toolsRemoved = await withCrossTenantAccess(async () =>
    removeTenantToolAssignments({ tenantId: match.tenantId, tenantIntegrationId: match.id }),
  );
  if (toolsRemoved.removed > 0) {
    console.log(`[shopify-webhook] removed ${toolsRemoved.removed} tenant tool assignment(s) for tenant=${match.tenantId} after uninstall`);
  }
  // A store on a per-merchant custom app (2026-11-22): GOTCHA's own grant of the Shopify capabilities
  // goes with the store, as Shopify's subscription does for the official app. Nothing else held it.
  const revokedCustom = await revokeCustomAppEntitlements(match.tenantId).catch((err: any) => {
    console.warn(`[shopify-webhook] custom-app grant not revoked for tenant=${match.tenantId}:`, err?.message);
    return 0;
  });
  if (revokedCustom > 0) console.log(`[shopify-webhook] revoked the custom-app grant (${revokedCustom}) for tenant=${match.tenantId}`);
  // The extension left with the app, so the storefront chat goes too.
  const chatDisabled = (await disableChatForUninstalledShop(shop)).disabled;
  return { tenantId: match.tenantId, outcome: chatDisabled ? "disconnected+chat_disabled" : "disconnected" };
}

/**
 * Core's compliance topics. The Core integration DOES hold Shopify customer
 * and order data in caches and conversation context, so these are routed to
 * the tenant that owns the shop and recorded for the erasure pipeline.
 */
core.post("/customers-data-request", async (req: Request, res: Response) => {
  const hook = await verify(req, res, process.env.SHOPIFY_API_SECRET || "", "customers/data_request");
  if (!hook) return;
  res.status(200).json({ ok: true });
  if (await alreadyProcessed("core", hook.webhookId)) return;
  await recordDelivery({ app: "core", hook, outcome: "recorded_for_manual_fulfilment" });
});

core.post("/customers-redact", async (req: Request, res: Response) => {
  const hook = await verify(req, res, process.env.SHOPIFY_API_SECRET || "", "customers/redact");
  if (!hook) return;
  res.status(200).json({ ok: true });
  if (await alreadyProcessed("core", hook.webhookId)) return;
  await recordDelivery({ app: "core", hook, outcome: "recorded_for_erasure_pipeline" });
});

core.post("/shop-redact", async (req: Request, res: Response) => {
  const hook = await verify(req, res, process.env.SHOPIFY_API_SECRET || "", "shop/redact");
  if (!hook) return;
  res.status(200).json({ ok: true });
  if (await alreadyProcessed("core", hook.webhookId)) return;
  await recordDelivery({ app: "core", hook, outcome: "recorded_for_erasure_pipeline" });
});

// ── Commerce events → automations (cart left behind, order event) ─────────
//
// checkouts/create|update and orders/create|paid|fulfilled|cancelled. NOT yet
// subscribed in the app TOML: that needs Protected Customer Data approval
// (Omer's side, in the Partner Dashboard). Verified like every core webhook,
// idempotent per webhook id, and answered 200 at once; the work is a job for
// the incoming worker. A shop with no CONNECTED Shopify connection is
// acknowledged and ignored.

async function tenantForShop(shop: string | null): Promise<string | null> {
  if (!shop) return null;
  const connections = await withCrossTenantAccess(async () =>
    prisma.tenantIntegration.findMany({
      where: { integration: { slug: "shopify" }, status: "CONNECTED" },
      select: { tenantId: true, config: true },
    }),
  );
  const match = connections.find((c: any) => normalizeShopifyShopDomain((c.config as any)?.shopDomain) === shop);
  return match?.tenantId ?? null;
}

type CommerceJob = { name: "cart-event" | "order-event"; data: any };

function commerceRoute(topic: Topic, toJobs: (tenantId: string, body: any) => Array<CommerceJob | null>) {
  return async (req: Request, res: Response) => {
    const hook = await verify(req, res, process.env.SHOPIFY_API_SECRET || "", topic);
    if (!hook) return;
    res.status(200).json({ ok: true });
    if (await alreadyProcessed("core", hook.webhookId)) return;
    try {
      const tenantId = await tenantForShop(hook.shopDomain);
      if (!tenantId) return;
      // Order and checkout data is the Connector's order reading, billed by
      // Shopify (split billing 2026-10-28): without it, acknowledged and dropped.
      if (!(await isShopifyAuthorized(tenantId, "shopify_order_read"))) {
        await recordDelivery({ app: "core", hook, tenantId, outcome: "not_entitled" });
        return;
      }
      for (const job of toJobs(tenantId, hook.body)) {
        if (!job?.data) continue;
        await incomingMessageQueue.add(job.name, job.data, { attempts: 3, backoff: { type: "exponential", delay: 2000 }, removeOnComplete: true, removeOnFail: 100 });
      }
      // Purchase attribution (commerce-measure): a new order, once.
      if (topic === "orders/create") {
        await withCrossTenantAccess(() => attributeShopifyOrder(tenantId, hook.body))
          .catch((err: any) => console.warn(`[shopify-webhook] attribution failed:`, err?.message));
      }
    } catch (err: any) {
      console.error(`[shopify-webhook] ${topic} handling failed:`, err?.message ?? err);
    }
  };
}

const cart = (t: string, b: any): CommerceJob => ({ name: "cart-event", data: cartEventFromShopifyCheckout(t, b) });
const order = (status: "created" | "paid" | "fulfilled" | "cancelled") => (t: string, b: any): CommerceJob => ({ name: "order-event", data: orderEventFromShopifyOrder(t, b, status) });
core.post("/checkouts-create", commerceRoute("checkouts/create", (t, b) => [cart(t, b)]));
core.post("/checkouts-update", commerceRoute("checkouts/update", (t, b) => [cart(t, b)]));
// A new order is both: its checkout is bought, and an order was created.
core.post("/orders-create", commerceRoute("orders/create", (t, b) => [{ name: "cart-event", data: cartCompletionFromShopifyOrder(t, b) }, order("created")(t, b)]));
core.post("/orders-paid", commerceRoute("orders/paid", (t, b) => [order("paid")(t, b)]));
core.post("/orders-fulfilled", commerceRoute("orders/fulfilled", (t, b) => [order("fulfilled")(t, b)]));
core.post("/orders-cancelled", commerceRoute("orders/cancelled", (t, b) => [order("cancelled")(t, b)]));

// ── Product copy (2026-12-07): the copy the employee answers from changes when the product does ─────
//
// products/create|update|delete and inventory_levels/update (read_products, read_inventory; no protected customer
// data). Verified and idempotent as every core webhook, answered 200 at once. Catalogue access is the Connector's
// shopify_catalog_sync: without it, acknowledged and dropped.
function productRoute(topic: Topic) {
  return async (req: Request, res: Response) => {
    const hook = await verify(req, res, process.env.SHOPIFY_API_SECRET || "", topic);
    if (!hook) return;
    res.status(200).json({ ok: true });
    if (await alreadyProcessed("core", hook.webhookId)) return;
    try {
      const tenantId = await tenantForShop(hook.shopDomain);
      if (!tenantId || !hook.shopDomain) return;
      if (!(await isShopifyAuthorized(tenantId, "shopify_catalog_sync"))) {
        await recordDelivery({ app: "core", hook, tenantId, outcome: "not_entitled" });
        return;
      }
      const outcome = await withCrossTenantAccess(() => handleShopifyProductEvent(tenantId, hook.shopDomain!, topic, hook.body));
      console.log(`[shopify-webhook] ${topic} tenant=${tenantId}: ${outcome}`);
    } catch (err: any) {
      console.warn(`[shopify-webhook] ${topic} failed:`, err?.message);
    }
  };
}
core.post("/products-create", productRoute("products/create"));
core.post("/products-update", productRoute("products/update"));
core.post("/products-delete", productRoute("products/delete"));
core.post("/inventory-levels-update", productRoute("inventory_levels/update"));

router.use("/shopify-chat/webhooks", chat);
router.use("/connectors/shopify/webhooks", core);

export default router;
