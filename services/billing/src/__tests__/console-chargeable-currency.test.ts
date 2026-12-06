/**
 * The console's currency check (2026-12-06, prod: every ai_workforce edit refused currency_not_chargeable): a price is
 * chargeable when iCount takes its currency (ILS) or the payment path converts it now (USD at an approved rate).
 */
import { describe, it, expect, vi } from "vitest";

const convert = vi.fn();
vi.mock("../services/payment-quote.service", () => ({ convertForCharge: (i: any) => convert(i) }));
vi.mock("@chatcenter/shared", () => ({ prisma: {}, rolloverIncludedOnce: vi.fn() }));

import { chargeableCurrency } from "../services/console-billing.service";

describe("chargeableCurrency", () => {
  it("ILS: chargeable, no conversion asked", async () => {
    convert.mockReset();
    expect(await chargeableCurrency("ILS", "350.00")).toBe(true);
    expect(convert).not.toHaveBeenCalled();
  });
  it("USD: chargeable when the payment path converts it, with the price as the amount", async () => {
    convert.mockReset().mockResolvedValue({ chargeAmount: 355.1 });
    expect(await chargeableCurrency("usd", "97.00")).toBe(true);
    expect(convert.mock.calls[0][0]).toMatchObject({ commercialAmount: 97, commercialCurrency: "USD" });
  });
  it("no approved rate (the conversion refuses): not chargeable", async () => {
    convert.mockReset().mockRejectedValue(new Error("no_active_rate"));
    expect(await chargeableCurrency("USD", "97.00")).toBe(false);
  });
});
