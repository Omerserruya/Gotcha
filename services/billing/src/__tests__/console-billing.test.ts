/**
 * Console billing (2026-12-05, Omer): first charge date, annual price, discount window, reminders, the merchant's
 * AI state, and what an edit refuses. Pure functions only; no database.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, prisma: {} };
});

import {
  chargeAmountFor,
  discountedAmountFor,
  israelDate,
  israelEndOfDay,
  resolveTrial,
  validateDiscount,
  editGuard,
  reminderDue,
  sentStagesFor,
  consoleBillingState,
  ConsoleBillingRefusal,
  MAX_TRIAL_DAYS,
} from "../services/console-billing.service";

const code = (fn: () => unknown) => {
  try { fn(); } catch (e) { return e instanceof ConsoleBillingRefusal ? e.code : `other:${(e as Error).message}`; }
  return null;
};

// 10:00 in Israel on 2026-12-05 (winter, UTC+2).
const NOW = new Date("2026-12-05T08:00:00Z");

describe("the charge amount", () => {
  it("monthly is the plan's price", () => {
    expect(chargeAmountFor(499, "MONTHLY", 10)).toBe(499);
  });
  it("annual is 12 months less the annual discount", () => {
    expect(chargeAmountFor(499, "ANNUAL", 10)).toBe(5389.2);
    expect(chargeAmountFor(1990, "ANNUAL", 0)).toBe(23880);
  });
  it("a percent or fixed discount comes off the charge, never below zero", () => {
    expect(discountedAmountFor(5389.2, { type: "PERCENT", value: 20, durationMonths: 12 })).toBe(4311.36);
    expect(discountedAmountFor(499, { type: "FIXED", value: 100, durationMonths: 3 })).toBe(399);
    expect(discountedAmountFor(499, { type: "FIXED", value: 600, durationMonths: 3 })).toBe(0);
    expect(discountedAmountFor(499, null)).toBe(499);
  });
});

describe("the first charge date", () => {
  it("defaults to 14 days, ending 23:59:59 Israel time on the date", () => {
    const t = resolveTrial({}, NOW);
    expect(t.trialDays).toBe(14);
    expect(t.firstChargeDate).toBe("2026-12-19");
    expect(t.trialEndsAt.toISOString()).toBe("2026-12-19T21:59:59.999Z");
    expect(israelDate(t.trialEndsAt)).toBe("2026-12-19");
  });
  it("takes a date and returns the days", () => {
    const t = resolveTrial({ firstChargeAt: "2027-01-15" }, NOW);
    expect(t.trialDays).toBe(41);
    expect(t.firstChargeDate).toBe("2027-01-15");
  });
  it("end of day follows summer time", () => {
    expect(israelEndOfDay("2027-07-01").toISOString()).toBe("2027-07-01T20:59:59.999Z");
  });
  it("0 days charges now", () => {
    const t = resolveTrial({ trialDays: 0 }, NOW);
    expect(t.trialEndsAt.getTime()).toBe(NOW.getTime());
    expect(t.firstChargeDate).toBe("2026-12-05");
  });
  it("refuses a past date, a bad date, disagreeing days and the range", () => {
    expect(code(() => resolveTrial({ firstChargeAt: "2026-12-04" }, NOW))).toBe("first_charge_in_past");
    expect(code(() => resolveTrial({ firstChargeAt: "19/12/2026" }, NOW))).toBe("first_charge_invalid");
    expect(code(() => resolveTrial({ firstChargeAt: "2026-12-19", trialDays: 10 }, NOW))).toBe("trial_dates_disagree");
    expect(code(() => resolveTrial({ firstChargeAt: "2026-12-19", trialDays: 14 }, NOW))).toBeNull();
    expect(code(() => resolveTrial({ trialDays: -1 }, NOW))).toBe("trial_days_out_of_range");
    expect(code(() => resolveTrial({ trialDays: 1.5 }, NOW))).toBe("trial_days_out_of_range");
    expect(code(() => resolveTrial({ trialDays: MAX_TRIAL_DAYS }, NOW))).toBeNull();
    expect(code(() => resolveTrial({ trialDays: MAX_TRIAL_DAYS + 1 }, NOW))).toBe("trial_days_out_of_range");
  });
  it("allows up to 365 days (Omer: room for a long first charge date)", () => {
    expect(MAX_TRIAL_DAYS).toBe(365);
  });
});

describe("the discount", () => {
  it("accepts 1/2/3/6/12 months or forever", () => {
    for (const m of [1, 2, 3, 6, 12, null]) {
      expect(code(() => validateDiscount({ type: "PERCENT", value: 20, durationMonths: m as any }, "MONTHLY", 499))).toBeNull();
    }
    expect(code(() => validateDiscount({ type: "PERCENT", value: 20, durationMonths: 4 as any }, "MONTHLY", 499))).toBe("discount_duration_invalid");
  });
  it("annual takes 12 months or forever only", () => {
    expect(code(() => validateDiscount({ type: "PERCENT", value: 20, durationMonths: 3 }, "ANNUAL", 5389.2))).toBe("discount_duration_invalid_for_annual");
    expect(code(() => validateDiscount({ type: "FIXED", value: 500, durationMonths: 12 }, "ANNUAL", 5389.2))).toBeNull();
    expect(code(() => validateDiscount({ type: "FIXED", value: 500, durationMonths: null }, "ANNUAL", 5389.2))).toBeNull();
  });
  it("percent 1..100 whole; fixed above zero and below the charge", () => {
    expect(code(() => validateDiscount({ type: "PERCENT", value: 0, durationMonths: 1 }, "MONTHLY", 499))).toBe("discount_value_invalid");
    expect(code(() => validateDiscount({ type: "PERCENT", value: 101, durationMonths: 1 }, "MONTHLY", 499))).toBe("discount_value_invalid");
    expect(code(() => validateDiscount({ type: "PERCENT", value: 12.5, durationMonths: 1 }, "MONTHLY", 499))).toBe("discount_value_invalid");
    expect(code(() => validateDiscount({ type: "FIXED", value: 499, durationMonths: 1 }, "MONTHLY", 499))).toBe("discount_value_invalid");
    expect(code(() => validateDiscount({ type: "FIXED", value: 0, durationMonths: 1 }, "MONTHLY", 499))).toBe("discount_value_invalid");
    expect(code(() => validateDiscount({ type: "BOGUS" as any, value: 5, durationMonths: 1 }, "MONTHLY", 499))).toBe("discount_value_invalid");
  });
  it("no discount is null", () => {
    expect(validateDiscount(null, "MONTHLY", 499)).toBeNull();
  });
});

describe("what an edit refuses", () => {
  const end = (d: string) => israelEndOfDay(d);
  it("never wipes a debt", () => {
    expect(code(() => editGuard({ status: "PAST_DUE", currentPeriodEnd: null, chargeDateSetAt: null } as any, end("2027-01-01"), NOW))).toBe("subscription_in_dunning");
    expect(code(() => editGuard({ status: "SUSPENDED", currentPeriodEnd: null, chargeDateSetAt: null } as any, end("2027-01-01"), NOW))).toBe("subscription_in_dunning");
  });
  it("never charges a paid period twice", () => {
    const paid = { status: "ACTIVE", currentPeriodEnd: new Date("2026-12-20T10:00:00Z"), chargeDateSetAt: null } as any;
    expect(code(() => editGuard(paid, end("2026-12-19"), NOW))).toBe("first_charge_before_paid_until");
    expect(code(() => editGuard(paid, end("2026-12-20"), NOW))).toBeNull();
    expect(code(() => editGuard(paid, end("2027-01-15"), NOW))).toBeNull();
  });
  it("a POC, a trial, a canceled sub or none take any valid date", () => {
    expect(code(() => editGuard(null, NOW, NOW))).toBeNull();
    for (const status of ["TRIALING", "CANCELED"]) {
      expect(code(() => editGuard({ status, currentPeriodEnd: new Date("2027-06-01"), chargeDateSetAt: null } as any, NOW, NOW))).toBeNull();
    }
  });
});

describe("reminders", () => {
  const ends = israelEndOfDay("2026-12-19");
  const at = (iso: string) => new Date(iso);
  it("4 days, 1 day and the day itself, at 09:00 Israel time", () => {
    expect(reminderDue({ trialEndsAt: ends, trialDays: null }, false, new Set(), at("2026-12-15T06:59:00Z"))).toBeNull();
    expect(reminderDue({ trialEndsAt: ends, trialDays: null }, false, new Set(), at("2026-12-15T07:00:00Z"))).toBe("4d");
    expect(reminderDue({ trialEndsAt: ends, trialDays: null }, false, new Set(["4d"]), at("2026-12-18T07:00:00Z"))).toBe("1d");
    expect(reminderDue({ trialEndsAt: ends, trialDays: null }, false, new Set(["4d", "1d"]), at("2026-12-19T07:00:00Z"))).toBe("0d");
  });
  it("each stage once, and a missed earlier stage is not sent late", () => {
    expect(reminderDue({ trialEndsAt: ends, trialDays: null }, false, new Set(["4d"]), at("2026-12-16T07:00:00Z"))).toBeNull();
    expect(reminderDue({ trialEndsAt: ends, trialDays: null }, false, new Set(), at("2026-12-19T08:00:00Z"))).toBe("0d");
    expect(reminderDue({ trialEndsAt: ends, trialDays: null }, false, new Set(["0d"]), at("2026-12-19T08:00:00Z"))).toBeNull();
  });
  it("with a card only the day-before notice goes", () => {
    expect(reminderDue({ trialEndsAt: ends, trialDays: null }, true, new Set(), at("2026-12-15T07:00:00Z"))).toBeNull();
    expect(reminderDue({ trialEndsAt: ends, trialDays: null }, true, new Set(), at("2026-12-18T07:00:00Z"))).toBe("1d");
    expect(reminderDue({ trialEndsAt: ends, trialDays: null }, true, new Set(), at("2026-12-19T07:00:00Z"))).toBe("1d");
  });
  it("nothing after the end", () => {
    expect(reminderDue({ trialEndsAt: ends, trialDays: null }, false, new Set(), at("2026-12-20T07:00:00Z"))).toBeNull();
  });
  it("★ a moved date re-arms the reminders: stages are sent per first charge date (Smoovee, 2026-12-14)", () => {
    const moved = israelEndOfDay("2026-12-22");
    const sentFor = (d: Date, stage: string, sentAt: string) => ({ metadata: { stage, hasCard: false, trialEndsAt: d.toISOString() }, at: at(sentAt) });
    const events = [sentFor(ends, "4d", "2026-12-15T07:00:00Z"), sentFor(ends, "1d", "2026-12-18T07:00:00Z"), sentFor(ends, "0d", "2026-12-19T07:00:00Z")];
    expect([...sentStagesFor(events, ends)].sort()).toEqual(["0d", "1d", "4d"]);
    expect(sentStagesFor(events, moved).size).toBe(0);
    expect(reminderDue({ trialEndsAt: moved, trialDays: null }, false, sentStagesFor(events, moved), at("2026-12-18T07:00:00Z"))).toBe("4d");
    expect(reminderDue({ trialEndsAt: moved, trialDays: null }, false, sentStagesFor(events, moved), at("2026-12-22T07:00:00Z"))).toBe("0d");
  });
  it("a reminder written before the date was recorded counts only inside its window for the current date", () => {
    const legacy = (stage: string, sentAt: string) => ({ metadata: { stage, hasCard: false }, at: at(sentAt) });
    // Same date: the 1d sent on 12-18 still counts, so nothing goes twice.
    expect([...sentStagesFor([legacy("1d", "2026-12-18T07:00:00Z")], ends)]).toEqual(["1d"]);
    // The date moved to 12-22 after the 0d of 12-19 went out: it no longer counts.
    const moved = israelEndOfDay("2026-12-22");
    expect(sentStagesFor([legacy("0d", "2026-12-19T07:00:00Z")], moved).size).toBe(0);
    expect(sentStagesFor([{ metadata: { stage: "bogus" }, at: at("2026-12-18T07:00:00Z") }], ends).size).toBe(0);
  });
});

describe("the merchant's AI state", () => {
  const sub = (trialEndsAt: string, console = true) => ({ status: "TRIALING", trialEndsAt: new Date(trialEndsAt), chargeDateSetAt: console ? NOW : null }) as any;
  it("on during a trial, trial_ending within 4 days", () => {
    expect(consoleBillingState(sub("2026-12-30T21:59:59Z"), false, true, NOW).aiState).toBe("on");
    const ending = consoleBillingState(sub("2026-12-07T21:59:59Z"), false, true, NOW);
    expect(ending.aiState).toBe("trial_ending");
    expect(ending.trialDaysLeft).toBe(2);
  });
  it("stopped_trial_ended once the console date passes; never a lock (status only)", () => {
    const s = consoleBillingState(sub("2026-12-04T21:59:59Z"), false, false, NOW);
    expect(s.aiState).toBe("stopped_trial_ended");
    expect(s.trialDaysLeft).toBe(0);
  });
  it("a legacy trial without a console date keeps today's behaviour", () => {
    expect(consoleBillingState(sub("2026-12-04T21:59:59Z", false), false, true, NOW).aiState).toBe("on");
    expect(consoleBillingState(sub("2026-12-04T21:59:59Z", false), false, false, NOW).aiState).toBe("stopped_billing");
    expect(consoleBillingState(sub("2026-12-07T21:59:59Z", false), false, true, NOW).aiState).toBe("on");
  });
  it("gate denials on a paying plan are stopped_billing", () => {
    expect(consoleBillingState({ status: "PAST_DUE", trialEndsAt: null, chargeDateSetAt: null } as any, true, false, NOW).aiState).toBe("stopped_billing");
    expect(consoleBillingState(null, false, true, NOW)).toEqual({ aiState: "on", trialDaysLeft: null, hasCard: false });
  });
});
