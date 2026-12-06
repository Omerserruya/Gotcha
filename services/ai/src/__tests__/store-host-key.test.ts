/**
 * One store, www or not (2026-11-24, prod Teva Market cmwv3njie: storeUrl https://binyaminamarket.co.il, the Woo plugin
 * sends site www.binyaminamarket.co.il, and the connect answered 409 STORE_NOT_CONNECTED). The same cases as
 * frontend-v2's storeHostKey (Frontend-Team), so both sides agree on what is the same store.
 */
import { describe, it, expect } from "vitest";
import { storeHostKey, sameStoreHost, buildWooProductCard } from "@chatcenter/shared";
import { hostOf, tagUrl } from "../services/commerce-measure/links";
import { productSlug } from "../services/reply-engine/v3/cards";

describe("★ storeHostKey", () => {
  it("the Teva pair, both ways", () => {
    expect(sameStoreHost("https://binyaminamarket.co.il", "www.binyaminamarket.co.il")).toBe(true);
    expect(sameStoreHost("https://www.binyaminamarket.co.il/shop/", "https://binyaminamarket.co.il")).toBe(true);
    expect(storeHostKey("https://www.binyaminamarket.co.il")).toBe("binyaminamarket.co.il");
  });
  it("another subdomain is another store; case does not matter", () => {
    expect(sameStoreHost("https://shop.x.co.il", "https://x.co.il")).toBe(false);
    expect(sameStoreHost("https://WWW.X.co.il", "https://x.co.il")).toBe(true);
  });
  it("ports: the default is dropped, any other stays", () => {
    expect(sameStoreHost("https://x.co.il:443", "https://x.co.il")).toBe(true);
    expect(sameStoreHost("http://x.co.il:80", "http://x.co.il")).toBe(true);
    expect(sameStoreHost("https://x.co.il:8443", "https://x.co.il")).toBe(false);
    expect(storeHostKey("https://www.x.co.il:8443/a")).toBe("x.co.il:8443");
  });
  it("never an empty key that matches another empty one; www. alone is not stripped to nothing", () => {
    expect(storeHostKey("https://www.")).not.toBe("");
    expect(storeHostKey("https://www.")).toBe("www");
    expect(storeHostKey("")).toBe("");
    expect(storeHostKey("ftp://x.co.il")).toBe("");
    expect(storeHostKey("not a url at all")).toBe("");
    expect(sameStoreHost("", "")).toBe(false);
    expect(sameStoreHost("ftp://x.co.il", "ftp://x.co.il")).toBe(false);
  });
});

describe("★ commerce tagging and cards treat www and bare as one store", () => {
  const hosts = new Set([hostOf("https://binyaminamarket.co.il")!]);
  it("a www product link is tagged for a bare store, and the other way", () => {
    expect(tagUrl("https://www.binyaminamarket.co.il/product/x/", hosts, { channel: "WEBCHAT", token: null })).toContain("utm_source=gotcha");
    const wwwHosts = new Set([hostOf("www.binyaminamarket.co.il")!]);
    expect(tagUrl("https://binyaminamarket.co.il/product/x/", wwwHosts, { channel: "WEBCHAT", token: null })).toContain("utm_source=gotcha");
    expect(tagUrl("https://shop.binyaminamarket.co.il/product/x/", hosts, { channel: "WEBCHAT", token: null })).toBeNull();
  });
  it("a card's product page on the www host", () => {
    expect(productSlug("https://www.binyaminamarket.co.il/product/olive-oil/", hosts)).toBe("olive-oil");
  });
});

describe("★ a Woo card keeps the product's own page on the www host", () => {
  it("bare store, www permalink: the page stays; another host: the store's ?p= link", () => {
    const raw = { id: 7, name: "שמן זית", status: "publish", type: "simple", price: "30", regular_price: "30", permalink: "https://www.binyaminamarket.co.il/product/olive-oil/" };
    expect(buildWooProductCard(raw, null, { storeUrl: "https://binyaminamarket.co.il", currency: "ILS" })?.productUrl).toBe("https://www.binyaminamarket.co.il/product/olive-oil/");
    expect(buildWooProductCard({ ...raw, permalink: "https://other.co.il/p/7" }, null, { storeUrl: "https://binyaminamarket.co.il", currency: "ILS" })?.productUrl).toBe("https://binyaminamarket.co.il/?p=7");
  });
});
