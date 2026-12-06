import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { adminOptionEstimate, chatEstimate, optionChatEstimate } from "@/lib/chat-estimate";

const read = (rel: string) => readFileSync(join(__dirname, "../..", rel), "utf8");

/** AI Workforce v4 as Omer priced it (06.12): 1,250 credits, 5 a conversation, 25 business days. */
const ratios = { chatCreditsPerEstimatedConversation: 5, businessDaysPerMonth: 25 };

describe("★★ a chat estimate is the credits over the ratio, never an option's number (Omer 06.12)", () => {
  it.each([
    [1250, 250, 10],
    [4250, 850, 34],
    [9250, 1850, 74],
    [19250, 3850, 154],
    [39250, 7850, 314],
  ])("%i credits are about %i a month, %i a day", (credits, monthly, daily) => {
    expect(chatEstimate(credits, ratios)).toMatchObject({ monthly, daily });
  });

  it("rounds a day to one decimal, as the API does", () => {
    expect(chatEstimate(750, { chatCreditsPerEstimatedConversation: 8, businessDaysPerMonth: 25 })).toEqual({
      monthlyExact: 93.75,
      monthly: 94,
      daily: 3.8,
    });
  });

  it("no ratio is no estimate, never Infinity", () => {
    expect(chatEstimate(1250, { chatCreditsPerEstimatedConversation: 0, businessDaysPerMonth: 25 })).toMatchObject({
      monthly: 0,
      daily: 0,
    });
    expect(chatEstimate(1250, { chatCreditsPerEstimatedConversation: 5, businessDaysPerMonth: 0 }).daily).toBe(250);
  });

  it("a catalog option adds its credits to the plan's chat split", () => {
    const plan = { creditSplit: { chat: 1250 }, estimate: { ratios } };
    expect(optionChatEstimate(plan, { additionalCredits: 8000 }).daily).toBe(74);
    expect(optionChatEstimate(plan, null).daily).toBe(10);
  });

  describe("the admin plans page", () => {
    const plan = { includedCredits: 1250, voiceCredits: 0, estimation: null };
    it("follows the global ratio when the plan has none", () => {
      expect(adminOptionEstimate(plan, { additionalCredits: 8000 }, { chat: 5, days: 25 })).toBe(74);
    });
    it("a plan's own ratio wins over the global one", () => {
      const own = { ...plan, estimation: { chatCreditsPerEstimatedConversation: 10, businessDaysPerMonth: 25 } };
      expect(adminOptionEstimate(own, { additionalCredits: 8000 }, { chat: 5, days: 25 })).toBe(37);
    });
    it("chat credits are what voice leaves", () => {
      const both = { ...plan, includedCredits: 6250, voiceCredits: 5000 };
      expect(adminOptionEstimate(both, { additionalCredits: 0 }, { chat: 5, days: 25 })).toBe(10);
    });
    it("no ratio known yet is null, not a guess", () => {
      expect(adminOptionEstimate(plan, { additionalCredits: 0 }, { chat: null, days: 25 })).toBeNull();
      expect(adminOptionEstimate(plan, { additionalCredits: 0 }, { chat: 5, days: null })).toBeNull();
    });
  });
});

describe("★ every chat figure on these screens is the estimate", () => {
  it("the billing plan page's chat chips read the estimate; voice keeps its volume", () => {
    const page = read("app/settings/billing/plan/page.tsx");
    expect(page).toMatch(
      /label=\{t\("settings\.billing\.pricing\.chatVolume"\)\}\s*hint=\{t\("settings\.billing\.pricing\.estimateHint"\)\}\s*options=\{activePlan\.chatOptions\}\s*estimate=\{\(o\) => optionChatEstimate\(activePlan, o\)\.daily\}/,
    );
    expect(page).toMatch(/label=\{t\("settings\.billing\.pricing\.voiceVolume"\)\}\s*hint=\{t\("settings\.billing\.pricing\.perBusinessDay"\)\}\s*options=\{activePlan\.voiceOptions\}\s*value/);
    expect(page).toContain('t("settings.billing.pricing.aboutPerDay").replace("{count}", estimate(o).toLocaleString())');
  });

  it("the admin plans page names a chat option by its key and shows the estimate", () => {
    const page = read("app/system/plans/page.tsx");
    expect(page).toMatch(/\{o\.key\} · \{\(\(\) => \{\s*const n = optionEstimate\(p, o, \{ chat: globalChatRatio, days: globalBusinessDays \}\)/);
    expect(page).not.toMatch(/Advertised|impliedRatioFor/);
  });

  it("both public bars pass chat the estimate, and the voice bars do not", () => {
    for (const f of ["components/pricing/PlanGrid.tsx", "components/pricing/VolumeConfigurator.tsx"]) {
      const code = read(f);
      expect(code.match(/estimate=\{\(o\) => optionChatEstimate\(plan, o\)\.daily\}/g), f).toHaveLength(1);
      expect(code, f).toMatch(/hint=\{t\("pricing\.chatsPerDay"\)\}\s*estimate=/);
    }
  });
});
