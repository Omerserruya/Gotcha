/**
 * Konimbo's lifecycle beside the adapter (2026-11-27, Omer's batch item C):
 *   - on connect: the store's webhooks for order_created and item_inventory_updated are registered to this tenant's
 *     own callback (/api/webhook/integrations/konimbo/<secret>; Konimbo documents no signature, so the secret in the
 *     URL is the proof, and only its hash is kept, in config.webhookKeyHash), and the catalogue's full sync starts;
 *   - every KONIMBO_SYNC_EVERY_MS: one sync tick per connected store (konimbo-catalog.service);
 *   - an event (forwarded by the webhook service after it matched the secret): order_created is measured as an order
 *     (commerce-measure attribution); item_inventory_updated re-reads that one item into the catalogue.
 * Webhooks never call the model and never write a message: world state only. Never throws.
 */
import crypto from "crypto";
import { prisma } from "@chatcenter/shared";
import { loadConnection } from "./connectors/integration-framework";
import { konimboRequest } from "./connectors/konimbo.adapter";
import { syncKonimboCatalog, upsertKonimboItems, konimboTenants, KONIMBO_SYNC_EVERY_MS } from "./konimbo-catalog.service";
import { attributeKonimboOrder } from "./commerce-measure/attribution";

export const KONIMBO_EVENTS = ["order_created", "item_inventory_updated"] as const;
export const konimboKeyHash = (secret: string) => crypto.createHash("sha256").update(`konimbo:${secret}`).digest("hex");

/** The public base the store calls back: APP_PUBLIC_URL, else WEBHOOK_PUBLIC_URL, else FRONTEND_URL (prod ai has only it). */
export function konimboWebhookBase(env: Record<string, string | undefined> = process.env): string {
  const v = env.APP_PUBLIC_URL || env.WEBHOOK_PUBLIC_URL || env.FRONTEND_URL || "";
  return /^https?:\/\//i.test(v) ? v.replace(/\/+$/, "") : "";
}
const publicBase = () => konimboWebhookBase();

/** After a successful connect: webhooks to this tenant's callback, the hash in config, the first sync tick. */
export async function onKonimboConnected(tenantId: string, deps: { request?: typeof konimboRequest; db?: any; secret?: string } = {}): Promise<{ webhooks: number; error?: string }> {
  const db = deps.db ?? prisma;
  const request = deps.request ?? konimboRequest;
  try {
    const conn = await loadConnection({ tenantId, slug: "konimbo" } as any);
    const token = String(conn?.credentials?.apiToken ?? "").trim();
    if (!conn || !token) return { webhooks: 0, error: "not_connected" };
    const base = publicBase();
    let webhooks = 0;
    if (base) {
      const secret = deps.secret ?? crypto.randomBytes(24).toString("base64url");
      const callback = `${base}/api/webhook/integrations/konimbo/${secret}`;
      for (const event of KONIMBO_EVENTS) {
        await request("POST", "/webhooks", token, { body: { webhook: { callback_url: callback, event } } }).then(() => { webhooks++; }).catch((e) => console.warn(`[konimbo] webhook ${event} for tenant=${tenantId} not registered: ${String(e?.message ?? e).slice(0, 120)}`));
      }
      if (webhooks) {
        await db.tenantIntegration.update({ where: { id: conn.tenantIntegrationId }, data: { config: { ...(conn.config ?? {}), webhookKeyHash: konimboKeyHash(secret), webhooksAt: new Date().toISOString() } } });
      }
    } else console.warn("[konimbo] no WEBHOOK_PUBLIC_URL / APP_PUBLIC_URL: webhooks not registered; the catalogue syncs on its tick");
    void syncKonimboCatalog(tenantId, token, { request }).catch(() => undefined);
    return { webhooks };
  } catch (e: any) {
    return { webhooks: 0, error: String(e?.message ?? e).slice(0, 200) };
  }
}

/** One event from the store (the webhook service matched its secret to this tenant). */
export async function handleKonimboEvent(tenantId: string, event: string, payload: any, deps: { request?: typeof konimboRequest; attribute?: typeof attributeKonimboOrder } = {}): Promise<string> {
  try {
    if (event === "order_created" || payload?.order?.event === "order_created") {
      return `order:${await (deps.attribute ?? attributeKonimboOrder)(tenantId, payload?.order ?? payload)}`;
    }
    const itemId = payload?.item?.id ?? payload?.id;
    if (event === "item_inventory_updated" || event === "inventory_updated" || itemId != null) {
      if (itemId == null) return "item:none";
      const conn = await loadConnection({ tenantId, slug: "konimbo" } as any);
      const token = String(conn?.credentials?.apiToken ?? "").trim();
      if (!token) return "item:not_connected";
      const { data } = await (deps.request ?? konimboRequest)("GET", `/items/${encodeURIComponent(String(itemId))}`, token);
      return `item:${await upsertKonimboItems(tenantId, [data])}`;
    }
    return "ignored";
  } catch (e: any) {
    console.warn(`[konimbo] event ${event} for tenant=${tenantId} failed: ${String(e?.message ?? e).slice(0, 160)}`);
    return "error";
  }
}

let timer: NodeJS.Timeout | null = null;
/** The sync tick for every connected store, one store at a time. KONIMBO_SYNC=off stops it. */
export function startKonimboSync(): void {
  if (timer || process.env.KONIMBO_SYNC === "off" || process.env.NODE_ENV === "test") return;
  const tick = async () => {
    for (const tenantId of await konimboTenants()) {
      const conn = await loadConnection({ tenantId, slug: "konimbo" } as any).catch(() => null);
      const token = String(conn?.credentials?.apiToken ?? "").trim();
      if (!token) continue;
      const r = await syncKonimboCatalog(tenantId, token, { request: konimboRequest });
      if (r.error) console.warn(`[konimbo] sync tenant=${tenantId} ${r.mode}: ${r.error}`);
    }
  };
  timer = setInterval(() => { void tick().catch(() => undefined); }, KONIMBO_SYNC_EVERY_MS);
  timer.unref?.();
  setTimeout(() => { void tick().catch(() => undefined); }, 30_000).unref?.();
}
