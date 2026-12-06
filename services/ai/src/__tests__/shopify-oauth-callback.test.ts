/**
 * The Shopify OAuth callback, and the four checks that must pass before a
 * token is exchanged or a workspace is written.
 *
 *   1. the callback query is SIGNED (this was previously unchecked)
 *   2. the `state` is single-use
 *   3. the returned shop equals the shop bound INTO that state
 *   4. only then, the code exchange
 *
 * Then the workspace decision, which is the part with the sharpest edges:
 * an install that began on Shopify has no workspace, and must become a
 * pending claim rather than being attached to whoever happens to be nearby.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import crypto from "crypto";

vi.hoisted(() => {
  process.env.NODE_ENV = "test";
  process.env.SHOPIFY_API_KEY = "core-client-id";
  process.env.SHOPIFY_API_SECRET = "core-app-secret";
  process.env.SHOPIFY_REDIRECT_URI =
    "https://app.gotcha.co.il/api/connectors/shopify/oauth/callback";
  process.env.FRONTEND_URL = "https://app.gotcha.co.il";
  process.env.OAUTH_STATE_SECRET = "oauth-state-secret-for-tests-only-32chars";
});

vi.mock("bullmq", () => ({ Queue: class { add = vi.fn(); }, Worker: class {}, Job: class {} }));
vi.mock("ioredis", () => ({ default: class { publish = vi.fn(); on = vi.fn(); subscribe = vi.fn(); quit = vi.fn(); } }));
vi.mock("@prisma/client", () => ({ PrismaClient: class { $extends() { return this; } } }));

const H = vi.hoisted(() => {
  const v: any = vi;
  return {
    tenantId: { current: "tenant-A" as string | null },
    permission: { granted: true },
    /** What consumeOAuthState will answer. */
    stateResult: { current: null as any },
    connection: { current: null as any },
    linkResult: { current: { ok: true, connectionId: "c1", reconnected: false } as any },
    linkCalls: [] as any[],
    /** The store a connect would REPLACE. null = nothing to replace. */
    replacing: { current: null as string | null },
    /** The app that signed (2026-11-22): a per-merchant custom app when set, else the real resolution. */
    customApp: { current: null as any },
    customOutcomes: [] as string[],
    installed: [] as string[],
    /** The workspace's own store (App Review 132211): currentStoreOf. */
    current: { current: null as any },
    retired: [] as any[],
    pendingCalls: [] as any[],
    exchange: v.fn(async () => ({ accessToken: "shpat_verysecret", scope: "read_orders" })),
    /** Which workspace holds the shop in ai. */
    owner: { current: null as any },
    /** Billing's answer: an outcome, null (unreachable), or "taken" (409). */
    billing: { current: null as any },
    billingCalls: [] as any[],
  };
});

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    authenticate: (req: any, _res: any, next: any) => {
      req.user = { userId: "user-1", tenantId: H.tenantId.current, role: "ADMIN" };
      next();
    },
    resolveTenant: (req: any, _res: any, next: any) => { req.tenantId = H.tenantId.current; next(); },
    requireActiveTenant: () => (_req: any, _res: any, next: any) => next(),
    requireOnboardingOrActiveTenant: () => (_req: any, _res: any, next: any) => next(),
    requirePermission: () => (_req: any, res: any, next: any) =>
      H.permission.granted ? next() : res.status(403).json({ error: "forbidden" }),
    mintOAuthState: () => ({ state: "minted-state", jti: "jti-1" }),
    consumeOAuthState: vi.fn(async () => H.stateResult.current),
    verifyOAuthCallbackForShop: async (q: any) => {
      const r: any = await (actual as any).verifyOAuthCallbackForShop(q);
      return r.ok && H.customApp.current ? { ...r, app: H.customApp.current } : r;
    },
  };
});
vi.mock("../services/shopify-custom-app-billing.service", () => ({
  customAppBillingOutcome: async (t: string) => { H.customOutcomes.push(t); return { state: "CUSTOM_APP_GRANTED", requiresPlanSelection: false, planSelectionUrl: null, grandfathered: false, connectionId: null }; },
  markCustomAppInstalled: async (t: string) => { H.installed.push(t); },
}));

vi.mock("../services/connector-connection.service", () => ({
  findCatalog: vi.fn(async () => ({ id: "cat-shopify" })),
  upsertConnection: vi.fn(async () => ({ id: "conn-1" })),
}));

// PARTIAL mock: connectors-admin pulls in every adapter, and each one calls
// `registerAdapter` at module load. Replacing the whole module would break
// that import chain before a single test ran.
vi.mock("../services/connectors/integration-framework", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    loadConnection: vi.fn(async () => H.connection.current),
    refreshCapabilityState: vi.fn(async () => ({ missingScopes: [] })),
  };
});

vi.mock("../services/tool-permission-reconcile.service", () => ({
  reconcileAgentToolPermissions: vi.fn(async () => ({ added: [] })),
}));

vi.mock("../services/shopify-store-replace.service", () => ({
  retireReplacedStore: vi.fn(async (input: any) => { H.retired.push(input); return { shopDomain: input.shopDomain, shopify: null, outcome: "x" }; }),
}));

vi.mock("../services/shopify-connection-link.service", () => ({
  SHOPIFY_OAUTH_SCOPES: "read_orders,read_products",
  shopifyOAuthScopesFor: () => "read_orders,read_products",
  linkShopifyShopToTenant: vi.fn(async (input: any) => {
    H.linkCalls.push(input);
    return H.linkResult.current;
  }),
  exchangeShopifyCode: H.exchange,
  // Returns the store this workspace would REPLACE, or null. Defaults to null
  // (nothing to replace) so existing cases keep the plain connect path; the
  // multiple-store cases override H.replacing.
  pendingStoreReplacement: vi.fn(async () => H.replacing.current),
  findShopOwner: vi.fn(async () => H.owner.current),
  shopHeldElsewhere: (owner: any, tenantId: string) => !!owner && owner.tenantId !== tenantId && owner.status !== "DISCONNECTED",
  currentStoreOf: vi.fn(async () => H.current.current),
}));

vi.mock("../services/shopify-billing-bridge.service", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    resolveShopifyBillingOutcome: vi.fn(async (input: any) => {
      H.billingCalls.push(input);
      if (H.billing.current === "taken") throw new actual.CrossTenantShopError("held elsewhere");
      return H.billing.current;
    }),
  };
});

vi.mock("../services/shopify-install-intent.service", () => ({
  INSTALL_INTENT_COOKIE: "gotcha_shopify_intent",
  INSTALL_INTENT_TTL_SECONDS: 1800,
  createPendingConnection: vi.fn(async (input: any) => {
    H.pendingCalls.push(input);
    return "p".repeat(64);
  }),
  consumeInstallIntent: vi.fn(async () => null),
  PENDING_INSTALL_COOKIE: "gotcha_shopify_pending",
  // A real cookie write, so the tests below assert the header the browser
  // actually receives. This cookie is what lets a Shopify-originated install
  // be finished after a login round trip discards the URL.
  setPendingInstallCookie: (res: any, handle: string) =>
    res.cookie("gotcha_shopify_pending", handle, { httpOnly: true, sameSite: "lax", path: "/" }),
  clearPendingInstallCookie: (res: any) =>
    res.clearCookie("gotcha_shopify_pending", { path: "/" }),
}));

vi.mock("../services/integration-provisioning.service", () => ({
  provisionIntegrationTools: vi.fn(async () => ({ granted: 0, preserved: 0, byCategory: {} })),
}));

import router from "../routes/connectors-admin";
import { consumeOAuthState } from "@chatcenter/shared";

const SECRET = "core-app-secret";
const SHOP = "urban-supply-dev.myshopify.com";

function app() {
  const a = express();
  a.use(express.json());
  a.use("/api", router);
  return a;
}

function sign(params: Record<string, string>, secret = SECRET): string {
  const message = Object.keys(params)
    .filter((k) => k !== "hmac" && k !== "signature")
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join("&");
  return crypto.createHmac("sha256", secret).update(message, "utf8").digest("hex");
}

function callback(over: Record<string, string> = {}): string {
  const base: Record<string, string> = {
    shop: SHOP,
    code: "auth-code-123",
    state: "minted-state",
    timestamp: String(Math.floor(Date.now() / 1000)),
    ...over,
  };
  return new URLSearchParams({ ...base, hmac: sign(base) }).toString();
}

/** The state a signed-in install produces. */
const WITH_INTENT = {
  ok: true,
  claims: {
    tenantId: "tenant-A",
    provider: "shopify",
    shop: SHOP,
    hasIntent: true,
    userId: "user-1",
    jti: "jti-1",
  },
};

/** The state an App-Store install produces: verified shop, no workspace. */
const WITHOUT_INTENT = {
  ok: true,
  claims: { tenantId: "", provider: "shopify", shop: SHOP, hasIntent: false, jti: "jti-2" },
};

beforeEach(() => {
  vi.clearAllMocks();
  H.tenantId.current = "tenant-A";
  H.permission.granted = true;
  H.stateResult.current = WITH_INTENT;
  H.connection.current = null;
  H.linkResult.current = { ok: true, connectionId: "c1", reconnected: false };
  H.replacing.current = null;
  H.current.current = null;
  H.retired.length = 0;
  H.customApp.current = null;
  H.customOutcomes.length = 0;
  H.installed.length = 0;
  H.linkCalls.length = 0;
  H.pendingCalls.length = 0;
  H.exchange.mockResolvedValue({ accessToken: "shpat_verysecret", scope: "read_orders" });
  H.owner.current = null;
  H.billingCalls.length = 0;
  H.billing.current = { connectionId: "cc-1", state: "ACTIVE", grandfathered: false, requiresPlanSelection: false, planSelectionUrl: null };
});

// ─── Signature ───────────────────────────────────────────────

// 2026-10-09: a refused callback lands on the v2 studio with a closed code
// instead of plain text on the API host (which stranded the browser).
const LANDING = "https://app.gotcha.co.il/studio/capabilities?system=shopify";
const refusedWith = (res: any, code: string) => {
  expect(res.status).toBe(302);
  expect(res.headers.location).toBe(`${LANDING}&error=${code}`);
};

describe("callback signature", () => {
  it("accepts a correctly signed callback and links the workspace", async () => {
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(res.status).toBe(302);
    expect(H.linkCalls[0]).toMatchObject({ tenantId: "tenant-A", shopDomain: SHOP });
  });

  it("rejects an UNSIGNED callback before touching state or the token exchange", async () => {
    const q = new URLSearchParams(callback());
    q.delete("hmac");
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${q}`);
    refusedWith(res, "invalid_state");
    // 2026-10-09: "before touching state" is checked, not assumed. The shop
    // binding check would also refuse this one, which hid a skipped HMAC.
    expect(consumeOAuthState).not.toHaveBeenCalled();
    expect(H.exchange).not.toHaveBeenCalled();
    expect(H.linkCalls).toHaveLength(0);
  });

  it("rejects a forged signature", async () => {
    const q = new URLSearchParams(callback());
    q.set("hmac", "0".repeat(64));
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${q}`);
    refusedWith(res, "invalid_state");
    expect(consumeOAuthState).not.toHaveBeenCalled();
    expect(H.exchange).not.toHaveBeenCalled();
  });

  it("rejects a callback whose shop was swapped after signing", async () => {
    const base = { shop: SHOP, code: "auth-code-123", state: "minted-state" };
    const q = new URLSearchParams({ ...base, hmac: sign(base), shop: "attacker.myshopify.com" });
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${q}`);
    refusedWith(res, "invalid_state");
    expect(H.exchange).not.toHaveBeenCalled();
  });
});

// ─── State ───────────────────────────────────────────────────

describe("callback state", () => {
  it("rejects an EXPIRED state", async () => {
    H.stateResult.current = { ok: false, reason: "expired" };
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    refusedWith(res, "invalid_state");
    expect(H.exchange).not.toHaveBeenCalled();
  });

  it("rejects a REUSED state (told apart from forged only in our log)", async () => {
    H.stateResult.current = { ok: false, reason: "replayed" };
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    refusedWith(res, "invalid_state");
    expect(H.exchange).not.toHaveBeenCalled();
  });

  it("rejects a missing state", async () => {
    const base = { shop: SHOP, code: "auth-code-123" };
    const q = new URLSearchParams({ ...base, hmac: sign(base) });
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${q}`);
    refusedWith(res, "callback_error");
    expect(H.exchange).not.toHaveBeenCalled();
  });

  it("rejects a state minted for a DIFFERENT shop", async () => {
    // The state is valid and unused, but it was issued for another store.
    // Without this check a state captured from store A could be replayed
    // against store B's callback.
    H.stateResult.current = {
      ok: true,
      claims: { ...WITH_INTENT.claims, shop: "some-other-store.myshopify.com" },
    };
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    refusedWith(res, "invalid_state");
    expect(H.exchange).not.toHaveBeenCalled();
    expect(H.linkCalls).toHaveLength(0);
  });
});

// ─── Workspace linking ───────────────────────────────────────

describe("workspace linking", () => {
  it("parks the install as PENDING when there was no GOTCHA session", async () => {
    H.stateResult.current = WITHOUT_INTENT;
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain("/studio/capabilities?system=shopify&pending=1&reason=claim");
    // The handle travels in the HttpOnly cookie; the URL carries none.
    expect(res.headers.location).not.toContain("handle=");
    // Nothing is written to any tenant yet.
    expect(H.linkCalls).toHaveLength(0);
    expect(H.pendingCalls[0]).toMatchObject({ shopDomain: SHOP });
  });

  it("hands the browser a cookie so the parked install can be found later", async () => {
    // THE FIX FOR REVIEW 132211.
    //
    // The pending handle used to travel only in the redirect URL, and the
    // signed-out bounce to /login threw that URL away. The store was
    // authorized on Shopify and unreachable in GOTCHA, which is what the
    // reviewer filmed. The cookie survives the whole OIDC round trip.
    H.stateResult.current = WITHOUT_INTENT;

    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);

    expect(res.status).toBe(302);
    const setCookie = String(res.headers["set-cookie"] ?? "");
    expect(setCookie).toContain("gotcha_shopify_pending");
    // HttpOnly, so no script, referrer header or log can read the key to a
    // stored access token.
    expect(setCookie).toMatch(/HttpOnly/i);
    // And the token itself never appears in the response.
    expect(JSON.stringify(res.headers)).not.toContain("shpat_");
  });

  it("never infers a workspace from a blank tenantId", async () => {
    // A state claiming hasIntent with an empty tenant is a bug, not an
    // authorization. It must degrade to pending, never to "some tenant".
    H.stateResult.current = {
      ok: true,
      claims: { tenantId: "", provider: "shopify", shop: SHOP, hasIntent: true, jti: "j" },
    };
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(res.headers.location).toContain("system=shopify&pending=1");
    expect(H.linkCalls).toHaveLength(0);
  });

  it("ignores a tenantId supplied in the QUERY - cross-tenant attempt", async () => {
    H.stateResult.current = WITH_INTENT; // signed state says tenant-A
    const q = `${callback()}&tenantId=tenant-EVIL&workspaceId=tenant-EVIL`;
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${q}`);
    // Adding params breaks the signature, which is itself the defence.
    refusedWith(res, "invalid_state");
    expect(H.linkCalls).toHaveLength(0);
  });

  it("takes the workspace from the SIGNED state, never from the caller's session", async () => {
    // The callback is unauthenticated; a session that happens to exist must
    // not influence which workspace the store lands in.
    H.tenantId.current = "tenant-SOMEONE-ELSE";
    H.stateResult.current = WITH_INTENT;
    await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(H.linkCalls[0].tenantId).toBe("tenant-A");
  });

  it("redirects with a conflict marker when the store belongs to another workspace", async () => {
    H.linkResult.current = { ok: false, reason: "shop_taken", conflictingTenantId: "tenant-Z" };
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    // 2026-10-09: on v2, for every flow (v1's target never read the param).
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${LANDING}&error=shop_connected_elsewhere`);
    expect(res.headers.location).not.toContain("tenant-Z");
  });

  it("never puts the access token in the redirect", async () => {
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(res.headers.location).not.toContain("shpat_verysecret");
    expect(res.text || "").not.toContain("shpat_verysecret");
  });

  it("never logs the access token", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    const all = [...log.mock.calls, ...warn.mock.calls, ...error.mock.calls].flat().join(" ");
    expect(all).not.toContain("shpat_verysecret");
    log.mockRestore(); warn.mockRestore(); error.mockRestore();
  });

  it("reports a failed token exchange without leaking detail", async () => {
    H.exchange.mockResolvedValue(null);
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(res.status).toBe(400);
    expect(res.text).toBe("token_exchange_failed");
  });
});

// ─── Reauthorization (init) ──────────────────────────────────

describe("GET /connectors/shopify/oauth/init - reauthorization only", () => {
  it("IGNORES a shop supplied in the query and uses the stored connection", async () => {
    H.connection.current = { config: { shopDomain: SHOP } };
    const res = await request(app()).get(
      "/api/connectors/shopify/oauth/init?shop=attacker-store.myshopify.com",
    );
    expect(res.status).toBe(200);
    const url = new URL(res.body.url);
    // The typed domain is gone: the host is the store this tenant already has.
    expect(url.origin).toBe(`https://${SHOP}`);
    expect(res.body.url).not.toContain("attacker-store");
  });

  it("refuses when the tenant has no Shopify connection, pointing at the install flow", async () => {
    H.connection.current = null;
    const res = await request(app()).get("/api/connectors/shopify/oauth/init");
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("shopify_not_connected");
  });

  it("still works for a DISCONNECTED connection - the revoked-token path", async () => {
    // An uninstall clears the token but keeps the row and its shopDomain, so a
    // merchant can re-authorize without reinstalling from scratch.
    H.connection.current = { status: "DISCONNECTED", config: { shopDomain: SHOP } };
    const res = await request(app()).get("/api/connectors/shopify/oauth/init");
    expect(res.status).toBe(200);
    expect(new URL(res.body.url).origin).toBe(`https://${SHOP}`);
  });

  it("requires the connect permission", async () => {
    H.permission.granted = false;
    H.connection.current = { config: { shopDomain: SHOP } };
    const res = await request(app()).get("/api/connectors/shopify/oauth/init");
    expect(res.status).toBe(403);
  });
});

// ─── The redesigned app (flow=redesign_studio) ───────────────

describe("redesign_studio flow", () => {
  const REDESIGN = { ...WITH_INTENT, claims: { ...WITH_INTENT.claims, flow: "redesign_studio" } };
  const V2 = "https://app.gotcha.co.il/studio/capabilities";

  it("★ a linked store lands on /studio/capabilities?system=shopify&connected=1", async () => {
    H.stateResult.current = REDESIGN;
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(res.headers.location).toBe(`${V2}?system=shopify&connected=1`);
  });

  it("★ replacing a store parks it and lands pending=1 - the handle stays in the HttpOnly cookie, not the URL", async () => {
    H.stateResult.current = REDESIGN;
    H.replacing.current = "old-store.myshopify.com";
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(res.headers.location).toBe(`${V2}?system=shopify&pending=1&reason=replace_store`);
    expect(res.headers.location).not.toContain("p".repeat(64));
    expect(String(res.headers["set-cookie"] || "")).toContain("gotcha_shopify_pending=");
    expect(H.linkCalls).toHaveLength(0);
  });

  // ── 2026-10-29: billing refused after ai had already said Connected ──
  it("billing refuses → error=shop_connected_elsewhere, ai never written", async () => {
    H.stateResult.current = REDESIGN;
    H.billing.current = "taken";
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(res.headers.location).toBe(`${V2}?system=shopify&error=shop_connected_elsewhere`);
    expect(H.linkCalls).toHaveLength(0);
  });

  it("billing unreachable → error=billing_link_failed, ai never written", async () => {
    H.stateResult.current = REDESIGN;
    H.billing.current = null;
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(res.headers.location).toBe(`${V2}?system=shopify&error=billing_link_failed`);
    expect(H.linkCalls).toHaveLength(0);
  });

  it("a live ai row elsewhere refuses before billing is asked; a DISCONNECTED one does not block", async () => {
    H.stateResult.current = REDESIGN;
    H.owner.current = { tenantId: "tenant-Z", connectionId: "ti-z", status: "CONNECTED" };
    const live = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(live.headers.location).toBe(`${V2}?system=shopify&error=shop_connected_elsewhere`);
    expect([H.billingCalls.length, H.linkCalls.length]).toEqual([0, 0]);

    H.owner.current = { tenantId: "tenant-Z", connectionId: "ti-z", status: "DISCONNECTED" };
    await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect([H.billingCalls.length, H.linkCalls.length]).toEqual([1, 1]);
  });

  it("a store held by another workspace → error=shop_connected_elsewhere in v2", async () => {
    H.stateResult.current = REDESIGN;
    H.linkResult.current = { ok: false, reason: "shop_taken", conflictingTenantId: "tenant-Z" };
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(res.headers.location).toBe(`${V2}?system=shopify&error=shop_connected_elsewhere`);
  });

  it("a failed token exchange → error=token_exchange_failed in v2", async () => {
    H.stateResult.current = REDESIGN;
    H.exchange.mockResolvedValue(null as any);
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(res.headers.location).toBe(`${V2}?system=shopify&error=token_exchange_failed`);
  });

  it("without the flow, replacing goes to the app's replace screen (the legacy finish page is gone)", async () => {
    H.replacing.current = "old-store.myshopify.com";
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(res.headers.location).toContain("/studio/capabilities?system=shopify&pending=1&reason=replace_store");
  });
});

describe("an install that began on Shopify (no GOTCHA session)", () => {
  it("lands on the app's claim screen by default (the legacy finish page is gone)", async () => {
    H.stateResult.current = WITHOUT_INTENT;
    delete process.env.SHOPIFY_ANONYMOUS_INSTALL_LANDING;
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(res.headers.location).toContain("/studio/capabilities?system=shopify&pending=1&reason=claim");
  });

  it("★ with SHOPIFY_ANONYMOUS_INSTALL_LANDING=v2 it lands on v2 to claim, the handle only in the cookie", async () => {
    H.stateResult.current = WITHOUT_INTENT;
    process.env.SHOPIFY_ANONYMOUS_INSTALL_LANDING = "v2";
    try {
      const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
      expect(res.headers.location).toBe("https://app.gotcha.co.il/studio/capabilities?system=shopify&pending=1&reason=claim");
      expect(String(res.headers["set-cookie"] || "")).toContain("gotcha_shopify_pending=");
    } finally {
      delete process.env.SHOPIFY_ANONYMOUS_INSTALL_LANDING;
    }
  });
});

describe("App Review 132211: the signed-in path (Connect, Reconnect)", () => {
  it("★ Reconnect of this workspace's own store (ERROR or connected): linked back, reconnected, nothing retired", async () => {
    H.current.current = { shopDomain: SHOP, status: "CONNECTED" };
    H.linkResult.current = { ok: true, connectionId: "c1", reconnected: true };
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(res.status).toBe(302);
    expect(H.linkCalls[0]).toMatchObject({ tenantId: "tenant-A", shopDomain: SHOP });
    expect(H.retired).toEqual([]);
    expect(H.pendingCalls).toEqual([]);
  });

  it("★ a different store over an UNINSTALLED one: the old store's leftovers go first, then the new store links", async () => {
    H.current.current = { shopDomain: "app-review-old.myshopify.com", status: "DISCONNECTED" };
    await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(H.retired).toEqual([{ tenantId: "tenant-A", shopDomain: "app-review-old.myshopify.com", connected: false }]);
    expect(H.linkCalls[0]).toMatchObject({ shopDomain: SHOP });
  });

  it("the same store coming back after an uninstall: nothing retired, it is linked back", async () => {
    H.current.current = { shopDomain: SHOP, status: "DISCONNECTED" };
    await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(H.retired).toEqual([]);
    expect(H.linkCalls[0]).toMatchObject({ shopDomain: SHOP });
  });

  it("a CONNECTED other store is never retired here, even if the replace question missed it", async () => {
    H.current.current = { shopDomain: "app-review-old.myshopify.com", status: "CONNECTED" };
    H.replacing.current = null;
    await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(H.retired).toEqual([]);
  });

  it("a different store over a CONNECTED one: parked for the person's Replace, nothing retired", async () => {
    H.current.current = { shopDomain: "app-review-old.myshopify.com", status: "CONNECTED" };
    H.replacing.current = "app-review-old.myshopify.com";
    await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(H.retired).toEqual([]);
    expect(H.linkCalls).toEqual([]);
    expect(H.pendingCalls.length).toBe(1);
  });
});

describe("a per-merchant custom app (2026-11-22)", () => {
  const CUSTOM = { kind: "custom", clientId: "custom_client_1", clientSecret: "custom-secret", tenantId: "tenant-A" };
  it("★ its own credentials for the exchange, no Shopify Billing, GOTCHA's grant, the record installed, the client id kept with the token", async () => {
    H.customApp.current = CUSTOM;
    H.stateResult.current = { ...WITH_INTENT, claims: { ...WITH_INTENT.claims, appClientId: "custom_client_1" } };
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(res.status).toBe(302);
    expect(H.exchange).toHaveBeenCalledWith(expect.objectContaining({ clientId: "custom_client_1", clientSecret: "custom-secret" }));
    expect(H.billingCalls).toEqual([]);
    expect(H.customOutcomes).toEqual(["tenant-A"]);
    expect(H.linkCalls[0].credentials).toMatchObject({ accessToken: "shpat_verysecret", appClientId: "custom_client_1" });
    expect(H.installed).toEqual(["tenant-A"]);
  });
  it("★ a callback signed by a different app than the install began with is refused", async () => {
    H.customApp.current = CUSTOM;
    H.stateResult.current = WITH_INTENT;
    const res = await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(res.headers.location).toContain("error=invalid_state");
    expect(H.exchange).not.toHaveBeenCalled();
  });
  it("★ a custom app made for another workspace is never linked here", async () => {
    H.customApp.current = { ...CUSTOM, tenantId: "tenant-B" };
    H.stateResult.current = { ...WITH_INTENT, claims: { ...WITH_INTENT.claims, appClientId: "custom_client_1" } };
    await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(H.linkCalls).toEqual([]);
    expect(H.customOutcomes).toEqual([]);
  });
  it("the official app: Shopify Billing as before, nothing custom", async () => {
    await request(app()).get(`/api/connectors/shopify/oauth/callback?${callback()}`);
    expect(H.billingCalls.length).toBe(1);
    expect(H.customOutcomes).toEqual([]);
    expect(H.linkCalls[0].credentials).not.toHaveProperty("appClientId");
  });
});
