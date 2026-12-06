/**
 * Binding a verified store to a workspace: ownership and idempotency.
 *
 * The lifecycle cases this has to get right are the ones that only show up
 * over time - reinstall after uninstall, a second workspace reaching for a
 * store that is already taken, and reconnecting to grant a scope. Each of
 * those is a chance to either duplicate a connection row or silently move a
 * merchant's storefront to someone else's workspace.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.hoisted(() => {
  process.env.NODE_ENV = "test";
  process.env.CHANNEL_ENCRYPTION_KEY = "0".repeat(64);
});

vi.mock("bullmq", () => ({ Queue: class { add = vi.fn(); }, Worker: class {}, Job: class {} }));
vi.mock("ioredis", () => ({ default: class { publish = vi.fn(); on = vi.fn(); quit = vi.fn(); } }));
vi.mock("@prisma/client", () => ({ PrismaClient: class { $extends() { return this; } } }));

const H = vi.hoisted(() => {
  const v: any = vi;
  return {
    /** Every shopify TenantIntegration row in the fake database. */
    rows: [] as any[],
    upsertCalls: [] as any[],
  };
});

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    withCrossTenantAccess: async (fn: any) => await fn(),
    prisma: {
      tenantIntegration: {
        findMany: vi.fn(async () => H.rows),
        // The one-store-per-workspace check reads the caller's OWN row, so the
        // mock has to model the real unique key on (tenantId, integrationId)
        // rather than return the first Shopify row it finds - otherwise every
        // workspace would look as though it already held some other tenant's
        // store, and the replacement question would fire on a first install.
        findUnique: vi.fn(async ({ where }: any) => {
          const { tenantId, integrationId } = where.tenantId_integrationId;
          const row = H.rows.find(
            (r: any) => r.tenantId === tenantId && r.integrationId === integrationId,
          );
          // Default CONNECTED so existing cases are unchanged; a test that
          // cares sets `status` on the row explicitly.
          return row ? { status: "CONNECTED", ...row } : null;
        }),
      },
    },
  };
});

vi.mock("../services/connector-connection.service", () => ({
  findCatalog: vi.fn(async () => ({ id: "cat-shopify" })),
  upsertConnection: vi.fn(async (opts: any) => {
    H.upsertCalls.push(opts);
    // Model the real unique constraint: one row per (tenant, integration).
    const existing = H.rows.find(
      (r) => r.tenantId === opts.tenantId && r.integrationId === "cat-shopify",
    );
    if (existing) {
      existing.status = opts.status;
      existing.config = { ...(existing.config || {}), ...(opts.config || {}) };
      return existing;
    }
    const row = {
      id: `conn-${H.rows.length + 1}`,
      tenantId: opts.tenantId,
      integrationId: "cat-shopify",
      status: opts.status,
      config: opts.config || {},
    };
    H.rows.push(row);
    return row;
  }),
}));

vi.mock("../services/connectors/integration-framework", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    refreshCapabilityState: vi.fn(async () => ({ missingScopes: [] })),
  };
});

vi.mock("../services/tool-permission-reconcile.service", () => ({
  reconcileAgentToolPermissions: vi.fn(async () => ({ added: [] })),
}));

const PROVISION = vi.hoisted(() => ({ fn: null as any, release: null as any }));
vi.mock("../services/shopify-chat-install.service", () => {
  PROVISION.fn = vi.fn(async () => ({ ok: true }));
  PROVISION.release = vi.fn(async () => ({ released: true }));
  return { provisionStoreChat: PROVISION.fn, releaseReplacedStoreChat: PROVISION.release };
});

import {
  linkShopifyShopToTenant,
  pendingStoreReplacement,
  findShopOwner,
  SHOPIFY_OAUTH_SCOPES,
} from "../services/shopify-connection-link.service";

const SHOP = "urban-supply-dev.myshopify.com";
const CREDS = { accessToken: "shpat_secret", scope: "read_orders" };

beforeEach(() => {
  H.rows.length = 0;
  H.upsertCalls.length = 0;
  vi.clearAllMocks();
});

describe("SHOPIFY_OAUTH_SCOPES", () => {
  it("is one comma-joined string with no whitespace Shopify would reject", () => {
    expect(SHOPIFY_OAUTH_SCOPES).not.toMatch(/\s/);
    expect(SHOPIFY_OAUTH_SCOPES.split(",").length).toBeGreaterThan(5);
  });
  it("asks for write_app_proxy, which the official app's [app_proxy] needs, and the production config declares it (2026-12-06)", async () => {
    expect(SHOPIFY_OAUTH_SCOPES.split(",")).toContain("write_app_proxy");
    const fs = await import("fs");
    const path = await import("path");
    const toml = fs.readFileSync(path.resolve(__dirname, "../../../../shopify-app/shopify.app.production.toml"), "utf8");
    const declared = (/^scopes = "([^"]*)"/m.exec(toml)?.[1] ?? "").split(",");
    // Every scope the authorize URL asks for is one the app's version declares.
    for (const s of SHOPIFY_OAUTH_SCOPES.split(",")) expect(declared, s).toContain(s);
  });

  it("still requests the scopes whose absence caused live failures", () => {
    // Each of these is here because a tool failed on a real store without it.
    for (const scope of [
      "write_order_edits",
      "write_returns",
      "read_merchant_managed_fulfillment_orders",
      "write_customers",
      "read_all_orders",
    ]) {
      expect(SHOPIFY_OAUTH_SCOPES.split(","), scope).toContain(scope);
    }
  });
});

describe("findShopOwner", () => {
  it("finds the owner regardless of how the stored domain was written", () => {
    H.rows.push({ id: "c1", tenantId: "t1", status: "CONNECTED", config: { shopDomain: `https://${SHOP}/admin` } });
    return expect(findShopOwner(SHOP)).resolves.toMatchObject({ tenantId: "t1" });
  });

  it("still reports ownership for a DISCONNECTED row", async () => {
    // An uninstall clears the token but keeps ownership. If this returned null
    // a second workspace could claim the store the moment the first uninstalled.
    H.rows.push({ id: "c1", tenantId: "t1", status: "DISCONNECTED", config: { shopDomain: SHOP } });
    await expect(findShopOwner(SHOP)).resolves.toMatchObject({ tenantId: "t1", status: "DISCONNECTED" });
  });

  it("is null for an unconnected shop and for a malformed one", async () => {
    await expect(findShopOwner(SHOP)).resolves.toBeNull();
    await expect(findShopOwner("evil.com")).resolves.toBeNull();
  });
});

describe("the store's chat comes with the connect (2026-10-30)", () => {
  it("a successful link provisions the storefront chat for that workspace and shop", async () => {
    const r = await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS, connectedBy: "u1" });
    expect(r.ok).toBe(true);
    expect(PROVISION.fn).toHaveBeenCalledWith({ tenantId: "t1", shopDomain: SHOP, userId: "u1" });
  });

  it("provisioning that throws never fails the connect", async () => {
    PROVISION.fn.mockRejectedValueOnce(new Error("chat down"));
    const r = await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    expect(r.ok).toBe(true);
    expect(H.upsertCalls).toHaveLength(1);
  });

  it("replacing the store releases the old store's chat, then provisions the new one", async () => {
    await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: "old-store.myshopify.com", credentials: CREDS });
    vi.clearAllMocks();
    const r = await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS, allowReplace: true });
    expect(r).toMatchObject({ ok: true, replacedShopDomain: "old-store.myshopify.com" });
    expect(PROVISION.release).toHaveBeenCalledWith({ tenantId: "t1", shopDomain: "old-store.myshopify.com" });
    expect(PROVISION.fn).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1", shopDomain: SHOP }));
  });

  it("reconnecting the same store releases nothing", async () => {
    await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    expect(PROVISION.release).not.toHaveBeenCalled();
  });

  it("a refused link provisions nothing", async () => {
    H.rows.push({ id: "c1", tenantId: "t9", status: "CONNECTED", config: { shopDomain: SHOP } });
    const r = await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    expect(r.ok).toBe(false);
    expect(PROVISION.fn).not.toHaveBeenCalled();
  });
});

describe("linkShopifyShopToTenant", () => {
  it("creates the connection on a first install", async () => {
    const r = await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    expect(r).toMatchObject({ ok: true, reconnected: false });
    expect(H.rows).toHaveLength(1);
    expect(H.rows[0]).toMatchObject({ tenantId: "t1", status: "CONNECTED" });
  });

  it("stores the shop domain in the config, canonicalized", async () => {
    await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: `HTTPS://${SHOP.toUpperCase()}/`, credentials: CREDS });
    expect(H.upsertCalls[0].config).toEqual({ shopDomain: SHOP });
  });

  it("ENCRYPTS the token - the raw value never reaches the persistence layer", async () => {
    await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    const blob = H.upsertCalls[0].credentialsBlob;
    expect(typeof blob).toBe("string");
    expect(blob).not.toContain("shpat_secret");
  });

  it("is IDEMPOTENT: reconnecting the same store to the same workspace makes no second row", async () => {
    await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    const second = await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    expect(second).toMatchObject({ ok: true, reconnected: true });
    expect(H.rows).toHaveLength(1);
    expect(H.rows[0].id).toBe("conn-1");
  });

  it("survives uninstall then REINSTALL, in the same workspace, with one row", async () => {
    await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    // The uninstall webhook's effect: DISCONNECTED, credentials cleared,
    // ownership and shopDomain retained.
    H.rows[0].status = "DISCONNECTED";

    const again = await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    expect(again).toMatchObject({ ok: true, reconnected: true });
    expect(H.rows).toHaveLength(1);
    expect(H.rows[0].status).toBe("CONNECTED");
  });

  it("REFUSES a store owned by another workspace and changes nothing", async () => {
    await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    H.upsertCalls.length = 0;

    const stolen = await linkShopifyShopToTenant({ tenantId: "t2", shopDomain: SHOP, credentials: CREDS });
    expect(stolen).toEqual({ ok: false, reason: "shop_taken", conflictingTenantId: "t1" });
    // Not moved, not copied.
    expect(H.upsertCalls).toHaveLength(0);
    expect(H.rows).toHaveLength(1);
    expect(H.rows[0].tenantId).toBe("t1");
  });

  // 2026-10-29: reversed on purpose. A store left DISCONNECTED in one
  // workspace could never be connected anywhere else (the Shopify review
  // store included). This function runs only after a fresh Shopify OAuth the
  // store's owner just authorized; billing moves its row by the same rule.
  it("an UNINSTALLED store CAN be connected by a different workspace after a fresh install", async () => {
    await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    H.rows[0].status = "DISCONNECTED";
    const claimed = await linkShopifyShopToTenant({ tenantId: "t2", shopDomain: SHOP, credentials: CREDS });
    expect(claimed).toMatchObject({ ok: true });
  });

  it("a store LIVE in another workspace is still refused, in any non-DISCONNECTED status", async () => {
    await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    for (const status of ["CONNECTED", "ERROR", "PENDING"]) {
      H.rows[0].status = status;
      const stolen = await linkShopifyShopToTenant({ tenantId: "t2", shopDomain: SHOP, credentials: CREDS });
      expect(stolen).toMatchObject({ ok: false, reason: "shop_taken" });
    }
  });

  it("lets two DIFFERENT stores connect to two different workspaces", async () => {
    await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    const other = await linkShopifyShopToTenant({
      tenantId: "t2",
      shopDomain: "second-store.myshopify.com",
      credentials: CREDS,
    });
    expect(other).toMatchObject({ ok: true });
    expect(H.rows).toHaveLength(2);
  });

  it("refuses a malformed shop before touching the database", async () => {
    const r = await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: "evil.com", credentials: CREDS });
    expect(r).toEqual({ ok: false, reason: "shop_invalid" });
    expect(H.upsertCalls).toHaveLength(0);
  });
});

// ─── One store per workspace ─────────────────────────────────────────────

describe("replacing the workspace's existing store", () => {
  // `tenantIntegration` is unique on (tenantId, integrationId), so a workspace
  // holds at most one Shopify store and connecting a second one necessarily
  // overwrites the first.
  //
  // That used to be silent. The row's shopDomain and token were replaced, the
  // old store kept the app installed on Shopify's side, and every AI answer
  // began reading a different catalogue - while the merchant was shown
  // "Connected" exactly as they would be for a first install. Nobody was asked,
  // and nothing recorded which store had just been dropped.

  const OTHER = "second-store.myshopify.com";

  async function connectFirst() {
    const r = await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    expect(r.ok).toBe(true);
    H.upsertCalls.length = 0;
  }

  it("REFUSES a different store when replacement was not authorized", async () => {
    await connectFirst();
    const r = await linkShopifyShopToTenant({
      tenantId: "t1",
      shopDomain: OTHER,
      credentials: CREDS,
    });
    expect(r).toEqual({
      ok: false,
      reason: "another_store_connected",
      currentShopDomain: SHOP,
    });
    // The decisive assertion: nothing was written, so the store the workspace
    // had is still the store it has.
    expect(H.upsertCalls).toHaveLength(0);
    expect(H.rows.find((r: any) => r.tenantId === "t1").config.shopDomain).toBe(SHOP);
  });

  it("replaces it when the merchant authorized that, and says which", async () => {
    await connectFirst();
    const r = await linkShopifyShopToTenant({
      tenantId: "t1",
      shopDomain: OTHER,
      credentials: CREDS,
      allowReplace: true,
    });
    expect(r.ok).toBe(true);
    expect((r as any).replacedShopDomain).toBe(SHOP);
    expect(H.upsertCalls).toHaveLength(1);
    expect(H.rows.find((r: any) => r.tenantId === "t1").config.shopDomain).toBe(OTHER);
  });

  it("still makes no second row - the replacement is an update", async () => {
    await connectFirst();
    const before = H.rows.filter((r: any) => r.tenantId === "t1").length;
    await linkShopifyShopToTenant({
      tenantId: "t1",
      shopDomain: OTHER,
      credentials: CREDS,
      allowReplace: true,
    });
    expect(H.rows.filter((r: any) => r.tenantId === "t1")).toHaveLength(before);
  });

  it("does NOT treat the same store reconnecting as a replacement", async () => {
    // Reinstall and reauthorization must stay ordinary updates. If this
    // regressed, every reconnect would demand a confirmation the merchant has
    // no reason to expect.
    await connectFirst();
    const r = await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    expect(r.ok).toBe(true);
    expect((r as any).replacedShopDomain).toBeUndefined();
    expect(H.upsertCalls).toHaveLength(1);
  });

  it("checks ownership of the INCOMING store before asking about replacement", async () => {
    // Order matters. A store held by ANOTHER workspace must report
    // `shop_taken`, not invite this workspace to "replace" its own store with
    // one it may not have - answering yes would then still fail, after the
    // merchant had agreed to disconnect something.
    await connectFirst();
    await linkShopifyShopToTenant({ tenantId: "t2", shopDomain: OTHER, credentials: CREDS });
    const r = await linkShopifyShopToTenant({
      tenantId: "t1",
      shopDomain: OTHER,
      credentials: CREDS,
      allowReplace: true,
    });
    expect(r).toMatchObject({ ok: false, reason: "shop_taken" });
  });
});

describe("a DISCONNECTED store is not a store this workspace holds", () => {
  // Production has exactly this shape: the demo workspace carries a
  // DISCONNECTED Shopify row from an old uninstall. Counting it would ask
  // anyone connecting a store there to "replace" a store that is not
  // connected, naming it on screen - on the page an App Store reviewer reads.

  it("lets a workspace whose store was uninstalled connect a different one", async () => {
    await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    const row = H.rows.find((r: any) => r.tenantId === "t1");
    row.status = "DISCONNECTED";

    // No replacement is pending, so no confirmation is demanded.
    expect(await pendingStoreReplacement("t1", "brand-new.myshopify.com")).toBeNull();

    const r = await linkShopifyShopToTenant({
      tenantId: "t1",
      shopDomain: "brand-new.myshopify.com",
      credentials: CREDS,
    });
    expect(r.ok).toBe(true);
    expect((r as any).replacedShopDomain).toBeUndefined();
  });

  it("another workspace may claim it after a fresh install, and then owns it (2026-10-29)", async () => {
    // A reinstall into the SAME workspace still lands back there (above). A
    // different workspace's fresh, owner-authorized install now claims it, and
    // the live row it gets is the owner from then on.
    await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    H.rows.find((r: any) => r.tenantId === "t1").status = "DISCONNECTED";

    const claimed = await linkShopifyShopToTenant({ tenantId: "t2", shopDomain: SHOP, credentials: CREDS });
    expect(claimed).toMatchObject({ ok: true });
    // And t1 cannot take it back while t2 holds it live.
    const back = await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    expect(back).toMatchObject({ ok: false, reason: "shop_taken" });
  });
});

describe("pendingStoreReplacement", () => {
  // The question the claim route asks BEFORE it spends its single-use handle.

  it("names the store that would be replaced", async () => {
    await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    expect(await pendingStoreReplacement("t1", "second-store.myshopify.com")).toBe(SHOP);
  });

  it("is null for the same store, and for a workspace with none", async () => {
    await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    expect(await pendingStoreReplacement("t1", SHOP)).toBeNull();
    expect(await pendingStoreReplacement("t-empty", SHOP)).toBeNull();
  });

  it("is null for an unparseable incoming domain rather than throwing", async () => {
    await linkShopifyShopToTenant({ tenantId: "t1", shopDomain: SHOP, credentials: CREDS });
    expect(await pendingStoreReplacement("t1", "evil.com")).toBeNull();
  });
});
