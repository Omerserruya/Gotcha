/**
 * The store's shipping rates as a source (2026-11-29, prod NE'A: the price below the free-shipping threshold lives in
 * the store's shipping settings, never in its knowledge, and the turn was handed over).
 */
import { describe, it, expect, afterEach } from "vitest";
import { setWooRequestSeam, wooShippingRates, shippingRatesText } from "../services/connectors/woocommerce.adapter";

const creds = (n: number) => ({ consumerKey: "ck", consumerSecret: "cs", storeUrl: `https://ship${n}.example` });
const method = (o: any) => ({ enabled: true, settings: {}, ...o });

afterEach(() => setWooRequestSeam(null));

describe("wooShippingRates", () => {
  it("★ each zone's enabled methods with their cost and minimum, exactly as the store holds them", async () => {
    const seen: string[] = [];
    setWooRequestSeam(async (_m, url) => {
      seen.push(url);
      if (/\/shipping\/zones$/.test(url)) return [{ id: 1, name: "ישראל" }, { id: 0, name: "Locations not covered by your other zones" }];
      if (/zones\/1\/methods$/.test(url)) return [
        method({ title: "משלוח עד הבית", method_id: "flat_rate", settings: { cost: { value: "30" } } }),
        method({ title: "משלוח חינם", method_id: "free_shipping", settings: { requires: { value: "min_amount" }, min_amount: { value: "399" } } }),
        method({ title: "איסוף עצמי", method_id: "local_pickup", settings: { cost: { value: "" } } }),
        method({ title: "שליח אקספרס", method_id: "flat_rate", enabled: false, settings: { cost: { value: "60" } } }),
      ];
      if (/zones\/1\/locations$/.test(url)) return [{ code: "IL", type: "country" }];
      if (/zones\/0\/methods$/.test(url)) return [];
      return null;
    });
    const zones = await wooShippingRates(creds(1), {});
    expect(zones).toHaveLength(1);
    const text = shippingRatesText(zones!);
    expect(text).toContain("Zone: ישראל (IL)");
    expect(text).toContain("- משלוח עד הבית: cost 30");
    expect(text).toContain("- משלוח חינם: free, for orders from 399");
    expect(text).toContain("- איסוף עצמי: pickup");
    expect(text).not.toContain("60");
    // The "everywhere else" zone has no locations to read.
    expect(seen.some((u) => /zones\/0\/locations/.test(u))).toBe(false);
  });

  it("a store whose shipping cannot be read (no settings access, an error) is null, never a guess", async () => {
    setWooRequestSeam(async () => { throw new Error("woocommerce_401: woocommerce_rest_cannot_view"); });
    expect(await wooShippingRates(creds(2), {})).toBeNull();
    setWooRequestSeam(async (_m, url) => (/\/shipping\/zones$/.test(url) ? [{ id: 3, name: "x" }] : [method({ enabled: false })]));
    expect(await wooShippingRates(creds(3), {})).toBeNull();
    expect(await wooShippingRates({}, {})).toBeNull();
  });
});
