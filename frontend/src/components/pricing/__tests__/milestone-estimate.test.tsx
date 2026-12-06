import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { MilestoneBar } from "@/components/pricing/MilestoneBar";
import type { PublicVolumeOption } from "@/lib/api-public-pricing";
import he from "@/i18n/he.json";

/** The real Hebrew catalogue, so the copy keys are proven to exist. */
const t = (k: string) => k.split(".").reduce<unknown>((o, p) => (o as Record<string, unknown>)?.[p], he) as string;

const option = (key: string, daily: number, credits: number, amount: string): PublicVolumeOption => ({
  key, channel: "CHAT", dailyVolume: daily, monthlyVolume: daily * 25, additionalCredits: credits,
  additionalPrice: {
    amount, currency: "ILS", formatted: `₪${amount}`,
    base: { amount, currency: "ILS", formatted: `₪${amount}` },
    isEstimatedConversion: false, chargedCurrency: "ILS",
  },
  isDefault: daily === 10, totalChannelCredits: credits,
});
const options = [option("chat_10", 10, 0, "0.00"), option("chat_50", 50, 8000, "200.00")];
/** 1,250 credits, 5 a conversation, 25 days: chat_10 about 10 a day, chat_50 about 74. */
const estimate = (o: PublicVolumeOption) => (o.key === "chat_50" ? 74 : 10);

describe("★★ the volume bar shows the credit estimate for chat (Omer 06.12)", () => {
  it("the headline and every milestone read ~N, never the option's own number", () => {
    render(<MilestoneBar legend="שיחות צ'אט" hint={t("pricing.chatsPerDay")} options={options} value="chat_50" onChange={() => {}} estimate={estimate} t={t} />);
    expect(screen.getAllByText("~74")).toHaveLength(2); // headline + its milestone
    expect(screen.getByText("~10")).toBeInTheDocument();
    expect(screen.queryByText("50")).toBeNull();
    expect(screen.getByText("שיחות ביום")).toBeInTheDocument();
  });

  it("a screen reader hears it as an estimate", () => {
    render(<MilestoneBar legend="שיחות צ'אט" hint={t("pricing.chatsPerDay")} options={options} value="chat_50" onChange={() => {}} estimate={estimate} t={t} />);
    expect(screen.getByRole("slider")).toHaveAttribute("aria-valuetext", "בערך 74 שיחות ביום, +₪200.00 / חודש");
  });

  it("the hint under the full bar says it is an estimate, not a daily limit", () => {
    render(<MilestoneBar legend="שיחות צ'אט" hint={t("pricing.chatsPerDay")} options={options} value="chat_10" onChange={() => {}} estimate={estimate} t={t} />);
    expect(screen.getByText(/הערכה לפי הקרדיטים, לא מגבלה יומית/)).toBeInTheDocument();
  });

  it("without an estimate (voice), the bar keeps the option's volume and plain hint", () => {
    render(<MilestoneBar legend="שיחות קול" hint={t("pricing.perBusinessDay")} options={options} value="chat_50" onChange={() => {}} t={t} />);
    expect(screen.getAllByText("50")).toHaveLength(2);
    expect(screen.queryByText(/~/)).toBeNull();
    expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toMatch(/^50 ליום עסקים/);
    expect(screen.getByText(t("pricing.volumeHint"))).toBeInTheDocument();
  });
});
