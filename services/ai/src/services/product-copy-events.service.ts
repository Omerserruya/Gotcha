/**
 * The product copy kept current between syncs (2026-12-07, Omer: the employee answers price, stock and promotions
 * from the copy, on condition that it changes when the product does).
 *
 *   Shopify: products/create|update|delete and inventory_levels/update reach routes/shopify-webhooks.ts (verified
 *   there), then handleShopifyProductEvent: the product is read once by id (so the row has exactly the sync's shape)
 *   and upserted; a product no longer active, or deleted, is removed. An inventory event names only an inventory
 *   item: the product holding it is found in the copy's variants and read again.
 *
 *   WooCommerce: ensureWooProductWebhooks registers product.created|updated|deleted|restored on the store (REST,
 *   needs a read_write key) to this store's own callback in the webhook service, which verifies Woo's signature and
 *   forwards here: handleWooProductEvent. A read-only key is recorded as no_permission and retried after a day; the
 *   4-hour sync stays the safety net either way.
 *
 * World state only: never the model, never a message. Never throws.
 */
import crypto from "crypto";
import { prisma, encryptCredentials, SHOPIFY_OPERATION } from "@chatcenter/shared";
import { loadConnection, withFreshCredentials } from "./connectors/integration-framework";
import { upsertIndexedProduct, removeIndexedProduct, productIdsByInventoryItem, copyColumnsReady } from "./product-index.service";

export const WOO_PRODUCT_TOPICS = ["product.created", "product.updated", "product.deleted", "product.restored"] as const;
export const wooWebhookKeyHash = (key: string) => crypto.createHash("sha256").update(`woo-products:${key}`).digest("hex");
const RETRY_NO_PERMISSION_MS = 24 * 60 * 60_000;
const RECHECK_ACTIVE_MS = 24 * 60 * 60_000;

/** Off unless WOO_PRODUCT_WEBHOOKS is on: registering writes to the merchant's store, so it has its own switch (the release turns it on). */
export function wooProductWebhooksOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(on|true|1|yes)$/i.test(String(env.WOO_PRODUCT_WEBHOOKS ?? "").trim());
}

/** The public base the store calls back (as Konimbo's): APP_PUBLIC_URL, else WEBHOOK_PUBLIC_URL, else FRONTEND_URL. */
export function publicWebhookBase(env: Record<string, string | undefined> = process.env): string {
  const v = env.APP_PUBLIC_URL || env.WEBHOOK_PUBLIC_URL || env.FRONTEND_URL || "";
  return /^https?:\/\//i.test(v) ? v.replace(/\/+$/, "") : "";
}

type WooRequest = (auth: string, method: string, url: string, body?: unknown) => Promise<unknown>;

interface WooStore { tenantIntegrationId: string; credentials: Record<string, any>; config: Record<string, any>; storeUrl: string; base: string; auth: string; lang: string | null }

async function wooStore(tenantId: string, load: typeof loadConnection): Promise<WooStore | null> {
  const conn: any = await load({ tenantId, slug: "woocommerce" }).catch(() => null);
  if (!conn) return null;
  const creds = conn.credentials ?? {};
  const config = conn.config ?? {};
  const consumerKey = creds.consumerKey || creds.consumer_key;
  const consumerSecret = creds.consumerSecret || creds.consumer_secret;
  const storeUrl = String(config.storeUrl || creds.storeUrl || creds.store_url || "").replace(/\/$/, "");
  if (!consumerKey || !consumerSecret || !storeUrl) return null;
  const { productLanguage } = await import("./connectors/woocommerce.adapter");
  return {
    tenantIntegrationId: conn.tenantIntegrationId, credentials: creds, config, storeUrl,
    base: `${storeUrl}/wp-json/wc/v3`, auth: `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64")}`,
    lang: productLanguage({}, config),
  };
}

export interface WooHooksDeps { load?: typeof loadConnection; request?: WooRequest; db?: any; now?: number; base?: string; random?: () => string }

/**
 * Make sure this store's product webhooks exist and are active. Registers them when missing, when Woo disabled them
 * (it does after repeated failed deliveries), or a day after a refusal. Returns what it found or did.
 */
export async function ensureWooProductWebhooks(tenantId: string, deps: WooHooksDeps = {}): Promise<"off" | "no_store" | "no_base" | "active" | "registered" | "no_permission" | "failed"> {
  try {
    if (!wooProductWebhooksOn() || !(await copyColumnsReady())) return "off";
    const store = await wooStore(tenantId, deps.load ?? loadConnection);
    if (!store) return "no_store";
    const base = deps.base ?? publicWebhookBase();
    if (!base) return "no_base";
    const request: WooRequest = deps.request ?? (await import("./connectors/woocommerce.adapter")).wooStoreRequest;
    const now = deps.now ?? Date.now();
    const state = store.config.productWebhooks ?? {};
    const at = Date.parse(String(state.at ?? "")) || 0;
    if (state.state === "no_permission" && now - at < RETRY_NO_PERMISSION_MS) return "no_permission";
    if (state.state === "active" && Array.isArray(state.hookIds) && state.hookIds.length && store.credentials.productWebhookSecret) {
      if (now - at < RECHECK_ACTIVE_MS) return "active";
      const live: any = await request(store.auth, "GET", `${store.base}/webhooks/${encodeURIComponent(String(state.hookIds[0]))}`).catch(() => null);
      if (live?.status === "active") { await saveState(deps, store, { ...state, at: new Date(now).toISOString() }); return "active"; }
    }
    // Old hooks go first (best effort), so a store never posts twice.
    for (const id of Array.isArray(state.hookIds) ? state.hookIds : []) {
      await request(store.auth, "DELETE", `${store.base}/webhooks/${encodeURIComponent(String(id))}?force=true`).catch(() => undefined);
    }
    const random = deps.random ?? (() => crypto.randomBytes(32).toString("base64url"));
    const key = random();
    const secret = random();
    const hookIds: string[] = [];
    for (const topic of WOO_PRODUCT_TOPICS) {
      try {
        const r: any = await request(store.auth, "POST", `${store.base}/webhooks`, {
          name: `GOTCHA ${topic}`, topic, status: "active", secret,
          delivery_url: `${base}/api/webhook/integrations/woocommerce/${key}`,
        });
        if (r?.id != null) hookIds.push(String(r.id));
      } catch (err: any) {
        const msg = String(err?.message ?? err);
        if (/woocommerce_(401|403)/.test(msg)) {
          await saveState(deps, store, { state: "no_permission", at: new Date(now).toISOString(), hookIds: [] });
          console.warn(`[woo-product-hooks] tenant=${tenantId}: the key may not create webhooks (read-only); the 4-hour sync keeps the copy`);
          return "no_permission";
        }
        console.warn(`[woo-product-hooks] tenant=${tenantId} ${topic} not registered: ${msg.slice(0, 160)}`);
      }
    }
    if (hookIds.length !== WOO_PRODUCT_TOPICS.length) {
      for (const id of hookIds) await request(store.auth, "DELETE", `${store.base}/webhooks/${encodeURIComponent(id)}?force=true`).catch(() => undefined);
      await saveState(deps, store, { state: "failed", at: new Date(now).toISOString(), hookIds: [] });
      return "failed";
    }
    await saveState(deps, store, { state: "active", at: new Date(now).toISOString(), hookIds, keyHash: wooWebhookKeyHash(key) }, secret);
    console.log(`[woo-product-hooks] tenant=${tenantId}: ${hookIds.length} product webhooks registered`);
    return "registered";
  } catch (err: any) {
    console.warn(`[woo-product-hooks] tenant=${tenantId} failed: ${String(err?.message ?? err).slice(0, 160)}`);
    return "failed";
  }
}

async function saveState(deps: WooHooksDeps, store: WooStore, productWebhooks: Record<string, unknown>, secret?: string): Promise<void> {
  const db = deps.db ?? prisma;
  const data: Record<string, unknown> = { config: { ...store.config, productWebhooks } };
  if (secret) data.credentials = encryptCredentials({ ...store.credentials, productWebhookSecret: secret });
  await db.tenantIntegration.update({ where: { id: store.tenantIntegrationId }, data });
}

export interface EventDeps {
  load?: typeof loadConnection;
  request?: WooRequest;
  upsert?: typeof upsertIndexedProduct;
  remove?: typeof removeIndexedProduct;
  readShopify?: (credentials: any, config: any, ids: string[]) => Promise<any[] | null>;
  byInventoryItem?: typeof productIdsByInventoryItem;
  fresh?: typeof withFreshCredentials;
}

/** One Woo product event (the webhook service verified the signature and matched the store). */
export async function handleWooProductEvent(tenantId: string, topic: string, payload: any, deps: EventDeps = {}): Promise<string> {
  try {
    const store = await wooStore(tenantId, deps.load ?? loadConnection);
    if (!store) return "not_connected";
    const woo = await import("./connectors/woocommerce.adapter");
    const storeKey = woo.wooIndexStoreKey(store.storeUrl, store.lang);
    const request: WooRequest = deps.request ?? woo.wooStoreRequest;
    const id = String(payload?.id ?? "");
    if (!/^\d{1,12}$/.test(id)) return "ignored";
    if (topic === "product.deleted") return `removed:${await (deps.remove ?? removeIndexedProduct)({ tenantId, storeKey, productId: id })}`;
    let p = payload;
    // A variation's event: its parent is the product in the copy, read again with all its variations.
    if (Number(payload?.parent_id) > 0) {
      const q = store.lang ? `?lang=${store.lang}` : "";
      p = await request(store.auth, "GET", `${store.base}/products/${encodeURIComponent(String(payload.parent_id))}${q}`);
      if (!p) return "ignored";
    }
    // WPML: a translation is another product, in another store key.
    if (store.lang && typeof p?.lang === "string" && p.lang && p.lang !== store.lang) return "other_language";
    if (!woo.wooProductAllowed(store.storeUrl, p)) return `removed:${await (deps.remove ?? removeIndexedProduct)({ tenantId, storeKey, productId: String(p.id) })}`;
    if (p?.type === "variable") await woo.withWooVariations(store.auth, store.base, store.lang, [p]);
    return await (deps.upsert ?? upsertIndexedProduct)({ tenantId, storeKey, product: p });
  } catch (err: any) {
    console.warn(`[woo-product-hooks] event ${topic} tenant=${tenantId} failed: ${String(err?.message ?? err).slice(0, 160)}`);
    return "error";
  }
}

const shopifyInFlight = new Map<string, Promise<string>>();

/** One Shopify product or inventory event, already verified and matched to this tenant. */
export async function handleShopifyProductEvent(tenantId: string, shop: string, topic: string, body: any, deps: EventDeps = {}): Promise<string> {
  try {
    const storeKey = `shopify:${shop}`;
    const remove = deps.remove ?? removeIndexedProduct;
    if (topic === "products/delete") {
      const id = String(body?.id ?? "");
      return /^\d{1,20}$/.test(id) ? `removed:${await remove({ tenantId, storeKey, productId: id })}` : "ignored";
    }
    let ids: string[];
    if (topic === "inventory_levels/update") ids = await (deps.byInventoryItem ?? productIdsByInventoryItem)(tenantId, storeKey, String(body?.inventory_item_id ?? ""));
    else ids = /^\d{1,20}$/.test(String(body?.id ?? "")) ? [String(body.id)] : [];
    if (!ids.length) return "ignored";
    const out: string[] = [];
    for (const id of ids) {
      // Several events for one product at once (an order moves many levels): one read.
      const key = `${tenantId}|${storeKey}|${id}`;
      let p = shopifyInFlight.get(key);
      if (!p) {
        p = refreshShopifyProduct(tenantId, storeKey, id, deps).finally(() => shopifyInFlight.delete(key));
        shopifyInFlight.set(key, p);
      }
      out.push(await p);
    }
    return out.join(",");
  } catch (err: any) {
    console.warn(`[shopify-product-hooks] event ${topic} tenant=${tenantId} failed: ${String(err?.message ?? err).slice(0, 160)}`);
    return "error";
  }
}

async function refreshShopifyProduct(tenantId: string, storeKey: string, id: string, deps: EventDeps): Promise<string> {
  const conn: any = await (deps.load ?? loadConnection)({ tenantId, slug: "shopify", capability: SHOPIFY_OPERATION.CATALOG } as any).catch(() => null);
  if (!conn) return "not_connected";
  const read = deps.readShopify ?? (await import("./connectors/shopify.adapter")).readShopifyProductsForIndex;
  const got = await (deps.fresh ?? withFreshCredentials)(conn, "shopify", (credentials) => read(credentials, conn.config, [id]));
  if (got === null) return "not_connected";
  // Not active any more (draft, archived) or gone: out of the copy.
  if (!got.length) return `removed:${await (deps.remove ?? removeIndexedProduct)({ tenantId, storeKey, productId: id })}`;
  return await (deps.upsert ?? upsertIndexedProduct)({ tenantId, storeKey, product: got[0] });
}
