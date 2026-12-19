/**
 * The authorize URL's scopes per app (2026-12-06): the official app always asks for SHOPIFY_OAUTH_SCOPES; a custom app
 * asks for the same less SHOPIFY_CUSTOM_APP_SCOPE_EXCLUDE (a protected scope its new version leaves out).
 */
import { describe, it, expect } from "vitest";
import { shopifyOAuthScopesFor, SHOPIFY_OAUTH_SCOPES } from "../services/shopify-connection-link.service";

describe("shopifyOAuthScopesFor", () => {
  it("the official app, and a custom app with nothing excluded: the full list", () => {
    expect(shopifyOAuthScopesFor("official", { SHOPIFY_CUSTOM_APP_SCOPE_EXCLUDE: "read_all_orders" })).toBe(SHOPIFY_OAUTH_SCOPES);
    expect(shopifyOAuthScopesFor("custom", {})).toBe(SHOPIFY_OAUTH_SCOPES);
    expect(shopifyOAuthScopesFor("custom", { SHOPIFY_CUSTOM_APP_SCOPE_EXCLUDE: " , " })).toBe(SHOPIFY_OAUTH_SCOPES);
  });
  it("a custom app: the excluded scopes left out, the rest in order", () => {
    const out = shopifyOAuthScopesFor("custom", { SHOPIFY_CUSTOM_APP_SCOPE_EXCLUDE: "read_all_orders, write_returns" }).split(",");
    expect(out).not.toContain("read_all_orders");
    expect(out).not.toContain("write_returns");
    expect(out).toContain("read_orders");
    expect(out).toEqual(SHOPIFY_OAUTH_SCOPES.split(",").filter((x) => x !== "read_all_orders" && x !== "write_returns"));
  });
});
