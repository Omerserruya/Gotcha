/**
 * About how many chat conversations a credit allowance lasts (Omer 2026-12-06,
 * Backend 3980334d6): the chat credits over the published credits per
 * conversation, over the business days in a month. The same rule as the
 * billing service's buildEstimate.
 *
 * Always an estimate, never a limit: credits are a monthly pool and may run
 * out on day one. An option's key ("chat_50") is its name, not a promise of 50
 * a day, so no figure here ever reads an option's dailyVolume.
 */

export interface ChatEstimateRatios {
  readonly chatCreditsPerEstimatedConversation: number;
  readonly businessDaysPerMonth: number;
}

export interface ChatEstimate {
  /** Unrounded, for the price per conversation. */
  readonly monthlyExact: number;
  /** Whole conversations a month. */
  readonly monthly: number;
  /** Conversations a business day, to one decimal (as the API rounds it). */
  readonly daily: number;
}

export function chatEstimate(chatCredits: number, ratios: ChatEstimateRatios): ChatEstimate {
  const perConversation = ratios.chatCreditsPerEstimatedConversation;
  const days = ratios.businessDaysPerMonth > 0 ? ratios.businessDaysPerMonth : 1;
  const monthlyExact = perConversation > 0 ? Math.max(0, chatCredits) / perConversation : 0;
  return {
    monthlyExact,
    monthly: Math.round(monthlyExact),
    daily: Math.round((monthlyExact / days) * 10) / 10,
  };
}

/** A catalog plan, as the public page and the billing page both read it. */
interface CatalogLike {
  readonly creditSplit: { readonly chat: number };
  readonly estimate: { readonly ratios: ChatEstimateRatios };
}

/** The estimate a plan gives with a chat option chosen (null: the plan's own credits). */
export function optionChatEstimate(
  plan: CatalogLike,
  option: { readonly additionalCredits: number } | null,
): ChatEstimate {
  return chatEstimate(plan.creditSplit.chat + (option?.additionalCredits ?? 0), plan.estimate.ratios);
}

/**
 * The same figure on the admin plans page, where a plan carries its own ratio
 * or follows the global one, and its chat credits are what voice leaves. Null
 * while no ratio is known (the estimation configs are still loading).
 */
export function adminOptionEstimate(
  plan: {
    readonly includedCredits: number;
    readonly voiceCredits: number;
    readonly estimation: ChatEstimateRatios | null;
  },
  option: { readonly additionalCredits: number },
  global: { readonly chat: number | null; readonly days: number | null },
): number | null {
  const perChat = plan.estimation?.chatCreditsPerEstimatedConversation ?? global.chat;
  const days = plan.estimation?.businessDaysPerMonth ?? global.days;
  if (perChat == null || days == null) return null;
  const planChat = Math.max(0, plan.includedCredits - plan.voiceCredits);
  return chatEstimate(planChat + option.additionalCredits, {
    chatCreditsPerEstimatedConversation: perChat,
    businessDaysPerMonth: days,
  }).daily;
}
