/**
 * Reply engine v2: one turn, end to end. See contract.ts and
 * docs/architecture/reply-engine-v2.md.
 */
import { examplesFromVoice, voiceMedianWords, voiceGreetingShare } from "../historical-intelligence/voice-examples";
import { prisma, recordUnansweredQuestion, readDurableSetting } from "@chatcenter/shared";
import { generateResponse, platformPaidScope } from "../ai.service";
import { resolveAgentModel } from "../../lib/agent-model";
import { loadRecentHistory, historyChatMessages, earlierNote, isPersonOutbound } from "../conversation-history.service";
import { getCompanyContext } from "../company-context.service";
import { prepareShopifyTurn } from "../shopify-chat-turn.service";
import { prepareWebchatCommerceTurn, webchatStorefrontBlock, WOO_COMPLEMENTARY_TOOL, wooComplementaryProducts, claimCrossSell, releaseCrossSell, customerSearchQuery, baseSizesAsked, conversationAudience, carriedColour } from "../woo-chat-turn.service";
import { genericStoreQuery } from "../connectors/woocommerce.adapter";
import { computeCalendarCapability } from "../calendar-capability.service";
import { makeScheduleMeetingHandler, makeCheckAvailabilityHandler, makeRescheduleMeetingHandler, makeCancelMeetingHandler, resolveActiveBooking } from "../schedule-handler.service";
import { executeCustomApiTool } from "../connectors/custom-api.service";
import { executeAdapterTool } from "../connectors/integration-framework";
import { enrichProductSearchArgs, isComplementaryTool, complementaryAnchorAllowed, isProductSearchTool } from "../discovery-integration.service";
import { resolveProductRef, salePriceLine } from "../product-search.service";
import { retrieveRelevantChunks, buildKnowledgeContext, lexicalKnowledge, mergeKnowledge, knowledgeLimit, documentAddress } from "../knowledge.service";
import { humanizeReply } from "../reply-style";
import { takeShowLine, ungroundedPrices, stripPrices, asksSomething, styleCustomerAddress } from "../reply-style-check.service";
import { skillApprovalReason } from "../skill-runtime.service";
import { getCrmAdapter } from "../connectors/crm-adapter-resolver";
import { invalidateCrmPrefetch } from "../crm-prefetch.service";
import { assertOrderTargetMatchesTurn, isOrderStateChangingTool } from "../order-reference.service";
import type { AIBotReplyResult } from "../ai-bot.service";
import type { Claim, EngineTurnTrace, ModelTurnOutput, OfferedItem, ProductIdOrigin, ReplyEngineMode, StateLane } from "./contract";
import { engineConfig } from "./flags";
import { endMarkFact, customerEnded, quietCloseRuns, closeCallRefusal, closeWasDeferred, closeHeldBack } from "./end-mark";
import { ENDED_FACT, BOT_IDLE_KEY, botIdleDefaultOn } from "@chatcenter/shared/src/lib/bot-idle";
import { loadState, mergeState, saveState, saveSummary, renderState, isTeamPromise, TEAM_OPEN_MS, CANNED_SENT_FACT, SAFETY_FACT, SEARCH_FAIL_FACT, INACTIVE_ORDERS_FACT } from "./state";
import { loadEngineSkills, splitInline } from "./skills";
import { buildSurface } from "./surface";
import { buildStablePrefix, buildTurnPart, ENGINE_PROMPT_VERSION } from "./prompt";
import { readOwnerRules, ownerRuleCounts, hasOwnerRules, citesOwnerHandover, neverSaid, ownerAddressForm } from "./owner-rules";
import { relevanceGateMode, relevanceForTurn } from "./relevance-gate";
import { autoReply, oneTimeCode, sellerPitch, storyMentionOnly } from "../conversation-relevance.service";
import { relevanceChannel } from "@chatcenter/shared/src/lib/conversation-relevance";
import { relevanceClassifyEnabled } from "@chatcenter/shared";
import { newTurnTools, runToolRound, lookupExtraMs, LOOKUP_MS, ORDER_READ as ORDER_READ_TOOL, type ModelToolCall, type RunnerEnv } from "./tools";
import { notProductMatter, nothingNewFromCustomer, asksAboutProduct, ofHerKindStrict, sameAcrossLanguages, infoQuestion, knowledgeSpeaksTo, sharedTitleNounOk, teamPassIn, discoveryState, withoutHeldTools, heldReplyLeaks, HELD_TOOL, claimsTeam, withoutTeamClaims, saysNotKnown, passCovered, answerOnly, shortFollowUp, actionWanted, checkoutOnly, productFactQuestion, withoutUnaskedNotKnown, productInterest, withoutInventedOfferQuestion, noteOrThanks, addressedToTeam, automatedInbound, MODEL_SAYS_AUTOMATED, endsWithCannedTeamLine, inactiveOrdersIn, ackOnly, picksProduct, paymentProblem, productAskNow, dropPersonPromises, removeTeamLines, normalizeQuotes, gate1, gate3, correctionNote, safeFallback, groundedProductFallback, needlessHandoff, cleanStyle, factualProblems, isCannedTeamLine, tooThin, stripFactProblems, stripForeignScript, autoLookups, notFoundReply, normalizeDashes, promisesPerson, ignoredYes, noInfo, teamLineIn, safetyCase, statusAsk, hasStopUse, safetyWord, customerDescribesUse, stripDirectives, orderTurn, dropDanglingPrice, fixNearTitles, holdingItem, holdReply, bringsDetails, aboutHeld, dropUnaskedName, signedNames, customerAck, proceduralAsk, THANKS_REPLY_HE, THANKS_REPLY_EN, refuseWrite, paymentMethodFailure, cutPaymentFailure, fixListCount, repairUrls, spaceSentences, joinKept, offTopicHoldReply, howToLink, returnRequest, FAILURE_TOLD, gaveReason, dropSentencesMatching, asksReasonRe, namedOnce, asksOtherTopic, headNoun, ofNoun, deviceFitAsk, offeredPerson, unansweredItems, restockAsk, repeatsQuestion, productsOfNoun, dropOrphanConditional, RETURNS_WORK_RE, NO_INFO_RE, dropSentencesBy, imperativeAsk, ADDED_CLAIM, sizedItems, smallestFitting, sizePair, namesItem, apologyOnly, padsFromText, howToSafetyAsk, padLabel, noHowToInfo, nounKeys, padName, dropBrokenFragments, SILENCE_PROMISE, returnSteps, returnHowToAsk, isReturnSubject, wantsItSettled, HOLD_SETTLED_HE, HOLD_SETTLED_EN, SETTLED_NOTE, nameSizeLines, colourList, referredCandidates, focusTitle, nonProductAsk, fixCardCount, dropOrphanAlso, videoAsk, storeQueryOf, caveatHolds, fitNotStated, attributeOnlyAsk, fallbackQueryOf, describingWord, cleanStoreQuery, storeQueryWords } from "./gates";

export interface EngineTurnOpts {
  tenantId: string;
  conversationId: string;
  aiAgentId: string;
  incomingMessage: string;
  closedHours?: { nextOpeningIso: string | null; timezone: string; nextOpeningText?: { en?: string; he?: string } | null };
  sandbox?: { enabled: true; writes: "safe" | "real" };
  /** Replay a past turn: history is cut at this message (nothing after it is visible); lane "replay". */
  /**
   * judgeOnly (replay --judge only, never live): the turn a person at the business answered, replayed so the blind
   * judge can compare; the engine answers it although a person wrote here in the last 24 h (the person_recent gate).
   */
  replay?: { asOf: Date; messageId: string; judgeOnly?: boolean };
}

const HEB = /[֐-׿]/;

// Any message that is wholly an adapter placeholder ("[Image]", "[Unknown message]", "[Shared location: ...]"): no
// words of the customer's (2026-11-26, prod Teva IG: "[Unknown message]" read as English, the hand-over line went out
// in English to a Hebrew business).
const MEDIA_ONLY = /^\s*\[[^\]]*\]\s*$/;
const LATIN_WORD = /[A-Za-z]{2,}/;

/**
 * The conversation's language: the customer's own recent words decide. Words
 * with no language in them ("[Image]", an order number, "ok") do not: then the
 * whole conversation does, ours included (prod replay 2: a Hebrew chat whose last
 * messages were photos and a number got an English fallback).
 */
// An email address or a link is in Latin letters whatever language she writes in (2026-12-05, prod replay of 3ddf8819b,
// Smoovee: an order number twice, a phone, then her email; the Hebrew conversation was read as English and handed over
// as "not in the customer's language").
const NOT_WORDS = /[^\s@]+@[^\s@]+\.[^\s@]+|https?:\/\/\S+|\bwww\.\S+/gi;
const latinWords = (t: string) => LATIN_WORD.test(String(t ?? "").replace(NOT_WORDS, " "));
export function conversationLocale(inbound: string[], outbound: string[] = [], fallback: "he" | "en" = "en"): "he" | "en" {
  const words = inbound.filter((m) => !MEDIA_ONLY.test(String(m ?? ""))).slice(-4).join(" ");
  if (HEB.test(words)) return "he";
  if (latinWords(words.replace(/\bok\b/gi, ""))) return "en";
  // No words anywhere: the business's own language (the caller's), not English by default.
  if ([...inbound, ...outbound].some((m) => HEB.test(String(m ?? "")))) return "he";
  return [...inbound, ...outbound].some((m) => !MEDIA_ONLY.test(String(m ?? "")) && latinWords(String(m ?? ""))) ? "en" : fallback;
}

/**
 * What legacy adds to every store search and v2 did not (prod replay 5: a pad
 * narrower than the appliance, a second appliance's size ignored):
 *   - every base size the customer gave, one per appliance (fits_cm_all); the
 *     store then returns, per size, what fits it, or the largest marked too_small;
 *   - the customer's own Hebrew words when the model searched in Latin or vaguely;
 *   - who they are shopping for, and a colour a refinement left unsaid.
 * Sizes are read from this message and the customer's last few (a size given
 * three messages ago still holds).
 */
const ITEM_STOP = new Set(["יש", "לכם", "לך", "אני", "מחפש", "מחפשת", "מחפשים", "רוצה", "רוצים", "צריך", "צריכה", "אפשר", "גם", "עוד", "את", "של", "עם", "על", "בשביל", "למכשיר", "מכשיר", "שלי", "שלנו", "איזה", "איזו", "מה", "האם", "היי", "שלום", "תודה", "בבקשה", "משהו", "כזה", "כזו"]);
const itemWords = (t: string) => (String(t ?? "").match(/[\u0590-\u05FF]{3,}/g) ?? []).filter((w) => !ITEM_STOP.has(w));
const itemStem = (w: string) => (w.length > 3 && /^[הובלמשכ]/.test(w) ? w.slice(1) : w);
/** The first content word of the customer's message: the item they named. */
export const namedItem = (incoming: string) => itemWords(incoming)[0] ?? "";
/** The customer named an item (a Hebrew noun) that the model's query does not contain. */
export function namesOtherItem(incoming: string, query: string): boolean {
  // Only a message that asks for an item ("והמחיר?" names none).
  if (!/(?<![\u0590-\u05FF])(?:יש\s+לכם|יש\s+לך|מחפש|מחפשת|מחפשים|רוצה|רוצים|צריך|צריכה|אפשר\s+לקבל|אפשר\s+להזמין)(?![\u0590-\u05FF])/u.test(incoming ?? "")) return false;
  const theirs = itemWords(incoming).map(itemStem);
  if (!theirs.length) return false;
  const mine = itemWords(query).map(itemStem);
  return !theirs.some((w) => mine.some((m) => m.includes(w) || w.includes(m)));
}

export function withCustomerSearchFacts(args: Record<string, any>, history: any[], incoming: string): Record<string, any> {
  let out = { ...args };
  const inbound = history.filter((m: any) => m?.direction === "INBOUND");
  if (!/[\u0590-\u05FF]/.test(String(out.query ?? "")) || genericStoreQuery(out.query)) {
    const own = customerSearchQuery(history, incoming, out.query);
    if (own && /[\u0590-\u05FF]/.test(own)) out.customer_query = own;
  } else if (typeof out.query === "string" && namesOtherItem(incoming, out.query)) {
    // The customer named an item and the model searched another (prod replay 7): their noun goes first.
    out.query = `${namedItem(incoming)} ${out.query}`.slice(0, 120);
  }
  if (out.fits_cm == null && out.fits_cm_all == null) {
    const seen = new Set<string>();
    const sizes: Array<[number, number]> = [];
    const recent = [...inbound.slice(-6).map((m: any) => String(m.body ?? "")), incoming];
    for (const text of recent) for (const s of baseSizesAsked([], text)) {
      const k = s.join("x");
      if (!seen.has(k)) { seen.add(k); sizes.push(s); }
    }
    if (sizes.length) out = { ...out, fits_cm: sizes[0], fits_cm_all: sizes.slice(-4) };
  }
  if (out.audience == null) {
    const audience = conversationAudience(history, incoming);
    if (audience) out.audience = audience;
  }
  if (typeof out.query === "string") {
    const colour = carriedColour(history, incoming, out.query);
    if (colour) out.query = `${colour} ${out.query}`;
  }
  return out;
}

/** The query-side facts of withCustomerSearchFacts (the named item, a carried colour), for a store whose search takes a query only. */
export function withCustomerQueryWords(args: Record<string, any>, history: any[], incoming: string): Record<string, any> {
  let out = { ...args };
  if (typeof out.query !== "string" || !out.query.trim()) return out;
  if (namesOtherItem(incoming, out.query)) out.query = `${namedItem(incoming)} ${out.query}`.slice(0, 120);
  const colour = carriedColour(history, incoming, out.query);
  if (colour) out = { ...out, query: `${colour} ${out.query}` };
  return out;
}

/** A product named instead of keyed: the same store's own search, by that name. */
export function storeSearchByName(toolFunctionName: string, name: string, locale: string): { tool: string; args: Record<string, unknown> } | null {
  const q = String(name ?? "").slice(0, 80);
  if (/^woocommerce\./.test(toolFunctionName)) return { tool: "woocommerce.list_products", args: { query: q, per_page: 5, lang: locale } };
  if (/^shopify\./.test(toolFunctionName)) return { tool: "shopify.search_products", args: { query: q, limit: 5 } };
  return null;
}

/**
 * "My orders" are the ones the channel proves: a phone or an email the customer
 * typed is not proof, and the guard refused every such lookup (prod replay 5, 9
 * refusals). Without them the guard supplies the customer's own; with none the
 * adapter refuses (phone_email_or_customer_id_required), never lists all orders.
 */
export function scrubOrderSelectors(toolFunctionName: string, args: Record<string, any>): Record<string, any> {
  if (toolFunctionName !== "woocommerce.list_customer_orders") return args;
  const { phone: _p, email: _e, customer_id: _c, ...rest } = args ?? {};
  return rest;
}

/**
 * The orders came from the number the customer writes from, not the one they
 * typed (prod replay 6, Smoovee: the order WAS theirs, and the reply called it a
 * mismatch with the number they gave, opened a team check and repeated it seven
 * times). The model is told what the lookup used.
 */
/**
 * Replay only: the store answers with TODAY's orders, so an order created after
 * the replayed message did not exist yet (prod replay 7: a shipment and a
 * re-order's payment from later). Created after asOf: gone from a list, "not
 * found" for one order. An order's status is still today's (Woo keeps no
 * history of it); the replay report should not rate order-status turns.
 */
// The order reads of both stores (Shopify parity, 2026-11-17).
const ORDER_READ = /^(?:woocommerce\.(?:get_order|list_customer_orders|list_orders)|shopify\.(?:get_order|order_lookup|get_orders|search_orders|get_customer_orders|find_latest_order))$/;
const SINGLE_ORDER = /^(?:woocommerce\.get_order|shopify\.(?:get_order|order_lookup|find_latest_order))$/;
/** Why an order read is refused on this turn, or null (prod rating 2026-11-17: orders volunteered on a "thanks"). */
/** The order read the engine runs before the model, at most this long (the store's own search is the slow part). */
export const PRELOAD_ORDERS_MS = 6000;

/**
 * The order tool to read before the model, or null: an order turn (refuseOrderRead lets it), the store's
 * customer-order tool on the surface, and a customer the store can find without asking (a WhatsApp phone, or a known
 * email). Smoovee 2026-11-24: left to the model, the lookup was not made and her order numbers were asked for.
 */
export function preloadOrderTool(surfaceNames: string[], incoming: string, history: any[], who: { channel: string; email?: string | null }): string | null {
  const tool = surfaceNames.find((n) => n === "woocommerce.list_customer_orders" || n === "shopify.find_latest_order") ?? null;
  if (!tool) return null;
  // Before the model, only for a message that is itself about an order (never volunteered on a follow-up "thanks").
  if (refuseOrderRead(tool, incoming, history, false)) return null;
  const identifiable = /^WHATSAPP$/i.test(who.channel) || !!String(who.email ?? "").trim();
  return identifiable ? tool : null;
}

export function refuseOrderRead(toolFunctionName: string, incoming: string, history: any[], conversation = true): string | null {
  if (!ORDER_READ.test(toolFunctionName)) return null;
  const lastOut = [...(history ?? [])].reverse().find((m: any) => m?.direction === "OUTBOUND")?.body ?? null;
  // Order talk already on in the conversation counts (2026-12-06): a follow-up need not repeat the word "order".
  return orderTurn(incoming, lastOut, conversation ? history : undefined) ? null : "not_asked: the customer's message is not about an order or a payment; do not look up or mention orders";
}
export function ordersAsOf(toolFunctionName: string, result: any, asOf: Date): any {
  if (!ORDER_READ.test(toolFunctionName) || !result?.ok) return result;
  // Woo's local time without a zone is UTC in _gmt; Shopify's created_at carries its zone.
  const created = (o: any) => Date.parse(String(o?.date_created_gmt ?? o?.date_created ?? o?.created_at ?? o?.createdAt ?? "").replace(/(\d{2}:\d{2}:\d{2})$/, "$1Z"));
  const later = (o: any) => { const t = created(o); return Number.isFinite(t) && t > asOf.getTime(); };
  if (Array.isArray(result.result)) return { ...result, result: result.result.filter((o: any) => !later(o)) };
  if (result.result && typeof result.result === "object" && later(result.result)) return { ok: false, failure: "refused", reason: "order_not_found: no such order" };
  return result;
}

/**
 * A cancelled, failed or refunded order is not the customer's order to talk about as
 * if it were live (prod replay 9: a cancelled order given as "your order number").
 * Each such order is marked, and the result says how to speak of it.
 */
const INACTIVE = new Set(["cancelled", "canceled", "failed", "refunded", "voided", "trash"]);
// Woo's status; Shopify's cancelled_at and financial status.
const inactiveWhy = (o: any): string | null => {
  if (!o || typeof o !== "object") return null;
  if (INACTIVE.has(String(o.status ?? "").toLowerCase())) return String(o.status);
  if (o.cancelled_at || o.cancelledAt) return "cancelled";
  const fin = String(o.financial_status ?? o.displayFinancialStatus ?? "").toLowerCase();
  return fin === "refunded" || fin === "voided" ? fin : null;
};
export function labelInactiveOrders(toolFunctionName: string, result: any): any {
  if (!ORDER_READ.test(toolFunctionName) || !result?.ok) return result;
  const mark = (o: any) => { const why = inactiveWhy(o); return why ? { ...o, inactive: `${why}: not an active order` } : o; };
  const list = Array.isArray(result.result) ? result.result.map(mark) : mark(result.result);
  const any = Array.isArray(list) ? list.some((o: any) => o?.inactive) : !!list?.inactive;
  return any
    ? { ...result, result: list, note: "An order marked inactive (cancelled, failed or refunded) is not active: never present it as the customer's order or give its number as theirs; say it was cancelled (or failed, or refunded), and use an active order if there is one." }
    : result;
}

/**
 * A single order the guard let through IS this customer's (it matched the number or the
 * email they write from). Prod replay 12: in get_order turns the reply still said "the
 * numbers differ" after the customer had typed another one.
 */
export function ownOrderNote(toolFunctionName: string, result: any): any {
  if (!SINGLE_ORDER.test(toolFunctionName) || !result?.ok || !result.result || Array.isArray(result.result)) return result;
  return { ...result, note: [result.note, "This order is confirmed as this customer's own (it matches the number or email they are writing from). Never tell them a number differs or does not match; a number they typed elsewhere does not matter."].filter(Boolean).join(" ") };
}

/** The model passed a phone, email or customer id to "my orders", which the scrub drops. */
export function droppedOrderSelectors(toolFunctionName: string, args: Record<string, any>): boolean {
  return toolFunctionName === "woocommerce.list_customer_orders" && ["phone", "email", "customer_id"].some((k) => args?.[k] != null && args[k] !== "");
}

export function withOwnNumberNote(result: any): any {
  if (!result || result.ok !== true) return result;
  const found = Array.isArray(result.result) ? result.result.length : null;
  return {
    ...result,
    note: found
      ? "These orders are registered on the number the customer is writing from (looked up by it, not by a number they typed). That is their own order: say it is registered on the number they are writing from (\"ההזמנה רשומה על המספר שממנו כותבים אלינו\"). It is not a mismatch; do not ask the team to check it."
      : "Nothing is registered on the number the customer is writing from. A number they typed is not used to look orders up: ask for the order number.",
  };
}

/**
 * The products a text-channel reply means: its card keys, a key in the text, a
 * title it names; else, when it presents products ("הנה", "יש לנו"), the first
 * three in stock. Exact store fields only; one the reply already links is skipped.
 */
// Function words only. What is NOT distinctive in a store's titles (its brand, the word
// every product shares) is computed from this turn's titles (commonTitleWords), never listed.
const TITLE_STOP = new Set(["של", "עם", "על", "או", "for", "the", "and", "with", "of"]);
const titleWords = (t: string, common: Set<string> = new Set()) => (String(t ?? "").toLowerCase().match(/\p{L}{3,}|\d+(?:[*x×]\d+)?/gu) ?? []).filter((w) => !TITLE_STOP.has(w) && !common.has(w));
/** Words in at least half of the titles (two or more): a brand or the category, shared by all. */
export function commonTitleWords(titles: string[]): Set<string> {
  const list = titles.filter(Boolean);
  if (list.length < 2) return new Set();
  const n = new Map<string, number>();
  for (const t of list) for (const w of new Set(titleWords(t))) n.set(w, (n.get(w) ?? 0) + 1);
  return new Set([...n].filter(([w, k]) => k >= 2 && k >= list.length / 2 && !/^\d/.test(w)).map(([w]) => w));
}
/** The text names this product: its whole title, two of its distinctive words, or its size. */
export function namesTitle(prose: string, title: string, common: Set<string> = new Set(), whole = false): boolean {
  if (prose.includes(title)) return true;
  const text = String(prose ?? "").toLowerCase();
  const words = titleWords(title, common);
  const size = words.find((w) => /\d+[*x×]\d+/.test(w));
  if (size && new RegExp(size.replace(/[*x×]/, "\\s*[*x×]\\s*")).test(text)) return true;
  // Whole only: two words of the title are no name.
  if (whole) return false;
  return words.filter((w) => !/^\d+$/.test(w) && text.includes(w)).length >= 2;
}
/** The text speaks of specific products (a distinctive title word) even if none matches fully: no generic list then. */
function namesAnyProductWord(prose: string, candidates: any[], common: Set<string> = new Set()): boolean {
  const text = String(prose ?? "").toLowerCase();
  return candidates.some((c) => titleWords(c?.title, common).some((w) => w.length >= 4 && !/^\d+$/.test(w) && text.includes(w)));
}

export function textProductList(o: ModelTurnOutput, prose: string, candidates: any[], locale: "he" | "en"): { text: string; keys: string[] } | null {
  if (!candidates.length) return null;
  const n = new Set<number>();
  for (const k of [...(o.cards ?? []), ...(String(o.reply ?? "").match(/PRODUCT_\d+/gi) ?? [])]) {
    const i = Number(/PRODUCT_(\d+)/i.exec(k)?.[1]);
    if (i >= 1 && i <= candidates.length) n.add(i);
  }
  // A title named exactly, or by its distinctive words (two of them, or a size like "34*38"):
  // the list is exactly the products the text names (prod replay 8: the text named A and B, the list added C).
  const common = commonTitleWords(candidates.map((c) => String(c?.title ?? "")));
  candidates.forEach((c, i) => { if (c?.title && namesTitle(prose, c.title, common)) n.add(i + 1); });
  if (!n.size && /(?<![\u0590-\u05FF])(?:הנה|יש\s+לנו|יש\s+כמה|אפשרויות|מתאים|מתאימים)(?![\u0590-\u05FF])|\b(?:here (?:are|is)|we have|options|fits)\b/iu.test(prose) && !namesAnyProductWord(prose, candidates, common)) {
    candidates.forEach((c, i) => { if (n.size < 3 && c?.title && c.inventoryState !== "out_of_stock") n.add(i + 1); });
  }
  // Never twice: a product the text already lists as a line of its own (a fallback's bullets) is not listed again.
  const listedInText = (t: string) => new RegExp(`(?:^|\\n)\\s*[•\\-*]\\s*${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(prose);
  const chosen = [...n].slice(0, 3).map((i) => ({ i, c: candidates[i - 1] })).filter((x) => x.c?.title && !(x.c.url && prose.includes(x.c.url)) && !listedInText(String(x.c.title)));
  if (!chosen.length) return null;
  const cur = (c: any) => (c.currency === "ILS" || !c.currency ? "₪" : `${c.currency} `);
  const lines = chosen.map(({ c }) => [
    c.title,
    c.priceOnSite ? (locale === "he" ? "המחיר באתר" : "price on the site") : c.price != null ? `${cur(c)}${c.price}` : null,
    c.inventoryState === "in_stock" ? (locale === "he" ? "במלאי" : "in stock") : c.inventoryState === "out_of_stock" ? (locale === "he" ? "אזל מהמלאי" : "out of stock") : null,
    c.url ?? null,
  ].filter(Boolean).join("\n"));
  return { text: lines.join("\n\n"), keys: chosen.map((x) => `PRODUCT_${x.i}`) };
}

/** The customer asks to be called (prod replay 8: "יכול להתקשר אלי?" ignored). */
export const CALL_REQUEST = /(?<![\u0590-\u05FF])[וש]?(?:תתקשרו|תתקשר|תתקשרי|להתקשר\s+אלי|יכול(?:ה|ים)?\s+להתקשר|אפשר\s+(?:להתקשר|שיחה|לדבר\s+בטלפון)|שיחה\s+טלפונית|שיחת\s+טלפון|תחזרו\s+אלי\s+(?:בטלפון|טלפונית)|תצלצלו|לצלצל\s+אלי|שמישהו\s+יתקשר)(?![\u0590-\u05FF])|\b(?:call me|give me a call|phone me|can (?:you|someone) call)\b/iu;

const wordCount = (s: string) => (String(s ?? "").match(/[\u0590-\u05FFA-Za-z0-9]+/g) ?? []).length;
/** The sentences of `before` that are not in `after` (what a cleanup cut). */
export function removedSentences(before: string, after: string): string[] {
  const keep = String(after ?? "");
  return (String(before ?? "").match(/(?:https?:\/\/[^\s]*[^\s.!?,;:)\]"\'״]|[^.!?\n]|(?<=[A-Za-z0-9])\.(?=[A-Za-z0-9])|(?<=[\u0590-\u05FF0-9])\.(?=[\u0590-\u05FF0-9]))+[.!?]*/g) ?? []).map((x) => x.trim()).filter((x) => x && !keep.includes(x));
}

/** A profile address that names a street and a number, not only a town ("הסטודיו נמצא בנהריה"). */
export const profileHasStreet = (address: string | null | undefined) => /[\u0590-\u05FFA-Za-z]{2,}\s+\d{1,4}/.test(String(address ?? ""));

/**
 * The last word on what reaches the customer, on every path: no run of 3+ symbol
 * characters (#, +, *, =, ~, _, |, mixed or not), no markdown fence, no control or
 * zero-width character (the emoji joiner stays), no tail of symbols after the last
 * sentence.
 */
/** A quote or bracket at the start or end with no partner in the text (prod replay 2026-11-17: `" I can check...`). */
export function stripUnmatchedEdges(text: string): string {
  let s = String(text ?? "").trim();
  const pairs: Array<[string, string]> = [['"', '"'], ["'", "'"], ["\u201C", "\u201D"], ["\u00AB", "\u00BB"], ["(", ")"], ["[", "]"], ["{", "}"]];
  for (let k = 0; k < 3; k++) {
    let changed = false;
    for (const [open, close] of pairs) {
      const count = (ch: string) => s.split(ch).length - 1;
      const balanced = open === close ? count(open) % 2 === 0 : count(open) === count(close);
      if (!balanced && s.startsWith(open) && (open === close || count(open) > count(close))) { s = s.slice(open.length).trim(); changed = true; }
      else if (!balanced && s.endsWith(close) && (open === close || count(close) > count(open))) { s = s.slice(0, -close.length).trim(); changed = true; }
    }
    if (!changed) break;
  }
  return s;
}

export function sanitizeReply(text: string): string {
  // The card protocol never reaches the customer, on any path (prod rating 2026-11-17, Tehila: a "SHOW:" line).
  return stripUnmatchedEdges(stripDirectives(String(text ?? ""))
    // A sarcastic or awkward face is not a warm sign-off (prod replay 2026-11-17: 🙃).
    .replace(/\s*(?:\u{1F643}|\u{1F605}|\u{1F644}|\u{1F612}|\u{1F611})\uFE0F?/gu, "")
    .replace(/```[a-z]*\n?/gi, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B\u200C\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g, "")
    .replace(/[#+*=~_|](?:[ \t]*[#+*=~_|]){2,}/g, "")
    .replace(/[^\p{L}\p{N}.!?)"'״׳\p{Extended_Pictographic}\u200D\uFE0F\s]+$/u, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim());
}

export const RESEND_HE = "ההודעה לא הגיעה אלינו, אפשר לשלוח שוב כטקסט?";
export const RESEND_EN = "Your message didn't come through. Could you send it again as text?";
/** An inbound the channel could not deliver as text (not a template, a reaction or an edit). */
export const unsupportedInbound = (text: string | null | undefined) => /^\[(?:unsupported[^\]]*|unreadable[^\]]*|unknown[^\]]*|הודעה\s+לא\s+נתמכת[^\]]*)\]$/iu.test(String(text ?? "").trim());

/** A message that is only a placeholder: a template, an unsupported message, an empty one. */
export function placeholderOnly(text: string | null | undefined): boolean {
  const t = String(text ?? "").trim();
  // Platform events are no customer text either (prod replay 2026-11-17: "[edit message]").
  return !t || /^\[(?:template[^\]]*|unsupported[^\]]*|interactive[^\]]*|button[^\]]*|reaction[^\]]*|empty[^\]]*|edit(?:ed)?\s+message[^\]]*|message\s+(?:edited|deleted|revoked|unsent|removed)[^\]]*|deleted\s+message[^\]]*|revoked[^\]]*|system[^\]]*|ephemeral[^\]]*|poll[^\]]*|הודעה\s+(?:לא\s+נתמכת|נערכה|נמחקה|בוטלה)[^\]]*|תבנית[^\]]*)\]$/iu.test(t);
}

/** Drops a sentence that repeats one already in the same reply. */
export function dedupeSentences(reply: string): string {
  const seen = new Set<string>();
  const parts = String(reply ?? "").match(/(?:https?:\/\/[^\s]*[^\s.!?,;:)\]"\'״]|[^.!?\n]|(?<=[A-Za-z0-9])\.(?=[A-Za-z0-9])|(?<=[\u0590-\u05FF0-9])\.(?=[\u0590-\u05FF0-9]))+[.!?]*\s*/g) ?? [String(reply ?? "")];
  return parts.filter((x) => { const k = x.trim().replace(/\s+/g, " "); if (!k) return true; if (seen.has(k)) return false; seen.add(k); return true; }).reduce(joinKept, "").trim();
}

/** Parse the model's `respond` arguments, tolerantly. */
const TEAM_PROMISE_PREFIX = "checking with the team: ";
/**
 * The hand-over line, word for word as Omer approved it (2026-11-23). Every hand-over says it; nothing is ever
 * "passed to the team" to be answered later (there is no team question any more: missing = a real hand-over).
 */
export const HANDOFF_LINE = { he: "מעבירים אותך עכשיו לטיפול של נציג אנושי שימשיך מכאן.", en: "A person from the team will continue with you here." } as const;

/** The team questions still open in this conversation's state (younger than TEAM_OPEN_MS). */
/** The frame words of a model's team question ("הלקוחה שואלת אם..."), never her topic. */
const TEAM_Q_FILLER = new Set(["הלקוח", "הלקוחה", "לקוח", "לקוחה", "שואל", "שואלת", "שואלים", "מבקש", "מבקשת", "רוצה", "האם", "לגבי", "בנוגע", "אפשר", "יש", "customer", "asks", "asked", "wants", "whether", "about", "the", "there", "can"]);
export function openTeamQuestions(state: { pending?: Array<{ kind?: string; text?: string; at?: string }> } | null | undefined, now = Date.now()): string[] {
  return (state?.pending ?? [])
    .filter((p) => isTeamPromise(p) && !(now - Date.parse(p.at ?? new Date(now).toISOString()) > TEAM_OPEN_MS))
    .map((p) => String(p.text).slice(TEAM_PROMISE_PREFIX.length));
}

// The model's team questions share a frame ("הלקוח שואל אם יש..."): never evidence of one issue.
const FILLER = new Set(["הלקוח", "הלקוחה", "לקוח", "לקוחה", "שואל", "שואלת", "שואלים", "מבקש", "מבקשת", "רוצה", "האם", "אם", "יש", "אין", "של", "את", "על", "עם", "זה", "זו", "לו", "לה", "לי", "גם", "או", "כי", "מה", "איך", "מתי", "איפה", "אפשר", "לגבי", "בנוגע", "the", "customer", "asks", "asked", "wants", "whether", "if", "is", "are", "there", "can", "about", "for", "of", "to", "and", "or", "a", "an"]);
const words = (s: string) => new Set(String(s ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2 && !FILLER.has(w)));
/** Two team questions about the same issue: enough shared words (a reworded repeat still counts). */
/**
 * The open team item a repeat belongs to, with what the customer just gave that it lacks: digits (a card's last
 * four, an order number); with `extra`, an attachment, her own words, or a note (prod replay on 1b35c535: "הוספתי
 * את זה לבדיקה" was said and nothing reached the item).
 */
export function withNewDetails(pending: Array<{ kind?: string; text?: string; at?: string }>, question: string, incoming: string, extra: { attachment?: boolean; words?: boolean; note?: string | null } = {}): { pending: any[]; added: string[]; text: string } | null {
  const i = pending.findIndex((p) => isTeamPromise(p) && sameIssue(String(p.text ?? "").slice(TEAM_PROMISE_PREFIX.length), question));
  if (i < 0) return null;
  const was = String(pending[i].text ?? "");
  const digits = [...new Set(String(incoming ?? "").match(/\d{4,}/g) ?? [])].filter((d) => !was.includes(d));
  const added: string[] = [];
  let text = was;
  if (digits.length) { text += ` (customer gave: ${digits.join(", ")})`; added.push(...digits); }
  if (extra.note && !was.includes(extra.note)) { text += ` (${extra.note})`; added.push(extra.note); }
  if (extra.attachment) {
    const n = Number(/\(customer sent (\d+) attachments?\)/.exec(text)?.[1] ?? 0) + 1;
    const mark = `(customer sent ${n} attachment${n > 1 ? "s" : ""})`;
    text = n > 1 ? text.replace(/\(customer sent \d+ attachments?\)/, mark) : `${text} ${mark}`;
    added.push(mark.slice(1, -1));
  }
  // Her own words, when she said more than a thanks or an okay and no digits carried it.
  const words = String(incoming ?? "").replace(/\s+/g, " ").trim();
  if (extra.words && !digits.length && !extra.note && words.split(" ").length >= 2 && !customerAck(words) && !was.includes(words.slice(0, 60))) {
    text += ` (customer added: "${words.slice(0, 120)}")`;
    added.push(words.slice(0, 120));
  }
  if (!added.length) return null;
  text = text.slice(0, 480);
  return { pending: pending.map((p, k) => (k === i ? { ...p, text } : p)), added, text: text.slice(TEAM_PROMISE_PREFIX.length) };
}

/** A conversation with one of the tenant's own users (their phone on the users table): internal, not a customer. */
export async function internalSender(tenantId: string, channel: string, externalId: string | null | undefined, db: any = prisma): Promise<boolean> {
  if (!/^(?:WHATSAPP|VOICE)$/i.test(channel)) return false;
  const digits = String(externalId ?? "").replace(/\D/g, "");
  if (digits.length < 9) return false;
  const users: any[] = await db.user.findMany({ where: { tenantId, phoneNumber: { not: null } }, select: { phoneNumber: true }, take: 200 });
  return users.some((u) => String(u.phoneNumber ?? "").replace(/\D/g, "").slice(-9) === digits.slice(-9));
}

/** The conversation was handed back to the AI after `since`: a returned_to_ai event in the history, or a handover row to the AI. */
export async function handedBackSince(tenantId: string, conversationId: string, since: Date, history: any[], asOf: Date | null = null, db: any = prisma): Promise<boolean> {
  const t = since.getTime();
  const until = asOf ? asOf.getTime() : Infinity;
  const inHistory = history.some((m: any) => {
    const at = new Date(m.createdAt ?? 0).getTime();
    const ev = String((m.metadata as any)?.systemEvent ?? (m.metadata as any)?.event ?? "");
    return at > t && at <= until && (ev === "returned_to_ai" || ev === "handed_back_to_ai");
  });
  if (inHistory) return true;
  const row = await db.conversationHandover?.findFirst?.({
    where: { tenantId, conversationId, toHandler: "ai_agent", at: { gt: since, ...(asOf ? { lte: asOf } : {}) } },
    select: { id: true },
  });
  return !!row;
}

// The subject of an open item as a fixed noun, never its text (prod replay 2026-11-17).
// A return, refund or exchange is "the request", before the charge: "החיוב" only for a charge itself (prod
// 2026-11-18, Smoovee: "החיוב עדיין בבדיקה" on a return).
const SUBJECT_NOUNS: Array<[RegExp, string, string]> = [
  [/קופון|קוד\s*(?:הנחה|קופון)?|coupon|promo|discount code/iu, "הקופון", "the coupon"],
  [/החזרה|החזרת|להחזיר|החזר|זיכוי|החלפה|להחליף|ביטול|לבטל|return|refund|exchange|cancel/iu, "הבקשה", "your request"],
  [/חיוב|חויב|תשלום|שילמ|כסף|charge|payment/iu, "החיוב", "the charge"],
  [/משלוח|חבילה|שליח|delivery|shipping|package|parcel/iu, "המשלוח", "the delivery"],
  [/הזמנה|order/iu, "ההזמנה", "your order"],
  [/החלפה|החזרה|exchange|return/iu, "ההחזרה", "the return"],
];
/** "<noun> is still being checked" when the subject maps to a fixed noun, else a neutral line. Never the item's own text. */
export function stillCheckingLine(subjectText: string, locale: "he" | "en"): string {
  const hit = SUBJECT_NOUNS.find(([re]) => re.test(String(subjectText ?? "")));
  if (locale === "he") return hit ? `${hit[1]} עדיין בבדיקה אצל הצוות, והתשובה תגיע כאן בצ'אט.` : "זה עדיין בבדיקה אצל הצוות, והתשובה תגיע כאן בצ'אט.";
  return hit ? `${hit[2].charAt(0).toUpperCase()}${hit[2].slice(1)} is still being checked by the team; the answer will come here in the chat.` : "This is still being checked by the team; the answer will come here in the chat.";
}
// The reply offers to ask the team instead of saying it did.
const OFFERS_TO_ASK = /(?<![\u0590-\u05FF])(?:רוצה|תרצי|תרצה|תרצו|שאבדוק|שאשאל|שאעביר|שנבדוק|שנעביר)[^.!?\n]{0,40}\?|\b(?:would you like (?:me|us) to (?:ask|check|pass)|shall (?:i|we) (?:ask|check)|should (?:i|we) (?:ask|check))\b/iu;
export const offersToAsk = (reply: string) => OFFERS_TO_ASK.test(reply ?? "");

/** A first name the greeting may use: letters (a space between parts), not camelCase or a handle, no digits. */
export function greetingName(raw: string | null | undefined): string | null {
  const t = String(raw ?? "").trim();
  if (!t || t.length > 40 || /[\d@_./\\]/.test(t) || /\p{Ll}\p{Lu}/u.test(t)) return null;
  if (!/^\p{L}[\p{L}'\u05F3-]*(?:\s+\p{L}[\p{L}'\u05F3-]*){0,3}$/u.test(t)) return null;
  return t.split(/\s+/)[0];
}

/** A product the customer named (a distinctive word of theirs) is among this turn's results. */
export function namedInResults(incoming: string, candidates: any[]): boolean {
  const words = (String(incoming ?? "").toLowerCase().match(/\p{L}{3,}/gu) ?? []).filter((w) => w.length >= 3);
  // Across scripts too: "ג'ינס" names "Relaxed Straight Jeans" (dev round k7 on 22969e1f).
  const heWords = (normalizeQuotes(String(incoming ?? "")).match(/[\u0590-\u05FF]+(?:'[\u0590-\u05FF]+)*/gu) ?? []).filter((w) => w.length >= 3);
  return candidates.some((c) => { const t = String(c?.title ?? "").toLowerCase(); return words.some((w) => w.length >= 4 && t.includes(w.replace(/^[הולבמש]/, ""))) || heWords.some((h) => (t.match(/[a-z]{3,}/g) ?? []).some((x) => sameAcrossLanguages(h, x) || sameAcrossLanguages(h, x.replace(/s$/, "")))); });
}

/**
 * The outgoing message: the prose, then the list, with no product title twice and no line twice.
 * A list block whose title the prose already carries with a price or a link is dropped (prod replay
 * 2026-11-17: the fallback's own bullets, then the same products listed again).
 */
export function assembleOnce(prose: string, list: string | null, titles: string[]): string {
  let blocks = list ? list.split(/\n\n+/) : [];
  const proseLines = String(prose ?? "").split("\n");
  const priced = (t: string) => proseLines.some((l) => l.toLowerCase().includes(t.toLowerCase()) && /₪|ש["״']?ח|\d+\s?(?:NIS|ILS)|https?:\/\/|המחיר באתר|price on the site/i.test(l));
  // The prose names it by a shorter name with the block's own price (prod rating 2026-11-17, Tami 4).
  const proseText = String(prose ?? "").toLowerCase();
  const pricedShort = (t: string, block: string) => {
    const price = /(\d+(?:\.\d+)?)/.exec(block.split("\n").slice(1).join(" "))?.[1];
    if (!price || !proseText.includes(price)) return false;
    const words = t.toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
    return words.length >= 2 ? proseText.includes(words.slice(0, 2).join(" ")) : proseText.includes(t.toLowerCase());
  };
  blocks = blocks.filter((b) => { const t = titles.find((x) => b.split("\n")[0].trim() === x.trim()); return !t || (!priced(t) && !pricedShort(t, b)); });
  // No line twice in the text (a header, a bullet), blank lines kept as separators. A product block is whole: two
  // products at the same price, both in stock, keep their own price and stock lines (dev round on 6320af2f: the second
  // ₪299 hoodie lost its price and "במלאי"). A block goes only when the very same block, or its title, is already there.
  const seen = new Set<string>();
  // A line's ending punctuation does not make it new ("…שמתאים." and "…שמתאים:" are one header).
  const key = (l: string) => l.trim().replace(/[\s.:!,]+$/u, "");
  const text = stripDirectives(String(prose ?? "")).trim().split("\n").filter((l) => { const k = key(l); if (!k) return true; if (seen.has(k)) return false; seen.add(k); return true; }).join("\n");
  const kept: string[] = [];
  for (const b of blocks) {
    const head = key(b.split("\n")[0] ?? "");
    if (!b.trim() || kept.includes(b.trim()) || (head && seen.has(head))) continue;
    if (head) seen.add(head);
    kept.push(b.trim());
  }
  return [text, ...kept].filter(Boolean).join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** The fallback for a product ask with nothing grounded to show: one question about what is wanted. */
// The turns the holding line and the thanks went out on (holding mode's "not every turn").
const HOLD_LINE_FACT = "_holdLineTurn";
const THANKS_FACT = "_thanksTurn";
// The turn the engine last sent something (holding mode: never silent twice running).
const SPOKE_FACT = "_spokeTurn";
/**
 * What a cut left that is no sentence of its own: it opens with a connector or a subordinate ("וכש...", "כש...",
 * "אבל", "וגם", "and", "but", "which"), or with "ו" before a verb-like clause after the cut took what it joined.
 */
const FRAGMENT_OPEN = /^\s*(?:\d+(?:[.,]\d+)?\s*[×x*]\s*\d|ב-?₪|ו?כש[\u0590-\u05FF]+|ו(?:גם|לכן|אז|אבל|בנוסף|כך|כן|אם)(?![\u0590-\u05FF])|(?:אבל|אז|גם|לכן|כי|כך\s+ש|בנוסף|מה\s+ש|שזה|שהיא|שהוא)(?![\u0590-\u05FF])|(?:and|but|so|also|because|which|when|while)\b)/iu;
export function cutFragment(text: string): boolean {
  const t = String(text ?? "").trim();
  if (!t || !FRAGMENT_OPEN.test(t)) return false;
  // A size or price opening a full sentence ("20×30 ס"מ היא המידה של אליס.") is no fragment: only when its clause
  // holds nothing but the measure or the price ("15.4×23 ס"מ, ב-₪69.").
  if (/^\s*(?:\d|ב-?₪)/u.test(t)) {
    const clause = t.split(/[,.!?;]\s/u)[0];
    const rest = clause.replace(/\d+(?:[.,]\d+)?/g, " ").replace(/ס["״']?מ|מ["״']?מ|ש["״']?ח|₪|ב-|[×x*]|\b(?:cm|mm)\b|(?<![\u0590-\u05FF])(?:בלבד|בערך|כ-)(?![\u0590-\u05FF])|\bonly\b/giu, " ");
    return !/[\p{L}]{2,}/u.test(rest);
  }
  return true;
}
const WAITING_CLAIM = /(?<![\u0590-\u05FF])(?:(?:ה)?נציג(?:ים|ות|ינו|ותינו|ה)?\s+(?:שלנו\s+)?(?:עסוק|עסוקה|עסוקים|עסוקות|יתפנו|יתפנה|יתפנה|יחזרו\s+בהקדם)|(?:כל\s+)?(?:ה)?נציגים\s+תפוסים|(?:מטפלים|עונים)\s+(?:כעת\s+)?בפניות\s+(?:קודמות|לפי\s+הסדר)|יתפנו\s+בהקדם)(?![\u0590-\u05FF])|\b(?:(?:our|all) (?:agents|representatives) are (?:busy|currently busy|occupied)|will be (?:with you|available) shortly)\b/iu;
export const FIT_UNCONFIRMED_HE = "אין לנו אישור שהם מתאימים בדיוק למה שביקשת.";
export const FIT_UNCONFIRMED_EN = "We can't confirm they suit exactly what you asked for.";
// A sentence whose point is a team pass ("אעביר את זה לצוות", "the team will check").
const TEAM_PASS_SENTENCE = /(?<![\u0590-\u05FF])[וש]?(?:אעביר|נעביר|העברתי|העברנו|אבדוק\s+עם|נבדוק\s+עם|אשאל\s+את|נשאל\s+את)(?![\u0590-\u05FF])[^.!?\n]{0,40}צוות|\b(?:pass(?:ed)? (?:it|this) (?:on )?to the team|check with the team|the team will)\b/iu;
/** "תשלחו/י" -> "תשלחו", "נכון/ת" -> "נכון": a gender slash ending off, outside links. */
export function withoutSlashForms(text: string): string {
  return String(text ?? "").split(/(https?:\/\/\S+)/).map((part, i) => (i % 2 ? part : part.replace(/([\u0590-\u05FF]{2,})\/(?:י|ת|ה|ית|ים|ות|ן|ני)(?![\u0590-\u05FF])/gu, "$1"))).join("");
}
export function ownQuestionOnly(teamQuestion: string, incoming: string): string {
  const m = /^(.{3,120}?):\s*(.+)$/su.exec(String(teamQuestion ?? "").trim());
  const norm = (x: string) => normalizeQuotes(x).replace(/[\s?!.]+/g, " ").trim().toLowerCase();
  // Only the model's own topic in front, in her language: never the engine's labels ("call request:", a tool name).
  if (!m || !norm(incoming) || /[A-Za-z]/.test(m[1]) || !/[\u0590-\u05FF]/.test(m[1])) return teamQuestion;
  return norm(m[2]) === norm(incoming) || norm(m[2]).includes(norm(incoming)) ? m[2].trim() : teamQuestion;
}
/** The reply's first sentence opening with a word that leans on a sentence before it ("יש גם", "בינתיים", "בנוסף"). */
export function withoutLeaningOpener(reply: string): string {
  const t = String(reply ?? "");
  return t
    .replace(/^(\s*)(יש|קיים|קיימת|קיימים|קיימות)\s+גם(?![\u0590-\u05FF])\s*/u, "$1$2 ")
    .replace(/^(\s*)(?:ו?בינתיים|ו?בנוסף|ו?חוץ\s+מזה|מעבר\s+לזה)(?![\u0590-\u05FF]),?\s+/u, "$1")
    .replace(/^(\s*)(?:In the meantime|Meanwhile|Also|In addition),?\s+(\w)/u, (_m, a, b) => `${a}${String(b).toUpperCase()}`);
}
/** A search that is a filter of its own (a price, a sale, a category, newest) or a message asking for one: an empty
 *  query lists by it (dev round k4 on 259d48ea: "מה יש במבצע?" was refused and answered with one scarf). */
export function searchHasFilter(args: any, incoming: string): boolean {
  const a = args ?? {};
  if (["price_min", "price_max", "on_sale", "category", "orderby", "featured", "tag", "audience", "min_price", "max_price"].some((k) => a[k] != null && a[k] !== "" && a[k] !== false)) return true;
  // A stock ask is a list ask too (rating of f46b5a49, Tehila: "מה יש כרגע במלאי?" was refused).
  return /(?<![\u0590-\u05FF])(?:מבצע|מבצעים|במבצע|הנחה|הנחות|חדש|חדשים|חדשות|חדשה|עד\s+\d+|מתחת\s+ל-?\s*\d+|זול|זולים|במלאי|מלאי|מה\s+יש\s+(?:לכם|אצלכם|כרגע|עכשיו|בחנות|באתר))(?![\u0590-\u05FF])|\b(?:on sale|sale|discount|new|newest|under \d+|up to \d+|cheap|in stock|what do you (?:have|sell|carry)|what(?:'s| is) available)\b/iu.test(String(incoming ?? ""));
}
/** A general question about the business's options ("מה אפשרויות התשלום?") that the knowledge speaks to, with no mark
 *  of her own case: no held item opens (dev round k5 on 0b5f2b46: the answer went out as the hold line). */
export function generalPolicyAsk(incoming: string, knowledge: string): boolean {
  const t = String(incoming ?? "");
  const own = /(?<![\u0590-\u05FF])(?:שלי|שלנו|חויבתי|חייבו|חיוב\s+כפול|שילמתי|הזמנתי|ההזמנה|נכשל|נכשלה|לא\s+עבר|לא\s+נקלט|כפול|פעמיים|זיכוי|החזר)(?![\u0590-\u05FF])|\d{3,}|\b(?:my|i paid|charged me|twice|refund)\b/iu;
  return infoQuestion(t) && !own.test(t) && knowledgeSpeaksTo(t, knowledge);
}
// The reply already says it is on sale, in any wording (dev round k8 on f46b5a49: "reduced from ₪379" and then the
// engine's own sale line again).
export const SALE_SAID = /(?<![\u0590-\u05FF])(?:מבצע|במבצע|במקום|הנחה|בהנחה|מוזל|מוזלת|ירד\s+מ|ירדה\s+מ|לפני\s+ההנחה)(?![\u0590-\u05FF])|\b(?:sale|instead of|reduced|down from|marked down|discount(?:ed)?|off the)\b|\bwas\s+[₪$€]?\s?\d|\d+%\s+off\b/iu;
/** A bare pronoun as the subject within the first words: it leaned on a sentence that was cut. */
export const PRONOUN_LEAN = /^\s*(?:[^\s.!?,]+\s+){0,3}(?:אם\s+)?(?:היא|הוא|הן|הם)\s+(?:מתאים|מתאימה|מתאימים|מתאימות|עשוי|עשויה|מגיע|מגיעה|יתאים|תתאים)(?![\u0590-\u05FF])/u;
/** A sentence that opens with a bare pronoun as its subject ("הוא במבצע עכשיו"): it speaks of the sentence before it. */
export const LEANS_ON_BEFORE = /^\s*ו?(?:הוא|היא|הם|הן)(?![\u0590-\u05FF])|^\s*(?:it|they)\b/iu;
/** The reply is only questions, and one of the options it asks between is what her message already says. */
export function asksWhatSheSaid(reply: string, incoming: string): boolean {
  const sentences = (String(reply ?? "").match(/[^.!?\n]+[.!?]*/g) ?? []).map((x) => x.trim()).filter(Boolean);
  const qs = sentences.filter((x) => /\?$/.test(x));
  if (!qs.length) return false;
  const her = normalizeQuotes(String(incoming ?? "")).toLowerCase();
  const stem = (w: string) => w.replace(/^[הוב](?=[\u0590-\u05FF]{3,})/u, "").slice(0, 4);
  const said = (opt: string) => { const ws = (opt.match(/[\u0590-\u05FFa-z]{3,}/giu) ?? []).map((w) => stem(w.toLowerCase())).filter((w) => w.length >= 3); return ws.length > 0 && ws.filter((w) => her.includes(w)).length >= Math.ceil(ws.length * 0.6); };
  const asked = qs.some((q) => q.split(/\s+או\s+|\s+or\s+/iu).length > 1 && q.split(/\s+או\s+|\s+or\s+/iu).some((o) => said(o.replace(/[,\s]+$/u, "").replace(/^.*,\s*/u, ""))));
  // The rest says nothing new: every other sentence is short (a lead-in), none names a product or a price.
  const rest = sentences.filter((x) => !/\?$/.test(x));
  return asked && rest.every((x) => x.split(/\s+/).length <= 8 && !/\d|₪|[A-Za-z]{2,}/.test(x) && !/(?<![\u0590-\u05FF])[שו]?(?:מתאים|מתאימה|מתאימים|מתאימות|ממליצים|כדאי)(?![\u0590-\u05FF])/u.test(x));
}
/** Whether the store's sale line goes on: the sale price said with no sale said, or the sale said (never by a coupon
 *  phrase alone, "קוד הנחה") with neither its sale price nor its regular price in the reply. */
export function saleLineNeeded(reply: string, now: number, was: number): boolean {
  const text = String(reply ?? "").replace(/https?:\/\/\S+/g, "");
  const nums = [...text.matchAll(/\d{1,5}(?:[.,]\d{1,2})?/g)].map((m) => Number(m[0].replace(",", ".")));
  const near = (a: number) => nums.some((n) => Math.abs(n - a) < 0.011);
  const saleSaid = SALE_SAID.test(text.replace(/(?<![\u0590-\u05FF])(?:קוד\s+(?:ה)?הנחה|קוד\s+קופון|קופון|הקופון)(?![\u0590-\u05FF])|\b(?:discount code|coupon(?: code)?|promo code)\b/giu, ""));
  if (!saleSaid) return now > 0 && near(now);
  return now > 0 && !near(now) && !(was > 0 && near(was));
}
/** The engine's own not-found lines (notFoundReply). */
export const NOT_FOUND_LINE = /^(?:לא מצאתי דגם בשם הזה|לא מצאתי את זה בקטלוג כרגע|I didn't find a model by that name|I couldn't find that in the catalogue right now)/u;
export function closestMatchLine(locale: "he" | "en"): string {
  return locale === "he" ? "לא מצאתי בדיוק את זה, אבל זה הכי קרוב שיש בקטלוג:" : "I didn't find exactly that, but this is the closest in the catalogue:";
}
const EN_TALK = /\b(?:do|does|did|have|has|is|are|was|the|a|an|how|what|when|where|which|why|can|could|would|will|hi|hello|hey|please|thanks|thank|want|need|looking|any|you|your|my|i'?m|price|cost)\b/i;
/** The word every title of the last search shares ("Heavyweight Hoodie", "Zip Hoodie", "Pullover Hoodie": "Hoodie"). */
export function sharedTitleNoun(titles: string[]): string | null {
  const t = titles.map((x) => String(x ?? "").replace(/\s*[(\[][^)\]]*[)\]]\s*$/u, "")).filter(Boolean);
  if (t.length < 2) return null;
  const words = (x: string) => (x.match(/[\p{L}']{3,}/gu) ?? []) as string[];
  return words(t[0]).find((w) => sharedTitleNounOk(w) && t.every((x) => words(x).some((y) => y.toLowerCase() === w.toLowerCase()))) ?? null;
}
/** The cut fields and markers for the internal audit row: the bot's own words only, no customer text, no tool results. */
const CUT_MARKERS = ["listAskCards", "leadFragmentCut", "cardsAttached", "rewriteSkipped", "teamItemJoined", "fallbackRepeatAvoided", "silenceAvoided", "linkAnswerToTeam", "slashFormFixed", "waitingClaimCut", "teamItemUpdated", "cardCountFixed", "orphanAlsoCut", "closingQuestionKept", "checkedClaimCut", "selfSearchHelp", "namedFromData", "linkInsteadOfTeam", "teamPassDeduped", "addedClaimCut", "silencePromiseCut", "styleOnlyKept", "hollowHeader", "memberCut", "statementKept", "hedgeKept"] as const;
export function cutFields(trace: any): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  if (trace?.cutSentences != null) out.cutSentences = trace.cutSentences;
  if (trace?.rewriteCut) out.rewriteCut = trace.rewriteCut;
  if (Array.isArray(trace?.fallbackKinds) && trace.fallbackKinds.length) out.fallbackKinds = trace.fallbackKinds;
  if (Array.isArray(trace?.cutWhy) && trace.cutWhy.length) out.cutWhy = trace.cutWhy;
  if (Array.isArray(trace?.cutText) && trace.cutText.length) out.cutText = trace.cutText.slice(0, 4).map((x: unknown) => String(x).slice(0, 120));
  // The owner's rules this turn carried (counts per kind), a hand-over that named one, a repaired link, the first draft.
  if (trace?.ownerRules) out.ownerRules = trace.ownerRules;
  if (trace?.ownerHandoverRule != null) out.ownerHandoverRule = trace.ownerHandoverRule;
  if (trace?.ownerAddress) out.ownerAddress = trace.ownerAddress;
  if (trace?.neverListHit) out.neverListHit = trace.neverListHit;
  if (trace?.urlsRepaired) out.urlsRepaired = trace.urlsRepaired;
  if (trace?.firstDraft) out.firstDraft = String(trace.firstDraft).slice(0, 400);
  const markers = CUT_MARKERS.filter((k) => trace?.[k]);
  if (markers.length) out.markers = markers;
  return Object.keys(out).length ? out : undefined;
}
// A sentence that says the fit is not stated ("ולא מצוין שהוא מתאים ל...", "ולא מצוין אם מתאים ל..."): a caveat of its
// own.
const NEG_THAT_FIT = /(?<![\u0590-\u05FF])ו?(?:לא|אין)\s+(?:(?:לנו|לי|כרגע|בכלל)\s+)*(?:מצוין|מצוינת|כתוב|ידוע|אישור|מידע|מופיע|בטוח|ברור)\s+(?:ש|ה?אם\s+)[^,.:;!?\n]*(?:מתאים|מתאימה|מתאימים|יתאים)/u;
/**
 * The cut sentence was the answer: it holds a word of her ask (her product words, as the store query takes them) and
 * no sentence left says that word without a negation.
 */
export function cutTheAnswer(removed: string[], left: string, incoming: string): boolean {
  if (!removed.length) return false;
  // A price ask whose only price sentence was cut: what is left answers nothing.
  const PRICE = /₪|ש["״']?ח|\d+\s?(?:NIS|ILS)|(?<![\u0590-\u05FF])(?:עולה|עולים|מחיר|המחיר)(?![\u0590-\u05FF])|\b(?:costs?|price)\b/iu;
  if (/(?<![\u0590-\u05FF])(?:כמה\s+(?:זה\s+|הוא\s+|היא\s+)?עול(?:ה|ים|ות)|מה\s+(?:ה)?מחיר|מחיר)(?![\u0590-\u05FF])|\b(?:how much|what(?:'s| is) the price)\b/iu.test(incoming) && removed.some((r) => PRICE.test(r)) && !PRICE.test(left)) return true;
  // Her words: her product words, and the colour and the size a short follow-up asks about ("יש בשחור?", "ויש L?").
  const colours = (String(incoming).match(/[\p{L}']+/gu) ?? []).map((w) => w.replace(/^[והב]{1,2}(?=[\u0590-\u05FF]{3,})/u, "")).filter((w) => describingWord(w) && /^(?:שחור|שחורה|לבן|לבנה|אפור|אפורה|כחול|כחולה|אדום|אדומה|ירוק|ירוקה|ורוד|ורודה|חום|חומה|בז'|סגול|צהוב|כתום|black|white|grey|gray|blue|red|green|pink|brown|beige|purple|yellow|orange|navy)$/iu.test(w));
  const sizes = (String(incoming).match(/(?<![\p{L}\d])(?:xxs|xs|s|m|l|xl|xxl|xxxl|\d{2})(?![\p{L}\d])/giu) ?? []);
  const ask = [...new Set([...(storeQueryOf(incoming) ?? "").split(/\s+/).filter((w) => w.length >= 2), ...colours, ...sizes])];
  if (!ask.length) return false;
  const has = (x: string, w: string) => new RegExp(`(?<![\\p{L}\\d])[הולבמש]{0,2}${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\d])`, "iu").test(x) || (/^[\u0590-\u05FF]/.test(w) && new RegExp(`(?<![\\p{L}])[הולבמש]{0,2}${w}`, "iu").test(x));
  // An absence line ("לא מצאתי את X בשם הזה") is not the answer when what is left names products or asks a focused
  // question (rating of dcf2158e: the Ninja Crispy remnant was the better answer).
  const ABSENCE_LINE = /(?<![\u0590-\u05FF])(?:לא\s+(?:מצאתי|מצאנו|מופיע|מופיעה)|אין\s+לנו|אינו\s+מופיע)(?![\u0590-\u05FF])|\b(?:(?:i|we) (?:could ?n[o']t|did ?n[o']t) find|not found|we don'?t have)\b/iu;
  const informative = /\?/.test(left) || (left.match(/,/g) ?? []).length >= 2;
  const cutHolds = ask.filter((w) => removed.some((r) => has(r, w) && !(ABSENCE_LINE.test(r) && informative)));
  if (!cutHolds.length) return false;
  const sentences = String(left ?? "").match(/(?:https?:\/\/[^\s]*[^\s.!?,;:)\]"'״]|[^.!?\n]|(?<=[A-Za-z0-9])\.(?=[A-Za-z0-9])|(?<=[\u0590-\u05FF0-9])\.(?=[\u0590-\u05FF0-9]))+[.!?]*/g) ?? [];
  const negated = (x: string, w: string) => new RegExp(`(?<![\\u0590-\\u05FF])(?:לא|אין|ללא)\\s+(?:[\\u0590-\\u05FF]+\\s+)?[הולבמש]{0,2}${w}|\\bnot\\s+${w}`, "iu").test(x);
  return cutHolds.some((w) => !sentences.some((x) => has(x, w) && !negated(x, w)));
}
// ── What a cut may leave on a product turn (2026-11-19, the rating round on 9ce8a62b) ──
const SENTENCES_RE = /(?:https?:\/\/[^\s]*[^\s.!?,;:)\]"'״]|[^.!?\n]|(?<=[A-Za-z0-9])\.(?=[A-Za-z0-9])|(?<=[\u0590-\u05FF0-9])\.(?=[\u0590-\u05FF0-9]))+[.!?]*/g;
// The low end of the price range, in the customer's words.
const CHEAP_WORD = /(?<![\u0590-\u05FF])[והבש]{0,2}(?:זול|זולה|זולים|זולות)(?![\u0590-\u05FF])|(?<![\u0590-\u05FF])[והבל]{0,2}מחיר\s+(?:הכי\s+)?ה?נמוך(?![\u0590-\u05FF])|(?<![\u0590-\u05FF])הכי\s+פחות\s+יקר|\b(?:cheap|cheaper|cheapest|inexpensive|least expensive|lowest[- ]priced?|lowest price|most affordable)\b/giu;
// The word negated ("זה נשמע לי לא זול בכלל", "not that cheap"): a complaint, not an ask for the low end.
const CHEAP_NEGATED = /(?:(?<![\u0590-\u05FF])(?:לא|אינו|אינה|אינם)|\bnot|n't)\s+(?:(?:ממש|כזה|כזאת|הכי|באמת|מאוד|כל\s?כך|היה|הייתה|היתה|היו|יהיה|תהיה|so|that|very|exactly|really|the|been|be)\s+){0,2}$/iu;
// The word is said of the shipping, not of a product ("משלוח זול יותר", "המשלוח הכי זול", "a cheaper shipping option").
const CHEAP_SHIPPING_BEFORE = /(?:(?<![\u0590-\u05FF])[הולבמש]{0,2}(?:משלוח|משלוחים|שילוח|הובלה|שליח|שליחות)|\b(?:shipping|delivery|postage|courier)(?:\s+(?:options?|methods?|rates?|costs?|fees?|prices?))?(?:\s+(?:that|which))?(?:\s+(?:is|are|be))?)\s+(?:(?:הכי|יותר|ממש|קצת|a|the|bit|little|more|most)\s+){0,2}$/iu;
const CHEAP_SHIPPING_AFTER = /^\s+(?:יותר\s+)?(?:(?:(?!(?:with|for|and|or|plus|including|in|to|by|on)\s)[a-z]+\s+)?(?:shipping|delivery|postage|courier)\b|(?:ל|של\s+ה?)(?:משלוח|שילוח|הובלה)(?![\u0590-\u05FF]))/iu;
// The cheap word is said of another seller's price ("באתר אחר ראיתי את זה יותר זול"): a comparison, not an ask for the low end.
const OTHER_SELLER = /(?<![\u0590-\u05FF])[בלמ]?(?:אתר(?:ים)?|מקום|מקומות|חנות|חנויות)\s+(?:אחר|אחרת|אחרים|אחרות)(?![\u0590-\u05FF])|(?<![\u0590-\u05FF])אצל\s+ה?מתחר(?:ה|ים)|\b(?:elsewhere|(?:an)?other (?:site|store|shop|place|seller|website)s?|competitors?)\b/iu;
// A past statement ("קניתי אצלכם והיה זול, תודה", "it was cheap"): with no question in its own clause, not an ask.
const CHEAP_PAST = /(?:(?<![\u0590-\u05FF])[וש]?(?:היה|הייתה|היתה|היו)|\b(?:was|were))\s+(?:(?:ממש|הכי|מאוד|כל\s?כך|so|very|much)\s+){0,2}$/iu;
/**
 * The customer asks for the cheap end ("מה הכי זול אצלכם?", "something cheaper"). Never on a matter no product
 * list answers (a payment problem, their order, a complaint, a coupon, a how-to: the exclusions of a product ask),
 * and a cheap word about the shipping, or said of another seller's price in its own clause, is no such ask.
 */
export function cheapAsk(incoming: string): boolean {
  const t = normalizeQuotes(String(incoming ?? ""));
  if (notProductMatter(t)) return false;
  for (const m of t.matchAll(CHEAP_WORD)) {
    const before = t.slice(0, m.index ?? 0), after = t.slice((m.index ?? 0) + m[0].length);
    const clause = `${before.split(/[,.!?\n]/).at(-1) ?? ""}${m[0]}${after.split(/[,.!?\n]/)[0] ?? ""}`;
    // The clause ends on a question mark: "מה היה הכי זול?" still asks.
    const asked = /^[^,.!\n]*[?؟]/.test(after);
    if (CHEAP_PAST.test(before) && !asked) continue;
    if (!CHEAP_NEGATED.test(before) && !CHEAP_SHIPPING_BEFORE.test(before) && !CHEAP_SHIPPING_AFTER.test(after) && !OTHER_SELLER.test(clause)) return true;
  }
  return false;
}
const CHEAP_FILL = /(?<![\u0590-\u05FF])(?:הכי|משהו|משהי|ממש|מאוד|באמת|יותר|ביותר|יקר|יקרה|יקרים|יקרות|אצלכם|אצלך|שלכם|שיש|דבר|דברים|פריט|פריטים|מוצרים|ב?חנות|ב?אתר|ב?קטלוג)(?![\u0590-\u05FF])|\b(?:something|anything|really|very|most|expensive|pricey|items?|things?|products?|store|shop|sell)\b/giu;
/** A message that asks for a list by a filter of its own; its cheap word counts only as a cheap ask. */
export const listAsk = (incoming: string): boolean => searchHasFilter({}, incoming) && (cheapAsk(incoming) || searchHasFilter({}, normalizeQuotes(String(incoming ?? "")).replace(CHEAP_WORD, " ")));
/** The kind of product a cheap ask names ("חולצה" in "יש חולצה זולה?"), or none ("מה הכי זול אצלכם?"). */
export const cheapNoun = (incoming: string): string | null => headNoun(normalizeQuotes(String(incoming ?? "")).replace(CHEAP_WORD, " ").replace(CHEAP_FILL, " "));
const priceOf = (c: any): number | null => (c?.priceOnSite || c?.price == null || !Number.isFinite(Number(c.price)) || Number(c.price) <= 0 ? null : Number(c.price));
/** The products earlier turns showed, each with the price read then as it was stored (none when the price was never read). */
export function carriedPricesOf(offered: Array<{ title?: string | null; price?: number | string | null }> | null | undefined): Array<{ title: string; price: number | string | null }> {
  return (offered ?? []).map((o) => ({ title: String(o?.title ?? "").trim(), price: priceOf(o) == null ? null : (o.price as number | string) })).filter((o) => o.title);
}
/** The products that can be shown (titled, in stock) and carry a price, cheapest first. */
export function cheapestFirst<T extends { title?: string; price?: number | null; inventoryState?: string; priceOnSite?: boolean }>(list: T[]): T[] {
  return list.map((c, i) => ({ c, i, p: priceOf(c) })).filter((x) => x.c?.title && x.c.inventoryState !== "out_of_stock" && x.p != null).sort((a, b) => a.p! - b.p! || a.i - b.i).map((x) => x.c);
}
/**
 * The cheapest of a cheap ask: of the kind she names when some found product is of that kind by its own title or
 * category ("מה המברשת הכי זולה?" never ranks the pens found beside the brush), else of all that was found. With none
 * of them priced there is nothing to rank.
 */
export function cheapestOfKind<T extends { title?: string; price?: number | null; inventoryState?: string; priceOnSite?: boolean }>(list: T[], kind: string | null): T[] {
  const hers = kind ? list.filter((c) => ofHerKindStrict(c as any, kind)) : [];
  return cheapestFirst(hers.length ? hers : list);
}
// The clause so far speaks of the shipping ("המשלוח עולה", "delivery costs"), not of a product that comes with it
// ("טוש גבות ב-₪79 כולל משלוח" has the price first; "עם משלוח" is the product's).
const SHIPPING_PRICE = /(?<!(?:כולל|עם|with|including)\s+)(?:(?<![\u0590-\u05FF])[הולבמש]{0,2}(?:משלוח|משלוחים|שילוח|הובלה|שליח)(?![\u0590-\u05FF])|\b(?:shipping|delivery|postage|courier)\b)[^,.;!?\n]*$/iu;
/**
 * The found products a text names (their indexes): by title, by a word only one found title has, or by a found
 * product's own price written with a currency mark (a shipping price or a size is no product).
 */
export function namedMembers(text: string, candidates: any[], how: "any" | "words" | "name" = "any", uses: string[] = [], contactNames: Array<string | null | undefined> = []): Set<number> {
  const out = new Set<number>();
  const t = String(text ?? "");
  if (!t.trim() || !candidates.length) return out;
  const common = commonTitleWords(candidates.map((c) => String(c?.title ?? "")));
  // By name ("name"): the title said whole, with no size or by its head, or a word only that title has; never two
  // words several titles share, and never a word her own message says as the use ("לעיניים" on "יש טוש לעיניים?").
  const byName = how === "name";
  candidates.forEach((c, i) => { if (c?.title && namesTitle(t, String(c.title), common, byName)) out.add(i); });
  const lessUses = byName ? uses.reduce((v, w) => v.replace(new RegExp(`(?<![\\p{L}])[הולבמשכ]{0,2}${w}(?![\\p{L}])`, "giu"), (m) => " ".repeat(m.length)), t) : t;
  // The only product found is named by no word of the text: that counts for "any" alone.
  const referred = new Set(referredCandidates(candidates as any[], lessUses, "", contactNames, how === "any"));
  for (const i of referred) out.add(i);
  // Never a price said of the shipping ("המשלוח עולה ₪79"): the shipping word before it in its own clause.
  // A price names a product for "any" alone.
  const prices = how !== "any" ? [] : [...t.matchAll(/[₪$€]\s?(\d[\d,]*(?:\.\d+)?)|(\d[\d,]*(?:\.\d+)?)\s?(?:₪|ש["״']?ח|שקל(?:ים)?|NIS|ILS|[$€])/giu)]
    .filter((m) => !SHIPPING_PRICE.test(t.slice(0, m.index ?? 0)))
    .map((m) => Number(String(m[1] ?? m[2]).replace(/,/g, "")));
  candidates.forEach((c, i) => { const p = priceOf(c); if (p != null && prices.includes(p)) out.add(i); });
  // A title inside a longer found title the text says is not said itself ("Brow Pen" in "the brow pencil").
  const low = t.toLowerCase();
  const title = (i: number) => String(candidates[i]?.title ?? "");
  const lowTitle = (i: number) => title(i).trim().toLowerCase();
  for (const i of [...out]) if (lowTitle(i) && candidates.some((_, j) => j !== i && lowTitle(j).length > lowTitle(i).length && lowTitle(j).includes(lowTitle(i)) && low.includes(lowTitle(j)))) out.delete(i);
  if (out.size < 2) return out;
  // Several matched, some through words they share (the usual store: variants of one title, "טוש גבות חום" and
  // "טוש גבות שחור"). Only those the text tells apart count: by the whole title, or by a word or a price none of the
  // others matched has. With none told apart the text speaks of them all.
  const idx = [...out];
  const words = new Map(idx.map((i) => [i, new Set(titleWords(title(i)))]));
  const apart = idx.filter((i) => {
    const others = idx.filter((j) => j !== i);
    // Its whole title.
    if (title(i) && t.includes(title(i))) return true;
    if (referred.has(i)) return true;
    const p = priceOf(candidates[i]);
    if (p != null && prices.includes(p) && !others.some((j) => priceOf(candidates[j]) === p)) return true;
    return [...words.get(i)!].some((w) => !/^\d+$/.test(w) && low.includes(w) && !others.some((j) => words.get(j)!.has(w)));
  });
  return apart.length ? new Set(apart) : out;
}
/**
 * A cut took a member of the answer: a removed sentence named a found product (or its price) that what is left no
 * longer names, while what is left still names found products. The rest then reads as the whole answer and is not
 * ("יש חולצת ... ב-₪149." alone for "מה הכי זול?", with the ₪79 item cut).
 */
export function memberCutOf(removed: string[], left: string, candidates: any[]): boolean {
  if (!removed.length || !candidates.length) return false;
  const still = namedMembers(left, candidates);
  return still.size > 0 && removed.some((r) => [...namedMembers(r, candidates)].some((i) => !still.has(i)));
}
// A question that offers other products than the ones at hand ("שאציג עוד פריטים במחירים נמוכים?").
const OFFERS_OTHERS = /(?<![\u0590-\u05FF])(?:עוד\s+(?:כמה\s+)?(?:פריט|מוצר|אפשרו|דגמ|חלופ)[\u0590-\u05FF]*|(?:ה)?(?:פריטים|מוצרים|אפשרויות|דגמים|חלופות)\s+(?:ה)?(?:אחרים|אחרות|נוספים|נוספות))(?![\u0590-\u05FF])|\b(?:other|more|another|different)\s+(?:items?|products?|options?|models?)\b/iu;
/** Each product once: the same store id, or the same title at the same price (she cannot tell those two apart). */
function onceEach(candidates: any[]): (i: number) => boolean {
  const seen = new Set<string>();
  return (i) => {
    const c = candidates[i] ?? {};
    const title = String(c.title ?? "").trim().toLowerCase();
    const keys = [...(c.productId != null && String(c.productId) ? [`id:${c.productId}`] : []), ...(title ? [`t:${title}|${c.price ?? ""}`] : [])];
    if (keys.some((k) => seen.has(k))) return false;
    keys.forEach((k) => seen.add(k));
    return true;
  };
}
/**
 * Rule S: the products that go out with a reply, one measure for the cards and for the product lines of a text
 * channel. The set follows what the final text says:
 *  - never a product the text rules out;
 *  - after a cut, a product only a removed sentence named goes with that sentence;
 *  - a text that names none and is one question offering other products carries none;
 *  - a product the text names (its title, or a word only its title has) that it does not rule out and that is in
 *    stock is shown: in place of products the text names none of, and with none set on a product turn;
 *  - when she named a kind and found products are of it, a product stays when it is of her kind, when its title
 *    holds a word she said as the use, or when the text names it; with none of those, the found products of her kind
 *    the text does not rule out. Only her kind is ever added: a product of another kind is never put in for its use
 *    word ("גרבי ריצה" on "יש נעליים לריצה?");
 *  - each product once: by its id, and by its title at the same price.
 * `why` says which of these changed the set.
 */
export function shownProducts(a: { text: string; cards: string[]; candidates: any[]; unfit?: Set<number> | null; removed?: string[]; hers?: Set<number> | null; ofUse?: Set<number> | null; uses?: string[]; contactNames?: Array<string | null | undefined>; addNamed?: boolean }): { cards: string[]; why: string[] } {
  const { candidates } = a;
  const text = String(a.text ?? "");
  const unfit = a.unfit ?? new Set<number>();
  const why: string[] = [];
  let own = [...new Set(a.cards.map((k) => Number(/PRODUCT_(\d+)/i.exec(k)?.[1]) - 1).filter((i) => i >= 0 && i < candidates.length))];
  const had = own.length > 0;
  const step = (name: string, next: number[]) => { if (next.join() !== own.join()) { why.push(name); own = next; } };
  // Never by the customer's own first name ("נשמח לעזור, אריאל" with a product of that name found).
  // Nor by what follows a "not for", up to the comma: that is the use ("הטושים לא מתאימים לעיניים" names no product
  // whose title holds "לעיניים").
  let said = text;
  for (const m of text.matchAll(SAYS_UNFIT_ALL)) {
    const from = (m.index ?? 0) + m[0].length;
    const stop = said.slice(from).search(/[,;:.!?\n]/);
    const to = stop < 0 ? said.length : from + stop;
    said = said.slice(0, from) + " ".repeat(to - from) + said.slice(to);
  }
  const byName = namedMembers(said, candidates, "name", a.uses ?? [], a.contactNames ?? []);
  const spoken = namedMembers(text, candidates, "words");
  step("unfit", own.filter((i) => !unfit.has(i)));
  const cutNamed = new Set((a.removed ?? []).flatMap((r) => [...namedMembers(r, candidates, "name", a.uses ?? [])]));
  step("cut", own.filter((i) => !cutNamed.has(i) || spoken.has(i)));
  if (!spoken.size && (text.match(SENTENCES_RE) ?? []).filter((x) => x.trim()).length === 1 && /[?؟]\s*$/.test(text.trim()) && OFFERS_OTHERS.test(text)) { why.push("others"); own = []; }
  const recommended = [...byName].filter((i) => !unfit.has(i) && candidates[i]?.inventoryState !== "out_of_stock").slice(0, 3);
  if (recommended.length && !own.some((i) => byName.has(i)) && (had || a.addNamed)) step("named", recommended);
  if (a.hers?.size && own.length) {
    const keep = own.filter((i) => a.hers!.has(i) || !!a.ofUse?.has(i) || byName.has(i));
    const refill = [...a.hers].filter((i) => !unfit.has(i)).slice(0, 3);
    step("kind", keep.length ? keep : refill.length ? refill : own);
  }
  const once = onceEach(candidates);
  step("twice", own.filter((i) => once(i)));
  return { cards: own.map((i) => `PRODUCT_${i + 1}`), why };
}
/**
 * The found products that can go out with a text that names none of them: in stock and of her kind. When some are of
 * her kind by title or category, only those and the ones whose title holds a word she said as the use ("קונסילר
 * לעיניים" on "יש טוש לעיניים?"); any other found product is not what she asked for.
 */
export function ofHerAsk(candidates: any[], noun: string | null, incoming: string): number[] {
  const all = candidates.map((c, i) => ({ c, i })).filter((x) => x.c?.title && x.c.inventoryState !== "out_of_stock" && (!noun || ofNoun(x.c, noun)));
  if (!noun || !all.some((x) => ofHerKindStrict(x.c, noun))) return all.map((x) => x.i);
  const use = new Set(forHerUse(candidates, herUseWords(incoming, noun)));
  return all.filter((x) => ofHerKindStrict(x.c, noun) || use.has(x.i)).map((x) => x.i);
}
/** The found products whose title holds a word she said as the use. */
export function forHerUse(candidates: any[], uses: string[]): number[] {
  return candidates.flatMap((c, i) => (c?.title && uses.some((w) => String(c.title).toLowerCase().includes(w)) ? [i] : []));
}
/** The text speaks of the found products: the customer's noun when the found products are of it, or a word of a found title. */
export function aboutFound(text: string, candidates: any[], noun: string | null): boolean {
  const t = String(text ?? "").toLowerCase();
  if (noun && candidates.some((c) => ofHerKindStrict(c, noun)) && nounKeys(noun).some((k) => t.includes(k))) return true;
  return candidates.some((c) => (String(c?.title ?? "").toLowerCase().match(/\p{L}{4,}/gu) ?? []).some((w) => !TITLE_STOP.has(w) && t.includes(w)));
}
// A sentence that says the products do not fit the ask, directly ("לא מתאים ל", "מיועדים לגבות, לא לאזור העיניים");
// never "it is not stated that it fits" (that one keeps the products with its caveat).
const SAYS_UNFIT = /(?<![\u0590-\u05FF])[וש]?(?:לא|אינו|אינה|אינם|אינן)\s+(?:[\u0590-\u05FF]+\s+)?(?:מתאים|מתאימה|מתאימים|מתאימות|יתאים|יתאימו|תתאים|מיועד|מיועדת|מיועדים|מיועדות)(?![\u0590-\u05FF])|(?<![\u0590-\u05FF])(?:מיועד|מיועדת|מיועדים|מיועדות)\s+ל[^.!?\n]*?,\s*ו?לא\s+ל|\b(?:(?:is|are)\s+not|isn't|aren't)\s+(?:meant|intended|designed|suitable|made|a fit)\b|\b(?:does not|doesn't|do not|don't|will not|won't)\s+fit\b|\b(?:meant|intended|designed|made)\s+for\s+[^.!?\n]*?,\s*(?:and\s+)?not\s+for\b/iu;
// The same, for every place in a sentence.
const SAYS_UNFIT_ALL = new RegExp(SAYS_UNFIT.source, "giu");
// Where a sentence turns ("X does not fit, but Y does"): each side is read on its own.
const TURNS = /(?<![\u0590-\u05FF])(?:אבל|אך|אולם|ואילו|לעומת\s+זאת)(?![\u0590-\u05FF])|\b(?:but|however|whereas|while)\b/iu;
// It says something fits.
const SAYS_FIT = /(?<![\u0590-\u05FF])[וש]?(?:מתאים|מתאימה|מתאימים|מתאימות|יתאים|יתאימו|תתאים)(?![\u0590-\u05FF])|\b(?:fits?|suits?|suitable)\b/iu;
// What the sentence says the products ARE for ("מיועדים לגבות", "meant for brows"), up to the comma.
const FOR_WHAT = /(?<![\u0590-\u05FF])(?<!(?:לא|אינו|אינה|אינם|אינן)\s+(?:[\u0590-\u05FF]+\s+)?)[וש]?(?:מתאים|מתאימה|מתאימים|מתאימות|מיועד|מיועדת|מיועדים|מיועדות)\s+([^,.;!?\n]*)|\b(?<!not\s+|n't\s+)(?:meant|intended|designed|suitable|made)\s+for\s+([^,.;!?\n]*)/giu;
/** The sentence says the products are for the very thing her message asks for: a yes, which rules nothing out. */
function forHerAsk(part: string, incoming: string): boolean {
  const inc = String(incoming ?? "").toLowerCase();
  if (!inc.trim()) return false;
  for (const m of String(part ?? "").matchAll(FOR_WHAT)) {
    // Only up to a "not" ("מתאימים לגבות ולא לעיניים": for brows).
    const what = String(m[1] ?? m[2] ?? "").toLowerCase().split(/\s+(?:ו?לא|(?:and\s+)?not)\s/u)[0];
    for (const w of what.match(/[\p{L}]{3,}/gu) ?? []) {
      const forms = /^[לבהומשכ][\u0590-\u05FF]{3,}$/.test(w) ? [w, w.slice(1)] : [w];
      if (forms.some((f) => new RegExp(`(?<![\\p{L}])[הולבמשכ]{0,2}${f}(?![\\p{L}])`, "iu").test(inc))) return true;
    }
  }
  return false;
}
// A comma part that says yes ("קונסילר לעיניים כן", "the concealer does"): what it names fits.
const SAYS_YES = /(?<![\u0590-\u05FF])(?<!גם\s+)כן\s*[.!]*\s*$|\b(?:does|yes)\s*[.!]*\s*$/iu;
// A later comma part that goes on with the same "does not fit" ("וגם טוש גבות שחור", "טוש גבות שחור גם לא", "nor the black
// one"), never one that opens an offer ("וגם יש לנו קונסילר").
const GOES_ON = /^\s*(?:(?:ו?גם|וכן)(?![\u0590-\u05FF])(?!\s+(?:יש|אפשר|ניתן|כדאי)(?![\u0590-\u05FF]))|(?:and\s+)?(?:also|nor)\b)|(?:(?<![\u0590-\u05FF])גם\s+לא|\beither)\s*[.!]*\s*$/iu;
// A condition, not a statement ("אם הגוון לא מתאים אפשר להחליף", "if it does not fit"): it rules nothing out.
const CONDITION = /(?<![\u0590-\u05FF])(?:[ושה]?אם(?![\u0590-\u05FF])|במידה\s+[וש]|במקרה\s+(?:[וש]|של(?![\u0590-\u05FF])))|\b(?:if|in case|unless)\b/iu;
// What a "fits" word is for ("מתאימים לגבות בלבד", "fits the brows"): the use, never a product. It ends at a comma, at
// a "not", or at a new subject joined by "and".
const FIT_FOR = /((?<![\u0590-\u05FF])[וש]?(?:מתאים|מתאימה|מתאימים|מתאימות|יתאים|יתאימו|תתאים|מיועד|מיועדת|מיועדים|מיועדות)\s+(?:(?:רק|גם|בעיקר|במיוחד)\s+)?)(ל[\u0590-\u05FF]+(?:\s+(?!ו?לא(?![\u0590-\u05FF]))(?!ו(?!ל)[\u0590-\u05FF])[^\s,.;:!?]+)*)|(\b(?:fits?|suits?|(?:suitable|meant|intended|designed|made)\s+for)\s+)((?:(?!(?:and|but|nor|or|not)\b)[^\s,.;:!?]+\s*)+)/giu;
const SAYS_FIT_ALL = new RegExp(SAYS_FIT.source, "giu");
// Words that go on with the same subject between a "fits" and a "not" ("מתאימים לגבות, הם לא מתאימים לעיניים").
const JOINS = /(?<![\p{L}])(?:ו?(?:גם|הם|הן|הוא|היא|זה)|and|they|it|also|for)(?![\p{L}])/giu;
// "for" as part of a verb ("looking for a pen") opens no use.
const HER_FOR = /(?<!\b(?:looking|searching|search|asking|asked|ask|waiting|wait|thanks|thank you|paying|paid|pay)\s+)\bfor\s+([^,.;!?\n]*)/giu;
// A word right after her kind's word that names no other product: it points at the found ones, or the sentence
// goes on ("טושים כאלה", "קרם זה", "נעליים לא מתאימות").
const POINTS_AT_FOUND = /^(?:ה?(?:זה|זאת|זו|אלה|אלו|ללו)|כ(?:זה|זאת|זו|אלה|אלו)|ש(?:מצאנו|מצאתי|נמצאו|לנו|לכם|לך|יש|ראית|הצגתי|הצגנו|הצענו|הראיתי|ציינתי|ציינת|הזכרת|שאלת|ביקשת|חיפשת|רצית|בחרת|ברשימה|בחנות|במלאי|למעלה)|[וש]?(?:לא|אין|אינו|אינה|אינם|אינן|כן|גם|אכן|הם|הן|הוא|היא|זה|מתאים|מתאימה|מתאימים|מתאימות|יתאים|יתאימו|תתאים|מיועד|מיועדת|מיועדים|מיועדות)|של|עצמו|עצמה|עצמם|עצמן|אצלנו|בחנות|ברשימה|במלאי|כאן|כרגע|עדיין|כבר|רק|פחות|ממש|בכלל|לצערי|לצערנו|כנראה|למעלה)$/u;
// Where the words that describe a use end ("לעיניים רגילות הם מתאימים": at "הם"): a pronoun, a "fits" word, a yes.
const USE_ENDS = "(?:ו?(?:גם|הם|הן|הוא|היא|זה|כן)|[וש]?(?:מתאים|מתאימה|מתאימים|מתאימות|יתאים|יתאימו|תתאים))(?![\\p{L}])";
/** The words her message says as the use ("עיניים" in "יש טוש לעיניים?", "winter" in "something for winter?"), never her kind's word. */
export function herUseWords(incoming: string, noun: string | null = null): string[] {
  const inc = String(incoming ?? "").toLowerCase();
  const keys = noun ? nounKeys(noun) : [];
  const words = [...inc.matchAll(/(?<![\u0590-\u05FF])ל([\u0590-\u05FF]{3,})(?![\u0590-\u05FF])/gu)].map((m) => m[1]);
  for (const m of inc.matchAll(HER_FOR)) words.push(...(m[1].match(/[a-z]{3,}/g) ?? []).filter((w) => !TITLE_STOP.has(w)));
  return [...new Set(words)].filter((w) => !keys.some((k) => w.includes(k)));
}
/**
 * The found products a text says do not fit. A sentence (or the side of its turn) that says so rules out the
 * products it speaks of, read in this order: a product it says by its whole title; else the found products of her
 * kind when it says her kind's word (only those of them it tells apart, when it does; else never one the text names
 * elsewhere, the one it offers in their place stays); only then a product matched through single words of its
 * title. Her kind's word said with no "the" and with a word right after it that no found title of her kind holds
 * ("קרם ידיים" beside the face creams) speaks of another product and rules none out. A word she said as the use
 * tells one of her kind apart only right at the kind's word ("נעלי הריצה"), never from elsewhere in the sentence.
 * A side of the turn, or a sentence, that says fits for a use she named with no subject of its own ("..., אבל
 * לעיניים רגילות הם מתאימים") speaks of the subject of the one before it, and what the text says fits for part of
 * what she asks is not ruled out.
 * What follows the "not for" words is the use, never a product ("לא מתאים לעיניים" does not name the product
 * whose title holds "לעיניים"), and so is what follows a "fits" word; a product matched only through a word her own
 * message says as the use ("לעיניים הטושים לא מתאימים" on "יש טוש לעיניים?") is never the subject. When the sentence
 * also says something fits and another subject stands between that and the "not", which is which is not guessed
 * and it rules none out; with one subject it rules it out ("הטושים מתאימים לגבות בלבד, ולא מיועדים לעיניים": the
 * pens, whatever else was found). Never one the text says fits. A condition ("אם הגוון לא מתאים") rules nothing
 * out, nor does a sentence about shipping or a size, and one that says they are for what she asks ("מיועדים לגבות,
 * לא לעיניים" on an ask for brows) is a yes.
 */
export function unfitProducts(text: string, candidates: any[], noun: string | null = null, incoming = ""): Set<number> {
  const out = new Set<number>();
  const fits = new Set<number>();
  const blank = (m: string) => " ".repeat(m.length);
  const all = candidates.map((_, i) => i);
  const titleOf = (i: number) => String(candidates[i]?.title ?? "").trim().toLowerCase();
  const titles = [...new Set(all.map(titleOf).filter(Boolean))].sort((a, b) => b.length - a.length);
  // The products a text says by their whole title, the longest first (a title that is only the start of a longer
  // one the text says is not said), and the text without them.
  const wholeTitles = (v: string) => {
    let left = v.toLowerCase();
    const hit = new Set<number>();
    for (const title of titles) {
      if (!left.includes(title)) continue;
      all.forEach((i) => { if (titleOf(i) === title) hit.add(i); });
      left = left.split(title).join(" ".repeat(title.length));
    }
    return { hit, left };
  };
  const hers = herUseWords(incoming, noun);
  const lessHers = (v: string) => hers.reduce((t, w) => t.replace(new RegExp(`(?<![\\p{L}])[הולבמשכ]{0,2}${w}(?![\\p{L}])`, "giu"), blank), v);
  const pieces = (String(text ?? "").match(SENTENCES_RE) ?? []).flatMap((s) => s.split(TURNS));
  // What each sentence, or side of its turn, ruled out.
  const ruled: number[][] = [];
  // It speaks of nothing of its own: only a pronoun, the "fits" words, and a use she named with the words that
  // describe it ("לעיניים רגילות הם מתאימים", "הם מתאימים לעיניים רגילות").
  const noSubjectOfItsOwn = (v: string) => {
    const left = hers.reduce((t, w) => t.replace(new RegExp(`(?<![\\p{L}])[הולבמשכ]{0,2}${w}(?![\\p{L}])(?:\\s+(?!${USE_ENDS})[\\p{L}]+)*`, "giu"), blank), v);
    return !/\p{L}{2,}/u.test(left.replace(SAYS_FIT_ALL, blank).replace(JOINS, blank).replace(/(?<![\u0590-\u05FF])כן(?![\u0590-\u05FF])/gu, blank));
  };
  // Each place a Hebrew text says her kind's word: the letters in front of it, and the word right after it.
  const kindWord = noun && /[\u0590-\u05FF]/.test(noun) ? new RegExp(`(?<![\\p{L}])([ושלבמכה]{0,3}?)(?:${nounKeys(noun).map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})[\\p{L}]*(?:\\s+([\\p{L}]+))?`, "giu") : null;
  const kindPlaces = (v: string) => (kindWord ? [...v.matchAll(kindWord)] : []);
  // A word as written and without its one-letter prefix ("הריצה", "ריצה"), and whether a product's title holds it
  // (the title's word, or the title's word with an ending: "שחורים" for "שחור").
  const forms = (w: string) => [...new Set([w, w.replace(/^[הולבמשכ](?=[\u0590-\u05FF]{3,})/u, "")])];
  const holds = (i: number, w: string) => (titleOf(i).match(/\p{L}{3,}/gu) ?? []).flatMap(forms).some((t) => forms(w.toLowerCase()).some((a) => a.startsWith(t)));
  // It says her kind's word with no "the", and each time a word right after it that no title of her kind holds and
  // that points at nothing found ("קרם ידיים" beside the face creams): it speaks of another product.
  const speaksOfAnother = (v: string, kind: number[]) => {
    const places = kindPlaces(lessHers(v));
    return places.length > 0 && places.every((m) => !m[1].includes("ה") && !!m[2] && !POINTS_AT_FOUND.test(m[2]) && !kind.some((i) => holds(i, m[2])));
  };
  for (let n = 0; n < pieces.length; n++) {
    const x = pieces[n];
    // "Not stated that it fits" rules nothing out; what the sentence says past those words still counts.
    const said = x.replace(NEG_THAT_FIT, blank);
    // Each place it says "does not fit", never inside a condition (the clause before it holds an "if").
    const unfit = [...said.matchAll(SAYS_UNFIT_ALL)].filter((m) => !CONDITION.test(said.slice(0, m.index ?? 0).split(/[,;:]/).at(-1) ?? ""));
    if (!unfit.length || forHerAsk(said, incoming)) {
      // It says they fit, or that they are for what she asks: the products it names are never ruled out.
      if (SAYS_FIT.test(said.replace(SAYS_UNFIT_ALL, " ")) || (said.match(FOR_WHAT) ?? []).length > 0) namedMembers(x, candidates).forEach((i) => fits.add(i));
      // It says fits (or yes) for a use she named and has no subject of its own: it speaks of the subject of the
      // side before it, and a product the text says fits for part of what she asks is not ruled out.
      if ((SAYS_FIT.test(said) || SAYS_YES.test(said)) && lessHers(x) !== x && noSubjectOfItsOwn(said)) (ruled[n - 1] ?? []).forEach((i) => fits.add(i));
      continue;
    }
    // The sentence without what follows each "not for", up to the comma.
    let whole = x;
    for (const m of unfit) {
      const from = (m.index ?? 0) + m[0].length;
      const stop = whole.slice(from).search(/[,;:]/);
      const to = stop < 0 ? whole.length : from + stop;
      whole = whole.slice(0, from) + " ".repeat(to - from) + whole.slice(to);
    }
    // The words speak of the subject of their own comma part ("הטושים לא מתאימים לעיניים, קונסילר לעיניים כן": the
    // pens). A later part that says yes or says fits marks its products as fitting, and so does an earlier one when
    // their own part has a subject ("קונסילר לעיניים מתאים, הטושים לא"); with none there, the earlier part holds it
    // ("הטושים מתאימים לגבות בלבד, ולא מיועדים לעיניים"). A later part is the subject too only when it goes on with the
    // same words ("וגם טוש גבות שחור").
    const parts: Array<{ from: number; to: number }> = [];
    let at = 0;
    for (const m of said.matchAll(/[,;:]/g)) { parts.push({ from: at, to: m.index ?? 0 }); at = (m.index ?? 0) + 1; }
    parts.push({ from: at, to: said.length });
    const own = (p: { from: number; to: number }) => unfit.some((m) => (m.index ?? 0) < p.to && (m.index ?? 0) + m[0].length > p.from);
    const firstOwn = parts.findIndex(own);
    const titleSaid = (v: string) => all.filter((i) => (String(candidates[i]?.title ?? "").toLowerCase().match(/\p{L}{4,}/gu) ?? []).some((w) => !TITLE_STOP.has(w) && v.toLowerCase().includes(w)));
    const hasSubject = (v: string) => {
      const { hit, left } = wholeTitles(v);
      const rest = lessHers(left);
      return hit.size > 0 || namedMembers(rest, candidates).size > 0 || (!!noun && nounKeys(noun).some((k) => rest.includes(k))) || titleSaid(rest).length > 0;
    };
    const only = (keep: (p: { from: number; to: number }, k: number) => boolean) => parts.reduce((v, p, k) => (keep(p, k) ? v : v.slice(0, p.from) + " ".repeat(p.to - p.from) + v.slice(p.to)), whole);
    const ownHas = hasSubject(only(own));
    const yes = parts.map((p, k) => !own(p) && (k > firstOwn || ownHas) && (SAYS_FIT.test(said.slice(p.from, p.to)) || SAYS_YES.test(said.slice(p.from, p.to))));
    parts.forEach((p, k) => { if (yes[k]) namedMembers(x.slice(p.from, p.to), candidates).forEach((i) => fits.add(i)); });
    // A part that says yes or fits to the very use her message asks for, with no subject of its own ("לעיניים הטושים לא
    // מתאימים, לגבות כן" on an ask for brows): the sentence is a yes.
    if (parts.some((p, k) => yes[k] && !hasSubject(x.slice(p.from, p.to)) && lessHers(x.slice(p.from, p.to)) !== x.slice(p.from, p.to))) continue;
    let subject = only((p, k) => own(p) || (!yes[k] && (k < firstOwn || GOES_ON.test(said.slice(p.from, p.to)))));
    // Its own part and the parts before it name none and speak of none: the subject is in the parts after ("לא
    // מתאימים לעיניים: טוש גבות חום, טוש גבות שחור").
    if (!hasSubject(subject)) subject = only((_, k) => !yes[k]);
    const held = parts.filter((p, k) => !yes[k] && subject.slice(p.from, p.to).trim());
    // What the text names outside the parts that hold this subject.
    const elsewhere = () => namedMembers([...pieces.slice(0, n), parts.filter((p) => !held.includes(p)).map((p) => x.slice(p.from, p.to)).join(" , "), ...pieces.slice(n + 1)].join(" "), candidates);
    // Who the sentence speaks of. First a product said by its whole title.
    const titled = wholeTitles(subject);
    // The rest, without what each "fits" word is for.
    const core = titled.left.replace(FIT_FOR, (_m, a, b, c, d) => (a ?? c) + " ".repeat(String(b ?? d).length));
    // Else her kind, when the sentence says her kind's word: by its title or category; a title in another script
    // than her word ("Miss eyebrows Pen" for "טוש") cannot say, and counts unless its category says otherwise.
    const inHerScript = (c: any) => (/[\u0590-\u05FF]/.test(noun ?? "") ? /[\u0590-\u05FF]/ : /[a-z]/i).test(String(c?.title ?? ""));
    const kind = noun && nounKeys(noun).some((k) => core.includes(k)) ? all.filter((i) => ofHerKindStrict(candidates[i], noun) || (!inHerScript(candidates[i]) && ofNoun(candidates[i], noun))) : [];
    // Only those of her kind the sentence tells apart ("הטוש השחור"), when it does.
    // The word right at the kind's word tells them apart ("נעלי הריצה"); a word she said as the use never does from
    // elsewhere in the sentence ("לריצה ארוכה הנעליים שמצאנו").
    const atKind = kindPlaces(core).map((m) => m[2]).filter(Boolean);
    const byWord = kind.filter((i) => atKind.some((w) => holds(i, w)));
    const apart = kind.length ? namedMembers(lessHers(core), candidates) : new Set<number>();
    const narrowed = byWord.length && byWord.length < kind.length ? byWord : kind.filter((i) => apart.has(i));
    const another = speaksOfAnother(core, kind);
    // Only then single words of a title, never a word her own message says as the use.
    const single = namedMembers(lessHers(core), candidates);
    const chosen = titled.hit.size ? [...titled.hit]
      : another ? []
      : kind.length ? (narrowed.length ? narrowed : kind.filter((i) => !elsewhere().has(i)))
      : single.size ? [...single]
      : titleSaid(lessHers(core)).filter((i) => !elsewhere().has(i));
    // The parts that hold the subject also say something fits, and between that "fits" and a later "not" stands a
    // word that is no joiner and no use she asked for: the "not" has a subject of its own, found or not ("הקונסילר
    // מתאים והשפתון לא מתאים"), and which is which is not guessed. With nothing there the "fits" is the subject's own
    // ("מתאימים לגבות בלבד, ולא מיועדים לעיניים") and the subject is ruled out, whatever else was found.
    const flat = held.map((p) => said.slice(p.from, p.to)).join(" , ").replace(FIT_FOR, (_m, a, b, c, d) => (a ?? c) + " ".repeat(String(b ?? d).length));
    const fitWords = flat.replace(SAYS_UNFIT_ALL, blank);
    if ([...flat.matchAll(SAYS_UNFIT_ALL)].some((m) => {
      const fit = [...fitWords.slice(0, m.index ?? 0).matchAll(SAYS_FIT_ALL)].at(-1);
      return !!fit && /\p{L}{2,}/u.test(lessHers(fitWords.slice((fit.index ?? 0) + fit[0].length, m.index ?? 0)).replace(JOINS, " "));
    })) continue;
    ruled[n] = chosen;
    chosen.forEach((i) => out.add(i));
  }
  fits.forEach((i) => out.delete(i));
  return out;
}
// A request for the base's sizes ("אפשר לשלוח את רוחב ועומק הבסיס", "מה המידות של המכשיר?").
const ASKS_FOR_SIZES = /(?<![\u0590-\u05FF])(?:לשלוח|תשלחו|שלחו|לכתוב|כתבו|מה)\s+(?:לי\s+|לנו\s+)?(?:את\s+)?(?:ה)?(?:רוחב|עומק|אורך|מידות|גודל|מידה)|\b(?:send|tell) (?:me |us )?(?:the )?(?:width|depth|size|dimensions)\b/iu;
const stillCheckingRe = /(?<![\u0590-\u05FF])(?:עדיין\s+(?:בבדיקה|בודקים|נבדק)|אצל\s+הצוות)(?![\u0590-\u05FF])|\bstill (?:checking|being checked)\b/iu;
// The problems the cleanup removes itself (a sentence cut or a style fix), with no model round.
const DIRECT_KINDS = new Set<string>(["style", "ungrounded_price", "price_of_other_product", "derived_measure", "ungrounded_attribute", "card_reference", "dangling_reference", "echoed_size", "ungrounded_number", "unsafe_tip", "device_mismatch", "ungrounded_positive_fit", "ungrounded_negative_fit", "claims_attachment", "ungrounded_source", "price_against_store", "inactive_order_unlabelled", "order_state_unread"]);
// The titles the last product lookup found (the focus when the reply named none by its exact title).
const FOCUS_FACT = "_focusTitles";
export function focusTitlesOf(facts: Record<string, unknown> | null | undefined): string[] {
  try { const v = JSON.parse(String(facts?.[FOCUS_FACT] ?? "[]")); return Array.isArray(v) ? v.map(String).filter(Boolean).slice(0, 5) : []; } catch { return []; }
}
// The message speaks of price: a number in digits or words (either language), a currency, or a bound word.
const PRICE_TALK = /\d|(?<![\u0590-\u05FF])(?:עשר|עשרים|שלושים|ארבעים|חמישים|שישים|שבעים|שמונים|תשעים|מאה|מאתיים|שלוש\s*מאות|ארבע\s*מאות|חמש\s*מאות|אלף|אלפיים|שקל|שקלים|ש["״']?ח|עד|מתחת|פחות\s+מ|מעל|יותר\s+מ|בסביבות|באזור|לא\s+יקר|לא\s+יקרה|זול|זולה|זולים|מחיר|תקציב)(?![\u0590-\u05FF])|[₪$€]|\b(?:ten|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|shekels?|nis|ils|under|below|less than|up to|around|about|over|above|cheap|cheaper|inexpensive|affordable|budget|price)\b/iu;
// A fresh list question: what is on sale, what is new (never a follow-up adding an attribute).
const FRESH_LIST_ASK = /(?<![\u0590-\u05FF])ו?ה?(?:מבצע|מבצעים|במבצע|הנחה|הנחות|חדש|חדשים|חדשות|חדשה)(?![\u0590-\u05FF])|\b(?:on sale|sale|discounts?|new|newest|latest)\b/iu;
const BUDGET_CONTINUES = /(?<![\u0590-\u05FF])(?:מזה|מזאת|מהם|מהן|מתוכם|מתוכן|מאלה|מאלו|באותו\s+תקציב|באותו\s+מחיר|בתקציב|תקציב|זול|זולים|זולה|יותר\s+זול)(?![\u0590-\u05FF])|\b(?:of these|of them|within (?:that|the) budget|cheaper|budget)\b/iu;
/** A store search's args, cleaned (rating 83086356): no 0..0 price, an audience only when she names one, never her whole message as the query. */
export function cleanSearchArgs<T extends Record<string, any>>(args: T, incoming: string): T {
  const ea: any = { ...args };
  if (!(Number(ea.price_min) > 0)) delete ea.price_min;
  if (!(Number(ea.price_max) > 0)) delete ea.price_max;
  // A price bound only when this message names a price or continues the budget ask (dev round k6: "מה יש במבצע?" after
  // "עד 100" kept the 100 and lost the store's other sale items).
  // Only a fresh list question with no price talk loses it ("מה יש במבצע?", "מה חדש?"); her own budget in words ("עד מאה
  // שקל", "לא יקר") and a short follow-up ("ובשחור?") keep it (the Supervisor's probe of 22969e1f).
  if ((ea.price_min != null || ea.price_max != null) && FRESH_LIST_ASK.test(String(incoming ?? "")) && !PRICE_TALK.test(String(incoming ?? "")) && !BUDGET_CONTINUES.test(String(incoming ?? ""))) { delete ea.price_min; delete ea.price_max; }
  if (ea.audience && !AUDIENCE_WORDS.test(String(incoming ?? ""))) delete ea.audience;
  const whole = String(incoming ?? "").trim();
  if (typeof ea.query === "string" && (ea.query.trim() === whole || ea.query.length > 60)) {
    // A size is one word (2026-12-02, Amazonas: "טרריום של 45×45×60" searched "עולה טרריום 45 45" and lost the 60).
    const words = (ea.query.match(/\d+(?:[.,]\d+)?(?:\s*[×xX*]\s*\d+(?:[.,]\d+)?)+|[\p{L}\p{N}'׳-]{2,}/gu) ?? []).map((w: string) => w.replace(/\s+/g, "").replace(/^[והבלמש](?=[A-Za-z])/, "")).filter((w: string) => !SEARCH_FILLER.has(w.toLowerCase()));
    ea.query = words.slice(0, 4).join(" ") || ea.query;
  }
  return ea;
}
/** She asks for men's or women's items in so many words (not her own verb's gender). */
const AUDIENCE_WORDS = /(?<![\u0590-\u05FF])[ו]?(?:לגבר|לגברים|לבעלי|לבן\s+הזוג|גברים|גברי|לאישה|לאשה|לנשים|נשים|נשי|לאשתי|לבת\s+הזוג|לבחור|לבחורה|לילד|לילדה)(?![\u0590-\u05FF])|\b(?:men'?s|women'?s|for (?:men|women|him|her|my (?:husband|wife|boyfriend|girlfriend)))\b/iu;
/** The words a query never needs ("היי", "אני מחפשת", "יש לכם"). */
const SEARCH_FILLER = new Set(["היי", "הי", "שלום", "אהלן", "אני", "מחפשת", "מחפש", "מחפשים", "רוצה", "רוצים", "צריכה", "צריך", "יש", "לכם", "לך", "את", "של", "על", "עם", "זה", "אם", "בבקשה", "תודה",
  // Question words name no product (2026-11-25, Tehila: "מה לגבי סוליקה בנדנה גינס?" searched "מה לגבי סוליקה בנדנה" and
  // lost "גינס" to the four-word cap).
  "מה", "לגבי", "האם", "איזה", "איזו", "אילו", "כמה", "עולה", "עולים", "גם", "עוד", "קצת", "בעצם", "what", "about", "is", "there", "any",
  // Asking to be told or shown names no product either (2026-12-08, dev demo c30a0451: "ספרי לי על Astra טייץ v עם פס
  // סיליקון" searched "ספרי לי Astra טייץ", the four-word cap took "פס סיליקון", and the shorter title's card came).
  // Not "ספר" alone: it is also a book.
  "ספרי", "ספרו", "תספרי", "תספר", "תספרו", "לי", "לנו", "הראי", "הראה", "הראו", "תראי", "תראה", "תראו", "אשמח", "לשמוע", "לדעת",
  "tell", "me", "show", "us",
  "hi", "hello", "i", "am", "looking", "for", "want", "need", "do", "you", "have", "please", "the", "a"]);
/** A how-to or video ask, for the link fallback. */
const HOWTO_LINK_ASK = /(?<![\u0590-\u05FF])[וה]?(?:סרטון|סרטונים|הדרכה|מדריך|קישור|לינק)(?![\u0590-\u05FF])|\b(?:video|tutorial|guide|link)\b/iu;
// The part every holding line shares, whatever its noun (stillCheckingLine).
const HOLD_LINE_CORE = { he: "עדיין בבדיקה אצל הצוות", en: "still being checked by the team" } as const;
/**
 * The second fixed holding line (C pinned rating: the same line in sent messages 3 and 5 after a silent 4, and
 * 9 and 11). When the last message SENT was the holding line and the hold must still say something, this one.
 */
/** "No match came up" or "send me the sizes" (C pinned rating: said to a customer who had just sent them). */
const NO_MATCH_SEND_SIZES = /(?<![\u0590-\u05FF])(?:לא\s+(?:הופיעה|הופיע|נמצאה|נמצא|עלתה|עלה|מצאתי|מצאנו)\s+(?:לי\s+)?התאמה|(?:שלחי|תשלחי|שלח|תשלח|שלחו|תשלחו)\s+(?:לי\s+)?(?:את\s+)?(?:ה)?מידות)|\b(?:no match (?:came up|found)|send (?:me )?(?:the )?(?:sizes|measurements))\b/iu;
/**
 * A machine wrote it: a one-time code, or another business's automated greeting or away message (the relevance
 * fast rules, the same shape and timing). Null when a person may have.
 */
export function machineInbound(channel: string, history: any[], incoming: string): "one_time_code" | "auto_reply" | "seller_pitch" | "story_mention" | null {
  if (oneTimeCode(incoming)) return "one_time_code";
  // Asks nothing of us: a seller's offer to the business, a story mention with no words (replay d, 2026-11-18).
  // Not on the business's own site chat or voice (never labelled either: a visitor there is the business's).
  if (relevanceChannel(channel) && sellerPitch(incoming)) return "seller_pitch";
  if (storyMentionOnly(incoming)) return "story_mention";
  const msgs = (history ?? []).map((m: any) => ({ direction: m?.direction, body: m?.body, createdAt: m?.createdAt, messageType: m?.messageType, metadata: m?.metadata }));
  const lastIn = [...msgs].reverse().find((m) => m.direction === "INBOUND");
  if (incoming && String(lastIn?.body ?? "").trim() !== incoming.trim()) msgs.push({ direction: "INBOUND", body: incoming, createdAt: new Date(), messageType: null, metadata: null });
  const first = msgs.find((m) => m.messageType !== "system" && String(m.body ?? "").trim());
  return autoReply({ channel, messages: msgs, firstDirection: first?.direction === "OUTBOUND" ? "OUTBOUND" : first ? "INBOUND" : null }) ? "auto_reply" : null;
}
/**
 * The reply is only one short counter-question while she asked a direct question ("how", "what", "which", "is
 * it"): what a cut leaves, no answer. 8 words or fewer, one sentence, ending in "?".
 */
// Asks for an EXPLANATION only: a counter-question cannot answer one. A value ask may need a detail first ("כמה
// עולה משלוח?" answered by "לאיזו עיר?").
const DIRECT_ASK = /(?<![\u0590-\u05FF])[וש]?(?:איך|כיצד|למה|מדוע|מה\s+ההבדל|מה\s+זה|מהו|מהי|מה\s+המשמעות)(?![\u0590-\u05FF])|\b(?:how|why|what is|what's|what are|what's the difference)\b/iu;
export function danglingQuestion(reply: string, incoming: string): boolean {
  const r = String(reply ?? "").trim();
  if (!r || !/[?\u061F]\s*$/u.test(r)) return false;
  if ((r.match(/[.!?](?=\s+\S)/g) ?? []).length > 0) return false;
  return r.split(/\s+/).length <= 8 && DIRECT_ASK.test(String(incoming ?? ""));
}
/**
 * The fixed team line once, and no other sentence that offers or tells the same pass: an offer is untrue once it
 * is done ("אפשר להעביר לצוות" before "העברתי את זה לצוות"). Unchanged when the fixed line is not there.
 */
// "העברנו" is the same told pass (prod replay on 1b35c535, Bimi payment: two team clauses in one reply).
const FIXED_PASS = /(?<![\u0590-\u05FF])[ו]?(?:העברתי|העברנו)\s+(?:את\s+(?:זה|השאלה|הבקשה|הפנייה|הבדיקה|הנושא)\s+)?לצוות|\b(?:I|we)'ve passed (?:this|it|the question) to the team\b/iu;
const OTHER_PASS = /(?<![\u0590-\u05FF])(?:להעביר|אעביר|נעביר|לשאול\s+את|אשאל\s+את|נשאל\s+את|לבדוק\s+עם)\s+(?:\S+\s+){0,3}?(?:[לה]|לה)?צוות|והתשובה\s+תגיע\s+כאן|(?<![\u0590-\u05FF])ו?הצוות\s+(?:יבדוק|יחזור|יעדכן|יענה|יטפל)(?![\u0590-\u05FF])|\b(?:pass (?:it|this) (?:on )?to the team|ask the team|check with the team|the answer will come here)\b/iu;
export function oneTeamPass(reply0: string): string {
  // An emoji then a new word ends a sentence ("...כאן בצ'אט 😊 העברתי את זה לצוות", rating of d2f10620, NE'A).
  const MARK = "\u2063";
  const reply = String(reply0 ?? "").replace(/(\p{Extended_Pictographic}\uFE0F?)\s+(?=\p{L})/gu, `$1${MARK}`);
  const parts = String(reply ?? "").replace(new RegExp(MARK, "g"), `${MARK}\n`).match(/(?:https?:\/\/[^\s]*[^\s.!?,;:)\]"'״]|[^.!?\n]|(?<=[A-Za-z0-9])\.(?=[A-Za-z0-9])|(?<=[\u0590-\u05FF0-9])\.(?=[\u0590-\u05FF0-9]))+[.!?]*\s*|\n+/g) ?? [];
  if (!parts.some((p) => FIXED_PASS.test(p))) return reply0;
  // The most specific told pass stays ("את שאר הפריטים העברתי לצוות" over the generic line), the others go.
  const keep = parts.filter((p) => FIXED_PASS.test(p)).sort((a, b) => b.trim().length - a.trim().length)[0];
  // A sentence goes only when the pass is all it says; with other content only its pass clause goes
  // ("גפן מתאים למיקסר, ולגבי הטוסטר אשאל את הצוות." keeps "גפן מתאים למיקסר.").
  const withoutPass = (p: string, re: RegExp): string => {
    const end = /[.!?]+\s*$/.exec(p)?.[0] ?? "";
    const body = p.slice(0, p.length - end.length);
    const clauses = body.split(/,\s*/);
    const rest = clauses.filter((c) => !re.test(c) && !FIXED_PASS.test(c) && !OTHER_PASS.test(c) && !/^\s*(?:ו|and\b)?\s*(?:ולגבי|לגבי)?\s*$/iu.test(c));
    if (rest.length === clauses.length) return "";
    const words = rest.join(" ").trim().split(/\s+/).filter(Boolean).length;
    // A tail with no head goes with its sentence (0b5f2b46 prod replay, Smoovee: "או לעדכן כשיש יחידות אחרונות.").
    const left = rest.join(", ").trim();
    if (/^(?:או|ו?אבל|אך|וגם|ו?לכן|or|and|but)(?![\p{L}])/iu.test(left) || cutFragment(left)) return "";
    return words >= 2 ? `${left}${end.trim() ? end.trim()[0] : "."} ` : "";
  };
  const kept = parts.map((p) => {
    if (FIXED_PASS.test(p)) return p === keep ? p : withoutPass(p, FIXED_PASS);
    // The holding lines are their own fixed text, never cut here.
    if (p.includes(HOLD_LINE_CORE.he) || p.includes(HOLD_LINE_CORE.en) || p.includes(HOLD_SETTLED_HE) || p.includes(HOLD_SETTLED_EN)) return p;
    return OTHER_PASS.test(p) ? withoutPass(p, OTHER_PASS) : p;
  }).filter((p) => p !== "");
  return kept.join("").replace(new RegExp(`${MARK}\\n?`, "g"), " ").replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}
/** The customer will look on their own ("אני אחפש לבד", "אסתכל באתר", "I'll look myself"). */
const SELF_SEARCH = /(?<![\u0590-\u05FF])(?:(?:אני\s+)?(?:אחפש|אסתכל|אבדוק|אעבור|אציץ)\s+(?:לבד|בעצמי|באתר|על\s+האתר)|(?:אני\s+)?אסתדר\s+(?:לבד|בעצמי))(?![\u0590-\u05FF])|\b(?:i'?ll (?:look|search|browse|check) (?:myself|on my own|on the (?:site|website))|i'?ll find it myself)\b/iu;
export const selfSearch = (incoming: string) => SELF_SEARCH.test(normalizeQuotes(String(incoming ?? "")));
/**
 * The first draft's closing question, when the rewrite answered without one (prod replay on 1b35c535, Smoovee:
 * "אפשר להזמין?" got the link and lost "איזה מכשיר מחפשים עבורו משטח?"): one question, not asked before, kept.
 */
export function withClosingQuestion<T extends { reply: string }>(rewrite: T, original: { reply: string } | null, previousBotReplies: string[]): T {
  if (!original || /\?/.test(rewrite.reply ?? "")) return rewrite;
  const parts = String(original.reply ?? "").trim().match(/(?:https?:\/\/[^\s]*[^\s.!?,;:)\]"'״]|[^.!?\n]|(?<=[A-Za-z0-9])\.(?=[A-Za-z0-9])|(?<=[\u0590-\u05FF0-9])\.(?=[\u0590-\u05FF0-9]))+[.!?]*/g) ?? [];
  const q = parts.at(-1)?.trim() ?? "";
  if (!/\?$/.test(q) || q.split(/\s+/).length < 3 || /PRODUCT_\d|https?:\/\/|\d/.test(q) || teamPassIn(q)) return rewrite;
  // Never a question that states an absence, a lack of information or offers the team: the rewrite answered it (rating of
  // f46b5a49, NE'A: the video link, then "אין לי כאן קישור לסרטון..., להעביר לצוות בקשה לקישור?").
  if (/(?<![\u0590-\u05FF])(?:צוות|הצוות|לצוות)(?![\u0590-\u05FF])|\bteam\b/iu.test(q) || noInfo(q) || /(?<![\u0590-\u05FF])(?:אין\s+(?:לי|לנו|כאן|מידע)|לא\s+(?:מצאתי|מצאנו|צירפתי|צירפנו|מצוין))(?![\u0590-\u05FF])|\b(?:i (?:don't|do not) have|we (?:don't|do not) have|couldn't find)\b/iu.test(q)) return rewrite;
  if (previousBotReplies.some((b) => repeatsQuestion(q, b)) || String(rewrite.reply ?? "").includes(q)) return rewrite;
  return { ...rewrite, reply: `${String(rewrite.reply ?? "").trim()} ${q}`.trim() };
}
/** The reply without its "we checked" clauses (a sentence that says nothing else goes). */
const CHECKED_CLAIM = /(?<![\u0590-\u05FF])[ושכ]?(?:ביררנו|ביררתי|בדקנו|בדקתי|וידאנו|וידאתי)(?![\u0590-\u05FF])|\b(?:(?:i|we)(?:'ve| have)? (?:checked|verified|looked into it))\b/iu;
export function withoutCheckedClaims(reply: string): string {
  const parts = String(reply ?? "").match(/(?:https?:\/\/[^\s]*[^\s.!?,;:)\]"'״]|[^.!?\n]|(?<=[A-Za-z0-9])\.(?=[A-Za-z0-9])|(?<=[\u0590-\u05FF0-9])\.(?=[\u0590-\u05FF0-9]))+[.!?]*\s*|\n+/g) ?? [];
  if (!parts.some((p) => CHECKED_CLAIM.test(p))) return reply;
  return parts.map((p) => {
    if (!CHECKED_CLAIM.test(p)) return p;
    const end = /[.!?]+\s*$/.exec(p)?.[0]?.trim()[0] ?? ".";
    const rest = p.replace(/[.!?]+\s*$/, "").split(/,\s*/).filter((c) => !CHECKED_CLAIM.test(c));
    const words = rest.join(" ").trim().split(/\s+/).filter(Boolean).length;
    return words >= 3 ? `${rest.join(", ").trim().replace(/^ו(?=[\u0590-\u05FF])/u, "")}${end} ` : "";
  }).filter((p) => p !== "").join("").replace(/[ \t]{2,}/g, " ").trim();
}
/** A fit claim: "מתאים", "מתאימים", "יתאים", "נכנס", "fits". */
const FIT_WORD = /(?<![\u0590-\u05FF])[שו]?(?:מתאים|מתאימה|מתאימים|מתאימות|יתאים|תתאים|יתאימו|נכנס|נכנסת|ייכנס)(?![\u0590-\u05FF])|\bfits?\b/iu;
export const HOLD_LINE_ALT = { he: "אני כאן, ותשובת הצוות תגיע כאן בצ'אט ברגע שתהיה.", en: "I'm here, and the team's answer will come here in the chat as soon as it's ready." } as const;
/**
 * The last message the bot SENT was the holding line: the state says the line came on the last turn the bot
 * spoke (a silent turn in between changes nothing), else the history's last bot message has it.
 */
export function lastSentHoldLine(facts: Record<string, unknown> | null | undefined, lastOutBody: string, loc: "he" | "en"): boolean {
  const n = (k: string) => (facts?.[k] != null ? Number(facts[k]) : -Infinity);
  const line = n("_holdLineTurn");
  if (Number.isFinite(line) && line >= n("_spokeTurn") && line >= n("_thanksTurn")) return true;
  return String(lastOutBody ?? "").includes(HOLD_LINE_CORE[loc]);
}
const HOLLOW_HEADER = /^(?:הנה\s+כמה\s+אפשרויות|Here are some options|הנה\s+מה\s+שמצאתי|Here is what I found|הנה\s+מה\s+שיש\s+לנו\s+שמתאים|Here is what we have that fits)\s*[.:!]?$/iu;
/** "What is it called?" about what was shown. */
const NAME_ASK = /(?<![\u0590-\u05FF])(?:איך\s+(?:קוראים|נקרא|נקראת)\s*(?:ל(?:ו|ה|זה|זו|מוצר))?|מה\s+(?:השם|שמו|שמה)(?:\s+של)?)(?![\u0590-\u05FF])|\bwhat(?:'s| is) (?:it|its name|the name|that) called\b|\bwhat(?:'s| is) the name\b/iu;
export const nameAsk = (incoming: string) => NAME_ASK.test(String(incoming ?? ""));

/**
 * The engine's own lookups (before a rewrite, the store fallback): what is left of the turn, never below
 * OWN_LOOKUP_FLOOR_MS (2026-11-23, prod, Alea: two store searches timed out at 1,849 and 3,292 ms, started with too
 * little time to finish). The turn's hard ceiling still bounds the whole turn.
 */
export const OWN_LOOKUP_FLOOR_MS = 3000;
export const ownLookupBound = (...caps: number[]) => Math.max(OWN_LOOKUP_FLOOR_MS, Math.min(...caps));

export function productQuestionLine(locale: "he" | "en"): string {
  // Neutral for any store (prod replay of b369e939, Tehila: "לאיזה דגם... ובאיזו מידה?" in a scarf shop).
  return locale === "he" ? "כדי למצוא את המתאים: מה הכי חשוב לך, ולאיזה שימוש?" : "To find the right one: what matters most to you, and what is it for?";
}

/** The inactive-orders fact after this turn: the known numbers plus this turn's, at most 20. */
export function inactiveOrdersFact(prev: unknown, now: string[]): Record<string, string> {
  if (!now.length) return {};
  const all = [...new Set([...String(prev ?? "").split(",").filter(Boolean), ...now])].slice(-20);
  return { [INACTIVE_ORDERS_FACT]: all.join(",") };
}

/** A team question as the team reads it: the subject (the case, the product) and the customer's ask; null for a status ask on an open item. */
export function teamQuestionText(q: string, incoming: string, state: { intent?: string | null; offeredItems?: Array<{ title?: string }> } | null, openItems: string[]): string | null {
  const text = String(q ?? "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  if (openItems.length && statusAsk(incoming) && String(incoming ?? "").replace(/\s+/g, " ").trim().length < 40) return null;
  const raw = text === String(incoming ?? "").replace(/\s+/g, " ").trim();
  if (!raw || /^call request:/i.test(text)) return text.slice(0, 300);
  const subject = String(state?.intent ?? "").trim() || String(state?.offeredItems?.at(-1)?.title ?? "").trim();
  return (subject && !text.includes(subject) ? `${subject.slice(0, 80)}: ${text}` : text).slice(0, 300);
}

/** The customer's subjects (clauses joined by a comma, "and", "או", "וגם" or a "וה" noun) that no open team item covers. */
export function uncoveredSubjects(incoming: string, openItems: string[]): string[] {
  const clauses = String(incoming ?? "").split(/\s*[,;]\s*|\s+(?:and|or|או|וגם|גם)\s+|\s+(?=וה[\u0590-\u05FF]{2,})/iu).map((c) => c.replace(/^ו(?=ה)/u, "").trim()).filter((c) => words(c).size >= 1);
  if (clauses.length <= 1) return openItems.some((t) => sameIssue(t, incoming)) ? [] : [String(incoming ?? "").trim()].filter(Boolean);
  // A clause that carries a number (a card's last four, an order number) is a detail of an open item,
  // added to it (withNewDetails), never a subject of its own.
  return clauses.filter((c) => !openItems.some((t) => sameIssue(t, c)) && !(openItems.length && /\d{4,}/.test(c)));
}

export function sameIssue(a: string, b: string): boolean {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return false;
  let shared = 0;
  for (const w of A) if (B.has(w)) shared++;
  return shared / (A.size + B.size - shared) >= 0.2 || shared / Math.min(A.size, B.size) >= 0.5;
}

export function parseRespond(raw: string | undefined): ModelTurnOutput | null {
  let v: any;
  try { v = JSON.parse(raw || "{}"); } catch { return null; }
  if (!v || typeof v !== "object" || typeof v.reply !== "string") return null;
  const su = v.state_update && typeof v.state_update === "object" ? v.state_update : {};
  const claims: Claim[] = Array.isArray(v.claims)
    ? v.claims.filter((c: any) => c && typeof c.text === "string").map((c: any) => ({ kind: ["price", "product", "action", "fact"].includes(c.kind) ? c.kind : "fact", text: c.text, source: c.source }))
    : [];
  // The product summary asks for a "SHOW: PRODUCT_1" line (legacy's card protocol):
  // its keys are cards, and the line never reaches the customer (prod replay 4, Tehila).
  const show = takeShowLine(v.reply);
  const cards: string[] = Array.isArray(v.cards) ? v.cards.filter((k: any) => typeof k === "string") : [];
  return {
    reply: show.text,
    stateUpdate: { stage: su.stage, intent: su.intent, facts: su.facts, pending: Array.isArray(su.pending) ? su.pending : undefined },
    claims,
    handoff: typeof v.handoff === "string" && v.handoff.trim() ? v.handoff.trim() : null,
    // The owner's hand-over rule the model names, as a number only (whether it is one that was loaded is the gate's check).
    handoffRule: typeof v.handoff_rule === "number" && Number.isInteger(v.handoff_rule) && v.handoff_rule >= 1 ? v.handoff_rule : null,
    teamQuestion: typeof v.team_question === "string" && v.team_question.trim() ? v.team_question.trim().slice(0, 500) : null,
    cards: [...new Set([...cards, ...show.keys])],
  };
}

const normTitle = (t: unknown) => String(t ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** The engine's own tools whose result is the business's text. */
const ENGINE_TEXT_TOOL = /^(?:search_knowledge|read_skill)$/;
/**
 * Where the model could have taken a call's product_id from (log only; prod replay e, L1332: the id of the page the
 * customer was on, read for a question about another kind of product). The first that holds it: this turn's
 * results (a key, a title or an id); the state (an id or a title shown in this conversation); the page the customer
 * is on (its product_id line; a name, anywhere in it); another tool's raw result this turn; the knowledge or the
 * conversation's own text. "none": nothing held it. Undefined for a call with no product_id.
 */
export function productIdOrigin(
  value: unknown,
  a: {
    envelope: { candidates: Array<{ title: string; productId?: string | null }> } | null;
    offered: Array<{ title: string; productId?: string | null }>;
    page?: string | null;
    results?: Array<string | null | undefined>;
    texts?: Array<string | null | undefined>;
  },
): ProductIdOrigin | undefined {
  const v = String(value ?? "").trim();
  if (!v) return undefined;
  const want = normTitle(v);
  const cands = a.envelope?.candidates ?? [];
  const key = /^PRODUCT_(\d{1,3})$/i.exec(v);
  if ((key && cands[Number(key[1]) - 1]?.productId) || cands.some((c) => String(c.productId ?? "") === v || (!!want && normTitle(c.title) === want))) return "turn";
  if (a.offered.some((o) => o.productId && (String(o.productId) === v || (!!want && normTitle(o.title) === want)))) return "state";
  const lit = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // The whole value: "1112" is not held by "11120" or by "a1112".
  const whole = new RegExp(`(?<![\\p{L}\\p{N}])${lit}(?![\\p{L}\\p{N}])`, "iu");
  const isId = /^\d{1,15}$/.test(v) || /^gid:/i.test(v);
  const holds = (list?: Array<string | null | undefined>) => (list ?? []).some((t) => !!t && whole.test(t));
  // An id only as the page's own product_id (the same digits may be its price), whole or as the number a gid ends in.
  if (a.page && (isId ? new RegExp(`^[ \\t]*product_id:[ \\t]*(?:\\S*/)?${lit}[ \\t]*$`, "mu").test(a.page) : whole.test(a.page))) return "page";
  if (holds(a.results)) return "tool_result";
  if (holds(a.texts)) return "text";
  return "none";
}

/**
 * The store's id for whatever the model put in product_id (eval 2026-11-16: it
 * passed titles, "Zip Hoodie", and keys from an EARLIER turn, "PRODUCT_2"; the
 * store answered 404 and the model told the customer the catalogue was down).
 * In order: a store id as is; this turn's key; a title of this turn's results;
 * a title or id already shown in this conversation (newest first); an id the
 * store's own search by name gave this turn (`found`). Null when none.
 */
export function resolveProductId(
  value: unknown,
  envelope: { candidates: Array<{ title: string; productId?: string | null }> } | null,
  offered: Array<{ title: string; productId?: string | null }>,
  found?: ReadonlySet<string>,
): string | null {
  const v = String(value ?? "").trim();
  if (!v) return null;
  if (/^\d{1,15}$/.test(v) || found?.has(v)) return v;
  const key = /^PRODUCT_(\d{1,3})$/i.exec(v);
  if (key) {
    const c = envelope?.candidates[Number(key[1]) - 1];
    if (c?.productId) return String(c.productId);
  }
  const want = normTitle(v);
  const fromTurn = envelope?.candidates.find((c) => normTitle(c.title) === want);
  if (fromTurn?.productId) return String(fromTurn.productId);
  for (let i = offered.length - 1; i >= 0; i--) {
    const o = offered[i];
    if (o.productId && (normTitle(o.title) === want || String(o.productId) === v)) return String(o.productId);
  }
  return null;
}

const UNKNOWN_PRODUCT = "unknown_product: product_id must be a PRODUCT_n key from THIS turn's results or a store id; search the store by name first. This is not a catalogue failure.";
/** The refusal for a product_id nothing resolves, with what the store's own search by that name found. */
export function unknownProduct(candidates: Array<{ id: string; title: string }> = []): { ok: false; reason: string; candidates?: Array<{ product_id: string; title: string }>; note?: string } {
  if (!candidates.length) return { ok: false, reason: UNKNOWN_PRODUCT };
  return {
    ok: false,
    reason: UNKNOWN_PRODUCT,
    candidates: candidates.map((c) => ({ product_id: c.id, title: c.title })),
    note: "The store has no product by exactly that name. These are what its search by that name found: if one is the product the customer means, call again with its product_id; if it is not clear which, ask. State nothing about them that a tool did not return.",
  };
}

const nameTokens = (t: unknown) => normTitle(t).split(" ").filter((w) => w.length >= 2).map((w) => w.replace(/^ה(?=[\u0590-\u05FF]{3,})/u, ""));
/** The title holds the whole asked name, word for word ("אליס" in "סמובי אליס - משטח הזזה"): one shared word of several is not the name. */
export function titleHoldsName(name: unknown, title: unknown): boolean {
  const asked = nameTokens(name);
  const inTitle = new Set(nameTokens(title));
  return asked.length > 0 && asked.every((w) => inTitle.has(w));
}

export type ProductByName = { id: string } | { candidates: Array<{ id: string; title: string }> };
/**
 * The store's product for a name the model put in product_id, out of the store's own search by that name: the
 * exact title; else a single result whose title holds the whole name (prod replay e, L1332: a foundation shade
 * was read as the search's one result, a contour kit). Anything else is unknown, with what was found.
 */
export function pickByName(name: unknown, list: unknown): ProductByName {
  const rows = (Array.isArray(list) ? list : [])
    .filter((p: any) => p?.id != null && String(p.id) !== "")
    .map((p: any) => ({ id: String(p.id), title: String(p?.name ?? p?.title ?? "").trim() }));
  const want = normTitle(name);
  const exact = want ? rows.find((p) => normTitle(p.title) === want) : undefined;
  if (exact) return { id: exact.id };
  if (rows.length === 1 && titleHoldsName(name, rows[0].title)) return { id: rows[0].id };
  return { candidates: rows.slice(0, 5) };
}

/**
 * The lookup before a product call (RunnerEnv.before): a product named in product_id that nothing here knows is
 * searched by the store's own search by name, once, inside the time the runner gives it (never more than LOOKUP_MS;
 * prod replay e, L1437: a model name was searched and then read inside one 7.5s budget, and the read timed out).
 * Found: the call goes on with the store's id. Not found, or the search was slow: unknown_product at once, with
 * what the search found.
 */
export function productIdBefore(a: {
  locale: string;
  /** What this turn and this conversation already resolve (resolveProductId). */
  known: (value: unknown) => string | null;
  search: (tool: string, args: Record<string, unknown>) => Promise<any>;
  /** The store ids the search gave this turn, the one taken and the ones handed back: a later call takes them as they are. */
  found: Set<string>;
  ms?: number;
}): NonNullable<RunnerEnv["before"]> {
  return async (tool, args, budgetMs) => {
    const raw = (args as any)?.product_id;
    if (raw == null || String(raw).trim() === "" || /^PRODUCT_\d+$/i.test(String(raw).trim()) || a.known(raw)) return null;
    const byName = storeSearchByName(tool, String(raw), a.locale);
    if (!byName) return null;
    const ms = Math.max(1, Math.min(a.ms ?? LOOKUP_MS, budgetMs));
    let timer: NodeJS.Timeout | undefined;
    const res: any = await Promise.race([
      Promise.resolve().then(() => a.search(byName.tool, byName.args)).catch(() => null),
      new Promise<null>((r) => { timer = setTimeout(() => r(null), ms); }),
    ]).finally(() => clearTimeout(timer));
    const picked = pickByName(raw, res?.ok && Array.isArray(res.result) ? res.result : []);
    if ("candidates" in picked) {
      for (const c of picked.candidates) a.found.add(c.id);
      return { content: JSON.stringify(unknownProduct(picked.candidates)) };
    }
    a.found.add(picked.id);
    return { args: { ...args, product_id: picked.id } };
  };
}

/** PRODUCT_n keys never reach the customer: each becomes the product's title. */
export function resolveKeysInText(text: string, candidates: Array<{ title: string }>): string {
  return text.replace(/PRODUCT_(\d{1,3})/gi, (m, n) => candidates[Number(n) - 1]?.title ?? m);
}

/**
 * After our first reply, a reply does not open with a greeting or a filler
 * ("כן,", "בטח,", "מעולה,"): fixed in code, as legacy did (greeting_after_first).
 * The rest of the sentence stands; a reply that is only the filler is kept.
 */
export function stripLaterOpener(text: string, notFirst: boolean): string {
  if (!notFirst) return text;
  const m = /^\s*(?:היי|הי|שלום|אהלן|כן|בטח|מעולה|hi|hey|hello|sure|great)[,!.]\s+/iu.exec(text);
  if (!m) return text;
  const rest = text.slice(m[0].length).trim();
  return rest.length >= 2 ? rest : text;
}

/**
 * The history as the model reads it: legacy's renderer, so a person's message is
 * marked as a person's ("[Human team member X, not you, wrote to the customer]")
 * and never read as the employee's own (prod replay 4: v2 contradicted, or said
 * "the team is still checking" after, what a person had just answered), media are
 * described, product cards are a line, a long silence is a note.
 */
export function historyToChat(history: any[], attached?: ReadonlySet<string>): any[] {
  return historyChatMessages(
    history.filter((m: any) => { const kind = (m?.metadata as any)?.kind; return kind !== "interim_ack" && kind !== "holding"; }),
    { window: history.length + 1, attached },
  );
}

function closedHoursText(c: EngineTurnOpts["closedHours"], locale: "he" | "en"): string | null {
  if (!c) return null;
  const when = (locale === "he" ? c.nextOpeningText?.he : c.nextOpeningText?.en) ?? c.nextOpeningIso ?? "later";
  return `The team is closed now; it opens ${when} (${c.timezone}). You can still help; anything that needs a person waits until then, say so honestly.`;
}

export async function runReplyEngineTurn(opts: EngineTurnOpts, mode: ReplyEngineMode, signal?: AbortSignal): Promise<AIBotReplyResult & { trace: EngineTurnTrace }> {
  const lane: StateLane = opts.replay ? "replay" : mode === "shadow" ? "shadow" : "live";
  if (lane !== "live") {
    // Shadow and replay are paid by the platform: every call is logged billedTo "platform" and nothing is debited.
    return platformPaidScope.run({ reason: `reply_engine_${lane}` }, () => runTurn(opts, mode, lane, signal));
  }
  return runTurn(opts, mode, lane, signal);
}

async function runTurn(opts: EngineTurnOpts, mode: ReplyEngineMode, lane: StateLane, signal?: AbortSignal): Promise<AIBotReplyResult & { trace: EngineTurnTrace }> {
  const cfg = engineConfig();
  const t0 = Date.now();
  // Store and knowledge waits do not eat the turn's own budget (rating of dcf2158e: 5 rewrites cut by the budget, each
  // after a 2 to 10 s store read): the budget counts engine time net of tool waits, under a hard wall ceiling of the
  // budget plus 8 s. 8 s covers the slow reads seen (9.7 s at worst) less the share a normal turn spends on tools,
  // so a slow-store turn still gets one rewrite round instead of a fallback, and no turn passes ~23 s.
  let toolWaitMs = 0;
  const HARD_CEILING_EXTRA_MS = 8000;
  // Takes the call itself, so the clock starts before the tool does.
  const waited = async <T,>(run: () => Promise<T>): Promise<T> => { const s0 = Date.now(); try { return await run(); } finally { toolWaitMs += Date.now() - s0; } };
  const stageMs: Record<string, number> = {};
  const mark = (k: string) => { stageMs[k] = Date.now() - t0; };

  const [config, conversation] = await Promise.all([
    prisma.aIAgent.findUnique({ where: { id: opts.aiAgentId } }),
    prisma.conversation.findFirst({ where: { id: opts.conversationId, tenantId: opts.tenantId } }),
  ]);
  if (!config || config.tenantId !== opts.tenantId) throw Object.assign(new Error("AI Agent not found for tenant"), { status: 404 });
  if (!conversation) throw Object.assign(new Error("Conversation not found"), { status: 404 });
  // v2's own model (prod: gpt-6-luna, as evaluated) without moving the legacy engine's default.
  const model = (process.env.REPLY_ENGINE_MODEL || "").trim() || resolveAgentModel(config.model);

  const trace: EngineTurnTrace = {
    engine: "v2", mode, lane, gate1: "reply", stageMs, rounds: 0, tools: [],
    gate3: { ok: true, problems: [], rewrite: "none" }, tokens: { input: 0, output: 0, cached: 0 }, toolsOffered: 0,
  };
  const empty = (extra: Partial<AIBotReplyResult>): AIBotReplyResult & { trace: EngineTurnTrace } => ({
    reply: null, escalation: null, awaitingApproval: null, toolCallLog: [], modelUsed: model, totalTokens: 0, ...extra, trace,
  } as any);

  // ── One parallel load ──
  // Started before Gate 1 resolves (reads only; discarded when Gate 1 stops the turn). Each part is timed.
  const loadMs: Record<string, number> = {};
  const timed = <T>(k: string, p: Promise<T>): Promise<T> => { const s0 = Date.now(); return p.finally(() => { loadMs[k] = Date.now() - s0; }); };
  const loadAll = Promise.all([
    timed("state", loadState(opts.tenantId, opts.conversationId, lane)),
    timed("history", opts.replay
      // As of the replayed message: it and what came before, never after.
      ? prisma.message.findMany({
          where: { tenantId: opts.tenantId, conversationId: opts.conversationId, createdAt: { lte: opts.replay.asOf } },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 60,
        }).then((rows: any[]) => rows.reverse())
      : loadRecentHistory<any>(opts.tenantId, opts.conversationId, 60)),
    timed("contact", prisma.contact.findFirst({
      where: { tenantId: opts.tenantId, channel: conversation.channel, externalId: conversation.customerExternalId },
      select: { id: true, email: true, phone: true, displayName: true },
    }).catch(() => null) as Promise<any>),
    timed("company", getCompanyContext(opts.tenantId)),
    timed("shopify", prepareShopifyTurn({ tenantId: opts.tenantId, conversationId: opts.conversationId }).catch(() => null)),
    timed("calendar", computeCalendarCapability(opts.tenantId, config.id).catch(() => ({ bookable: false } as any))),
    timed("approvals", prisma.approvalRequest.findMany({
      where: { tenantId: opts.tenantId, conversationId: opts.conversationId, status: "PENDING" },
      select: { id: true, tool: true, summary: true },
      orderBy: { createdAt: "desc" },
      take: 5,
    }).catch(() => [] as any[])),
    timed("stores", prisma.tenantIntegration.findMany({
      where: { tenantId: opts.tenantId, status: "CONNECTED", integration: { slug: { in: ["shopify", "woocommerce"] } } },
      select: { integration: { select: { slug: true } } },
    }).catch(() => [] as any[])),
    // The vector search and the keyword fallback together (prod replay 5: the address and a pickup city missed).
    timed("knowledge", Promise.all([
      retrieveRelevantChunks(opts.tenantId, String(opts.incomingMessage ?? "").slice(0, 500), 5, config.id, {
        // No gap from the automatic lookup (2026-11-23: 68 Smoovee clusters for 44 real misses): the hand-over turn records it.
        record: false,
        askerKey: opts.conversationId,
      }).catch(() => [] as any[]),
      lexicalKnowledge(opts.tenantId, String(opts.incomingMessage ?? "").slice(0, 500), 5, config.id).catch(() => [] as any[]),
      // A device-fit ask also reads the business's device-to-product table (rating 657e5f85, Smoovee: an air
      // fryer the store's texts never name sits under "סיר טיגון / אייר פרייר" in the table).
      deviceFitAsk(String(opts.incomingMessage ?? ""))
        ? lexicalKnowledge(opts.tenantId, `${String(opts.incomingMessage ?? "").slice(0, 300)} טבלה התאמה מכשיר מכשירים`, 4, config.id).catch(() => [] as any[])
        : Promise.resolve([] as any[]),
    ]).then(([v, l, fit]) => {
      const main = mergeKnowledge(v as any, l as any, knowledgeLimit(String(opts.incomingMessage ?? "")));
      const key = (c: any) => `${c.documentId ?? c.documentTitle}#${c.chunkIndex}`;
      const seen = new Set(main.map(key));
      return [...main, ...(fit as any[]).filter((c) => !seen.has(key(c))).slice(0, 2)];
    })),
    // An address the documents give, for a profile with none (cached per tenant).
    timed("docAddress", documentAddress(opts.tenantId, config.id).catch(() => null)),
    // Both store turns in parallel; a Shopify chat wins when both answer.
    timed("woo", prepareWebchatCommerceTurn({ tenantId: opts.tenantId, conversationId: opts.conversationId }).catch(() => null)),
    // The business's never-say list (BusinessPolicy.data.blockedTopics), read with the turn's own client. LAST on
    // purpose: the entries above are also read by position.
    timed("policy", Promise.resolve((prisma as any).businessPolicy?.findUnique?.({ where: { tenantId: opts.tenantId }, select: { data: true } })).catch(() => null)),
  ]);
  loadAll.catch(() => {}); // a Gate 1 stop never leaves it unhandled
  // ── Gate 1 ──
  const g1 = await gate1({
    tenantId: opts.tenantId,
    agentStatus: String((config as any).status),
    platformPaid: lane !== "live",
    billingSummary: (a) => {
      // Lazy: avoids an import cycle at module load.
      const { billingPauseSummary } = require("../ai-bot.service");
      return billingPauseSummary(a);
    },
  });
  if (!g1.reply) {
    trace.gate1 = g1.escalation.reason;
    return empty({ escalation: g1.escalation });
  }
  mark("gate1");
  // A template, an unsupported message or an empty placeholder is no customer text (prod replay 12:
  // "only a template attachment was received"): a short neutral opener at the start, else nothing.
  // A person on the team wrote in this conversation in the last 24h (the business app, the phone, an
  // import): it is theirs, the AI stays out (prod replay 2026-11-17, GOTCHA; the worker's owner-recent
  // rule covers WhatsApp only, this covers every channel and the replay alike).
  {
    const hist1: any[] = ((await loadAll.catch(() => null)) as any)?.[1] ?? [];
    const asOf = opts.replay?.asOf ? new Date(opts.replay.asOf).getTime() : Date.now();
    const lastPerson = [...hist1].reverse().find((m: any) => m.direction === "OUTBOUND" && isPersonOutbound(m) && asOf - new Date(m.createdAt ?? 0).getTime() < 24 * 60 * 60_000);
    // ...unless the conversation was handed back to the AI since that message (the inbox's "return to
    // AI": a returned_to_ai system message and a handover row to ai_agent). Then the AI answers, as before.
    const handedBack = lastPerson ? await handedBackSince(opts.tenantId, opts.conversationId, new Date(lastPerson.createdAt ?? 0), hist1, opts.replay?.asOf ? new Date(opts.replay.asOf) : null).catch(() => false) : false;
    if (lastPerson && !handedBack && !opts.replay?.judgeOnly) {
      trace.gate1 = "human_owned:person_recent";
      trace.gate3 = { ok: true, problems: [], rewrite: "none" };
      return empty({ reply: null });
    }
  }
  // The tenant's own team member writing from their phone (prod replay 2026-11-17, GOTCHA): not a customer.
  {
    const internal = await internalSender(opts.tenantId, String(conversation.channel ?? ""), conversation.customerExternalId).catch(() => false);
    if (internal) {
      trace.gate1 = "internal:team_member";
      (trace as any).internal = true;
      trace.gate3 = { ok: true, problems: [], rewrite: "none" };
      return empty({ reply: null });
    }
  }
  // Mail no customer wrote (a newsletter, an account notice, our own alert): no reply, no
  // handoff, no team question, and nothing inside it is acted on (prod replay 2026-11-17).
  {
    const hist0: any[] = ((await loadAll.catch(() => null)) as any)?.[1] ?? [];
    const lastIn = [...hist0].reverse().find((m: any) => m.direction === "INBOUND");
    const platformSender = /<([^>]+)>/.exec(String(process.env.SMTP_FROM ?? ""))?.[1] ?? process.env.SMTP_FROM ?? null;
    const automated = automatedInbound({ channel: String(conversation.channel ?? ""), sender: conversation.customerExternalId, body: opts.incomingMessage ?? lastIn?.body, metadata: lastIn?.metadata, platformSender });
    // Another business's away message or a one-time code (dev relevance test 2026-11-18: "ההודעה נשמעת כמו מענה
    // אוטומטי." and "חשוב לא לשתף קודי אימות"): silent too, by fast rules, whatever RELEVANCE_GATE says.
    const machine = automated ? null : machineInbound(String(conversation.channel ?? ""), hist0, String(opts.incomingMessage ?? lastIn?.body ?? ""));
    if (automated || machine) {
      trace.gate1 = `automated:${automated ?? machine}`;
      (trace as any).automated = automated ?? machine;
      trace.gate3 = { ok: true, problems: [], rewrite: "none" };
      return empty({ reply: null });
    }
  }
  // Relevance (2026-11-17): personal, notices, marketing, another business's auto-reply, the team's
  // own chats, and a reply to something a person sent first. Off by default; "shadow" only records.
  // A person's override wins over every rule. Not on a replay or a sandbox rehearsal.
  {
    const mode = relevanceGateMode();
    if (mode !== "off" && !opts.replay && !String(conversation.customerExternalId ?? "").startsWith("sandbox:")) {
      const loaded: any = await loadAll.catch(() => null);
      const company = loaded?.[3] ?? null;
      const rel = await relevanceForTurn({ tenantId: opts.tenantId, conversation, history: loaded?.[1] ?? [], profile: company ? { ...company } : null, mode, preferStored: relevanceClassifyEnabled(opts.tenantId) });
      (trace as any).relevance = rel;
      if (mode === "on" && rel.hold) {
        trace.gate1 = `relevance:${rel.category}`;
        trace.gate3 = { ok: true, problems: [], rewrite: "none" };
        return empty({ reply: null });
      }
    }
  }
  if (placeholderOnly(opts.incomingMessage)) {
    const hist: any[] = ((await loadAll.catch(() => null)) as any)?.[1] ?? [];
    const spoke = hist.some((m: any) => m.direction === "OUTBOUND");
    trace.gate3 = { ok: true, problems: [], rewrite: "none" };
    (trace as any).placeholder = true;
    // The language from real words only: a placeholder's English is not the customer's.
    const words = hist.filter((m: any) => m.direction === "INBOUND" && !placeholderOnly(m.body)).map((m: any) => String(m.body ?? ""));
    const en = words.length > 0 && conversationLocale(words, []) === "en";
    // A message the channel could not deliver as text (unsupported, unreadable): ask ONCE per conversation
    // to resend it as text, as legacy did (prod replay 2026-11-17); then silence.
    if (unsupportedInbound(opts.incomingMessage)) {
      const asked = hist.some((m: any) => m.direction === "OUTBOUND" && (String(m.body ?? "") === RESEND_HE || String(m.body ?? "") === RESEND_EN));
      (trace as any).unsupportedInbound = true;
      return empty({ reply: asked ? null : en ? RESEND_EN : RESEND_HE });
    }
    return empty({ reply: spoke ? null : en ? "Hi, how can we help?" : "היי, במה אפשר לעזור?" });
  }

  const [state, history, contactRow, company, shopifyTurn, calendar, pendingApprovals, connectedStores, knowledgeChunks, docAddress, wooRaw, policyRow] = await loadAll;
  // A "checking with the team" item from before 2026-11-23 is not shown to the model and not saved again.
  if (Array.isArray((state as any)?.pending)) (state as any).pending = (state as any).pending.filter((p: any) => !isTeamPromise(p));
  // D2 (2026-11-23): a short follow-up ("והוא שקוף?", "ומה העובי?") searched alone finds nothing of the product it is
  // about; the business's texts are also read with the product in focus (the keyword search only: no second embedding).
  {
    const asked = String(opts.incomingMessage ?? "");
    const focus = nonProductAsk(asked) ? null : focusTitle(focusTitlesOf(state.facts), state.intent, state.offeredItems?.at(-1)?.title);
    if (focus && shortFollowUp(asked) && !asked.includes(focus)) {
      const more: any[] = await lexicalKnowledge(opts.tenantId, `${asked.slice(0, 200)} ${focus.slice(0, 80)}`, 3, config.id).catch(() => []);
      const key = (c: any) => `${c.documentId ?? c.documentTitle}#${c.chunkIndex}`;
      const seen = new Set((knowledgeChunks as any[]).map(key));
      const added = (Array.isArray(more) ? more : []).filter((c) => !seen.has(key(c))).slice(0, 2);
      if (added.length) { (knowledgeChunks as any[]).push(...added); (trace as any).focusKnowledge = added.length; }
    }
  }
  // What the owner wrote: the employee's rules, the enabled hand-over rules, the never-say list (owner-rules.ts).
  const ownerRules = readOwnerRules(config as any, (policyRow as any)?.data ?? null);
  if (hasOwnerRules(ownerRules)) (trace as any).ownerRules = ownerRuleCounts(ownerRules);
  // A rule of the owner's that sets how the customer is addressed: that form is no style fault this turn.
  // Or the employee's own setting (style.customerAddress, Omer 2026-11-23); a rule that sets a form wins.
  const styleAddress = styleCustomerAddress((config as any).style);
  const ownerAddress = ownerAddressForm(ownerRules.rules) ?? styleAddress;
  if (ownerAddress) (trace as any).ownerAddress = ownerAddress;
  const wooTurn = shopifyTurn ? null : wooRaw;
  Object.assign(stageMs, Object.fromEntries(Object.entries(loadMs).map(([k, v]) => [`load_${k}`, v])));
  const productTurn: any = shopifyTurn ?? wooTurn;
  mark("load");

  const inbound = history.filter((m: any) => m.direction === "INBOUND").map((m: any) => String(m.body ?? ""));
  if (opts.incomingMessage && inbound.at(-1) !== opts.incomingMessage) inbound.push(opts.incomingMessage);
  const locale = conversationLocale(inbound, history.filter((m: any) => m.direction === "OUTBOUND").map((m: any) => String(m.body ?? "")));
  const storePlatform: "shopify" | "woocommerce" | null =
    connectedStores.some((r: any) => r.integration?.slug === "shopify") ? "shopify"
    : connectedStores.some((r: any) => r.integration?.slug === "woocommerce") ? "woocommerce" : null;
  const cardChannel = !!productTurn?.sendShopifyProducts;
  const calendarBookable = !!(calendar as any)?.bookable;
  const booking = calendarBookable
    ? await resolveActiveBooking({ tenantId: opts.tenantId, conversationId: opts.conversationId, aiAgentId: config.id, customerExternalId: conversation.customerExternalId ?? undefined }).catch(() => null)
    : null;

  const [skills, surface, page] = await Promise.all([
    loadEngineSkills({ tenantId: opts.tenantId, aiAgentId: config.id, conversationId: opts.conversationId, role: config.role, storePlatform, locale }),
    buildSurface({
      tenantId: opts.tenantId,
      aiAgentId: config.id,
      hasContact: !!contactRow?.id,
      calendarBookable,
      hasBooking: !!booking,
      productCards: productTurn?.productMessagingEnabled === true,
      wooComplementary: !!wooTurn?.suggestComplementary,
    }),
    shopifyTurn?.storefrontBlock
      ? Promise.resolve(shopifyTurn.storefrontBlock as string)
      : wooTurn ? webchatStorefrontBlock(opts.tenantId, opts.conversationId).catch(() => undefined) : Promise.resolve(undefined),
  ]);
  // Every playbook inlined in the prefix: no read_skill to offer.
  if (!splitInline(skills).listed.length) {
    surface.tools = surface.tools.filter((t: any) => t?.function?.name !== "read_skill");
    surface.names = surface.names.filter((n) => n !== "read_skill");
  }
  trace.toolsOffered = surface.names.length;
  mark("surface");

  // ── The tool context (what each dispatch can reach) ──
  const turnTools = newTurnTools();
  // Store ids the by-name search gave this turn (productIdBefore): a call takes them as they are.
  const byNameIds = new Set<string>();
  const knownProductId = (v: unknown) => resolveProductId(v, turnTools.envelope as any, state.offeredItems, byNameIds);
  const booker = { tenantId: opts.tenantId, aiAgentId: config.id, conversationId: opts.conversationId, customerExternalId: conversation.customerExternalId ?? undefined, customerEmail: contactRow?.email ?? undefined };
  const ctx: any = {
    tenantId: opts.tenantId,
    aiAgentId: config.id,
    conversationId: opts.conversationId,
    contactId: contactRow?.id,
    authToken: process.env.INTERNAL_SERVICE_TOKEN,
    sandbox: opts.sandbox,
    sendShopifyProducts: productTurn?.sendShopifyProducts
      ? (args: any) => productTurn.sendShopifyProducts({
          ...args,
          products: (args.products ?? []).map((p: any) => ({ ...p, productId: resolveProductRef(turnTools.envelope, p?.productId) as string })),
        })
      : undefined,
    scheduleMeeting: calendarBookable ? makeScheduleMeetingHandler(booker) : undefined,
    checkAvailability: calendarBookable ? makeCheckAvailabilityHandler(booker) : undefined,
    rescheduleMeeting: booking ? makeRescheduleMeetingHandler(booker) : undefined,
    cancelMeeting: booking ? makeCancelMeetingHandler(booker) : undefined,
    runCustomApiTool: ({ slug, args }: any) => executeCustomApiTool({ tenantId: opts.tenantId, conversationId: opts.conversationId, slug, args }),
    runCustomDbTool: async ({ slug, args }: any) => {
      const { executeCustomDbQueryTool } = await import("../connectors/custom-db.service");
      return executeCustomDbQueryTool({ tenantId: opts.tenantId, conversationId: opts.conversationId, slug, args });
    },
    runCreateLead: async ({ name, email, phone, company: co, notes }: any) => {
      try {
        const adapter = await getCrmAdapter(opts.tenantId);
        if (adapter.capabilities.is_stub) return { ok: false, reason: "no_crm_configured" };
        const r = await adapter.createLead({ display_name: name, email, phone, company: co, source: "ai_bot", custom: notes ? { notes } : undefined });
        if (r.ok) { try { invalidateCrmPrefetch(opts.tenantId, opts.conversationId); } catch { /* non-fatal */ } return { ok: true, id: r.id, kind: r.kind, vendor: adapter.vendor }; }
        return { ok: false, reason: r.reason || "create_lead_failed" };
      } catch (err: any) {
        return { ok: false, reason: err?.message || "create_lead_failed" };
      }
    },
    runAdapterTool: async ({ toolFunctionName, args: rawArgs }: any) => {
      let args: Record<string, unknown> = rawArgs ?? {};
      if (rawArgs && rawArgs.product_id != null && rawArgs.product_id !== "") {
        // A name nothing here knows was looked up before the call (productIdBefore), outside this call's clock.
        const id = knownProductId(rawArgs.product_id);
        if (!id) return unknownProduct();
        args = { ...rawArgs, product_id: id };
      }
      // A state-changing order tool may only touch the order the customer's latest message allows.
      if (isOrderStateChangingTool(toolFunctionName)) {
        const v = assertOrderTargetMatchesTurn({ message: opts.incomingMessage ?? "", args, isStateChanging: true });
        if (!v.ok) return { ok: false as const, reason: `wrong_order: ${v.reason}` };
      }
      if (isComplementaryTool(toolFunctionName)) {
        const gate = await complementaryAnchorAllowed({ tenantId: opts.tenantId, conversationId: opts.conversationId, productId: String(args?.product_id ?? "") });
        if (!gate.ok) return { ok: false as const, reason: gate.reason };
      }
      if (toolFunctionName === WOO_COMPLEMENTARY_TOOL.function.name) {
        if (!wooTurn?.suggestComplementary) return { ok: false as const, reason: "complementary products are off for this widget" };
        const anchorId = String(args?.product_id ?? "").trim();
        if (/^\d{1,12}$/.test(anchorId) && !(await claimCrossSell(opts.conversationId, anchorId))) {
          return { ok: false as const, reason: "the add-ons for this product were already offered in this conversation; do not offer them again" };
        }
        const out = await wooComplementaryProducts(opts.tenantId, anchorId, undefined, { exclude: wooTurn.shown.map((p: any) => p.productId) });
        if (!out.ok || !out.result.length) await releaseCrossSell(opts.conversationId, anchorId);
        return out.ok ? { ok: true as const, result: out.result } : out;
      }
      let effective = await enrichProductSearchArgs({ tenantId: opts.tenantId, conversationId: opts.conversationId, toolName: toolFunctionName, args: args as any });
      if (/^woocommerce\.(list_products|get_product|list_product_variations)$/.test(toolFunctionName)) effective = { ...effective, lang: locale };
      if (toolFunctionName === "woocommerce.list_products") effective = withCustomerSearchFacts(effective, history, opts.incomingMessage ?? "");
      // A store query never holds a question, stop or talk word ("להזמין סמובי", "אילו", "מאיזה", rating of dcf2158e).
      if (/(?:^|\.)(?:list_products|search_products)$/.test(toolFunctionName) && typeof (effective as any).query === "string") effective = { ...effective, query: cleanStoreQuery((effective as any).query) };
      // Shopify parity: the item the customer named and a colour they gave go into its query too
      // (its search takes a query only: sizes, audience and the Hebrew fallback are Woo adapter features).
      if (toolFunctionName === "shopify.search_products") effective = withCustomerQueryWords(effective, history, opts.incomingMessage ?? "");
      // "My orders" are the ones the channel proves: a phone or an email the customer
      // typed is not proof, and the guard refused every such lookup (prod replay 5).
      // Without them the guard supplies the customer's own; with none, the adapter refuses.
      // Orders are read only on a turn about them (prod rating 2026-11-17, Tehila: a "thanks" turn
      // looked up her orders and the reply volunteered one).
      const notAsked = refuseOrderRead(toolFunctionName, opts.incomingMessage ?? "", history) ?? refuseWrite(toolFunctionName, opts.incomingMessage ?? "");
      if (notAsked) return { ok: false as const, failure: "refused", reason: notAsked } as any;
      // Search hygiene (rating 83086356): a 0..0 price is no price filter; an audience only when she asks for men's
      // or women's items in so many words, never from her own verb ("מחפשת"); her whole message is no query.
      if (/(?:list_products|search_products)$/.test(toolFunctionName)) effective = cleanSearchArgs(effective, String(opts.incomingMessage ?? ""));
      // What the store was really asked, for the replay report (rating ed780586: only arg names were shown).
      if (/(?:list_products|search_products)$/.test(toolFunctionName)) {
        const sa = ((trace as any).searchArgs ??= []) as any[];
        if (sa.length < 6) sa.push({ tool: toolFunctionName, q: String((effective as any).query ?? "").slice(0, 60), cq: String((effective as any).customer_query ?? "").slice(0, 60), audience: (effective as any).audience ?? null, in_stock: (effective as any).in_stock ?? null, price: [(effective as any).price_min ?? null, (effective as any).price_max ?? null] });
      }
      const dropped = droppedOrderSelectors(toolFunctionName, effective);
      effective = scrubOrderSelectors(toolFunctionName, effective);
      const out: any = await executeAdapterTool({
        tenantId: opts.tenantId,
        conversationId: opts.conversationId,
        contactId: contactRow?.id,
        toolFunctionName,
        args: effective,
        accessScope: "customer",
      });
      const asOf = labelInactiveOrders(toolFunctionName, opts.replay ? ordersAsOf(toolFunctionName, out, opts.replay.asOf) : out);
      return dropped ? withOwnNumberNote(asOf) : ownOrderNote(toolFunctionName, asOf);
    },
  };

  // The model's own close (end-mark.ts): does the idle sweep close a marked end here? The business's idle setting
  // is read only on a turn whose customer message is an end, and only with the default switched on.
  const quietClose = botIdleDefaultOn() && customerEnded(opts.incomingMessage, history)
    ? await readDurableSetting(opts.tenantId, BOT_IDLE_KEY).then((raw) => quietCloseRuns(conversation.channel, raw, true)).catch(() => false)
    : false;

  // The active business skill (opened via read_skill this turn or kept in state) tightens approval.
  const skillByName = (n: string | null) => skills.find((s) => s.name === n)?.candidate ?? null;
  const env: RunnerEnv = {
    incoming: String(opts.incomingMessage ?? ""),
    tenantId: opts.tenantId,
    conversationId: opts.conversationId,
    aiAgentId: config.id,
    lane,
    locale,
    cardChannel,
    ctx,
    skills,
    // A verb, a question word or a talk word alone is never a store search (rating of dcf2158e: q="להזמין").
    // The record the gates read holds what the store is asked, cleaned as the executor cleans it (dev round k6 on
    // 622fcae0: the model's raw audience "women" and price 0..0 made an empty search look narrowed).
    prepare: (tool, args) => (/(?:list_products|search_products)$/.test(tool) ? cleanSearchArgs(args as any, String(opts.incomingMessage ?? "")) : args),
    refuse: (tool, args) => refuseOrderRead(tool, opts.incomingMessage ?? "", history) ?? refuseWrite(tool, opts.incomingMessage ?? "")
      // The model's close is refused when the customer has not ended it, and deferred to the quiet close when she has.
      ?? closeCallRefusal(tool, { incoming: opts.incomingMessage, history, quietClose })
      ?? (/(?:^|\.)(?:list_products|search_products)$/.test(tool) && typeof (args as any)?.query === "string" && String((args as any).query).trim() && !storeQueryWords(String((args as any).query)) ? "the query holds no product word: search by the product's name or type, or answer without a search" : null)
      // An empty query lists the whole store: never when her message names no product (rating of b3d2bbf3: "אפשר
      // המלצה" got three arbitrary cards); ask what she is looking for.
      ?? (/(?:^|\.)(?:list_products|search_products)$/.test(tool) && !String((args as any)?.query ?? "").trim() && !storeQueryOf(String(opts.incomingMessage ?? "")) && !searchHasFilter(args, String(opts.incomingMessage ?? "")) ? "she named no product: ask what she is looking for before searching" : null),
    tightenApproval: (a) => {
      const c = skillByName(turnTools.openedSkill ?? state.activeSkill);
      return c ? skillApprovalReason({ ...c, mode: "on" }, a.tool, (a.args ?? {}) as Record<string, unknown>) : null;
    },
    idOrigin: (_tool, args) => productIdOrigin((args as any)?.product_id, {
      envelope: turnTools.envelope as any,
      offered: state.offeredItems,
      page,
      // Raw results only: a product search reaches the model keyed (the envelope above), the knowledge is text.
      results: turnTools.records.filter((r) => !isProductSearchTool(r.tool) && !ENGINE_TEXT_TOOL.test(r.tool)).map((r) => r.content),
      texts: [knowledge, String(opts.incomingMessage ?? ""), ...chat.map((m: any) => (typeof m?.content === "string" ? m.content : "")), ...turnTools.records.filter((r) => ENGINE_TEXT_TOOL.test(r.tool)).map((r) => r.content)],
    }),
    before: productIdBefore({
      locale,
      known: knownProductId,
      search: (tool, args) => executeAdapterTool({ tenantId: opts.tenantId, conversationId: opts.conversationId, contactId: contactRow?.id, toolFunctionName: tool, args, accessScope: "customer" }),
      found: byNameIds,
    }),
    toolTimeoutMs: cfg.toolTimeoutMs,
    stageMs,
    turn: turnTools,
  };

  // ── Prompt ──
  const prefix = buildStablePrefix({
    customerAddress: styleAddress,
    agent: { name: config.name, role: config.role, roleMission: skills.find((k) => k.source === "role")?.whenToUse ?? null, persona: (config as any).persona, goal: (config as any).goal, successCriteria: (config as any).successCriteria, salesContext: (config as any).salesContext, escalationMessage: config.escalationMessage },
    // The documents' street address too when the profile's has no house number (prod replay 11,
    // Tehila: the profile says only "הסטודיו נמצא בנהריה").
    company: company ? { ...company, documentAddress: profileHasStreet(company.address) ? null : docAddress } : company,
    locale,
    skills,
    channel: String(conversation.channel),
    cardsChannel: cardChannel,
    storePlatform,
    ownerRules,
  });
  const chat = historyToChat(history);
  const lastRow: any = history.at(-1);
  if (opts.incomingMessage && !(lastRow?.direction === "INBOUND" && String(lastRow.body ?? "").trim() === opts.incomingMessage.trim())) {
    chat.push({ role: "user", content: opts.incomingMessage });
  }
  const windowed = chat.slice(-cfg.windowMessages);
  // What slid out of the window, kept as facts (products shown, the customer's short answers).
  if (chat.length > windowed.length) {
    const earlier = earlierNote(history.slice(0, Math.max(0, history.length - cfg.windowMessages)));
    if (earlier) windowed.unshift({ role: "system", content: earlier });
  }
  const knowledge = buildKnowledgeContext(knowledgeChunks as any, { dropWhenAllWeak: true, conflicts: "team" }) || null;
  const customerName = String((conversation as any).customerName ?? "").trim();
  // A first name only from the contact's profile, when it reads as one (prod replay 2026-11-17: "היי
  // SharonKampinski"); never from a signature or the channel's display name (prod rating 2026-11-18:
  // "היי רוברטה", "בשמחה, רחל" from a "יונה רחל" signature).
  const firstName = greetingName(String(contactRow?.displayName ?? "").trim());
  const customerLine = firstName ? `Name: ${firstName}` : null;
  // Discovery first (the employee's style.discoveryFirst, Omer 2026-11-23): a vague product ask gets a question or two
  // before any product, until the customer gives a style or an attribute.
  // Across the conversation (2026-11-23, Medina rehearsal): see discoveryState.
  const discovery = discoveryState((config as any).style, String(opts.incomingMessage ?? ""), history.filter((m: any) => m?.direction === "INBOUND").map((m: any) => String(m.body ?? "")).slice(-12));
  const discoveryHoldNow = discovery.hold;
  const discoveryNoCards = discovery.noCards;
  if (discoveryHoldNow) (trace as any).discoveryHold = true;
  if (discoveryNoCards && !discoveryHoldNow) (trace as any).discoveryNoCards = discovery.why;
  // No product tool is offered while it holds (2026-11-23, Medina rerun).
  if (discoveryHoldNow) { surface.tools = withoutHeldTools(surface.tools); surface.names = surface.names.filter((n) => !HELD_TOOL.test(n)); }
  const turnPart = buildTurnPart({
    discoveryHold: discoveryHoldNow,
    // Only on English talk, never on a bare model name, code or address in Latin letters.
    replyLanguage: locale === "en" && EN_TALK.test(String(opts.incomingMessage ?? "")) ? "English" : null,
    stateText: renderState(state),
    summary: chat.length > windowed.length ? state.summary : null,
    knowledge,
    page: page ?? null,
    closedHours: closedHoursText(opts.closedHours, locale),
    pendingApprovals: (pendingApprovals as any[]).map((a) => `${a.tool}${a.summary ? `: ${String(a.summary).slice(0, 120)}` : ""}`),
    customer: customerLine,
    activeSkill: (() => {
      const listed = splitInline(skills).listed;
      const k = listed.find((x) => x.name === state.activeSkill);
      return k ? k.render() : null;
    })(),
    nowIso: new Date().toISOString().slice(0, 16),
  });
  // Stable prefix first (cached), then the history, then this turn's facts right before the latest message.
  const last = windowed.pop();
  const messages: any[] = [{ role: "system", content: prefix }, ...windowed, { role: "system", content: turnPart }, ...(last ? [last] : [])];

  // ── Her orders, read before the model (Smoovee 2026-11-24) ──
  // "תוך כמה ימים מגיעים ההזמנות ? יש לי 2 בדרך": the order read was allowed, and the model still searched only the
  // knowledge and answered without her orders. On an order turn from a customer the store can find (WhatsApp: the
  // phone; else a known email), the engine reads them itself, through the same tool round (policy, audit, the
  // customer guard), and the model starts with the result in front of it.
  const preOrderTool = preloadOrderTool(surface.names, opts.incomingMessage ?? "", history, { channel: String(conversation.channel ?? ""), email: contactRow?.email ?? null });
  if (preOrderTool) {
    const tp = Date.now();
    const pre: ModelToolCall = { id: "pre_orders_1", type: "function", function: { name: preOrderTool, arguments: "{}" } } as any;
    const tail = messages.pop();
    messages.push({ role: "assistant", content: "", tool_calls: [{ id: pre.id, type: "function", function: pre.function }] });
    await waited(() => runToolRound({ ...env, toolTimeoutMs: Math.min(env.toolTimeoutMs, PRELOAD_ORDERS_MS) }, [pre]));
    const rec = turnTools.records.find((x) => x.callId === pre.id);
    messages.push({ role: "tool", tool_call_id: pre.id, content: rec?.content ?? "" });
    if (tail) messages.push(tail);
    (trace as any).ordersPreloaded = { tool: preOrderTool, outcome: rec?.outcome ?? null, ms: Date.now() - tp };
  }

  // ── Model rounds ──
  let output: ModelTurnOutput | null = null;
  let respondCallId: string | null = null;
  let totalTokens = 0;
  const effort = (process.env.REPLY_ENGINE_EFFORT as any) || "low";
  const call = async (toolChoice: any) => {
    const r = await generateResponse({
      tenantId: opts.tenantId,
      model,
      messages,
      tools: surface.tools,
      toolChoice,
      sessionId: opts.conversationId,
      signal,
      reasoningEffort: effort,
      maxTokens: 1500,
      metadata: { type: lane === "live" ? "ai_bot" : `ai_bot_${lane}`, conversationId: opts.conversationId, aiAgentId: config.id, engine: "v2" } as any,
    });
    trace.rounds++;
    trace.tokens.input += r.usage?.input_tokens ?? 0;
    trace.tokens.output += r.usage?.output_tokens ?? 0;
    trace.tokens.cached += (r.usage as any)?.cached_tokens ?? 0;
    totalTokens += r.usage?.total_tokens ?? 0;
    return r;
  };

  // The whole turn, not only the rewrite, answers inside the budget (prod replay 11: a
  // turn with no rewrite at 22s p95): with little time left the next call must answer,
  // and a tool waits at most what is left minus time for that answer.
  const turnLeft = () => Math.min(cfg.turnBudgetMs - (Date.now() - t0 - toolWaitMs), cfg.turnBudgetMs + HARD_CEILING_EXTRA_MS - (Date.now() - t0));
  for (let round = 0; round < cfg.maxRounds && !output; round++) {
    const lastRound = round === cfg.maxRounds - 1 || (round > 0 && turnLeft() < 6000);
    if (lastRound && round < cfg.maxRounds - 1) (trace as any).roundsCut = round;
    const r = await call(lastRound ? { type: "function", function: { name: "respond" } } : "required");
    const calls: ModelToolCall[] = (r.toolCalls ?? []) as any;
    if (!calls.length) {
      // A plain-text answer (a model that ignored tool_choice): take it as the reply.
      if (r.content?.trim()) { const show = takeShowLine(r.content.trim()); output = { reply: show.text, stateUpdate: {}, claims: [], handoff: null, cards: show.keys }; }
      break;
    }
    messages.push({ role: "assistant", content: r.content || "", tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: c.function })) });
    const respond = calls.find((c) => c.function?.name === "respond");
    const work = calls.filter((c) => c.function?.name !== "respond");
    if (work.length) {
      const tStart = Date.now();
      // A lookup before a call (a product named by name) gets time of its own only where the hard ceiling has it.
      const bound = Math.min(env.toolTimeoutMs, Math.max(2000, turnLeft() - 4000));
      await waited(() => runToolRound({ ...env, toolTimeoutMs: bound, lookupExtraMs: lookupExtraMs(bound, cfg.turnBudgetMs + HARD_CEILING_EXTRA_MS - (Date.now() - t0), 4000) }, work));
      stageMs[`tools_r${round}`] = Date.now() - tStart;
      for (const c of work) {
        const rec = turnTools.records.find((x) => x.callId === c.id);
        messages.push({ role: "tool", tool_call_id: c.id, content: rec?.content ?? "" });
      }
      if (respond) messages.push({ role: "tool", tool_call_id: respond.id, content: "Not sent: read the tool results above first, then call respond again." });
      continue;
    }
    if (respond) {
      output = parseRespond(respond.function.arguments);
      // One spelling of apostrophes and quotes for every check that follows (prod replay 2026-11-17).
      // A product title as the store writes it, before the checks read the reply (prod rating 2026-11-17).
      if (output) output = { ...output, reply: fixNearTitles(normalizeQuotes(output.reply), (turnTools.envelope?.candidates ?? []).map((c: any) => String(c?.title ?? "")).filter(Boolean)) };
      respondCallId = respond.id;
      if (!output) messages.push({ role: "tool", tool_call_id: respond.id, content: "respond needs a reply string; call it again." });
    }
  }
  mark("model");
  // What the knowledge gave this turn, by source (title and head), for the replay report (2026-11-24, Smoovee: was the
  // FAQ's delivery answer among the results?). The prompt's chunks, then each search_knowledge result's sources.
  (trace as any).knowledgeSeen = [
    ...(knowledgeChunks as any[]).map((c: any) => `${String(c?.title ?? "").slice(0, 40)}: ${String(c?.content ?? "").replace(/\s+/g, " ").trim().slice(0, 60)}`),
    ...turnTools.knowledgeText.flatMap((t) => String(t ?? "").split(/^### Source \d+: /m).slice(1).map((part) => {
      const nl = part.indexOf("\n");
      return `${(nl < 0 ? part : part.slice(0, nl)).trim().slice(0, 40)}: ${(nl < 0 ? "" : part.slice(nl + 1)).replace(/\s+/g, " ").trim().slice(0, 60)}`;
    })),
  ].slice(0, 12);
  // The model itself reads the message as a forwarded or automated notification, on an email
  // channel: automated mail, answered by no one (prod replay 2026-11-17, a held-out store).
  if (output?.reply && /^(?:EMAIL|GMAIL|OUTLOOK)$/i.test(String(conversation.channel ?? "")) && MODEL_SAYS_AUTOMATED.test(output.reply)) {
    trace.gate1 = "automated:model_framed";
    (trace as any).automated = "model_framed";
    trace.gate3 = { ok: true, problems: [], rewrite: "none" };
    return empty({ reply: null });
  }

  // ── Gate 3 ──
  let candidates = turnTools.envelope?.candidates ?? [];
  // Recomputed: what the rewrite's lookups return is grounding too.
  const groundingNow = () => [
    ...turnTools.records.map((r) => r.content),
    // The store's own earlier price of a product on sale is the store's too (dev round k5 on 0b5f2b46: "was ₪379").
    JSON.stringify((turnTools.envelope?.candidates ?? []).map((c: any) => ({ title: c.title, price: c.price, currency: c.currency, ...(c.discount?.was != null ? { regular_price: c.discount.was } : {}) }))),
    renderState(state),
    knowledge ?? "",
    ...turnTools.knowledgeText,
    ...chat.filter((m) => m.role === "user").map((m) => m.content),
  ].join("\n");
  // The same without her messages: a fact about the business or a product is never grounded by her own words.
  const businessGroundingNow = () => [
    ...turnTools.records.map((r) => r.content),
    JSON.stringify((turnTools.envelope?.candidates ?? []).map((c: any) => ({ title: c.title, price: c.price, currency: c.currency, ...(c.discount?.was != null ? { regular_price: c.discount.was } : {}) }))),
    renderState(state),
    knowledge ?? "",
    ...turnTools.knowledgeText,
  ].join("\n");
  const approvalPending = turnTools.approvals.length > 0;
  // A question the team already has from this conversation (prod replay 2026-11-16:
  // one damaged-delivery thread recorded the same question on 8 turns in a row).
  // None any more (Omer 2026-11-23): an item recorded before the change is dropped at load, so no holding line,
  // "still with the team" or 72 h idle block comes from it.
  const openTeam: string[] = [];
  const teamAlreadyOpen = openTeam.length > 0;
  // A second link or video ask while one is open is the same item (prod replay of b369e939, NE'A: "איפה הסרטון" opened
  // a second team question): no new question; the reply says it is still being checked.
  const linkKind = (t: string) => videoAsk(t) || HOWTO_LINK_ASK.test(String(t ?? ""));
  // On the same focus: the new ask names no product of its own, or one the open item names too.
  const sameFocus = (t: string) => { const q = storeQueryOf(String(opts.incomingMessage ?? "")); return !q || q.split(/\s+/).some((w) => nounKeys(w).some((k) => k.length >= 3 && String(t).toLowerCase().includes(k))); };
  const sameKindOpen = linkKind(String(opts.incomingMessage ?? "")) ? openTeam.find((t) => linkKind(t) && sameFocus(t)) ?? null : null;
  const isNewTeamQuestion = (q: string | null | undefined) => !!q && !openTeam.some((t) => sameIssue(t, q)) && !sameKindOpen;
  // The employee's own earlier replies (never a person's): repeated asks, a "yes" to its own offer.
  // Once a safety or damage complaint is seen, the conversation stays one (prod replay 11:
  // the tipping complaint had left the window when "it doesn't stop it rolling back" came).
  const safetySince = Date.parse(String(state.facts?.[SAFETY_FACT] ?? ""));
  const safetyConversation = (Number.isFinite(safetySince) && Date.now() - safetySince < TEAM_OPEN_MS) || safetyCase(inbound.slice(-10), [knowledge ?? "", ...turnTools.knowledgeText].join("\n"));
  const previousBotReplies = history
    .filter((m: any) => m.direction === "OUTBOUND" && !isPersonOutbound(m) && String(m.body ?? "").trim() && !/product|system/.test(String(m.messageType ?? "")) && !["interim_ack", "holding"].includes((m.metadata as any)?.kind))
    .map((m: any) => String(m.body)).slice(-6);
  // Everything sent recently, cards and links included, for "we never said that" (rating 7af7c6d7, NE'A: a
  // YouTube link two turns back, then "there is no link").
  const earlierOutboundText = history.filter((m: any) => m.direction === "OUTBOUND").slice(-12)
    .map((m: any) => `${String(m.body ?? "")} ${m.metadata ? JSON.stringify(m.metadata).slice(0, 2000) : ""}`).join("\n");
  const g3Input = (o: ModelTurnOutput) => ({
    discoveryHold: discoveryHoldNow,
    earlierOutboundText,
    reply: resolveKeysInText(o.reply, candidates),
    claims: o.claims,
    cards: o.cards ?? [],
    candidateCount: candidates.length,
    tools: turnTools.records,
    grounding: groundingNow(),
    businessGrounding: businessGroundingNow(),
    locale,
    incomingMessage: opts.incomingMessage ?? "",
    isFirstReply: !history.some((m: any) => m.direction === "OUTBOUND"),
    employeeGender: (config as any).persona?.gender === "female" ? "feminine" as const : (config as any).persona?.gender === "male" ? "masculine" as const : null,
    employeeName: config.name,
    toolsOffered: surface.names,
    shopFloor: !!storePlatform,
    handedOff: !!o.handoff || !!turnTools.escalation,
    // A team question is real follow-up work: "we'll check with the team" is then true.
    approvalPending: approvalPending || !!o.teamQuestion,
    handoff: o.handoff ?? null,
    handoffRule: o.handoffRule ?? null,
    ownerHandoverRules: ownerRules.handover.length,
    never: ownerRules.never,
    ownerAddress,
    teamQuestion: !!o.teamQuestion,
    teamAlreadyOpen,
    newTeamQuestion: isNewTeamQuestion(o.teamQuestion),
    recentInbound: inbound,
    // A close the engine held back is its own rule, not a call a person has to pick up.
    toolsNeedPerson: approvalPending || turnTools.records.some((r) => r.decision === "deny" && !closeHeldBack(r)),
    knowledge: [knowledge ?? "", ...turnTools.knowledgeText].join("\n"),
    previousBotReplies,
    candidateTitles: candidates.map((c: any) => String(c?.title ?? "")).filter(Boolean),
    candidates: candidates.map((c: any) => ({ title: c?.title, price: c?.price, discount: c?.discount ?? null })),
    cardsChannel: cardChannel,
    listAppended: !cardChannel && candidates.length > 0,
    customerText: inbound.join("\n"),
    openTeamText: openTeam.join("\n"),
    knownInactiveOrders: String(state.facts?.[INACTIVE_ORDERS_FACT] ?? "").split(",").filter(Boolean),
    candidatePrices: candidates.map((c: any) => ({ title: String(c?.title ?? ""), price: c?.price != null && !c?.priceOnSite ? c.price : null, was: c?.discount?.was != null && !c?.priceOnSite ? c.discount.was : null })).filter((c: any) => c.title),
    carriedPrices: carriedPricesOf(state.offeredItems),
    onOpenItem: openTeam.some((t) => sameIssue(t, String(opts.incomingMessage ?? ""))),
    safety: safetyConversation,
    searchFailed: turnTools.records.some((r) => /list_products|search_products/.test(r.tool) && (r.outcome === "timeout" || r.outcome === "error")),
    businessAddress: [company?.address, profileHasStreet(company?.address) ? null : docAddress].filter(Boolean).join("; ") || null,
    voiceExamples: examplesFromVoice(company?.observedVoice),
    voiceMedianWords: voiceMedianWords(company?.observedVoice),
    voiceGreetingShare: voiceGreetingShare(company?.observedVoice),
    // Everything but the customer's own words: tools, products, state, knowledge, a person's lines.
    sourceText: [
      ...turnTools.records.map((r) => r.content),
      JSON.stringify((turnTools.envelope?.candidates ?? []).map((c: any) => c.title)),
      renderState(state), knowledge ?? "", ...turnTools.knowledgeText,
      ...chat.filter((m) => m.role === "user" && /^\[(?:Human team member|The business owner)/.test(String(m.content))).map((m) => m.content),
    ].join("\n"),
  });

  let escalation: AIBotReplyResult["escalation"] = turnTools.escalation as any;
  let verdict = output ? gate3(g3Input(output)) : { ok: false, problems: [{ kind: "style" as const, codes: ["empty"] }] };
  // Log only: the calls made up to the first draft's check. Every later one ran after the draft.
  trace.toolsAtFirstGate = turnTools.records.length;
  // The canned team line goes out at most once per conversation (prod replay 2:
  // it replaced real answers turn after turn). Ours in the history, or the state's mark.
  const cannedSent = !!state.facts?.[CANNED_SENT_FACT] || history.some((m: any) => m.direction === "OUTBOUND" && isCannedTeamLine(m.body));
  let cannedNow = false;
  // The open team item this turn's holding line stood for, when the customer brought something new: what she
  // gave joins that item (2026-11-19, Omer: a line that says the team has it while the team never saw her words).
  let openItemSpoken: string | null = null;
  // The found products a kept statement says do not fit (their indexes): never shown with it, as a card or a line.
  let unfitShown: Set<number> | null = null;
  // The sentences the cut removed from the text that goes out (rule S: a product only they named is not shown).
  let cutRemoved: string[] = [];
  (trace as any).rewriteRounds = 0;
  let firstDraft = String(output?.reply ?? "");
  // How often the business's length sent a draft back, and what it came back as (the replay tallies it).
  const wordsOf = (t: unknown) => String(t ?? "").split(/\s+/).filter(Boolean).length;
  if (verdict.problems.some((p: any) => p.kind === "style" && (p.codes ?? []).includes("too_long_for_voice"))) (trace as any).tooLong = { fired: true, firstWords: wordsOf(output?.reply) };
  if (!verdict.ok) {
    // ONE targeted rewrite, at most TWO more model calls (prod replay 5: p95 17s).
    const correction = correctionNote(verdict.problems, locale, { rules: hasOwnerRules(ownerRules), handover: ownerRules.handover.length, address: ownerAddress });
    if (respondCallId) messages.push({ role: "tool", tool_call_id: respondCallId, content: correction });
    else messages.push({ role: "system", content: correction });
    const first = verdict;
    const original = output;
    firstDraft = String(original?.reply ?? "");
    // How many never-list entries the draft said (the rewrite names them; one that stays loses its sentence).
    const neverCount = (v: { problems: any[] } | null) => (v?.problems.find((p) => p.kind === "owner_never")?.claims ?? []).length;
    if (neverCount(first)) (trace as any).neverListHit = neverCount(first);
    // The first draft's question may be kept only when no check was about a question (asked before, already known).
    const questionOk = !first.problems.some((p) => p.kind === "style" && p.codes.some((c) => c === "asks_known" || c === "repeated_ask" || c === "repeated_sentence" || c === "statement_question"));
    // The first draft's closing question joins a rewrite that has none, unless it would bring a never-list word back.
    const carryQuestion = <T extends { reply: string }>(o: T): T => {
      const q = withClosingQuestion(o, questionOk ? original : null, previousBotReplies);
      return q !== o && neverSaid(q.reply, ownerRules.never).length ? o : q;
    };
    let second: ModelTurnOutput | null = null;
    // The customer is waiting (prod replay 6: a one-round rewrite at p95 27s). The
    // rewrite fits in what is left of the turn's budget, or is skipped and the
    // reply is cleaned in code instead.
    const left = () => Math.min(cfg.turnBudgetMs - (Date.now() - t0 - toolWaitMs), cfg.turnBudgetMs + HARD_CEILING_EXTRA_MS - (Date.now() - t0));
    const rewriteCall = async (choice: any) => {
      (trace as any).rewriteRounds++;
      const deadline = Math.max(3000, left());
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<null>((res) => { timer = setTimeout(() => res(null), deadline); });
      const r = await Promise.race([call(choice), late]).finally(() => clearTimeout(timer));
      if (!r) { (trace as any).rewriteCut = "deadline"; throw Object.assign(new Error("rewrite past the turn budget"), { name: "RewriteDeadline" }); }
      return r;
    };
    const salvage = (o0: ModelTurnOutput | null) => {
      if (!o0) return null;
      // The text points at a card it forgot to attach ("שמופיע כאן" with no card, rating of d2f10620, NE'A): on a
      // cards channel the products the reply names are attached, never cut away with their sentence.
      // Only when the draft does point at a card (a dangling reference); otherwise its title stays plain text.
      let o: ModelTurnOutput = o0;
      let v = gate3(g3Input(o));
      if (cardChannel && !(o.cards ?? []).length && candidates.length && v.problems.some((p) => p.kind === "dangling_reference")) {
        const refs = referredCandidates(candidates as any[], resolveKeysInText(o.reply, candidates), String(o.stateUpdate?.intent ?? "")).slice(0, 3);
        if (refs.length) { o = { ...o, cards: refs.map((n) => `PRODUCT_${n + 1}`) }; v = gate3(g3Input(o)); (trace as any).cardsAttached = refs.length; }
      }
      const codes = v.problems.flatMap((p) => (p.kind === "style" ? p.codes : []));
      const needless = v.problems.some((p) => p.kind === "needless_handoff");
      const handoff = needless ? null
        : v.problems.some((p) => p.kind === "ignored_yes") ? "the customer accepted the offer of a person"
        : o.handoff;
      let facts = stripFactProblems(resolveKeysInText(o.reply, candidates), v.problems);
      // A handoff removed as needless takes its words with it (prod replay 2026-11-17, Smoovee: "העברנו
      // את הבדיקה לצוות ונמשיך כאן" went out with neither): "a person continues" is cut, and "passed to
      // the team" becomes true by recording the question for the team (or is cut when one is open).
      let teamQ = o.teamQuestion ?? null;
      if (needless && o.handoff) {
        facts = dropPersonPromises(facts);
        if (teamLineIn(facts) && !teamQ) {
          if (!teamAlreadyOpen) teamQ = String(opts.incomingMessage ?? "").slice(0, 300) || o.handoff;
          else facts = removeTeamLines(facts);
        }
      }
      const cleaned: ModelTurnOutput = { ...o, teamQuestion: teamQ, reply: cleanStyle(facts, codes, previousBotReplies, inbound.join("\n"), opts.incomingMessage ?? "", candidates.map((c: any) => String(c?.title ?? "")).filter(Boolean), config.name ?? null), handoff, cards: (o.cards ?? []).filter((k) => { const n = Number(/PRODUCT_(\d+)/i.exec(k)?.[1]); return n >= 1 && n <= candidates.length; }) };
      // The same paragraph again is never sent (prod replay 6: seven times in one conversation).
      if (codes.includes("near_duplicate") && gate3(g3Input({ ...o, reply: cleanStyle(stripFactProblems(resolveKeysInText(o.reply, candidates), v.problems), codes, [], inbound.join("\n")) })).problems.some((p) => p.kind === "style" && p.codes.includes("near_duplicate"))) return null;
      if (!cleaned.reply) return null;
      let after = gate3(g3Input(cleaned));
      if (factualProblems(after.problems).length) return null;
      // A remnant that no longer answers (prod replay 9: "ההכוונה הקודמת לא הייתה נכונה." alone on a safety
      // complaint) is kept only as the last resort, never as the answer while the model can still give one.
      // A sentence the data corrected (a wrong material, 2026-11-23) is replaced, not cut: the answer is still there.
      const corrected = v.problems.flatMap((p: any) => Object.keys(p?.fixes ?? {})).map((k) => k.slice(0, 40));
      const removed = removedSentences(resolveKeysInText(o.reply, candidates), cleaned.reply).filter((x) => !corrected.some((k) => x.includes(k)));
      // The sentence before it was cut: an opener that leaned on it goes (rating of b3d2bbf3: "יש גם Penstick...",
      // "בינתיים אפשר לראות..." opened the reply).
      if (removed.length) { const op = withoutLeaningOpener(cleaned.reply); if (op !== cleaned.reply) { cleaned.reply = op; (trace as any).leaningOpenerCut = true; } }
      // A found product the kept text says does not fit is never shown under it, the model's own cards included
      // (rule T). Unless the text points at those cards: without them the pointer would dangle, so they stay.
      let unfit: Set<number> | null = null;
      const ruled = unfitProducts(cleaned.reply, candidates as any[], kindNow, incNow);
      if (ruled.size) {
        const cards = (cleaned.cards ?? []).filter((k) => !ruled.has(Number(/PRODUCT_(\d+)/i.exec(k)?.[1]) - 1));
        const shed = cards.length < (cleaned.cards ?? []).length ? gate3(g3Input({ ...cleaned, cards })) : null;
        if (!shed) unfit = ruled;
        else if (!factualProblems(shed.problems).length) { cleaned.cards = cards; after = shed; unfit = ruled; }
      }
      const thin = tooThin(cleaned.reply, o.reply, opts.incomingMessage ?? "", { cards: cleaned.cards ?? [], titles: candidates.map((c: any) => c?.title).filter(Boolean) });
      // Hollow: thin, or most of the reply cut away (a style edit keeps its words).
      // A fragment after a cut (prod replay of 9480dfb2: "וכשמקפלים אותה מתקבל משולש." alone): never sent.
      // A request for what she gave in this very message (her sizes) goes (rating of d2f10620, Smoovee B: five sizes
      // given, "אפשר לשלוח את רוחב ועומק הבסיס" left).
      if (removed.length && sizedItems(String(opts.incomingMessage ?? "")).length) {
        const asked = dropSentencesBy(cleaned.reply, ASKS_FOR_SIZES);
        if (asked !== cleaned.reply) cleaned.reply = asked;
      }
      // What a cut leaves must stand as an answer: words, not an emoji alone ("🙂"), and not a condition without its
      // claim ("אם זו מכונת קפה קטנה..., כתבו את הדגמים ואדייק.").
      const noWords = removed.length > 0 && !/[\p{L}\p{N}]{2,}/u.test(cleaned.reply);
      const onlyCondition = removed.length > 0 && (cleaned.reply.match(/(?:https?:\/\/[^\s]*[^\s.!?,;:)\]"'״]|[^.!?\n]|(?<=[A-Za-z0-9])\.(?=[A-Za-z0-9])|(?<=[\u0590-\u05FF0-9])\.(?=[\u0590-\u05FF0-9]))+[.!?]*/g) ?? []).every((x) => /^\s*(?:ו?אם|if)\s/iu.test(x));
      // A first sentence that points at the cut items ("לשניהם צריך מעצור", 0b5f2b46 prod replay, Smoovee) is no answer.
      const leansOnCut = removed.length > 0 && (/^\s*(?:ו?ל?(?:שניהם|שתיהן|שניהן|שתיהם)|(?:ל|ב)?(?:שני|שתי)\s+(?:ה)?(?:דגמים|משטחים|מוצרים|האפשרויות)|both(?:\s+of\s+them)?|each of them)(?![\p{L}])/iu.test(cleaned.reply)
        // A bare pronoun as the subject within the first words ("כדי לדייק אם היא מתאימה לך", rating of f46b5a49, Tehila).
        // Not when her own message names the product: "היא מתאימה גם לקיץ?" answers her about it.
        || (PRONOUN_LEAN.test(cleaned.reply) && !headNoun(String(opts.incomingMessage ?? "")))
        // Only a question she already answered (rating of f46b5a49, NE'A: "נשרפת בשמש בקלות, או משתזפת?").
        || asksWhatSheSaid(cleaned.reply, String(opts.incomingMessage ?? "")));
      const fragment = removed.length > 0 && (cutFragment(cleaned.reply) || noWords || onlyCondition || leansOnCut);
      // The cut took the team pass the answer was (NE'A: "נכון, לא צירפנו סרטון." left): the remnant answers nothing.
      // Only on an ask: a statement or a thanks keeps its remnant as the last resort (prod replay 9).
      const lostPass = removed.some((x) => teamPassIn(x)) && !teamPassIn(cleaned.reply) && (asksSomething(opts.incomingMessage ?? "") || imperativeAsk(opts.incomingMessage ?? ""));
      // A video or link ask whose answer was the cut sentence (dev live round on b369e939: "אין לנו כרגע סרטון" cut,
      // the care-label advice sent alone): what is left does not answer it, so the team line (or the link) instead.
      const linkAskNow = videoAsk(opts.incomingMessage ?? "") || HOWTO_LINK_ASK.test(String(opts.incomingMessage ?? ""));
      const lostLink = linkAskNow && removed.some((x) => /סרטון|הדרכה|מדריך|קישור|לינק|video|tutorial|guide|link/iu.test(x)) && !/https?:\/\//i.test(cleaned.reply) && !teamPassIn(cleaned.reply);
      // A reply the data corrected (and that is clean now) answers with the data's own fact: never hollow (2026-11-23).
      const hollow = !corrected.length && (thin || fragment || (wordCount(cleaned.reply) < 8 && wordCount(cleaned.reply) < 0.6 * wordCount(o.reply)));
      // A removed sentence named a found product that what is left no longer names, beside others it does name.
      const memberCut = memberCutOf(removed, cleaned.reply, candidates as any[]);
      return { o: cleaned, v: after, hollow, thin, removed, problems: v.problems, fragment, lostPass, lostLink, memberCut, unfit };
    };
    // No rewrite round when the cleanup can fix the draft itself (rating of d2f10620: 7 rewrites cut by the budget, 0
    // live): every problem is one a cut or a style fix removes, and at most one sentence goes, leaving a full answer.
    // The model is called only for what needs a lookup or a new answer.
    // Not when the owner set the address form and the draft used the other one: the word-level fix writes the plural,
    // which is not the owner's form either, so the model writes it again in that form.
    const incNow = String(opts.incomingMessage ?? "");
    // An ask for the cheap end: its fallback shows the cheapest of what was found.
    const cheapNow = cheapAsk(incNow);
    // The kind of product she asks for; a cheap ask often names none ("מה הכי זול אצלכם?").
    const kindNow = cheapNow ? cheapNoun(incNow) : headNoun(incNow);
    const wrongForm = !!ownerAddress && first.problems.some((p) => p.kind === "style" && p.codes.includes("gendered_address"));
    const directOk = !wrongForm && first.problems.every((p) => DIRECT_KINDS.has(p.kind as string));
    const pre = directOk ? salvage(original) : null;
    // Never when the cut sentence was the answer: it holds a word of her ask and what is left says it only negated or not
    // at all (dev live round on dcf2158e: "רוצה שחור" lost "בשחור יש את ה-Heavyweight Hoodie" and kept "Charcoal, לא שחור").
    const answerCut = !!pre && cutTheAnswer(pre.removed, pre.o.reply, String(opts.incomingMessage ?? ""));
    // Nor when the cut took a member of a product answer: what is left reads as the whole answer, so the model
    // writes it again (rule T; "מה הכי זול אצלכם?" got the ₪149 item alone).
    const direct = !!pre && !answerCut && !pre.memberCut && !pre.hollow && !pre.fragment && !pre.lostPass && !pre.lostLink && pre.removed.length <= 1 && wordCount(pre.o.reply) >= 8;
    if (direct) (trace as any).rewriteSkipped = "direct_clean";
    else if (directOk) (trace as any).directRejected = pre ? `${pre.hollow ? "hollow " : ""}${pre.fragment ? "fragment " : ""}${pre.lostPass ? "lostPass " : ""}${answerCut ? "answerCut " : ""}${pre.memberCut ? "memberCut " : ""}removed=${pre.removed.length} words=${wordCount(pre.o.reply)}`.trim() : "facts_left";
    if (!direct) try {
      const forceRespond = { type: "function", function: { name: "respond" } };
      (trace as any).toolWaitMs = toolWaitMs;
      if (left() < 4000) { (trace as any).rewriteCut = "budget"; throw Object.assign(new Error("no time left for a rewrite"), { name: "RewriteDeadline" }); }
      // The lookups the engine can make itself run first, with no model round:
      // the customer's own words in the store, or in the knowledge. Short, and only with time for an answer after.
      // A lookup is a second or two; with the rewrite's own time kept after it (prod replay on 1b35c535: a question
      // the product's text answered went to the team with no lookup at all).
      // The product in focus: the last lookup's product the model's intent names, else the last one shown (dev live
      // round on 9480dfb2: a paraphrased title left nothing in focus, and "מאיזה בד הוא עשוי?" went to the team).
      const subject = nonProductAsk(String(opts.incomingMessage ?? "")) ? null : focusTitle(focusTitlesOf(state.facts), String((output as any)?.stateUpdate?.intent ?? "").trim() || state.intent, state.offeredItems?.at(-1)?.title);
      const earlierIn = [...history].reverse().filter((m: any) => m?.direction === "INBOUND").map((m: any) => String(m.body ?? "")).filter((b) => b.trim() !== String(opts.incomingMessage ?? "").trim()).slice(0, 3);
      // A bare attribute ask ("רוצה שחור") is checked against everything the last search returned, by the noun its products
      // share ("Hoodie"), never only the product whose card was attached (dev round on 51d0273e: the black Heavyweight
      // Hoodie was missed because only the Zip Hoodie was carded).
      const shared = sharedTitleNoun(focusTitlesOf(state.facts));
      const lendWith = (focus: any) => fallbackQueryOf(String(opts.incomingMessage ?? ""), earlierIn, state.intent, { substring: surface.names.some((n) => /^woocommerce\./.test(n)) }, { focus, titles: [...focusTitlesOf(state.facts), ...(state.offeredItems ?? []).map((o: any) => String(o?.title ?? ""))] });
      // The shared noun first; when there is none or it lends nothing, the subject exactly as before.
      const lent = (shared ? lendWith(shared) : null) ?? lendWith(subject);
      // The automatic lookups by the hard ceiling too (dev round k9 on 1f25aca0: a 10.5s model stage left 6.1s of budget,
      // and the lookup for her noun was dropped at the 7s line). The rewrite still needs 4s after it.
      const ceilingLeft = () => cfg.turnBudgetMs + HARD_CEILING_EXTRA_MS - (Date.now() - t0);
      const auto = left() > 7000 || (left() > 4500 && ceilingLeft() > 7000) ? autoLookups(first.problems, opts.incomingMessage ?? "", surface.names, turnTools.records, subject, lent) : [];
      if (auto.length) {
        const ta = Date.now();
        messages.push({ role: "assistant", content: "", tool_calls: auto.map((c) => ({ id: c.id, type: "function", function: c.function })) });
        await waited(() => runToolRound({ ...env, toolTimeoutMs: ownLookupBound(env.toolTimeoutMs, cfg.rewriteLookupMs, left() - 4500, ceilingLeft() - 5000) }, auto));
        for (const c of auto) messages.push({ role: "tool", tool_call_id: c.id, content: turnTools.records.find((x) => x.callId === c.id)?.content ?? "" });
        candidates = turnTools.envelope?.candidates ?? [];
        (trace as any).autoLookupMs = Date.now() - ta;
      }
      // The draft judged again on what the lookups returned: true now, it goes as it is (dev round k3 on b3d2bbf3: "לא
      // מצאנו ג'ינס שחור בקטלוג." was flagged before the searches ran, and true after them).
      // Only when they returned nothing: then the draft's absence is proven and a rewrite has nothing new to use.
      const autoStore = turnTools.records.filter((x) => auto.some((c) => c.id === x.callId && /(?:list_products|search_products)$/.test(c.function.name)));
      const again = autoStore.length && autoStore.every((x) => x.outcome === "empty") && original ? gate3(g3Input(original)) : null;
      if (again?.ok) { second = original; (trace as any).passedAfterLookup = true; }
      // A lookup only the model can make (which product, which order) gets one tool round, if there is time for two calls.
      const modelRead = !again?.ok && left() > 9000 && first.problems.some((p) => (p.kind === "unread_product" && !auto.length) || p.kind === "unread_order" || (!auto.length && (p.kind === "unread_knowledge" || p.kind === "unlooked_pass" || p.kind === "gave_up_search" || p.kind === "ungrounded_absence" || p.kind === "no_search")));
      let r: any = again?.ok ? null : await rewriteCall(modelRead ? "required" : forceRespond);
      if (r && modelRead) {
        const calls: ModelToolCall[] = (r.toolCalls ?? []) as any;
        const work = calls.filter((c) => c.function?.name !== "respond");
        if (work.length) {
          messages.push({ role: "assistant", content: r.content || "", tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: c.function })) });
          await waited(() => runToolRound({ ...env, toolTimeoutMs: Math.min(env.toolTimeoutMs, cfg.rewriteLookupMs) }, work));
          for (const c of calls) {
            const rec = turnTools.records.find((x) => x.callId === c.id);
            messages.push({ role: "tool", tool_call_id: c.id, content: rec?.content ?? "Not sent: read the results first." });
          }
          candidates = turnTools.envelope?.candidates ?? [];
          r = await rewriteCall(forceRespond);
        }
      }
      const rc = r ? (r.toolCalls ?? []).find((c: any) => c.function?.name === "respond") : null;
      if (r) second = rc ? parseRespond(rc.function.arguments) : null;
      if (second && r) second = { ...second, reply: fixNearTitles(normalizeQuotes(second.reply), (turnTools.envelope?.candidates ?? []).map((c: any) => String(c?.title ?? "")).filter(Boolean)) };
    } catch (err: any) {
      if ((err as any)?.name === "AbortError") throw err;
      second = null;
    }
    (trace as any).rewriteMs = Date.now() - t0 - (stageMs.model ?? 0);
    const v2 = second ? gate3(g3Input(second)) : null;
    if (!(trace as any).neverListHit && neverCount(v2)) (trace as any).neverListHit = neverCount(v2);
    // A rewrite that opens with a fragment ("15. לפי החיפוש, אותו משטח..." after a split inside a size) loses it, the
    // same check a clean gets (rating of dcf2158e, Smoovee A, severe).
    if (second && v2?.ok) {
      const lead = /^\s*(?:\d+(?:[.,]\d+)?[.!?]\s+|[^.!?\n]{0,24}[.!?]\s+)/u.exec(second.reply ?? "")?.[0] ?? "";
      if (lead && (cutFragment(lead) || /^\s*\d+[.!?]\s*$/u.test(lead))) { second = { ...second, reply: String(second.reply).slice(lead.length).trim() }; (trace as any).leadFragmentCut = true; }
    }
    if (second && v2?.ok) {
      output = carryQuestion(second); verdict = v2; trace.gate3 = { ...first, rewrite: "rewritten" };
      if (output !== second) (trace as any).closingQuestionKept = true;
    } else {
      // Not clean: what is left is cleaned and sent. A FACT problem (a price, a
      // product, an absence or an action no tool backs) loses its sentence; the
      // rest goes out if it still answers. The rewrite first, else the original.
      const fromSecond = salvage(second);
      const fromOriginal = salvage(original);
      // A recommendation ask: the version that picks a product is kept over one that does not
      // (prod replay 2026-11-17, Urban: the rewrite dropped the pick).
      const wantsPick = first.problems.some((p) => p.kind === "no_recommendation");
      const order = wantsPick ? [fromSecond, fromOriginal].sort((a, b) => Number(!!b && picksProduct(b.o.reply)) - Number(!!a && picksProduct(a.o.reply))) : [fromSecond, fromOriginal];
      // The products this turn can fall back on: found, in stock, of her kind, on a product ask or a cheap ask.
      const listable = (candidates as any[]).map((c: any, i: number) => ({ c, i })).filter((x) => x.c?.title && x.c.inventoryState !== "out_of_stock" && (!kindNow || ofNoun(x.c, kindNow)));
      const productTurn = (productAskNow(incNow) || cheapNow) && listable.length > 0;
      // A cut that took a member of a product answer is never sent while the products themselves can go out (the dev
      // owner-rule round: "מה הכי זול אצלכם?" got the ₪149 item alone after the ₪79 sentence was cut): the rewrite, else
      // the product fallback, which makes no ranking claim.
      const memberMissing = (x: { memberCut: boolean } | null) => { if (!x || !x.memberCut || !productTurn) return false; (trace as any).memberCut = true; return true; };
      let kept = order.find((x) => x && !x.hollow && !memberMissing(x)) ?? null;
      // The cut took no product and what is left is a checked statement about the found products (rating round on
      // 9ce8a62b, item 1: "הטושים שמצאנו מיועדים לגבות, לא לאזור מתחת לעיניים." lost to "הנה כמה אפשרויות" with the two
      // brow markers): that statement is the answer, never the list in its place. The found products go with it,
      // except those it says do not fit; with none left, the question that moves the choice on.
      // A statement that rules found products out is kept at any length and whatever the cut sentence named: the
      // list in its place would be the very products it says do not fit.
      if (!kept && productTurn) {
        const rulesOut = (x: { o: ModelTurnOutput }) => unfitProducts(x.o.reply, candidates as any[], kindNow, incNow).size > 0;
        // Also when the cut counts as a member cut (the cut sentence names a found product the statement does not, by
        // its title or by a use word a title holds): the list in its place would be the products the statement rules out.
        const st = order.find((x) => x && x.removed.length > 0 && !x.fragment && !x.lostPass && !x.lostLink
          && (rulesOut(x) || (!x.memberCut && wordCount(x.o.reply) >= 8 && !x.removed.some((r) => namedMembers(r, candidates as any[]).size > 0)))
          && aboutFound(x.o.reply, candidates as any[], kindNow)) ?? null;
        // It rules products out and its own cards of them stayed, because it points at them: it goes as it is.
        if (st && !st.unfit && rulesOut(st)) { kept = st; (trace as any).statementKept = true; }
        else if (st) {
          const unfit = st.unfit ?? new Set<number>();
          // Of what she asked for: her kind, or a product for the use she named (rule S; a makeup brush went out
          // under the statement about the pens).
          const asked = new Set(ofHerAsk(candidates as any[], kindNow, incNow));
          const pool = (cheapNow ? cheapestOfKind(listable.map((x) => x.c), kindNow).map((c: any) => ({ c, i: (candidates as any[]).indexOf(c) })) : listable.filter((x) => asked.has(x.i))).filter((x) => !unfit.has(x.i)).slice(0, 3);
          // With none of them left to show, the cards the cleanup left under it stay (none of them ruled out).
          const cards = pool.length ? pool.map((x) => `PRODUCT_${x.i + 1}`) : (st.o.cards ?? []);
          const o: ModelTurnOutput = { ...st.o, reply: cards.length || /[?؟]/.test(st.o.reply) ? st.o.reply : `${st.o.reply.trim()} ${productQuestionLine(locale)}`, cards };
          const v = gate3(g3Input(o));
          // Every text that goes out passed the fact check with the cards it goes out with.
          if (!factualProblems(v.problems).length) { kept = { ...st, o, v }; (trace as any).statementKept = true; }
        }
      }
      if (!kept && (fromSecond || fromOriginal || second || original) && left() > 5000) {
        // ONE targeted rewrite: what was cut and why, and answer the customer fully.
        const cut = (fromSecond ?? fromOriginal);
        const why = [...new Set((cut?.problems ?? v2?.problems ?? first.problems).map((p) => p.kind === "style" ? p.codes.join("/") : p.kind === "owner_never" ? `the business never says ${p.claims.map((c) => `"${c}"`).join(", ")}` : p.kind))].join(", ");
        messages.push({ role: "system", content: `Your reply could not be sent as written${cut?.removed.length ? `: these sentences had to be cut (${why}): ${cut.removed.map((x) => `"${x.slice(0, 160)}"`).join(" ")}` : ` (${why})`}. What was left does not answer the customer's last message: "${String(opts.incomingMessage ?? "").slice(0, 300)}". Write the full answer to it now, without those claims, and call respond.` });
        try {
          const r3 = await rewriteCall({ type: "function", function: { name: "respond" } });
          const rc3 = (r3.toolCalls ?? []).find((c: any) => c.function?.name === "respond");
          const third = rc3 ? parseRespond(rc3.function.arguments) : null;
          const s3 = salvage(third);
          if (s3 && !s3.hollow && !memberMissing(s3)) { kept = s3; (trace as any).rewrite2 = true; }
        } catch (err: any) {
          if ((err as any)?.name === "AbortError") throw err;
        }
      }
      // Else the original minus only its offending sentences, then the rewrite's remnant.
      // (A product turn with products found keeps its grounded product fallback instead.)
      // A thin remnant ("תודה!" for a question) is never the answer.
      // When the budget or the deadline cut the rewrite, the smallest repair of the draft goes out, never the generic
      // list in its place (rating of dcf2158e: four budget turns ended on "הנה כמה אפשרויות").
      const cutByTime = !!(trace as any).rewriteCut;
      // Only style was wrong with the first draft (no fact, no hard kind): the turn never ends in the product list or a
      // team line. The worst case is that draft with its word-level fixes (prod replay of 38b164c6, NE'A: a shade answer
      // with one style finding counted as thin, and "הנה כמה אפשרויות" went out with three unrelated products).
      // A draft that says something, by the measure "hollow" uses above (eight words): a bare "בטח, אשמח!" on a product
      // ask is no answer, and the store search below still runs for it. Never when the cut sentence was the team pass
      // on an ask: what is left is not the answer, as the line below already holds.
      const styleOnly = first.problems.length > 0 && first.problems.every((p) => p.kind === "style");
      if (!kept && styleOnly && fromOriginal && !fromOriginal.fragment && !fromOriginal.lostPass && wordCount(fromOriginal.o.reply) >= 8 && !memberMissing(fromOriginal)) { kept = fromOriginal; (trace as any).styleOnlyKept = true; }
      // A draft that hedged on the fit of what was found ("לא מצוין אם מתאים מתחת לעיניים") said the found products are
      // no confirmed answer: the product list never goes out in its place (the 41805962 replay, NE'A L1122: "הנה כמה
      // אפשרויות" with the three pencils the draft hedged on, and their cards). What the cut left of that draft is the
      // answer when it still holds the hedge, says something (eight words, as above) and stands as the last resort below does;
      // a cut that took another product's sentence does not stop it. With nothing of it left, the fallback below
      // shows no products.
      const standsAlone = (x: { thin: boolean; fragment: boolean; hollow: boolean; lostPass: boolean } | null) => !!x && !x.thin && !x.fragment && !(x.hollow && x.lostPass);
      const sentencesOf = (t: unknown) => (String(t ?? "").match(SENTENCES_RE) ?? []).map((x) => x.trim()).filter(Boolean);
      const hedgedDraft = [original, second].some((d) => sentencesOf(d?.reply).some(fitNotStated));
      if (!kept && hedgedDraft) {
        const hd = [fromOriginal, fromSecond].find((x) => standsAlone(x) && wordCount(x!.o.reply) >= 8 && sentencesOf(x!.o.reply).some(fitNotStated)) ?? null;
        if (hd) { kept = hd; (trace as any).hedgeKept = true; }
      }
      if (!kept && (cutByTime || !(productAskNow(opts.incomingMessage ?? "") && groundedProductFallback(candidates as any, locale, cardChannel)))) kept = [fromOriginal, fromSecond].find((x) => standsAlone(x) && !memberMissing(x)) ?? null;
      if (kept) {
        output = kept.o; verdict = kept.v; trace.gate3 = { ...first, rewrite: kept.hollow ? "cleaned_partial" : "cleaned" };
        // The products the kept text rules out stay off the cards and the product list added below.
        unfitShown = kept.unfit ?? null;
        cutRemoved = kept.removed ?? [];
        // How many sentences the cut took (a "cleaned" verdict may remove nothing, e.g. no_search).
        (trace as any).cutSentences = kept.removed?.length ?? 0;
        // The bot's own cut words, short, for the replay printout (prod replay on 1b35c535, Tehila: a noun fragment
        // opened the reply and nothing showed what was cut).
        if (kept.removed?.length) (trace as any).cutText = kept.removed.slice(0, 4).map((x: string) => x.slice(0, 120));
        // Why: the checks that cut (prod replay of 9480dfb2, Tehila: the recommendation sentence went and the line
        // could not say which check took it).
        if (kept.removed?.length) (trace as any).cutWhy = [...new Set((kept.problems ?? []).map((p: any) => (p.kind === "style" ? `style:${(p.codes ?? []).join("/")}` : p.kind)))].slice(0, 6);
        // A video or link ask whose answer was cut: the grounded rest stays and the team line follows (prod replay of
        // b369e939, NE'A: the usage tip was lost to a bare team line).
        if (kept.lostLink) {
          const line = teamAlreadyOpen ? stillCheckingLine(String(opts.incomingMessage ?? ""), locale === "en" ? "en" : "he") : safeFallback(locale, false);
          output = { ...output, reply: `${String(output.reply ?? "").trim()} ${line}`.trim(), teamQuestion: teamAlreadyOpen ? output.teamQuestion ?? null : output.teamQuestion ?? (String(opts.incomingMessage ?? "").slice(0, 300) || null) };
          (trace as any).linkAnswerToTeam = true;
        }
        if (kept === fromSecond && fromSecond) { const q = carryQuestion(kept.o); if (q !== kept.o) { output = q; (trace as any).closingQuestionKept = true; } }
      } else {
        verdict = v2 ?? first;
        trace.gate3 = { ...first, rewrite: "fallback" };
        const factLeft = factualProblems((v2 ?? first).problems).map((p) => p.kind);
        (trace as any).fallbackKinds = factLeft.length ? factLeft : ["thin_or_empty"];
        // A product ask that ran no store search falls back to the store's products, never to the team line alone (prod
        // replay of b369e939, NE'A: "איזה גוון מייקאפ יתאים לעור שלי?" with only the knowledge searched).
        {
          const inc = String(opts.incomingMessage ?? "");
          const store = surface.names.find((n) => /(?:^|\.)(?:list_products|search_products)$/.test(n));
          const ran = turnTools.records.some((t) => /list_products|search_products/.test(t.tool));
          // Never when the customer's words call for a person, or products were shown before (that turn gets a question).
          // After products were shown, only when she names a product of her own (not a colour alone): "רוצה לבן" keeps
          // its question; "מחפשת דווקא חגיגי, גווני כחול" searches (rating of d2f10620, Tehila c55b9).
          const own = storeQueryOf(inc);
          const ownProduct = !!own && own.split(/\s+/).some((w) => !/^[\u0590-\u05FF]?(?:לבן|לבנה|שחור|שחורה|כחול|כחולה|אדום|אדומה|ירוק|ירוקה|אפור|אפורה|ורוד|ורודה|חום|חומה|בז'|white|black|blue|red|green|grey|gray|pink|brown|beige)$/iu.test(w));
          // A product she saw and asks after ("הייתה מטפחת... היא עדיין ישנה?") is a product ask too (rating of f46b5a49,
          // Tehila: the generic question went out with no store search).
          if (store && !ran && !(candidates as any[]).length && (productAskNow(inc) || asksAboutProduct(inc)) && (left() > 2500 || cfg.turnBudgetMs + HARD_CEILING_EXTRA_MS - (Date.now() - t0) > 3000) && needlessHandoff("reply_failed_checks", inbound, approvalPending) && (!(state.offeredItems?.length ?? 0) || ownProduct)) {
            // Only product words; describing words alone take the conversation's noun (rating of d2f10620, L789).
            const earlier = [...history].reverse().filter((m: any) => m?.direction === "INBOUND").map((m: any) => String(m.body ?? "")).filter((b) => b.trim() !== inc.trim()).slice(0, 3);
            const focusNow = focusTitle(focusTitlesOf(state.facts), state.intent, state.offeredItems?.at(-1)?.title) ?? (String(state.offeredItems?.at(-1)?.title ?? "").trim() || null);
            const q = fallbackQueryOf(inc, earlier, state.intent, { substring: /^woocommerce\./.test(store) }, { focus: focusNow, titles: [...focusTitlesOf(state.facts), ...(state.offeredItems ?? []).map((o: any) => String(o?.title ?? ""))] }) ?? (nonProductAsk(inc) ? null : focusTitle(focusTitlesOf(state.facts), state.intent, state.offeredItems?.at(-1)?.title));
            if (q) {
              const few = /(?:^|\.)search_products$/.test(store) && !/^woocommerce\./.test(store) ? { limit: 5 } : { per_page: 5 };
              try {
                await waited(() => runToolRound({ ...env, toolTimeoutMs: ownLookupBound(env.toolTimeoutMs, cfg.rewriteLookupMs, left() - 1000) }, [{ id: "auto_store_fallback", function: { name: store, arguments: JSON.stringify({ query: q, ...few }) } }]));
                candidates = turnTools.envelope?.candidates ?? [];
                (trace as any).fallbackSearch = q.slice(0, 60);
              } catch (err: any) {
                if ((err as any)?.name === "AbortError") throw err;
              }
            }
          }
        }
        // A product turn is answered from what the tools returned, never handed to a person.
        // Products as the fallback only for a product ask (prod replay 2026-11-17: a payment problem got cards).
        // The header only, on every channel: cards show the products, and on a text channel the list
        // appended at send names each one once with its price, stock and link (prod replay 2026-11-17:
        // inline bullets AND the same three listed again).
        // Only products of the customer's own noun (rating 657e5f85, Tehila: hair arches for "מטפחת חגיגית"): none
        // of that kind, no product fallback at all.
        // A cheap ask names a kind only when it has one ("חולצה זולה"; "מה הכי זול אצלכם?" names none).
        const noun = kindNow;
        const ofTheirs = noun ? (candidates as any[]).filter((c: any) => ofNoun(c, noun)) : (candidates as any[]);
        // Also when the turn's products ARE her noun by title or category, whatever the wording (rating 052f53ad,
        // Tehila: five scarves for her scarf, and the team line).
        const keys = noun ? nounKeys(noun) : [];
        const ofHerKind = keys.length ? (candidates as any[]).filter((c: any) => ofHerKindStrict(c, noun!)) : [];
        const grounded = (productAskNow(opts.incomingMessage ?? "") || cheapNow || ofHerKind.length > 0) && ofTheirs.length ? groundedProductFallback(ofTheirs as any, locale, true) : null;
        const question = String(opts.incomingMessage ?? "").slice(0, 300) || null;
        const searched = turnTools.records.some((t) => /list_products|search_products/.test(t.tool) && (t.outcome === "ok" || t.outcome === "empty"));
        const onlyRepeat = !factLeft.length && first.problems.some((p) => p.kind === "style" && p.codes.includes("near_duplicate"));
        // A question is never answered with silence (prod rating 2026-11-17, Smoovee A: a coupon question):
        // the team line once, then one holding line, then nothing more.
        // A request is an ask too ("אשמח לסרטון הדרכה", rating of d2f10620: a direct ask went silent).
        const asked = asksSomething(opts.incomingMessage ?? "") || imperativeAsk(opts.incomingMessage ?? "") || videoAsk(opts.incomingMessage ?? "");
        const holding = stillCheckingLine(opts.incomingMessage ?? "", locale === "en" ? "en" : "he");
        const lastOutBody = String([...history].reverse().find((m: any) => m?.direction === "OUTBOUND")?.body ?? "").trim();
        // The holding line only for a question on an open item it repeats, or on the held subject; a product's
        // name from what was shown; anything else is a new question for the team (prod rating 2026-11-18, NE'A:
        // "זה עדיין בבדיקה אצל הצוות" on "איך קוראים לו?").
        const incomingQ = String(opts.incomingMessage ?? "");
        const openSame = openTeam.find((t) => sameIssue(t, incomingQ)) ?? (holdingItem(openTeam) && aboutHeld(incomingQ) ? holdingItem(openTeam) : null);
        const shownName = NAME_ASK.test(incomingQ) ? String(state.offeredItems?.at(-1)?.title ?? "").trim() : "";
        const questionLine = (): { reply: string; teamQuestion: string | null } => {
          if (openSame) {
            const line = stillCheckingLine(openSame, locale === "en" ? "en" : "he");
            return { reply: lastOutBody === line ? "" : line, teamQuestion: null };
          }
          if (shownName) return { reply: locale === "en" ? `It's ${shownName}.` : `זה ${shownName}.`, teamQuestion: null };
          if (!cannedSent) return { reply: safeFallback(locale, teamAlreadyOpen), teamQuestion: question };
          return { reply: locale === "en" ? "I've passed this to the team, and the answer will come here in the chat." : "העברתי את זה לצוות, והתשובה תגיע כאן בצ'אט.", teamQuestion: question };
        };
        // Silence only when the customer's turn brings nothing new (an acknowledgement, a bare nudge, a message
        // they already wrote on an earlier turn). Anything else gets a line (2026-11-19, Omer; prod replay L774).
        const lastOutAt = history.map((m: any) => m?.direction).lastIndexOf("OUTBOUND");
        const quietOk = nothingNewFromCustomer(incomingQ, history.slice(0, Math.max(0, lastOutAt)).filter((m: any) => m?.direction === "INBOUND").map((m: any) => String(m?.body ?? "")).slice(-4));
        // The question line, and when that line was the last thing said: the other holding line (the team has it).
        const spokenLine = (): { reply: string; teamQuestion: string | null } => {
          const q = questionLine();
          if (openSame && !quietOk) openItemSpoken = openSame;
          if (q.reply || quietOk) return q;
          (trace as any).silenceAvoided = true;
          return { reply: HOLD_LINE_ALT[locale === "en" ? "en" : "he"], teamQuestion: null };
        };
        if (onlyRepeat && !productAskNow(opts.incomingMessage ?? "") && (asked || !quietOk)) {
          if (!asked) (trace as any).silenceAvoided = true;
          const q = spokenLine();
          output = { reply: q.reply, stateUpdate: {}, claims: [], handoff: null, teamQuestion: q.teamQuestion, cards: [] };
          if (!cannedSent) cannedNow = true;
          if (!q.reply) trace.gate3 = { ...first, rewrite: "silent" };
        } else if (onlyRepeat && !productAskNow(opts.incomingMessage ?? "")) {
          // Nothing new to say: say nothing rather than the same paragraph or a canned line.
          // Never on a product ask (prod replay 2026-11-17, Tehila): that one gets the products or a question.
          output = { reply: "", stateUpdate: {}, claims: [], handoff: null, cards: [] };
          trace.gate3 = { ...first, rewrite: "silent" };
        } else if ((!grounded || (noun && !ofHerKind.length)) && searched && first.problems.some((p) => p.kind === "ungrounded_absence") && needlessHandoff("reply_failed_checks", inbound, approvalPending)
          // Only a product ask whose named item the search really did not find (prod replay 2026-11-17: on a
          // stopper or coupon question, with the model in the results).
          && productAskNow(opts.incomingMessage ?? "") && !namedInResults(String(opts.incomingMessage ?? ""), candidates)) {
          output = { reply: notFoundReply(locale, String(opts.incomingMessage ?? "")), stateUpdate: {}, claims: [], handoff: null, cards: [] };
        } else if (discoveryHoldNow) {
          // Discovery first: the question that moves the choice on, never a list (2026-11-23).
          output = { reply: productQuestionLine(locale), stateUpdate: {}, claims: [], handoff: null, teamQuestion: null, cards: [] };
        } else if (grounded && !hedgedDraft && productFactQuestion(String(opts.incomingMessage ?? ""))) {
          // A question about the product itself, both drafts failed: the list would lose it (2026-11-23). A person takes it.
          output = { reply: "", stateUpdate: {}, claims: [], handoff: null, teamQuestion: question, cards: [] };
          (trace as any).factQuestionToPerson = true;
        } else if (grounded && !hedgedDraft) {
          // Never when a draft hedged on the fit (above): the list would offer the very products it hedged on, so the
          // turn goes on to the lines below, which show none.
          // The fit the model claimed was cut: the products go out with that said, never as a fit (prod replay of
          // 9480dfb2, NE'A: "טוש אני רוצה" got the list with no word that the under-eye use is unconfirmed).
          const fitCut = factLeft.includes("ungrounded_positive_fit" as any) || factLeft.includes("ungrounded_negative_fit" as any);
          // With the caveat, the products by name on a cards channel (a bare header and a caveat reads as a shrug).
          // One set for the names and the cards. On a cheap ask: the cheapest of the found products by the store's own
          // prices (the dev owner-rule round: "אני מחפשת את הכי זול שיש" got cards at ₪799, ₪529, ₪299), and with none
          // priced no cards at all. The header makes no ranking claim.
          // Never a product the drafts themselves said does not fit (rule S: the list offered exactly what the draft
          // ruled out), each product once and each name once, and only what she asked for.
          const ruled = new Set([original, second].flatMap((d) => (d?.reply ? [...unfitProducts(resolveKeysInText(d.reply, candidates), candidates as any[], noun, incNow)] : [])));
          const once = onceEach(candidates as any[]);
          const shownPool = ofHerAsk(candidates as any[], noun, incNow).filter((i) => !ruled.has(i) && once(i)).map((i) => ({ c: (candidates as any[])[i], i }));
          const shownSet = (cheapNow ? cheapestOfKind(shownPool.map((x: any) => x.c), noun).map((c: any) => ({ c, i: (candidates as any[]).indexOf(c) })) : shownPool).slice(0, 3);
          const shownNames = [...new Set(shownSet.map((x: any) => String(x.c.title)))];
          // The draft's own caveat is the answer's point ("מיועד למילוי גבות, ולא מצוין שהוא מתאים למתחת לעיניים",
          // rating of d2f10620, NE'A): it stays with the products, in place of the fixed line.
          const srcs = [knowledge ?? "", ...turnTools.knowledgeText, groundingNow()].join("\n");
          const draftCaveats = [...new Set([original, second].flatMap((o) => (String(o?.reply ?? "").match(/(?:https?:\/\/[^\s]*[^\s.!?,;:)\]"'״]|[^.!?\n]|(?<=[A-Za-z0-9])\.(?=[A-Za-z0-9])|(?<=[\u0590-\u05FF0-9])\.(?=[\u0590-\u05FF0-9]))+[.!?]*/g) ?? []).map((x) => x.trim()).filter((x) => caveatHolds(x, srcs) || NEG_THAT_FIT.test(x))))].slice(0, 1);
          const header = (fitCut || draftCaveats.length > 0) && cardChannel && shownNames.length ? `${locale === "en" ? "Here are some options" : "הנה כמה אפשרויות"}: ${shownNames.join(", ")}.` : grounded;
          output = !shownSet.length ? { reply: productQuestionLine(locale), stateUpdate: {}, claims: [], handoff: null, cards: [] }
            : { reply: draftCaveats.length ? `${header} ${draftCaveats[0]}` : fitCut ? `${header} ${locale === "en" ? FIT_UNCONFIRMED_EN : FIT_UNCONFIRMED_HE}` : grounded, stateUpdate: {}, claims: [], handoff: null, cards: shownSet.map((x: any) => `PRODUCT_${x.i + 1}`) };
        } else if (productAskNow(opts.incomingMessage ?? "") && (state.offeredItems?.length ?? 0) > 0 && needlessHandoff("reply_failed_checks", inbound, approvalPending)) {
          // A simple product ask with nothing grounded to show: one question that moves the choice on,
          // never a question for the team (prod replay 2026-11-17: "רוצה לבן" sent to the team).
          output = { reply: productQuestionLine(locale), stateUpdate: {}, claims: [], handoff: null, cards: [] };
        } else if (!needlessHandoff("reply_failed_checks", inbound, approvalPending)) {
          // The customer's words call for a person (asked for one, damage, a late order).
          output = { reply: cannedSent ? "" : safeFallback(locale), stateUpdate: {}, claims: [], handoff: "reply_failed_checks", cards: [] };
          cannedNow = !cannedSent;
        } else if (!cannedSent && !productAskNow(opts.incomingMessage ?? "")) {
          // Nothing could be said: the safe line, which the end of the turn makes a real hand-over (2026-11-23).
          output = { reply: safeFallback(locale, teamAlreadyOpen), stateUpdate: {}, claims: [], handoff: null, teamQuestion: teamAlreadyOpen ? null : question, cards: [] };
          cannedNow = true;
        } else if (productAskNow(opts.incomingMessage ?? "")) {
          // Never silent on a product ask (prod replay 2026-11-17, Tehila): one question that moves the
          // choice on. No team question (2026-11-23): a shopper is helped to choose, not handed over.
          output = { reply: productQuestionLine(locale), stateUpdate: {}, claims: [], handoff: null, teamQuestion: null, cards: [] };
        } else if (asked || !quietOk) {
          // The canned line already went out: a question still gets one holding line (not twice in a row),
          // and so does anything new the customer wrote.
          if (!asked) (trace as any).silenceAvoided = true;
          const q = spokenLine();
          output = { reply: q.reply, stateUpdate: {}, claims: [], handoff: null, teamQuestion: q.teamQuestion, cards: [] };
          if (!q.reply) trace.gate3 = { ...first, rewrite: "silent" };
        } else {
          // The canned line already went out once and she brought nothing new (a thanks, a bare nudge, a message she
          // already wrote): nothing to say, and nothing for the team (a "תודה רבה" was recorded as a team question).
          output = { reply: "", stateUpdate: {}, claims: [], handoff: null, teamQuestion: null, cards: [] };
          trace.gate3 = { ...first, rewrite: "silent" };
        }
        // Never the same fallback twice in a row (prod replay of b369e939, NE'A: one line on two turns).
        if (output?.reply && output.reply.trim() === lastOutBody) {
          const alt = productAskNow(opts.incomingMessage ?? "") ? productQuestionLine(locale) : teamAlreadyOpen ? HOLD_LINE_ALT[locale === "en" ? "en" : "he"] : "";
          output = { ...output, reply: alt.trim() !== lastOutBody ? alt : "" };
          (trace as any).fallbackRepeatAvoided = true;
          // Something new from the customer is never met with silence: the team gets it and the customer is told,
          // in a line that was not the last thing said.
          if (!output.reply && !quietOk && !output.handoff) {
            // Both lines say the team has it, so the team is given it on this turn too (joined to an open item downstream).
            const passed = locale === "en" ? "I've passed this to the team, and the answer will come here in the chat." : "העברתי את זה לצוות, והתשובה תגיע כאן בצ'אט.";
            const lines = [passed, safeFallback(locale)];
            output = { ...output, reply: lines.find((l) => l !== lastOutBody) ?? lines[0], teamQuestion: output.teamQuestion ?? question, cards: [] };
            (trace as any).silenceAvoided = true;
          }
        }
      }
    }
  } else {
    trace.gate3 = { ...verdict, rewrite: "none" };
  }
  mark("gate3");
  // Last line of defence, on every path: a price nothing grounds (prod replay 4),
  // and a character from another alphabet (prod replay 5: "כשמ折לים").
  // A turn on a held subject (holding mode): no new team item may be opened for it.
  let heldTurn = false;
  const holdFacts: Record<string, string> = {};
  let heldMerged = false;
  // THIS message's attachment, never an older one in the history (rating 83086356: "הוספתי את זה לבדיקה" every
  // turn after a photo sent earlier).
  const attachmentThisTurn = (() => {
    const incomingNow = String(opts.incomingMessage ?? "");
    const lastInMsg: any = [...history].reverse().find((m: any) => m?.direction === "INBOUND");
    return /^\s*\[(?:image|photo|video|voice|audio|document|file|sticker|תמונה|סרטון|מסמך|קובץ)[^\]]*\]/iu.test(incomingNow)
      || (String(lastInMsg?.body ?? "").trim() === incomingNow.trim() && /image|document|video|audio|sticker|file/i.test(String(lastInMsg?.messageType ?? "")));
  })();
  // In a hold, "להיות שקטה" or a yes to the bot's urgency question: it matters to her (prod replay on 1b35c535).
  const settledNow = !output?.handoff && !!holdingItem(openTeam) && wantsItSettled(String(opts.incomingMessage ?? ""), previousBotReplies.at(-1) ?? "");
  if (output?.reply) {
    const titles = candidates.map((c: any) => String(c?.title ?? "")).filter(Boolean);
    // No price sentence left without its product (prod rating 2026-11-17).
    let text = fixListCount(dropDanglingPrice(normalizeDashes(stripForeignScript(resolveKeysInText(output.reply, candidates), inbound.join("\n"))), titles));
    // A conditional left without the model it was about ("אם זה דגם אחר...") goes (rating ed780586).
    text = dropOrphanConditional(text, titles);
    // The joined ask: the team line becomes the holding line for the open item.
    if (sameKindOpen && !output.handoff && teamPassIn(text) && !/https?:\/\//i.test(text)) {
      text = stillCheckingLine(sameKindOpen, locale === "en" ? "en" : "he");
      output = { ...output, teamQuestion: null };
      (trace as any).teamItemJoined = true;
    }
    // "Our agents are busy and will be free soon" with no hand-over behind it (prod replay of 9480dfb2, Smoovee B, copied
    // from the old bot's message): cut; nothing left, the team line and a question for the team.
    if (!output.handoff && WAITING_CLAIM.test(text)) {
      text = dropSentencesBy(text, WAITING_CLAIM);
      (trace as any).waitingClaimCut = true;
      if (!text.trim()) {
        text = teamAlreadyOpen ? stillCheckingLine(String(opts.incomingMessage ?? ""), locale === "en" ? "en" : "he") : safeFallback(locale, false);
        if (!teamAlreadyOpen && !output.teamQuestion) output = { ...output, teamQuestion: String(opts.incomingMessage ?? "").slice(0, 300) || null };
      }
    }
    // "I've added it to the check" only when something is added this turn (rating 83086356: said with nothing new),
    // and then it IS added: her words, a file or the note go to the open item (prod replay on 1b35c535). A repeat of
    // an open question adds to that item, never counts as added by itself.
    {
      const heldIt = holdingItem(openTeam);
      const target = output.teamQuestion ? (isNewTeamQuestion(output.teamQuestion) ? null : output.teamQuestion) : heldIt;
      const addedNow = isNewTeamQuestion(output.teamQuestion) || (!!target && !!withNewDetails(state.pending, target, String(opts.incomingMessage ?? ""), { attachment: attachmentThisTurn, words: true, note: settledNow ? SETTLED_NOTE : null }));
      if (!addedNow && ADDED_CLAIM.test(text)) { text = dropSentencesBy(text, ADDED_CLAIM); (trace as any).addedClaimCut = true; }
    }
    // Sizes given for several items: each gets the smallest pad that takes its base (either way round), from the
    // pads' own sizes; one with none goes to the team (rating 83086356: two of five answered, no commas).
    {
      const items = sizedItems(String(opts.incomingMessage ?? ""));
      // The turn's pads, and the pads the business's texts give with their sizes (rating 6e6c306a: the mixer went to
      // the team with two fitting pads outside the turn's two candidates).
      const kbText = [knowledge ?? "", ...turnTools.knowledgeText].join("\n");
      const kbPads = padsFromText(kbText);
      const padTitles = [...new Set([...titles.filter((t) => sizePair(t)), ...kbPads])];
      if (items.length >= 2 && padTitles.length) {
        // She sent the sizes: "no match came up, send the sizes" is untrue now (C pinned rating, A: the toaster and
        // the blender). It goes; every size gets its line below, or the team.
        if (NO_MATCH_SEND_SIZES.test(text)) { text = dropSentencesBy(text, NO_MATCH_SEND_SIZES); (trace as any).noMatchAskCut = true; }
        const fmt = (s: [number, number]) => `${s[0]}×${s[1]}`;
        // An item is answered only by a sentence that names it (or its size) AND a pad (C pinned rating, B: the
        // mixer named without a pad counted as answered and got no line).
        const padKeys = [...new Set(padTitles.map((p) => padLabel(p).toLowerCase()).filter((k) => k.length >= 3))];
        // Never split inside a decimal or a link (the 41805962 replay, L1929: "16.4×23 ס"מ, ב-69 ₪" was split at
        // "16.", the first half was cut with its fit claim, and the reply opened "4×23 ס"מ, ב-69 ₪.").
        const sentencesNow = () => text.match(SENTENCES_RE) ?? [];
        // The computed match is the truth (replay d, Smoovee B: "גם בסיס המיקסר, הטוסטר והנינג'ה בלנדר מתאימים
        // למשטח הזה" above "למידה 32×22: משטח הזזה 23*40"). Each item's pad first; a sentence claiming a fit for an
        // item without naming THAT pad goes.
        const pool = kbPads.length ? kbPads : padTitles;
        const padOf = new Map(items.map((it) => [it, smallestFitting(it.size, pool)] as const));
        // Its distinguishing name only: a generic "משטח הזזה" names every pad, so padName keeps the size then.
        const namesOf = (pad: string | null) => (pad ? [padName(pad, pool, kbPads)].map((x) => x.toLowerCase()).filter((x) => x.length >= 3) : []);
        const itemIn = (s: string, it: (typeof items)[number]) => [`${it.size[0]}x${it.size[1]}`, `${it.size[0]}×${it.size[1]}`, `${it.size[0]}*${it.size[1]}`].some((k) => s.includes(k)) || namesItem(s, it.name, items.filter((o) => o !== it).map((o) => o.name));
        {
          const all = sentencesNow();
          const wrong = all.filter((s) => FIT_WORD.test(s) && items.some((it) => itemIn(s, it) && padOf.get(it) && !namesOf(padOf.get(it)!).some((n) => s.toLowerCase().includes(n))));
          if (wrong.length) {
            // The sentence right after a cut one goes with it when it leans on it: a bare pronoun as its subject, or
            // a measure or a price with nothing named (the same replay, L511: "הוא במבצע עכשיו ב-₪129.15." opened
            // the reply after the pad's own sentence was cut).
            const gone = new Set<number>();
            all.forEach((s, i) => { if (wrong.includes(s) || (gone.has(i - 1) && (LEANS_ON_BEFORE.test(s) || cutFragment(s)))) gone.add(i); });
            text = all.filter((_s, i) => !gone.has(i)).join("").replace(/[ \t]{2,}/g, " ").trim();
            (trace as any).fitClaimCut = wrong.length;
            if (gone.size > wrong.length) (trace as any).leaningCut = gone.size - wrong.length;
          }
        }
        const lines: string[] = [];
        const none: string[] = [];
        for (const it of items) {
          // Answered already, by its size or by its device name ("לסודה: גפן"). A "no fit" about it never reaches here:
          // the gate cuts it (ungrounded_negative_fit, "לא עלתה התאמה" included since 6e6c306a).
          const keys = [`${it.size[0]}x${it.size[1]}`, `${it.size[0]}×${it.size[1]}`, `${it.size[0]}*${it.size[1]}`];
          // Answered only by a sentence naming it with ITS pad (another pad's name is no answer).
          const own = namesOf(padOf.get(it) ?? null);
          const said = sentencesNow().some((s) => (keys.some((k) => s.includes(k)) || namesItem(s, it.name, items.filter((o) => o !== it).map((o) => o.name))) && (own.length ? own : padKeys).some((k) => s.toLowerCase().includes(k)));
          if (said) continue;
          // The pad for a size comes from the knowledge's size table when it has one (C pinned rating, B: the
          // store's two generic "משטח הזזה" titles answered every appliance); the store's titles otherwise.
          const pad = padOf.get(it) ?? null;
          // The pad's own name (its title without the size), never a size alone (rating 052f53ad).
          // Its distinguishing name, never a generic noun (rating 1771ba14: "משטח הזזה" three times).
          const name = pad ? padName(pad, kbPads.length ? kbPads : padTitles, kbPads) : "";
          if (pad) lines.push(locale === "en" ? `For ${fmt(it.size)}: ${name}.` : `למידה ${fmt(it.size)}: ${name}.`);
          else none.push(fmt(it.size));
        }
        if (lines.length || none.length) {
          const tail = none.length ? (locale === "en" ? "I've passed the other sizes to the team, and the answer will come here in the chat." : "את שאר המידות העברתי לצוות, והתשובה תגיע כאן בצ'אט.") : "";
          // Every size answered: the gate's fallback team line is no longer true, and goes with its question
          // (rating 6e6c306a: "העברתי את השאלה לצוות" above three answered sizes).
          // The model's own team pass goes either way (prod replay of 9480dfb2, Smoovee A: the full table, then
          // "העברתי את זה לצוות", and a team question saying no fit for the items just fitted): the tail says what
          // goes to the team, and the team question names only the sizes with no fitting pad.
          const kept = isCannedTeamLine(text.trim()) ? "" : dropSentencesBy(removeTeamLines(text.trim()), TEAM_PASS_SENTENCE);
          text = [kept, ...lines, tail].filter(Boolean).join("\n");
          output = { ...output, teamQuestion: none.length ? `sizes with no fitting pad: ${none.join(", ")}` : null };
          (trace as any).sizedItems = { answered: lines.length, none: none.length };
        }
      }
    }
    // A first name only from the profile or the customer's own signature (prod rating 2026-11-17: "היי אלה").
    text = dropUnaskedName(text, [firstName]);
    // Holding mode (prod rating 2026-11-17): a sensitive team item is open; nothing about its state, cause or
    // outcome goes out, only the acknowledgement and the holding line. A question on anything else is answered.
    const held = output.handoff ? null : holdingItem(openTeam);
    if (held) {
      const incomingNow = String(opts.incomingMessage ?? "");
      const attachmentNow = attachmentThisTurn;
      const details = bringsDetails(incomingNow, attachmentNow);
      // A nudge: a short message that asks nothing of its own ("נו?" asks, "מתי אתם פתוחים?" is a question).
      const nudge = incomingNow.trim().split(/\s+/).length <= 3 && (!asksSomething(incomingNow) || /^\s*(?:נו|nu|\?+|so|any news|יש חדש|מה קורה)\s*\??\s*$/iu.test(incomingNow));
      const onSubject = details || aboutHeld(incomingNow) || statusAsk(incomingNow) || nudge || settledNow;
      const subjectTurn = onSubject || aboutHeld(text);
      if (subjectTurn) {
        const holdLoc: "he" | "en" = locale === "en" ? "en" : "he";
        const holdLine = stillCheckingLine(held, holdLoc);
        // At most every third turn (prod rating 2026-11-18: eight times in a row, "תודה" included).
        // Counted in the conversation's state as well as the visible history: a replay rebuilds each turn on the
        // real history (another engine's replies), so the history alone never saw the last line (rating 7af7c6d7:
        // the line in 7 of 8 turns).
        const lastTwo = [...history].reverse().filter((m: any) => m?.direction === "OUTBOUND").slice(0, 2).map((m: any) => String(m.body ?? ""));
        const turnNo = Number(state.turnCount ?? 0);
        const sinceLine = turnNo - Number(state.facts?.[HOLD_LINE_FACT] ?? -99);
        const recentlyHeld = sinceLine < 3 || lastTwo.some((b) => b.includes(HOLD_LINE_CORE[holdLoc]));
        const thanks = holdLoc === "en" ? THANKS_REPLY_EN : THANKS_REPLY_HE;
        // "I've added it to the check" only when something was added this turn (rating 7af7c6d7).
        const appended = details && (attachmentNow || !!withNewDetails(state.pending, held, incomingNow));
        if (customerAck(incomingNow) && !details) {
          // A thanks or an okay: a short "you're welcome" once, then nothing.
          const sinceThanks = turnNo - Number(state.facts?.[THANKS_FACT] ?? -99);
          // Once per hold (rating d7782dd2: "בשמחה!" twice): never again once it went out.
          text = state.facts?.[THANKS_FACT] || lastTwo[0]?.trim() === thanks ? "" : thanks;
          if (text) holdFacts[THANKS_FACT] = String(turnNo);
        } else {
          // Silent last turn too (the bot's last word is 2+ turns back): say where it stands, not nothing
          // (rating d7782dd2: "לא יצאה הזמנה" restated, and silence in both runs).
          // From the state when v2 has spoken in this conversation; else from the history (the bot's message
          // right before this one means it spoke last turn).
          const lastOutIdx = history.map((m: any) => m?.direction).lastIndexOf("OUTBOUND");
          const inboundSince = lastOutIdx < 0 ? 99 : history.slice(lastOutIdx + 1).filter((m: any) => m?.direction === "INBOUND").length;
          // The holding line and the thanks are words the bot said too.
          const spokeAt = Math.max(...[SPOKE_FACT, HOLD_LINE_FACT, THANKS_FACT].map((k) => (state.facts?.[k] != null ? Number(state.facts[k]) : -Infinity)));
          const sinceSpoke = Number.isFinite(spokeAt) ? turnNo - spokeAt : inboundSince <= 1 ? 1 : 2;
          // Never the identical line twice in a row (rating 1771ba14: the same line at turns 9 and 11): the last
          // bot message already says it, on screen.
          // Counted on what was SENT (C pinned rating): a silent turn in between does not make the line new again.
          const lastIsLine = lastSentHoldLine(state.facts, lastTwo[0] ?? "", holdLoc) || (lastTwo[0] ?? "").trim() === holdLine.trim();
          const lineNow = !recentlyHeld || sinceSpoke >= 2 ? (lastIsLine ? HOLD_LINE_ALT[holdLoc] : holdLine) : "";
          // A held return and "how do I return it?": the steps from the business's texts, never silence (87076cab
          // replay, 97837: the hold line the turn before, then nothing at all).
          const returnHowTo = isReturnSubject(held) && returnHowToAsk(incomingNow);
          // "It matters to me": the fixed line that the team has it noted, once in a row; never "we'll keep quiet".
          const settledLine = holdLoc === "en" ? HOLD_SETTLED_EN : HOLD_SETTLED_HE;
          text = settledNow
            ? holdReply(text, (lastTwo[0] ?? "").includes(settledLine) ? lineNow : settledLine, { details: false, locale: holdLoc, keepOther: asksOtherTopic(incomingNow) })
            : returnHowTo
            ? returnSteps([knowledge ?? "", ...turnTools.knowledgeText].join("\n"), text, holdLoc)
            : onSubject
            // Another topic's sentences only when the customer asked about one this turn (rating 93f9fdff: a size
            // sentence hung on the holding line).
            ? holdReply(text, lineNow, { details: appended, locale: holdLoc, procedural: proceduralAsk(incomingNow), keepOther: asksOtherTopic(incomingNow) })
            // A question on another topic is answered, never swapped for the hold line (C pinned rating, Tehila).
            : (offTopicHoldReply(text) || lineNow);
          // "We'll keep it quiet, no more messages" never replaces the team's hold (rating 1771ba14, payment B
          // after "כן"): cut, and the holding line stays when nothing else is left.
          if (SILENCE_PROMISE.test(text)) {
            text = dropSentencesBy(text, SILENCE_PROMISE) || (lastIsLine ? HOLD_LINE_ALT[holdLoc] : holdLine);
            (trace as any).silencePromiseCut = true;
          }
          if (text.includes(HOLD_LINE_CORE[holdLoc])) holdFacts[HOLD_LINE_FACT] = String(turnNo);
        }
        (trace as any).holding = { details };
        // No new team item on the held subject: the open one holds it, and the details go there
        // (prod rating 2026-11-17: "4 ספרות אחרונות 4155" opened a second item instead).
        heldTurn = onSubject;
        if (onSubject && output.teamQuestion) { output = { ...output, teamQuestion: null }; heldMerged = true; (trace as any).holding.teamQuestionMerged = true; }
      }
    } else if (holdingItem([String(opts.incomingMessage ?? "")]) && aboutHeld(String(opts.incomingMessage ?? "")) && !generalPolicyAsk(String(opts.incomingMessage ?? ""), [knowledge ?? "", ...turnTools.knowledgeText].join("\n"))) {
      // A charge, a damaged item or a safety case that opens (what used to open a hold): there is no hold any more
      // (2026-11-23), a person takes it now. What the reply really answered stays (a warranty, the policy); a payment
      // or an order state no tool returned is cut by the gates (ungrounded_payment, order_state_unread).
      if (!output.handoff) output = { ...output, handoff: "a charge, damage or safety case: a person takes it" };
      (trace as any).holdingOpened = true;
    }
    // An apology or thanks alone, the rest cut, on a real question is no answer (rating 83086356: "נכון, סליחה
    // על הבלבול." on "איפה הסרטון"): a link from the business's own texts for a how-to ask, else the team.
    // Only what a cleanup LEFT (the gate cut the rest), never a safety conversation's short reply.
    // The gate's own team line on a how-to ask whose link the business's texts hold is the link too.
    // What the conversation is about, for a how-to link: her messages (this one and the three before), then the
    // bot's last two.
    const linkSubjects = () => {
      const msgs = [...history].reverse();
      const her = [String(opts.incomingMessage ?? ""), ...msgs.filter((m: any) => m?.direction === "INBOUND").slice(0, 3).map((m: any) => String(m.body ?? ""))].join("\n");
      const bot = msgs.filter((m: any) => m?.direction === "OUTBOUND").slice(0, 2).map((m: any) => String(m.body ?? "")).join("\n");
      return [her, bot];
    };
    // Or only a counter-question the cut left, on her direct question (replay d, NE'A: "איך אדע מה התת גוון" got
    // "מה נראה אצלך?" once the gate took the explanation): never the whole reply.
    const leftOver = apologyOnly(text) || (HOWTO_LINK_ASK.test(String(opts.incomingMessage ?? "")) && isCannedTeamLine(text)) || (Number((trace as any).cutSentences ?? 0) > 0 && danglingQuestion(text, String(opts.incomingMessage ?? "")));
    if (leftOver && String(trace.gate3?.rewrite ?? "none") !== "none" && !safetyConversation && (asksSomething(String(opts.incomingMessage ?? "")) || imperativeAsk(String(opts.incomingMessage ?? ""))) && !heldTurn) {
      const kb = [knowledge ?? "", ...turnTools.knowledgeText].join("\n");
      const link = HOWTO_LINK_ASK.test(String(opts.incomingMessage ?? "")) ? howToLink(kb, linkSubjects(), videoAsk(String(opts.incomingMessage ?? ""))) : null;
      text = link ? (locale === "en" ? `Here is the link: ${link}` : `הנה הקישור: ${link}`) : (locale === "en" ? "I've passed this to the team, and the answer will come here in the chat." : "העברתי את זה לצוות, והתשובה תגיע כאן בצ'אט.");
      // The link answers it: no team question; else the question goes to the team.
      output = link ? { ...output, teamQuestion: null } : output.teamQuestion ? output : { ...output, teamQuestion: String(opts.incomingMessage ?? "").slice(0, 300) };
      (trace as any).apologyOnly = link ? "link" : "team";
    }
    // A video or link ask the model passed to the team while the business's own texts hold the link (rating
    // 1771ba14, NE'A: the video was in the knowledge, later asks went to the team): the link, not the team.
    // A link the bot itself sent earlier in this conversation is grounded too (prod replay on 1b35c535, NE'A: the
    // video sent in turn 1, then "passed to the team" and "still checking" when she asked for it again).
    const stillChecking = /(?<![\u0590-\u05FF])עדיין\s+(?:בודקים|בבדיקה|נבדק|נבדקת)(?![\u0590-\u05FF])|\bstill (?:checking|being checked)\b/iu;
    if (HOWTO_LINK_ASK.test(String(opts.incomingMessage ?? "")) && !/https?:\/\//i.test(text) && (teamPassIn(text) || stillChecking.test(text)) && !safetyConversation && !heldTurn) {
      const kb = [knowledge ?? "", ...turnTools.knowledgeText, earlierOutboundText].join("\n");
      // The link of the product being discussed, never the first link the texts have (C pinned rating, NE'A).
      const link = howToLink(kb, linkSubjects(), videoAsk(String(opts.incomingMessage ?? "")));
      if (link) {
        const rest = dropSentencesBy(removeTeamLines(text), stillChecking);
        text = `${rest && !teamPassIn(rest) ? `${rest} ` : ""}${locale === "en" ? `Here is the link: ${link}` : `הנה הקישור: ${link}`}`;
        output = { ...output, teamQuestion: null };
        (trace as any).linkInsteadOfTeam = true;
      }
    }
    const leftover = ungroundedPrices(text, groundingNow());
    if (leftover.length) (trace as any).priceStripped = leftover.length;
    output = { ...output, reply: (leftover.length ? stripPrices(text, leftover) : text).trim() };
  }
  // Never a promise of a person without the handoff (prod replay 6): a reply that says
  // a person will continue, or a "yes" to the employee's own offer of one, hands over.
  // A yes to the employee's own offer (its last two replies) gets THE handoff line,
  // whatever the model wrote (prod replay 7: a coupon explained again; a product
  // question with the handoff set).
  // The lines the engine adds are in the reply's own language (eval 2026-11-17: an English line
  // inside a Hebrew reply when the customer's last words were Latin, a product name or "ok").
  const lineLocale: "he" | "en" = output?.reply && /[\u0590-\u05FF]/.test(output.reply) ? "he" : output?.reply && /[A-Za-z]{2,}/.test(output.reply) && !/[\u0590-\u05FF]/.test(output.reply) ? "en" : locale;
  const handoffLine = HANDOFF_LINE[lineLocale];
  if (output && !turnTools.escalation) {
    // Only the bot's last message, and only a real offer of a person (rating ed780586: "כן" became a handoff).
    const accepted = ignoredYes(opts.incomingMessage ?? "", previousBotReplies.at(-1) ?? "", false, false);
    if (accepted) {
      if (!output.handoff || output.reply !== handoffLine) (trace as any).handoffSetInCode = true;
      output = { ...output, handoff: output.handoff ?? "the customer accepted the offer of a person", reply: handoffLine, cards: [], teamQuestion: null };
    } else if (!output.handoff && promisesPerson(output.reply)) {
      output = { ...output, handoff: "the reply says a person will continue", reply: isCannedTeamLine(output.reply) || !output.reply ? handoffLine : output.reply };
      (trace as any).handoffSetInCode = true;
    }
  }
  // A safety or damage complaint in the customer's last 10 messages never ends without a
  // person or the team (prod replay 9: "ההכוונה הקודמת לא הייתה נכונה." alone on one).
  if (output && !output.handoff && !output.teamQuestion && !turnTools.escalation && safetyConversation) {
    output = { ...output, handoff: "safety or damage in the conversation", reply: promisesPerson(output.reply) ? output.reply : [output.reply?.trim(), handoffLine].filter(Boolean).join(" ") };
    (trace as any).handoffSetInCode = true;
    (trace as any).safetyHandoff = true;
  }
  // The stop-use advice only when THIS turn is about the product in use (prod replay 12: added to
  // a collaboration inquiry). A sticky safety conversation still hands over (above).
  (trace as any).safetyWord = safetyWord(inbound.slice(-10));
  if (output?.reply && safetyConversation && !hasStopUse(output.reply) && customerDescribesUse(String(opts.incomingMessage ?? ""), [knowledge ?? "", ...turnTools.knowledgeText].join("\n")) && !hasStopUse(previousBotReplies.at(-1) ?? "")) {
    output = { ...output, reply: `${output.reply.trim()} ${lineLocale === "he" ? "בינתיים מומלץ להפסיק להשתמש בזה." : "Meanwhile, it is best to stop using it."}` };
    (trace as any).stopUseAdded = true;
  }
  // "Already with the team" only for the SAME subject as an open team item (prod replay 9: a
  // colour ask told "זה כבר אצל הצוות" when the open item was a coupon): else this ask is recorded.
  // Every subject the customer raised, not only the message as a whole (prod replay 2026-11-17: white AND
  // a coupon, only the coupon open, and "the check on white and the coupon is still open").
  const uncovered = teamAlreadyOpen ? uncoveredSubjects(String(opts.incomingMessage ?? ""), openTeam) : [];
  if (output?.reply && !output.handoff && !output.teamQuestion && !heldTurn && teamAlreadyOpen && teamLineIn(output.reply) && !statusAsk(opts.incomingMessage ?? "") && uncovered.length) {
    output = { ...output, teamQuestion: uncovered.join("; ").slice(0, 300) || null, reply: isCannedTeamLine(output.reply) ? safeFallback(locale) : output.reply };
    (trace as any).newSubjectToTeam = true;
  }
  // A call request is never ignored (prod replay 8): there is no call tool, so it goes to the team.
  if (output?.reply && !output.handoff && !output.teamQuestion && !turnTools.escalation && CALL_REQUEST.test(opts.incomingMessage ?? "")) {
    output = { ...output, teamQuestion: `call request: ${String(opts.incomingMessage ?? "").slice(0, 260)}`, reply: teamPassIn(output.reply) ? output.reply : `${output.reply.trim()} ${lineLocale === "he" ? "העברתי לצוות את הבקשה לשיחה, והתשובה תגיע כאן בצ'אט." : "I've passed your call request to the team, and the answer will come here in the chat."}` };
    (trace as any).callToTeam = true;
  }
  // An open complaint answered "no information" with nothing behind it (prod replay 7):
  // the question goes to the team, and the reply says so.
  if (output?.reply && !output.handoff && !output.teamQuestion && !turnTools.escalation && noInfo(output.reply) && !needlessHandoff("x", inbound, false)) {
    const q = String(opts.incomingMessage ?? "").slice(0, 300) || null;
    output = { ...output, teamQuestion: q, reply: teamPassIn(output.reply) ? output.reply : `${output.reply.trim()} ${lineLocale === "he" ? "העברתי את זה לצוות, והתשובה תגיע כאן בצ'אט." : "I've passed this to the team, and the answer will come here in the chat."}` };
    (trace as any).deadEndToTeam = true;
  }
  // A payment or checkout failure is a support case: no cards, no product list (prod replay 2026-11-17).
  const payProblem = paymentProblem(opts.incomingMessage ?? "");
  if (output && payProblem && (output.cards ?? []).length) output = { ...output, cards: [] };
  // A product search that failed with nothing found, two turns in a row: the team takes the question
  // (prod replay 2026-11-17: empty promises and "try another name" instead).
  const searchFailedNow = turnTools.records.some((r) => /list_products|search_products/.test(r.tool) && (r.outcome === "timeout" || r.outcome === "error"))
    && !turnTools.records.some((r) => /list_products|search_products|get_product/.test(r.tool) && (r.outcome === "ok" || r.outcome === "empty"));
  const lastFail = Date.parse(String(state.facts?.[SEARCH_FAIL_FACT] ?? ""));
  if (output?.reply && searchFailedNow && Number.isFinite(lastFail) && Date.now() - lastFail < 30 * 60_000 && !output.handoff && !output.teamQuestion && !turnTools.escalation) {
    output = { ...output, teamQuestion: `product search failed twice: ${String(opts.incomingMessage ?? "").slice(0, 260)}`, reply: teamPassIn(output.reply) ? output.reply : `${output.reply.trim()} ${locale === "he" ? "העברתי את זה לצוות, והתשובה תגיע כאן בצ'אט." : "I've passed this to the team, and the answer will come here in the chat."}` };
    (trace as any).searchFailTwiceToTeam = true;
  }
  // A team question is a short subject plus the ask, never the raw message alone, and a status ask
  // ("יש חדש?") on an open item is no new question (prod replay 2026-11-17).
  // Several items asked and some never answered: never dropped silently (rating ed780586: a toaster and a
  // blender of five devices). The rest go to the team, and a fixed line says so.
  if (output?.reply && !output.handoff && !heldTurn && candidates.length > 0) {
    // Only items the business's data knows as kinds (a device, a product word), never an adjective
    // (rating 052f53ad, NE'A: "לעדינות" made it "several items").
    // The data itself: product titles and categories and the knowledge text, never the tool arguments (they
    // hold the customer's own words).
    const known = `${(candidates as any[]).map((c: any) => `${c?.title ?? ""} ${String(c?.attributes?.category ?? "")}`).join("\n")}\n${knowledge ?? ""}\n${turnTools.knowledgeText.join("\n")}`.toLowerCase();
    const askedItems = unansweredItems("", String(opts.incomingMessage ?? "")).filter((w) => nounKeys(w).some((k) => k.length >= 3 && known.includes(k)));
    const missing = askedItems.length >= 2 ? unansweredItems(output.reply, String(opts.incomingMessage ?? "")).filter((w) => askedItems.includes(w)) : [];
    if (missing.length) {
      const told = locale === "en" ? "I've passed the other items you asked about to the team, and the answer will come here in the chat." : "את שאר הפריטים ששאלת עליהם העברתי לצוות, והתשובה תגיע כאן בצ'אט.";
      output = { ...output, reply: `${output.reply.trim()} ${told}`, teamQuestion: output.teamQuestion ?? `items still to answer: ${missing.join(", ")} (${String(opts.incomingMessage ?? "").slice(0, 200)})` };
      (trace as any).itemsToTeam = missing;
    }
  }
  // A how-to or safety question answered "no information" goes to the team in the SAME turn (rating 052f53ad: a
  // tipping appliance got a question back and the team only next turn). A question of the model's may follow.
  if (output?.reply && !output.handoff && !output.teamQuestion && !heldTurn && howToSafetyAsk(opts.incomingMessage ?? "") && noHowToInfo(output.reply) && !teamPassIn(output.reply)) {
    const told = locale === "en" ? "I've passed this to the team, and the answer will come here in the chat." : "העברתי את זה לצוות, והתשובה תגיע כאן בצ'אט.";
    output = { ...output, reply: `${output.reply.trim()} ${told}`, teamQuestion: String(opts.incomingMessage ?? "").slice(0, 300) };
    (trace as any).howToToTeam = true;
  }
  // A restock or date ask with nothing to go on is the team's (rating ed780586: "בדקי בדף המוצר"):
  // "check the page" and "no information" go, and the question is passed on with the fixed line.
  if (output?.reply && !output.handoff && !output.teamQuestion && !heldTurn && restockAsk(opts.incomingMessage ?? "") && !teamPassIn(output.reply)) {
    const rest = dropSentencesBy(dropSentencesBy(output.reply, RETURNS_WORK_RE), NO_INFO_RE);
    const told = locale === "en" ? "I've passed this to the team, and the answer will come here in the chat." : "העברתי את זה לצוות, והתשובה תגיע כאן בצ'אט.";
    output = { ...output, reply: rest ? `${rest} ${told}` : told, teamQuestion: String(opts.incomingMessage ?? "").slice(0, 300) };
    (trace as any).restockToTeam = true;
  }
  // The same clarifying question twice in a row (rating ed780586: "על מה מדובר" twice): the open item's line,
  // else the question goes to the team.
  if (output?.reply && !output.handoff && repeatsQuestion(output.reply, previousBotReplies.at(-1) ?? "")) {
    const open = openTeam.at(-1);
    output = open
      ? { ...output, reply: stillCheckingLine(open, locale === "en" ? "en" : "he") }
      : { ...output, reply: locale === "en" ? "I've passed this to the team, and the answer will come here in the chat." : "העברתי את זה לצוות, והתשובה תגיע כאן בצ'אט.", teamQuestion: output.teamQuestion ?? String(opts.incomingMessage ?? "").slice(0, 300) };
    (trace as any).repeatedQuestion = true;
  }
  // A payment method that failed is a support case (prod rating 2026-11-18, BuyMe: a garbled guess, no team):
  // the guesses about it are cut, the question goes to the team, and the fixed line says so.
  if (output?.reply && !output.handoff && !output.teamQuestion && !heldTurn && paymentMethodFailure(opts.incomingMessage ?? "") && !openTeam.some((t) => sameIssue(t, String(opts.incomingMessage ?? "")))) {
    const rest = cutPaymentFailure(output.reply);
    const told = locale === "en" ? "I've passed this to the team, and the answer will come here in the chat." : "העברתי את זה לצוות, והתשובה תגיע כאן בצ'אט.";
    output = { ...output, reply: rest ? `${rest} ${told}` : told, teamQuestion: String(opts.incomingMessage ?? "").slice(0, 300) };
    (trace as any).paymentFailureToTeam = true;
  }
  // Only what she asked goes to the team (prod 2026-11-18, Smoovee cbajlg: "אני מתעניינת בכמה משטחים" became a
  // quantity-discount question, and later "לגבי הנחת כמות, השאלה עדיין עם הצוות"). The model's team question is
  // dropped, with the team line it added, when the message asks nothing, or when no word of it is hers.
  if (output?.reply && output.teamQuestion && !output.handoff && isNewTeamQuestion(output.teamQuestion)) {
    const said = [...inbound.slice(-3), String(opts.incomingMessage ?? "")].join(" ").toLowerCase();
    const qWords = (String(output.teamQuestion).toLowerCase().match(/\p{L}{3,}/gu) ?? []).filter((w) => !TEAM_Q_FILLER.has(w));
    const key = (w: string) => { const b = w.replace(/^[הובלמש](?=[\u0590-\u05FF]{3,})/u, ""); return b.length >= 5 ? b.slice(0, 4) : b; };
    // Her words are checked only in her script: a team question in English for a Hebrew message is not judged so.
    const heb = /[\u0590-\u05FF]/;
    const sameScript = heb.test(String(output.teamQuestion)) === heb.test(said);
    const hers = !sameScript || qWords.some((w) => key(w).length >= 3 && said.includes(key(w)));
    // A statement of interest with no question in it ("אני מתעניינת בכמה משטחים") asks the team nothing.
    const interestOnly = /(?<![\u0590-\u05FF])(?:מתעניין|מתעניינת|מתעניינים|מעוניין|מעוניינת|מעוניינים|חושב|חושבת|שוקל|שוקלת)(?![\u0590-\u05FF])|\b(?:interested in|thinking about|considering)\b/iu.test(String(opts.incomingMessage ?? "")) && !/\?/.test(String(opts.incomingMessage ?? ""));
    if (interestOnly || !hers) {
      output = { ...output, teamQuestion: null as any, reply: removeTeamLines(output.reply) || output.reply };
      (trace as any).teamQuestionDropped = !hers ? "not_hers" : "no_ask";
    }
  }
  // A return, refund or exchange REQUEST goes to the team now (prod 2026-11-18, Smoovee 376b13): the reply keeps
  // its policy facts; a failure it narrates and a reason she already gave are cut; the fixed line says it is passed.
  if (output?.reply && !output.handoff && !output.teamQuestion && returnRequest(opts.incomingMessage ?? "") && !openTeam.some((t) => sameIssue(t, String(opts.incomingMessage ?? "")))) {
    // A failure it narrates is cut by the failure rule right after (it becomes a team item there).
    let rest = output.reply;
    if (gaveReason([...inbound.slice(-6), String(opts.incomingMessage ?? "")])) rest = dropSentencesMatching(rest, asksReasonRe);
    rest = removeTeamLines(rest);
    const told = locale === "en" ? "I've passed your request to the team, and the answer will come here in the chat." : "העברתי את הבקשה לצוות, והתשובה תגיע כאן בצ'אט.";
    output = { ...output, reply: rest ? `${rest} ${told}` : told, teamQuestion: `return request: ${String(opts.incomingMessage ?? "").slice(0, 260)}` };
    (trace as any).returnToTeam = true;
  }
  // A failure told to the customer ("לא הצלחתי לבדוק") becomes a team item naming the action that failed.
  {
    const failedRecs = turnTools.records.filter((r) => r.outcome === "timeout" || r.outcome === "error");
    const failed = failedRecs.map((r) => r.tool);
    // An order read that timed out or failed is the team's now, whatever the reply says (prod 2026-11-18,
    // Smoovee 376b13: get_order 97837 timed out, "לא הצלחתי לבדוק", no team).
    const orderFailed = failedRecs.filter((r) => ORDER_READ_TOOL.test(r.tool));
    if (output?.reply && !output.handoff && orderFailed.length && !FAILURE_TOLD.test(output.reply)) {
      const o = orderFailed[0];
      const ref = String((o.args as any)?.order_id ?? (o.args as any)?.order_number ?? (o.args as any)?.id ?? "").slice(0, 40);
      const told = locale === "en" ? "I've passed this to the team, and the answer will come here in the chat." : "העברתי את זה לצוות, והתשובה תגיע כאן בצ'אט.";
      output = { ...output, reply: teamPassIn(output.reply) ? output.reply : `${output.reply.trim()} ${told}`, teamQuestion: output.teamQuestion ?? `${o.tool}${ref ? ` ${ref}` : ""} ${o.outcome}: ${String(opts.incomingMessage ?? "").slice(0, 220)}` };
      (trace as any).orderFailureToTeam = o.tool;
    }
    // A real failure: a tool failed this turn, or the reply says a check or access failed (not "couldn't find").
    const checkFailed = failed.length > 0 || /(?:לבדוק|לגשת|לקבל|לטעון|לשלוף|גישה|תקלה|בעיה)|\b(?:check|access|load|retrieve|look up|problem|issue|error)\b/iu.test(output?.reply ?? "");
    if (output?.reply && !output.handoff && checkFailed && FAILURE_TOLD.test(output.reply)) {
      const rest = dropSentencesMatching(output.reply, FAILURE_TOLD);
      const told = locale === "en" ? "I've passed this to the team, and the answer will come here in the chat." : "העברתי את זה לצוות, והתשובה תגיע כאן בצ'אט.";
      output = {
        ...output,
        reply: teamPassIn(rest) ? rest : rest ? `${rest} ${told}` : told,
        teamQuestion: output.teamQuestion ?? `${failed.length ? `${[...new Set(failed)].join(", ")} failed` : "a check failed"}: ${String(opts.incomingMessage ?? "").slice(0, 240)}`,
      };
      (trace as any).failureToTeam = failed;
    }
  }
  if (output?.teamQuestion) {
    const q = teamQuestionText(output.teamQuestion, String(opts.incomingMessage ?? ""), state, openTeam);
    output = { ...output, teamQuestion: q };
  }
  // A question recorded for the team this turn is told to the customer, naming it (prod replay 2026-11-17).
  // Not when the reply offers to ask instead ("Would you like me to ask?"): one or the other, never both.
  if (output?.reply && output.teamQuestion && isNewTeamQuestion(output.teamQuestion) && !output.handoff && !teamPassIn(output.reply) && !offersToAsk(output.reply) && !/(?<![\u0590-\u05FF])(?:בבדיקה|בודק|בודקים)(?![\u0590-\u05FF])|\bbeing checked\b/iu.test(output.reply)) {
    // A fixed line: the team question is internal text and is never quoted (prod replay 2026-11-17:
    // a third-person, cut-off question was read to the customer).
    output = { ...output, reply: `${output.reply.trim()} ${locale === "he" ? "העברתי את זה לצוות, והתשובה תגיע כאן בצ'אט." : "I've passed this to the team, and the answer will come here in the chat."}` };
    (trace as any).teamQuestionTold = true;
  }
  // The customer is back on a subject the team already has (prod replay 2026-11-17, NE'A): say it is
  // with the team, naming it, when the reply does not.
  const openOnIt = openTeam.find((t) => sameIssue(t, String(opts.incomingMessage ?? "")));
  // Only a held kind (payment, damage, safety), or a reply that is no product answer: never on top of a product
  // answer for an item a search failure opened (rating 052f53ad).
  const productAnswer = !!output?.reply && ((candidates as any[]).some((c: any) => c?.title && output!.reply!.includes(String(c.title))) || /₪|ש["״]ח/u.test(output.reply));
  // Not after the other holding line: it already says the team's answer is coming (else the two lines go out together).
  if (output?.reply && openOnIt && (holdingItem([openOnIt]) || !productAnswer) && !output.handoff && !output.reply.includes(HOLD_LINE_ALT[locale === "en" ? "en" : "he"]) && !teamPassIn(output.reply) && !offersToAsk(output.reply) && !/(?<![\u0590-\u05FF])(?:אצל|בבדיקה|בודק|בודקים)(?![\u0590-\u05FF])|\b(?:with the team|being checked)\b/iu.test(output.reply)) {
    output = { ...output, reply: `${output.reply.trim()} ${stillCheckingLine(openOnIt, locale)}` };
    (trace as any).openItemMentioned = true;
  }
  // The engine's own team line at most once per conversation (prod replay 2026-11-17, Tehila: twice in a
  // row): the second time it names what is being checked instead.
  const canned = output?.reply ? endsWithCannedTeamLine(output.reply) : null;
  const cannedBefore = cannedSent || history.some((m: any) => m.direction === "OUTBOUND" && !!endsWithCannedTeamLine(m.body));
  // Not on a turn that records a NEW question: that one is passed to the team now, not "still being checked".
  const newQuestionNow = !!output?.teamQuestion && isNewTeamQuestion(output.teamQuestion);
  if (output?.reply && canned && cannedBefore && !newQuestionNow) {
    const named = stillCheckingLine(String(output.teamQuestion ?? openTeam.at(-1) ?? opts.incomingMessage ?? ""), locale);
    const head = output.reply.slice(0, output.reply.length - canned.length).trim();
    output = { ...output, reply: head ? `${head} ${named}` : named };
    (trace as any).cannedRenamed = true;
  } else if (output?.reply && canned) cannedNow = true;
  // A raw handle or a full username in the greeting goes (the name line now carries only a first name).
  if (output?.reply && customerName && !firstName && output.reply.includes(customerName)) {
    output = { ...output, reply: output.reply.replace(new RegExp(`\\s*,?\\s*${customerName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*(?=[,!.]|$)`, "u"), "").replace(/^(\S+)\s*,\s*/u, "$1, ").trim() };
  }
  // Never the same sentence twice in one reply (prod replay 12: the stop-use line twice).
  if (output?.reply) output = { ...output, reply: dedupeSentences(output.reply) };
  // A list ask that returned products and a reply that names none with no cards (dev round k9 on 1f25aca0: "מה יש כרגע
  // במלאי?" got categories only): two or three of them go out as cards with the question.
  // A cheap word is a list ask only as a cheap ask (rule T: "יש קופון? אני מחפשת מחיר זול יותר" got the team line with
  // three cards under it).
  if (cardChannel && output?.reply && !(output.cards ?? []).length && listAsk(String(opts.incomingMessage ?? "")) && !storeQueryOf(String(opts.incomingMessage ?? "")) && (candidates as any[]).length) {
    const shown = (candidates as any[]).map((c: any, n: number) => ({ c, n })).filter(({ c, n }) => c?.title && c.inventoryState !== "out_of_stock" && !unfitShown?.has(n));
    if (shown.length && !shown.some(({ c }) => output!.reply.includes(String(c.title)))) {
      output = { ...output, cards: shown.slice(0, 3).map(({ n }) => `PRODUCT_${n + 1}`) };
      (trace as any).listAskCards = output.cards!.length;
    }
  }
  // A reply that carries product cards never says nothing was found (dev round k3 on b3d2bbf3: the not-found line
  // went out with a jeans card): the fixed closest-match line instead.
  if (output?.reply && (output.cards ?? []).length && NOT_FOUND_LINE.test(output.reply)) {
    output = { ...output, reply: closestMatchLine(locale) };
    (trace as any).notFoundWithCards = true;
  }
  let final: ModelTurnOutput = output ?? { reply: cannedSent ? "" : safeFallback(locale), stateUpdate: {}, claims: [], handoff: "reply_failed_checks", cards: [] };
  (trace as any).cards = final.cards ?? [];

  // ── Send shape ──
  // A semicolon reads as a document; legacy banned it (eval I05). Fixed, not rewritten.
  const prose = stripLaterOpener(
    (humanizeReply(resolveKeysInText(final.reply, candidates)) ?? "").replace(/\s*;\s*/g, ", "),
    history.some((m: any) => m.direction === "OUTBOUND"),
  );
  // A text channel (WhatsApp) shows no cards: the products the reply means go out
  // as text, name, price, stock and link, at most three (prod replay 7: Smoovee had
  // no card and no link on 56 turns; the product summary tells the model the
  // system attaches them, and legacy did).
  // Products are listed for a product ask only (prod replay 2026-11-17: a coupon question got a list).
  // The customer named the kind in so many words ("בובון", "טינט") and some products ARE that kind: the cards
  // and the list show only those (rating ed780586: scarves for "בובון" a third time, a freckle pen for "טינט").
  const hers = productsOfNoun(candidates as any[], String(opts.incomingMessage ?? ""));
  const herIdx = hers ? new Set(hers.map((c: any) => candidates.indexOf(c) + 1)) : null;
  // Rule S: the shown set follows the final text, by one measure for the cards and for the text channel's product
  // lines (rating round on 9ce8a62b: the list offered what the draft ruled out; "לתמי 4 מתאים משטח סמובי אלכסה" went
  // out with no product in 7 of 18 replays; cards at ₪799 and ₪529 under "שאציג עוד פריטים במחירים נמוכים?").
  const incS = String(opts.incomingMessage ?? "");
  const kindS = cheapAsk(incS) ? cheapNoun(incS) : headNoun(incS);
  // What the text itself rules out, also on a draft no cut touched (the brown pen's card under "טוש גבות חום לא מתאים
  // לעיניים").
  const unfitNow = new Set<number>(prose ? unfitProducts(prose, candidates as any[], kindS, incS) : []);
  const productAskS = !!prose && !final.handoff && !payProblem && productAskNow(incS) && !attributeOnlyAsk(incS) && (!!storeQueryOf(incS) || (state.offeredItems?.length ?? 0) > 0);
  const usesS = herUseWords(incS, kindS);
  // Hers: of her kind, and a found product whose title holds the use she named ("קונסילר לעיניים" on "יש טוש לעיניים?").
  const ofKindS = herIdx ? new Set([...herIdx].map((n) => n - 1)) : null;
  const useS = new Set(forHerUse(candidates as any[], usesS));
  const hersS = ofKindS ? new Set([...ofKindS, ...useS]) : null;
  const shown = shownProducts({ text: prose ?? "", cards: final.cards ?? [], candidates: candidates as any[], unfit: unfitNow, removed: cutRemoved, hers: ofKindS, ofUse: useS, uses: usesS, contactNames: [firstName], addNamed: productAskS });
  let shownApplied = false;
  if (shown.cards.join() !== (final.cards ?? []).join()) {
    // A card taken away never leaves the text pointing at nothing: with a new factual finding the cards stay.
    const kinds = (o: ModelTurnOutput) => new Set(factualProblems(gate3(g3Input(o)).problems).map((p) => p.kind as string));
    const lost = (final.cards ?? []).some((k) => !shown.cards.includes(k));
    const before = lost ? kinds(final) : null;
    if (before && [...kinds({ ...final, cards: shown.cards })].some((k) => !before.has(k))) (trace as any).shownKept = shown.why;
    else {
      shownApplied = true;
      final = { ...final, cards: shown.cards };
      (trace as any).shownBy = shown.why;
      if (shown.why.includes("kind")) (trace as any).cardsByNoun = shown.cards;
      if (shown.why.includes("named")) (trace as any).cardToNamed = true;
      // What goes out, for the replay's "cards" line.
      (trace as any).cards = shown.cards;
    }
  }
  const shownIdx = new Set((final.cards ?? []).map((k) => Number(/PRODUCT_(\d+)/i.exec(k)?.[1])));
  // No list for a question about the product itself (rating of d2f10620, Smoovee A: a stopper question got three
  // products from a garbled search).
  // No list for an ask that names no product ("אפשר להזמין?", rating of dcf2158e: three products nobody asked for).
  // Never under a question that offers other products; a product of the shown set is listed whatever its kind.
  const listed = !discoveryNoCards && !cardChannel && productAskS && !(shown.why.includes("others") && (shownApplied || !(final.cards ?? []).length)) ? textProductList(final, prose, hersS || unfitNow.size ? candidates.map((c: any, i: number) => ((!hersS || hersS.has(i) || shownIdx.has(i + 1)) && !unfitNow.has(i) ? c : { ...c, title: "" })) : candidates, /[\u0590-\u05FF]/.test(prose) ? "he" : locale) : null;
  // The model's text is sanitized as the very last step (prod replay 13: "+#+#+#+#+#+" at the
  // end of a reply); the appended list is the store's exact fields and is left as it is.
  const clean = sanitizeReply(prose);
  if (clean !== prose) (trace as any).sanitized = true;
  // One message, no product twice and no line twice (prod replay 2026-11-17, both Smoovee runs).
  // The card is the product the reply names (prod 2026-11-18, a08a83: Alexa named, Ariel's card sent): rule S above.
  let reply = assembleOnce(clean, listed?.text ?? null, candidates.map((c: any) => String(c?.title ?? "")).filter(Boolean));
  // A sale price is said as one (Omer 2026-11-18): the named product's own sale line when the reply has none.
  {
    const one = namedOnce(reply ?? "", candidates);
    const c: any = one >= 0 ? candidates[one] : null;
    const now = Number(String(c?.discount?.now ?? "").replace(",", "."));
    // The store's own sale line when the reply gives the sale price with no sale said, or says the sale with no price of
    // it (rating of f46b5a49, Smoovee B: "הוא כרגע במבצע" after "תמי 4": a digit, no price).
    if (reply && c?.discount && now > 0 && saleLineNeeded(reply, Number(String(c.discount.now).replace(",", ".")), Number(String(c.discount.was ?? "").replace(",", ".")))) {
      const line = salePriceLine(c, locale);
      if (line) { reply = `${reply.trim()} ${line}.`; (trace as any).saleLine = true; }
    }
  }
  // Every URL as a source has it (prod 2026-11-18, Smoovee: "https://smoovee-ltd." cut at the domain): else the
  // source's own URL with the same start, else its sentence goes. Sources: the tools, the knowledge, the products,
  // what was sent, the site, and the model's standing instructions (prod 2026-11-22: a guide link written only in
  // the owner's rules was no source, so its sentence would go): a link the business wrote into its rules, its
  // playbooks or its profile is one the reply may give. Then a space after every sentence end (an appended line
  // never glued on).
  {
    const site = String((company as any)?.websiteDomain ?? "").trim();
    const sources = [groundingNow(), knowledge ?? "", ...turnTools.knowledgeText, candidates.map((c: any) => `${c?.url ?? ""} ${c?.imageUrl ?? ""}`).join(" "), earlierOutboundText, site ? (/^https?:\/\//i.test(site) ? site : `https://${site}`) : "", prefix].join("\n");
    const r = repairUrls(reply ?? "", sources);
    if (r.fixed || r.dropped) { reply = r.text; (trace as any).urlsRepaired = { fixed: r.fixed, dropped: r.dropped }; }
    // A fragment with an unbalanced bracket goes (rating 1771ba14).
    const f = dropBrokenFragments(reply ?? "");
    if (f.dropped) { reply = f.text; (trace as any).brokenFragments = f.dropped; }
    // One team pass per reply (replay d, NE'A: "אפשר להעביר לצוות... והתשובה תגיע כאן בצ'אט." before the fixed line).
    const one = oneTeamPass(reply ?? "");
    if (one !== (reply ?? "")) { reply = one; (trace as any).teamPassDeduped = true; }
    // "We checked" with nothing looked up this turn is untrue (prod replay on 1b35c535, Bimi payment: "ביררנו").
    if (!turnTools.records.some((t) => t.outcome === "ok" || t.outcome === "empty")) {
      const unchecked = withoutCheckedClaims(reply ?? "");
      if (unchecked !== (reply ?? "")) { reply = unchecked; (trace as any).checkedClaimCut = true; }
    }
    // "I'll look myself" gets the way to look, not a bare okay (prod replay on 1b35c535: "אני אחפש לבד" got only
    // "בסדר גמור"): the site, and that help is here. Fixed wording.
    if (reply && selfSearch(String(opts.incomingMessage ?? "")) && !/https?:\/\//i.test(reply) && reply.trim().split(/\s+/).length <= 6) {
      const url = site ? (/^https?:\/\//i.test(site) ? site : `https://${site}`) : "";
      const he = locale !== "en";
      const look = url ? (he ? `כל המוצרים באתר: ${url}` : `Everything is on the site: ${url}`) : "";
      const help = he ? "ואם צריך עזרה בבחירה, אנחנו כאן." : "And if you'd like help choosing, we're here.";
      reply = [reply.trim().replace(/[.!]*$/, "."), look ? `${look} ` : "", help].filter(Boolean).join(" ").replace(/\s{2,}/g, " ");
      (trace as any).selfSearchHelp = true;
    }
    // A size line names its product; "several colours" names them, from the product's own data (prod replay on 1b35c535).
    if (reply) {
      const named = colourList(nameSizeLines(reply, candidates as any[]), candidates as any[], locale === "en" ? "en" : "he");
      if (named !== reply) { reply = named; (trace as any).namedFromData = true; }
      // "4 הצעות" with two cards shown: the count is the cards' (prod replay of 9480dfb2, Tehila).
      const shownCards = cardChannel ? new Set((final.cards ?? []).filter((k) => { const n = Number(/PRODUCT_(\d+)/i.exec(k)?.[1]); return n >= 1 && n <= candidates.length; })).size : 0;
      const counted = shownCards ? fixCardCount(reply, shownCards) : reply;
      if (counted !== reply) { reply = counted; (trace as any).cardCountFixed = true; }
      // After a cut, "גם כן" points at a sentence that is gone ("ברוקלין היא אפשרות קלילה ונשפכת גם כן.").
      if (Number((trace as any).cutSentences ?? 0) > 0) { const a = dropOrphanAlso(reply); if (a !== reply) { reply = a; (trace as any).orphanAlsoCut = true; } }
    }
    // A title repeated in brackets after itself ("Poplin Shirt Dress (Poplin Shirt Dress)") once.
    if (reply) { const un = reply.replace(/([\p{L}\p{N}][^()\n]{2,80}?)\s*\(\s*\1\s*\)/gu, "$1"); if (un !== reply) { reply = un; (trace as any).titleEchoFixed = true; } }
    // A slash form ("תשלחו/י", "נכון/ת") is never sent: the neutral form stays (prod replay of b369e939).
    if (reply) { const sl = withoutSlashForms(reply); if (sl !== reply) { reply = sl; (trace as any).slashFormFixed = true; } }
    // A reply that ends on a bare word ("הנה כמה אפשרויות שיש כרגע במלאי") gets its full stop.
    if (reply && /[\p{L}\p{N}]$/u.test(reply.trim()) && !/https?:\/\/\S+$/i.test(reply.trim())) reply = `${reply.trim()}.`;
    // Every dash in the outgoing text is a hyphen, the store's titles included (a title came with an en dash).
    if (reply) reply = reply.replace(/[\u2010-\u2015\u2212]/g, "-");
    if (reply) reply = spaceSentences(reply);
  }
  // The bare header with nothing under it says nothing (prod rating 2026-11-18, NE'A: "הנה מה שיש לנו שמתאים."
  // alone on "טוש אני רוצה"): a question that moves the choice on instead. Cards on a cards channel are
  // what it introduces, so there it stays.
  // Holding mode's floor, on the FINAL text (rating 657e5f85: three payment turns ended empty after the
  // gate, a direct ask among them): a direct ask, or the bot silent 2+ turns, gets the holding line.
  {
    const heldNow = holdingItem(openTeam);
    if (heldNow && !reply.trim() && !final.handoff) {
      const turnNo = Number(state.turnCount ?? 0);
      const spokeAt = Math.max(...[SPOKE_FACT, HOLD_LINE_FACT, THANKS_FACT].map((k) => (state.facts?.[k] != null ? Number(state.facts[k]) : -Infinity)));
      // No record in the state: the history says whether the bot's message came right before this one.
      const lastOutIdx = history.map((m: any) => m?.direction).lastIndexOf("OUTBOUND");
      const inboundSince = lastOutIdx < 0 ? 99 : history.slice(lastOutIdx + 1).filter((m: any) => m?.direction === "INBOUND").length;
      const silentLong = Number.isFinite(spokeAt) ? turnNo - spokeAt >= 2 : inboundSince > 1;
      const incomingNow = String(opts.incomingMessage ?? "");
      // Not on a thanks; a direct ask right after the line (last turn) may stay quiet (the every-third cap).
      const lastOutBody = lastOutIdx >= 0 ? String(history[lastOutIdx]?.body ?? "") : "";
      const sinceLine = state.facts?.[HOLD_LINE_FACT] != null ? turnNo - Number(state.facts[HOLD_LINE_FACT]) : lastOutBody.includes(HOLD_LINE_CORE[locale === "en" ? "en" : "he"]) && inboundSince <= 1 ? 1 : 99;
      // An imperative is a direct ask too ("תעדכנו בבקשה ושלחו לי מספר הזמנה", rating 83086356, after a SILENT
      // gate verdict); a thanks gets the welcome once per hold.
      const direct = asksSomething(incomingNow) || imperativeAsk(incomingNow);
      if (customerAck(incomingNow)) {
        const thanksLine = locale === "en" ? THANKS_REPLY_EN : THANKS_REPLY_HE;
        if (!state.facts?.[THANKS_FACT] && lastOutBody.trim() !== thanksLine) { reply = thanksLine; holdFacts[THANKS_FACT] = String(turnNo); (trace as any).holdingFloor = "thanks"; }
      } else if (silentLong || (direct && sinceLine >= 2)) {
        // Never the same line as the last SENT message (C pinned rating): the second fixed line then.
        const loc: "he" | "en" = locale === "en" ? "en" : "he";
        const again = lastSentHoldLine(state.facts, lastOutBody, loc) || lastOutBody.includes(stillCheckingLine(heldNow, loc));
        reply = again ? HOLD_LINE_ALT[loc] : stillCheckingLine(heldNow, loc);
        if (!again) holdFacts[HOLD_LINE_FACT] = String(turnNo);
        (trace as any).holdingFloor = again ? "alt" : true;
      }
    }
  }
  if (HOLLOW_HEADER.test(reply.trim()) && !listed) {
    // Never the whole reply (rating d7782dd2: still alone twice). With cards, the header names what they
    // show (store titles only); with nothing to show, the question that moves the choice on.
    const shownCards = cardChannel ? [...new Set((final.cards ?? []).map((k) => Number(/PRODUCT_(\d+)/i.exec(k)?.[1])).filter((n) => n >= 1 && n <= candidates.length))]
      .map((n) => candidates[n - 1]).filter((c: any) => c?.title && c.inventoryState !== "out_of_stock").slice(0, 3) : [];
    reply = shownCards.length
      ? `${locale === "en" ? "Here are some options" : "הנה כמה אפשרויות"}: ${shownCards.map((c: any) => c.title).join(", ")}.`
      : productQuestionLine(locale);
    (trace as any).hollowHeader = shownCards.length ? "named" : "question";
  }
  if (listed) (trace as any).listedProducts = listed.keys;
  // The lines built after the text pass (the header that names the cards, the holding lines) get the same hyphens:
  // a store title with an en dash reached the reply as is (ratings of 6320af2f and dcf2158e). The cards keep theirs.
  if (reply) reply = reply.replace(/[\u2010-\u2015\u2212]/g, "-");
  const offered: OfferedItem[] = [];
  const now = new Date().toISOString();
  // Discovery first: no card on a turn that is still asking what she needs.
  if (discoveryNoCards && (final.cards ?? []).length) { final = { ...final, cards: [] }; (trace as any).discoveryCardsHeld = true; }
  if (discoveryHoldNow && heldReplyLeaks(String(final.reply ?? ""), trace.tools.some((t) => HELD_TOOL.test(String(t.tool ?? ""))))) { final = { ...final, reply: productQuestionLine(locale), cards: [] }; (trace as any).discoveryLeakReplaced = true; }
  const cardKeys = (final.cards ?? []).map((k) => Number(/PRODUCT_(\d+)/i.exec(k)?.[1])).filter((n) => n >= 1 && n <= candidates.length);
  // The not-found line never goes out over the turn's own cards (dev round k7 on 22969e1f: the hoodie cards under "לא
  // מצאתי את זה בקטלוג"), whatever attached them.
  if (cardKeys.length && cardChannel && reply && NOT_FOUND_LINE.test(reply)) { reply = closestMatchLine(locale); (trace as any).notFoundWithCards = true; }
  if (cardKeys.length && cardChannel && lane === "live") {
    const picked = [...new Set(cardKeys)].slice(0, 6).map((n) => candidates[n - 1]);
    try {
      await productTurn.sendShopifyProducts({ products: picked.map((c: any) => ({ productId: c.productId, variantId: c.variantId })) });
    } catch (err: any) {
      console.warn(`[reply-engine] card staging failed conv=${opts.conversationId}:`, err?.message);
    }
  }
  // What the customer was shown or told about this turn becomes "already shown".
  const named = new Set<number>(cardKeys);
  candidates.forEach((c: any, i: number) => { if (c?.title && reply.includes(String(c.title).replace(/[\u2010-\u2015\u2212]/g, "-"))) named.add(i + 1); });
  // Named without the exact title (a shortened or translated name, or the model's own intent): in focus too.
  if (reply) for (const i of referredCandidates(candidates as any[], reply, String(final.stateUpdate?.intent ?? ""), [firstName])) named.add(i + 1);
  for (const n of named) {
    const c: any = candidates[n - 1];
    if (c) offered.push({ ref: `id:${c.productId}`, title: c.title, price: c.price ?? null, currency: c.currency ?? null, productId: c.productId ?? null, variantId: c.variantId ?? null, at: now });
  }

  // ── Nothing is "passed to the team" (Omer 2026-11-23) ──
  // A reply that still says the team has it, is checking, will answer, or that an answer will come here, and any
  // question recorded for the team, is a real hand-over now: its team sentences go, what it really answered stays,
  // and the approved line ends it. Every writer above (the model, the engine's rules, the fixed lines) ends here.
  const handLoc: "he" | "en" = reply && /[\u0590-\u05FF]/.test(reply) ? "he" : reply && /[A-Za-z]{2,}/.test(reply) ? "en" : locale === "en" ? "en" : "he";
  // "I do not have that information" after the turn's lookups is the same: missing = a real hand-over.
  // A thanks or a goodbye asks nothing: a stale "still being checked" in its reply is cut, nobody is handed it.
  if (!final.handoff && !escalation && !final.teamQuestion && customerAck(String(opts.incomingMessage ?? "")) && claimsTeam(reply ?? "")) {
    reply = withoutTeamClaims(reply ?? "") || (locale === "en" ? THANKS_REPLY_EN : THANKS_REPLY_HE);
    (trace as any).teamClaimCutOnThanks = true;
  }
  // A note or a thanks that asks nothing (2026-11-23): no volunteered "not known" and no question on her behalf; a note
  // to the team goes to a person, anything else is acknowledged.
  if (!escalation && noteOrThanks(String(opts.incomingMessage ?? ""), asksSomething(String(opts.incomingMessage ?? "")), imperativeAsk(String(opts.incomingMessage ?? "")), customerAck(String(opts.incomingMessage ?? "")))) {
    const toTeam = addressedToTeam(String(opts.incomingMessage ?? ""));
    const left = withoutUnaskedNotKnown(withoutTeamClaims(reply ?? ""));
    if (left !== String(reply ?? "").trim() || final.teamQuestion) (trace as any).noteKeptPlain = true;
    // A short acknowledgement only where something was taken out of a reply that had words; a silence stays one.
    reply = left || (String(reply ?? "").trim() ? (locale === "en" ? "Thank you for letting us know." : "תודה על העדכון.") : "");
    final = { ...final, teamQuestion: null, handoff: toTeam ? (final.handoff ?? "a note addressed to the team") : final.handoff };
  }
  // A question about the business's offers she never raised, asked as if by her: it goes (2026-11-23).
  if (!final.handoff && !escalation && reply) {
    const asked = [...inbound, String(opts.incomingMessage ?? "")].slice(-3);
    const kept = withoutInventedOfferQuestion(reply, asked);
    if (kept !== reply && kept.trim()) { reply = kept; (trace as any).inventedOfferQuestionCut = true; }
  }
  // A "not known" on a turn that asks nothing is volunteered: it goes, and a product interest gets the question that
  // moves the choice on (2026-11-23).
  // Only a message that states an interest and asks nothing ("אני מתעניינת בכמה משטחים"): a follow-up that asks
  // nothing on its face ("התכוונתי ל-37 אחוז") still carries her earlier question.
  if (!final.handoff && !escalation && !final.teamQuestion && saysNotKnown(reply ?? "") && productInterest(String(opts.incomingMessage ?? "")) && !asksSomething(String(opts.incomingMessage ?? "")) && !imperativeAsk(String(opts.incomingMessage ?? ""))) {
    const left = withoutUnaskedNotKnown(reply ?? "");
    reply = !/\?/.test(left) ? [left, productQuestionLine(locale === "en" ? "en" : "he")].filter(Boolean).join(" ") : left;
    (trace as any).unaskedNotKnownCut = true;
  }
  // D2b, answered means no pass: the reply already answers what she asked from the business's own texts, and its
  // pass names nothing she asked that the answer leaves open: the pass is cut and the answer stands (no hand-over).
  // An action no tool did (none waiting for approval either), or a "why / when" answered only by "see the checkout":
  // a person's (2026-11-23).
  const wrote = turnTools.records.some((t) => t.decision === "allow" && t.outcome === "ok" && !/(?:^|\.)(?:get_|list_|search_|find_|read_|lookup)/.test(String(t.tool).split(".").pop() ?? "") && t.tool !== "search_knowledge" && t.tool !== "read_skill");
  const actionNoTool = !wrote && !turnTools.approvals.length && actionWanted([...inbound, String(opts.incomingMessage ?? "")].filter((x, k, all) => all.lastIndexOf(x) === k));
  const dodge = checkoutOnly(reply ?? "", String(opts.incomingMessage ?? ""));
  if (dodge) reply = "";
  if (!final.handoff && !escalation && !actionNoTool && !dodge && (!!final.teamQuestion || claimsTeam(reply ?? "") || saysNotKnown(reply ?? ""))) {
    const sources = [knowledge ?? "", ...turnTools.knowledgeText, ...turnTools.records.map((r) => String(r.content ?? "")), JSON.stringify((candidates as any[]).map((c: any) => ({ title: c?.title, price: c?.price })))].join("\n");
    if (passCovered(reply ?? "", String(opts.incomingMessage ?? ""), final.teamQuestion, sources)) {
      reply = answerOnly(reply ?? "");
      final = { ...final, teamQuestion: null };
      (trace as any).teamPassCutAnswered = true;
    }
  }
  if (!final.handoff && !escalation && (actionNoTool || dodge || !!final.teamQuestion || claimsTeam(reply ?? "") || saysNotKnown(reply ?? ""))) {
    const asked = String(final.teamQuestion ?? opts.incomingMessage ?? "").slice(0, 300);
    final = { ...final, handoff: `not answered after looking: ${asked}`.slice(0, 300), teamQuestion: final.teamQuestion ?? (String(opts.incomingMessage ?? "").slice(0, 300) || null) };
    (trace as any).teamPassToHandoff = true;
  }
  if (final.handoff || escalation) {
    // The customer gets what was really answered and the approved line, nothing about the team or a later answer.
    // The engine's stop-use advice on a safety case stays, word for word (it says a person will check, and one will).
    const stopUse = (String(reply ?? "").match(/[^.!?\n]*(?:להפסיק להשתמש|stop using)[^.!?\n]*[.!?]?/giu) ?? []).map((x) => x.trim());
    let kept = withoutTeamClaims(dropPersonPromises(stopUse.reduce((t, x) => t.replace(x, ""), String(reply ?? "")).replace(HANDOFF_LINE.he, "").replace(HANDOFF_LINE.en, "")));
    // Handed over by the engine: no question of ours is left hanging over the line (the person asks what they need), nor a
    // bare "not known" whose question went with it ("לא נמסר לנו.").
    if ((trace as any).teamPassToHandoff) kept = (kept.match(/[^.!?\n]+[.!?]*\s*/g) ?? []).filter((x) => !/\?\s*$/.test(x) && !(saysNotKnown(x) && x.trim().split(/\s+/).length <= 4)).join("").trim();
    kept = [kept, ...stopUse].filter(Boolean).join(" ").trim();
    const line = HANDOFF_LINE[handLoc];
    reply = kept && !kept.includes(line) ? `${kept.replace(/[\s]+$/, "")}${/[.!?]$/.test(kept.trim()) ? "" : "."} ${line}` : kept.includes(line) ? kept : line;
  }
  if (final.handoff && !escalation) {
    escalation = { reason: `ai_handoff:${final.handoff.slice(0, 80)}`, priority: "medium", summary: final.handoff.slice(0, 300) } as any;
  }
  // The worker sends THIS line (not a generated one) and tells the team: no v2 hand-over is silent to the admins
  // (2026-11-23: it went out with notify off, so conversation.escalated never fired for one).
  if (escalation) escalation = { ...(escalation as any), customerLine: reply, announce: true } as any;
  const firstApproval = turnTools.approvals[0];
  const awaitingApproval = lane === "live" && firstApproval
    ? { approvalRequestId: firstApproval.approvalRequestId, tool: firstApproval.tool, reason: "requires_approval" }
    : null;

  // A question for the team: on the owner's unanswered list, and an open promise in
  // the state. ONCE per open issue: a repeat of the open one is not recorded again.
  // The team question is this turn's question: a "topic: question" whose question is her message drops the earlier
  // topic in front (dev round k3 on b3d2bbf3: "לבדוק אם יש ג׳ינס או קפוצ׳ון: מה אפשרויות התשלום?").
  if (final.teamQuestion) final = { ...final, teamQuestion: ownQuestionOnly(final.teamQuestion, String(opts.incomingMessage ?? "")) };
  const newTeamQuestion = isNewTeamQuestion(final.teamQuestion) ? final.teamQuestion! : null;
  trace.teamQuestion = newTeamQuestion;
  trace.teamQuestionRepeat = (!!final.teamQuestion && !newTeamQuestion) || heldMerged;
  // A repeat that brings new details (digits the customer gave: a card's last four, an order number)
  // updates the open item instead of being skipped (prod replay 2026-11-17: "4155" lost).
  let pendingNow = state.pending;
  // In holding mode the customer's new details go to the held item even when the model asked nothing.
  const heldItem = holdingItem(openTeam);
  // So does what she gave on any open item a holding line was spoken for: digits and a file always, her own
  // words when the turn would have been silent (silenceAvoided; a reworded question is not recorded again).
  const detailsFor = final.teamQuestion && !newTeamQuestion ? final.teamQuestion : !final.teamQuestion ? (openItemSpoken ?? heldItem) : null;
  if (detailsFor) {
    // What the reply says was added is added: her words when it says so, a file, the urgency note.
    const upd = withNewDetails(state.pending, detailsFor, String(opts.incomingMessage ?? ""), { attachment: attachmentThisTurn, words: ADDED_CLAIM.test(reply) || (!!openItemSpoken && (trace as any).silenceAvoided === true), note: settledNow ? SETTLED_NOTE : null });
    if (upd) {
      pendingNow = upd.pending;
      (trace as any).teamItemUpdated = upd.added;
      if (lane === "live") void recordUnansweredQuestion({ tenantId: opts.tenantId, question: `${upd.text} (update: the customer gave ${upd.added.join(", ")})`.slice(0, 300), reason: "no_knowledge", askerKey: opts.conversationId });
    }
  }
  // No team item is kept any more: the hand-over is the follow-up (Omer 2026-11-23).
  const teamPromise: Array<{ kind: "promise"; text: string; at: string }> = [];
  if (newTeamQuestion && final.handoff && lane === "live") {
    void recordUnansweredQuestion({ tenantId: opts.tenantId, question: newTeamQuestion, reason: "no_knowledge", askerKey: opts.conversationId });
  }

  // ── Save ──
  const next = mergeState({ ...state, pending: pendingNow }, final.stateUpdate, {
    offered,
    activeSkill: turnTools.openedSkill ?? undefined,
    approvals: [...turnTools.approvals.map((a) => ({ kind: "approval" as const, text: `waiting for approval: ${a.tool}`, tool: a.tool, at: now })), ...teamPromise],
    // The last lookup's titles replace the earlier ones; an order, payment or business turn clears them.
    engineFacts: { ...holdFacts, ...(candidates.length ? { [FOCUS_FACT]: JSON.stringify(candidates.map((c: any) => String(c?.title ?? "")).filter(Boolean).slice(0, 5)) } : nonProductAsk(String(opts.incomingMessage ?? "")) && state.facts?.[FOCUS_FACT] ? { [FOCUS_FACT]: "" } : {}), ...(reply ? { [SPOKE_FACT]: String(Number(state.turnCount ?? 0)) } : {}), ...(cannedNow ? { [CANNED_SENT_FACT]: now } : {}), ...(safetyConversation && !state.facts?.[SAFETY_FACT] ? { [SAFETY_FACT]: now } : {}), ...(searchFailedNow ? { [SEARCH_FAIL_FACT]: now } : state.facts?.[SEARCH_FAIL_FACT] ? { [SEARCH_FAIL_FACT]: "" } : {}), ...inactiveOrdersFact(state.facts?.[INACTIVE_ORDERS_FACT], inactiveOrdersIn(turnTools.records)) },
  });
  // The customer ended it and nothing is open: marked for the idle sweep's quiet close (end-mark.ts). Any later turn clears it.
  if (lane === "live") Object.assign(next.facts, endMarkFact(state.facts?.[ENDED_FACT], { incoming: opts.incomingMessage, history, reply, handoff: !!escalation, awaitingApproval: !!awaitingApproval, pending: next.pending, turnStartedAt: t0, closeDeferred: turnTools.records.some(closeWasDeferred) }));
  await saveState(opts.tenantId, opts.conversationId, lane, config.id, next);
  mark("save");
  trace.tools = turnTools.records;
  // The model's first draft, for a turn that went out rewritten, cleaned, replaced or silent (the bot's own words only).
  if (firstDraft.trim() && (trace.gate3?.rewrite !== "none" || !String(reply ?? "").trim())) (trace as any).firstDraft = firstDraft.replace(/\s+/g, " ").trim().slice(0, 400);
  if ((trace as any).tooLong) (trace as any).tooLong.sentWords = String(reply ?? "").split(/\s+/).filter(Boolean).length;
  // A hand-over that went out naming one of the owner's hand-over rules: the number, for the reader to judge.
  if (final.handoff && citesOwnerHandover(final.handoffRule, ownerRules.handover.length)) (trace as any).ownerHandoverRule = final.handoffRule;

  const toolCallLog = turnTools.records.map((r) => ({
    tool: r.tool,
    args: r.args,
    result: r.content,
    decision: r.decision === "allow" ? "executed" : r.decision === "approval" ? "awaiting_approval" : r.decision,
    sideEffect: r.decision === "approval" ? "awaiting_approval" : r.decision === "deny" ? "denied" : r.decision === "simulated" ? "simulated" : undefined,
  }));

  if (lane === "live") {
    prisma.auditLog.create({
      data: {
        tenantId: opts.tenantId,
        actorType: "ai",
        action: "ai.bot_turn",
        targetType: "conversation",
        targetId: opts.conversationId,
        metadata: {
          engine: "v2", promptVersion: ENGINE_PROMPT_VERSION, aiAgentId: config.id, model, stageMs, rounds: trace.rounds,
          tokens: trace.tokens,
          // A refused call keeps its query and the reason (dev round k5 on 0b5f2b46: a denied search with neither).
          toolCalls: turnTools.records.map((r) => ({ tool: r.tool, decision: r.decision === "allow" ? "executed" : r.decision, outcome: r.outcome, ms: r.ms, resultCount: r.resultCount, retried: r.retried || undefined, idOrigin: r.idOrigin, ...(r.tool === "search_knowledge" ? { q: String((r.args as any)?.query ?? "").slice(0, 120) } : {}), ...(r.decision === "deny" ? { q: String((r.args as any)?.query ?? "").slice(0, 60), reason: (() => { try { return String(JSON.parse(String(r.content ?? "{}"))?.reason ?? "").slice(0, 100); } catch { return ""; } })() } : {}) })),
          gate3: trace.gate3, teamQuestion: final.teamQuestion ?? undefined,
          escalation, toolsOffered: trace.toolsOffered, state: { stage: next.stage, intent: next.intent },
          // What the cleanup cut and why, the bot's own words only (internal: never read by a customer or tenant screen).
          cuts: cutFields(trace),
          // The store searches as sent and the time spent waiting on tools (internal only).
          searchArgs: Array.isArray((trace as any).searchArgs) ? (trace as any).searchArgs.slice(0, 6) : undefined,
          toolWaitMs,
          // The heads of the knowledge this turn saw (the prompt's chunks and search_knowledge results), internal only.
          knowledgeHeads: [...(knowledgeChunks as any[]).map((c: any) => String(c?.title ?? c?.content ?? "")), ...turnTools.knowledgeText].map((x) => String(x ?? "").replace(/\s+/g, " ").trim().slice(0, 60)).filter(Boolean).slice(0, 6),
        } as any,
      },
    }).catch(() => {});
  }

  // Rolling summary of what slid out of the window, after the reply (off the critical path).
  if (chat.length > cfg.windowMessages && !signal?.aborted) {
    const older = chat.slice(0, chat.length - cfg.windowMessages).filter((m: any) => m.role !== "system");
    void refreshSummary(opts.tenantId, opts.conversationId, config.id, lane, state.summary, older, model).catch(() => {});
  }

  const structuredMessages = lane === "live" && productTurn?.staged?.length ? productTurn.staged : undefined;
  return {
    reply: reply || null,
    interimMessages: [],
    escalation,
    awaitingApproval,
    toolCallLog: toolCallLog as any,
    modelUsed: model,
    totalTokens,
    structuredMessages,
    toolsOffered: surface.names,
    trace,
  } as any;
}

async function refreshSummary(tenantId: string, conversationId: string, aiAgentId: string, lane: StateLane, prev: string | null, older: any[], model: string): Promise<void> {
  const transcript = older.slice(-40).map((m) => `${m.role === "user" ? "Customer" : "Us"}: ${String(m.content).slice(0, 400)}`).join("\n");
  const r = await generateResponse({
    tenantId,
    model,
    messages: [
      { role: "system", content: "Summarise this earlier part of a customer chat in at most 8 short lines: what the customer wants, facts they gave (sizes, budget, order numbers, names), products discussed with prices, and anything promised or still open. No commentary." },
      { role: "user", content: `${prev ? `Earlier summary:\n${prev}\n\n` : ""}Messages:\n${transcript}` },
    ],
    reasoningEffort: "minimal" as any,
    maxTokens: 400,
    metadata: { type: "conversation_summary", conversationId, aiAgentId } as any,
  });
  if (r.content?.trim()) await saveSummary(conversationId, lane, r.content.trim(), new Date());
}
