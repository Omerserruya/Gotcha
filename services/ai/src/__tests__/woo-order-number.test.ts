/**
 * An order by the number the customer has (2026-11-30, prod, Teva: a 7+ digit order number 404'd and the turn handed
 * over). A custom order-number plugin shows a number that is not the order's id: on a 404 the store's search is asked,
 * and only an order whose own `number` is exactly it is taken.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
// A test store host: the public-URL guard and the read cache are not what this tests.
vi.mock("@chatcenter/shared", async (orig) => ({ ...((await orig()) as any), assertPublicUrl: async () => undefined, getRedis: () => ({ get: async () => null, set: async () => "OK", del: async () => 0, incr: async () => 1, expire: async () => 1, pexpire: async () => 1, eval: async () => 1 }) }));
import { getOrderByIdOrNumber } from "../services/connectors/woocommerce.adapter";

const res = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, headers: new Headers({ "content-type": "application/json" }), text: async () => JSON.stringify(body), json: async () => body }) as any;
const BASE = "https://store.example/wp-json/wc/v3";
afterEach(() => vi.unstubAllGlobals());

describe("★ get_order by id, then by the order's own number", () => {
  it("the id answers: as before, one read", async () => {
    const f = vi.fn(async () => res(200, { id: 501, number: "501", status: "processing" }));
    vi.stubGlobal("fetch", f);
    expect(await getOrderByIdOrNumber("Basic x", BASE, "501")).toMatchObject({ id: 501 });
    expect(f).toHaveBeenCalledTimes(1);
  });
  it("a 404 on the id: the search finds the order whose number is exactly it", async () => {
    const f = vi.fn(async (url: string) => (/\/orders\/2611180/.test(url) ? res(404, { code: "woocommerce_rest_shop_order_invalid_id" }) : res(200, [{ id: 9001, number: "26111801" }, { id: 9002, number: "2611180" }])));
    vi.stubGlobal("fetch", f);
    expect(await getOrderByIdOrNumber("Basic x", BASE, "2611180")).toMatchObject({ id: 9002, number: "2611180" });
    expect(String((f.mock.calls[1] as any)[0])).toContain("/orders?search=2611180");
  });
  it("no exact number: the 404 stands, never a near match", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (/\/orders\/2611180/.test(url) ? res(404, {}) : res(200, [{ id: 9001, number: "26111801" }]))));
    await expect(getOrderByIdOrNumber("Basic x", BASE, "2611180")).rejects.toThrow(/^woocommerce_404/);
  });
  it("any other failure is not retried as a search", async () => {
    const f = vi.fn(async () => res(401, { code: "woocommerce_rest_cannot_view" }));
    vi.stubGlobal("fetch", f);
    await expect(getOrderByIdOrNumber("Basic x", BASE, "2611180")).rejects.toThrow(/^woocommerce_401/);
    expect(f).toHaveBeenCalledTimes(1);
  });
});
