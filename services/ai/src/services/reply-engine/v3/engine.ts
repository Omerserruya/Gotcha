/**
 * Reply engine v3, the brain (2026-11-23, Omer; design doc "מנוע עובדת חדש מאפס - תכנון", components 4-8).
 *
 * One turn: load, cues, prefetch (parallel, each part timed out), ONE model call that answers with its claims, a tool
 * round only when the model asks one, the claim verifier (one re-ask with the reason, then a hand-over), the card.
 * It reuses v2's tool surface and dispatch (connected systems only, policy gates, HITL approvals), knowledge search,
 * conversation_states and the approved hand-over line. The task budget by type caps calls and time; over it, a
 * hand-over.
 *
 * The seam for the turn pipeline: runV3Turn({ tenantId, conversationId, inboundIds, turnId, signal }). The signal is
 * honoured until the first side effect (an approval request, an action tool, a hand-over); after that the turn
 * finishes so what was done is reported truthfully.
 */
import { resolveProductRef } from "../../product-search.service";
import { readableLinks } from "./links";
import { copiedExample, examplesFromVoice, voiceWithoutExamples, voiceWithoutLength, voiceAddressForm, voiceEmojiShare, ownerAsksEmoji, OWNER_EMOJI_SHARE, withinEmojiShare, voiceGreetingWords, withBusinessGreeting, voiceGreetingShare, opensUnlikeVoice } from "../../historical-intelligence/voice-examples";
import { rangeDeniedButKnown, asksForPerson, safetyCase } from "../gates";
import * as shared from "@chatcenter/shared";
import { recordUnansweredQuestion, savedHandoverMode, NO_PERSON_LINE, type NoPersonAlert } from "@chatcenter/shared";
const { prisma } = shared;
import { generateResponse, generateEmbeddings, platformPaidScope } from "../../ai.service";
import { resolveAgentModel } from "../../../lib/agent-model";
import { loadRecentHistory, withDeletedRedacted, DEFAULT_TIME_ZONE } from "../../conversation-history.service";
import { ROLE_CAPABILITIES } from "../../connectors/business-roles";
import { repeatedAsk, withoutRepeatedAsk } from "./asked";
import { heardAsWritten, heardAsNote } from "../../sound-alike";
import { transcribeTurnAudio, isAudioRow, transcriptLine, spokenOnly, VOICE_TRANSCRIPT_NOTE, VOICE_UNHEARD_NOTE, type TurnTranscripts } from "../../voice-transcribe.service";
import { getCompanyContext } from "../../company-context.service";
import { executeAdapterTool, getAdapter } from "../../connectors/integration-framework";
import { getBusinessCoreMap, renderBusinessCoreBlock, type PartSystem } from "../../connectors/part-systems";
import { ownerPriceBans, heldPrice, heldPriceReason } from "./owner-price";
import { COMMITMENT_REASON } from "./commitments";
import { groundedQuickReplies } from "./quick-replies";
import { promiseAndHandover } from "./person-promise";
import { cutLosesNewest, asksForGiven, promisesProducts, asksToSee, contentStems } from "./newest-ask";
import { shortenChangesMeaning } from "./shorten-meaning";
import { sameChannelRedirect, channelName, rulesSendingHere, sameChannelRuleNote, talksAboutRules, OPENS_YES_NO, deadEnd, continuesHere } from "./same-channel";
import { agentHandoffLine } from "./handoff-line";
import { notFoundHandover, notFoundRule, notFoundRuleNumbers, contactHandoverRule, askedForContact, givesContact, missedStepOnly, contentRules, forbidsHandover, judgeWith, applyBrokenRules, reaskNote, ruleHandoff, ownerRuleCheckOn, type RuleCheck, type HandoverCheck, handoverCheckWith, citedHandoverRule, handoverNotMetNote, numberedRules } from "./owner-rule-check";
import { invoiceAsk, invoiceChain, invoiceNote, invoiceToolsInOrder, type InvoiceChainResult } from "./invoice";
import { renderHistoricalMemoryBlock } from "../../historical-intelligence/memory-block.service";
import { styleAddressChoice } from "../../reply-style-check.service";
import { assertOrderTargetMatchesTurn, isOrderStateChangingTool } from "../../order-reference.service";
import { loadState, saveState } from "../state";
import { buildSurface } from "../surface";
import { runToolRound, newTurnTools, defaultKnowledge, businessFactsKnowledge, knowledgeTraceScope, type RunnerEnv, type ModelToolCall } from "../tools";
import { cachedQueryInScript } from "../../query-translation.service";
import { loadEngineSkills } from "../skills";
import { recordV3SkillRun, type SkillRunDeps } from "./skill-runs";
import { readOwnerRules, ownerAddressForm, renderOwnerRules, ownerOpener, openerFor, opensWith, opensLike, ownerQuestionList, withQuestionList, questionListNote, type OwnerOpener } from "../owner-rules";
import { HANDOFF_LINE, conversationLocale, historyToChat, refuseOrderRead, cleanSearchArgs, scrubOrderSelectors, droppedOrderSelectors, ownOrderNote, withOwnNumberNote, labelInactiveOrders } from "../engine";
import { refuseWrite, discoveryState, withoutHeldTools, heldReplyLeaks, HELD_TOOL } from "../gates";
import { productQuestionLine } from "../engine";
import type { StateLane } from "../contract";
import type { AIBotReplyResult } from "../../ai-bot.service";
import { TASK_BUDGET, prefetchTimeoutMs, productWaitMs, v3Models, type TaskType } from "./flags";
import { keywordCues, embeddingCues, smallTalk, taskType, KNOWLEDGE_CUE, type Cues } from "./cues";
import { prefetch, itemsOf, withVariations, variableProductId, compactProduct, FOCUS_VARIATIONS_MAX, NAMED_MAX, type PrefetchDeps } from "./prefetch";
import { buildV3Prefix, buildV3MicroPrefix, prefixHash, renderTurnContext, renderOwnerFirst, ownerFirstOn, v3RespondTool, cardIdsOn, V3_PROMPT_VERSION } from "./prompt";
import { turnImages, isImageRow, MAX_TURN_IMAGES, type TurnMediaRow, type TurnImages } from "./images";
import type { MatchedProduct } from "./visual-note";
import { lateMatchOn } from "./late-match-flag";
import { phaseReporter, type PhaseReporter } from "./phase";
import { liveTagDeps, tagNote, pickedTag, type TagDeps } from "./conversation-tag";
import { toolPhase } from "@chatcenter/shared/src/lib/visitor-phase";
import { pictureToMatch, matchTurnPicture, waitForMatch, visualNote, visualMatchOn, matchClock, visualMatchWaitMs, visualVideoWaitMs, PHOTO_FOLLOW_UP_ROWS, LATE_PICTURE_NOTE, NOT_FOUND_PICTURE_NOTE, CHECKING_PICTURE_NOTE, CHECKED_NOTHING_NOTE, LOOK_CARDS_MAX, type VisualDeps } from "./visual-note";
import { continueOnWhatsapp, continueAvailability, readWhatsappContinue, websiteChatConfig, type ContinueResult } from "../../whatsapp-continue.service";
import { orderVerifyGate, type OrderGate, type OrderGateDeps } from "./order-verify-gate";
import { orderPairGate, pairNote, hasPairAsk, sparePairAsk, pairFlow, openOrderNote, PAIR_ORDER_TOOL, type PairGate, type PairGateDeps } from "./order-pair-gate";
import { checkOrderPair, openOrderGrants } from "../../order-pair-check.service";
import { IDENTITY_PROVING_CHANNELS, noIdentityReason } from "../../connectors/customer-access-guard";
import { ORDER_VERIFY_LINES, readOrderVerification, startOrderVerification, confirmOrderCode, latestOrderChallengeFor, orderGranted } from "../../order-verification.service";

/** The live order verification effects. */
// Calls, not references: a test that mocks @chatcenter/shared without these exports still loads the engine.
const livePairGateDeps: PairGateDeps = { check: (a) => checkOrderPair(a), granted: (...a) => orderGranted(...a), open: (...a) => openOrderGrants(...a) };
const liveOrderGateDeps: OrderGateDeps = { latest: (...a) => latestOrderChallengeFor(...a), confirm: (...a) => confirmOrderCode(...a), start: (a) => startOrderVerification(a), granted: (...a) => orderGranted(...a) };
import { STORE_CODE_FACT, voiceForPrompt } from "../prompt";
import { verifyTurn, styleReasons, checkClaim, DONE_ACTION, statesUndeclared, linksNotInSources, withRealLinks, dropComposedLinks, type V3Claim, type V3Source } from "./verify";
import { BANNED_HE, fixInCode, withoutHedges } from "../../reply-style-check.service";
import { renderCard, nextCard, HANDOFF, type CardUpdate } from "./card";
import { beforeModel, damagedCase, CALL_ME, asksCollectedAgain, alreadyPending, STOP_USE_LINE, type EdgeDecision } from "./edges";
import { hasStopUse, useRisk, claimsTeam, withoutTeamClaims, attributeGiven, saysNotKnown, defersCheck, neutralSecondPerson, dropSentencesBy } from "../gates";
import { pickCards, stageV3Cards, COMPLEMENT_ASK, complementRefs, idShadow, namedOptionsById, namedByWord, namedInReply, shownLastIn, FOLLOW_UP_ASK, type CardTurn, type CardRef, type ShownProduct } from "./cards";
import { videoPool, pickVideoOffers, renderVideoOffers, chosenVideo, type VideoPool, type VideoOffer } from "../../product-video.service";
import { heldCatalogue, loadWooCatalogue, wooCategoryNames, namesStoreWord, wooShippingRates, shippingRatesText, wooCategoryOverview, wooInStockSiblings } from "../../connectors/woocommerce.adapter";
import { promoAsk, promoBlocks, wooRule, shopifyRule, type StoreRule } from "./promos";
import { BANNER_SOURCE_TYPE } from "../../site-banners.service";
import { businessLanguage } from "../../business-language";
import { webchatPromotionsFor } from "../../woo-chat-turn.service";
import { loadConnection } from "../../connectors/integration-framework";
import { prepareWebchatCommerceTurn, WOO_COMPLEMENTARY_TOOL, wooComplementaryProducts, complementaryOnFor, claimCrossSell, releaseCrossSell, shownProducts } from "../../woo-chat-turn.service";
import { prepareMessagingCardsTurn, messagingCardsEnabled } from "../../messaging-cards-turn.service";
import { prepareShopifyTurn } from "../../shopify-chat-turn.service";
import { storeHostsFor } from "../../commerce-measure/egress";

export interface V3TurnInput {
  tenantId: string;
  conversationId: string;
  /** The customer messages this turn answers (coalesced by the pipeline). Empty: the latest inbound message. */
  inboundIds?: string[];
  turnId?: string;
  signal?: AbortSignal;
  /** Defaults to the conversation's agent. */
  aiAgentId?: string;
  /** The message text when there are no ids (the legacy caller). */
  incomingMessage?: string;
  /** A replay: history as of then, the replay state lane, writes simulated, platform-paid. */
  replay?: { asOf: Date };
  closedHours?: { nextOpeningIso: string | null; timezone: string; nextOpeningText?: { en?: string; he?: string } | null };
  /** The pipeline's own stages, written into the trace as stageMs.queue and stageMs.lock. */
  pipelineMs?: { queue?: number; lock?: number };
  /** A late-match follow-up (late-match.ts): the picture's match finished after the reply went; sentBodies are the
   * AI's replies since the picture, so a product already named is never sent again. */
  lateFollowUp?: { pictureMessageId: string; sentBodies: string[] };
}

/** A late-match follow-up with nothing to send (no match yet, a "none", or the product already named): thrown before
 * any write, so the follow-up writes nothing. */
export class LateMatchNothing extends Error {
  constructor(public why: string) { super(`late match: nothing to send (${why})`); this.name = "LateMatchNothing"; }
}

/** The follow-up's note: the photo check finished after the reply; one short line with what it found. */
export const LATE_FOLLOW_UP_NOTE = [
  "## The store's photo check has now finished",
  "You already answered the customer's last message without knowing which store product is in her picture. The check above has now found it.",
  "Write ONE short follow-up message: say you found the item in her picture and name it by its name from the note (its card is shown with the message). Do not repeat what you already said, do not greet again, do not ask her to wait, and never set handoff.",
  "Keep the voice of your first reply (\"we\" unless it said \"I\"), and speak to the customer in the plural unless the context says her address.",
].join("\n");

/** The message row a picture to match came from (its id is the follow-up's key). */
export function pictureRowId(rows: any[], cacheKey: string): string | null {
  if (cacheKey.startsWith("msg:")) return cacheKey.slice(4) || null;
  if (cacheKey.startsWith("ig:")) {
    const mediaId = cacheKey.slice(3);
    const row = [...rows].reverse().find((m) => String((m?.metadata as any)?.igContext?.mediaId ?? "") === mediaId);
    return row?.id ? String(row.id) : null;
  }
  return null;
}

export interface V3Call { model: string; ms: number; input: number; output: number; cached: number; tools: string[] }
export interface V3Trace {
  engine: "v3"; promptVersion: string; turnId: string | null; lane: StateLane; taskType: TaskType; router: "micro" | "main";
  cues: Cues; stageMs: Record<string, number>; prefetchMs: Record<string, number>; prefetchLate: string[];
  /** The store's words the prefetch's product search said the ask in (PRODUCT_QUERY_REWRITE). */
  productRewrite?: string[];
  /** Which knowledge blocks the model got: id, document title and the first 60 characters. */
  knowledge: Array<{ id: string; title: string; head: string }>;
  calls: V3Call[]; rounds: number; tokens: { input: number; output: number; cached: number };
  claims: { declared: number; verified: number; failed: number; reasons: string[] }; reasked: boolean;
  outcome: "answered" | "handoff" | "silent" | "aborted"; handoffWhy: string | null; prefixHash: string;
  tools: Array<{ tool: string; outcome?: string; ms: number; boundMs?: number | null }>; budget: { calls: number; ms: number }; overBudget: boolean;
}

export interface V3TurnResult {
  reply: string | null;
  claims: V3Claim[];
  handoff: { reason: string } | null;
  /** On a "none" account, the suppressed hand-over the owner hears about (the worker marks and alerts; 2026-12-09). */
  ownerAlert?: NoPersonAlert;
  /** The rest of her question, for the team (B, 2026-12-15): the reply answered part and says the rest comes here. */
  teamAsk?: { question: string };
  /** The picture's match was late and is still running: the worker asks /v3/late-match once, 20 s on (late-match.ts). */
  lateMatch?: { pictureMessageId: string; cacheKey: string };
  actions: Array<{ tool: string; status: "executed" | "pending_approval" | "refused" | "failed"; approvalRequestId?: string }>;
  structuredMessages: Array<{ messageType: string; body: string; metadata: Record<string, unknown> }>;
  /** Options to tap after a narrowing question (web chat only, the store's own words): quick-replies.ts. */
  quickReplies?: string[];
  auditId: string | null;
  card: ReturnType<typeof nextCard> | null;
  /** True once anything outside the reply happened (an approval request, an action, a hand-over): do not cancel. */
  sideEffect: boolean;
  trace: V3Trace;
  /** The legacy result shape, for ai-bot.service. */
  result: AIBotReplyResult;
}

export interface V3Deps {
  /** The workspace's conversation tags, and the AI's add (conversation-tag.ts). */
  tags?: TagDeps;
  /** The turn's phases for the web chat widget (phase.ts); runV3Turn sets it. */
  phase?: PhaseReporter;
  generate: typeof generateResponse;
  /** The owner-rule judge (owner-rule-check.ts); a seam for tests. Absent: the judge runs on `generate` only when that is the real one. */
  ruleCheck?: RuleCheck;
  /** The check of a hand-over the model makes in an owner hand-over rule's name (owner-rule-check.ts). */
  handoverCheck?: HandoverCheck;
  /** Item E seams for tests. */
  whatsappAvailable?: (tenantId: string) => Promise<{ ok: boolean }>;
  /** The channel account's saved hand-over mode (channel-handover.ts savedHandoverMode); a seam for tests. */
  handoverMode?: (tenantId: string, channelAccountId: string | null) => Promise<string | null>;
  /** Order verification by code (order-verify-gate.ts); a seam for tests. Absent: the live one. */
  orderGate?: OrderGateDeps;
  /** The order-number-and-phone-or-email check (verification off; order-pair-gate.ts); a seam for tests. */
  pairGate?: PairGateDeps;
  continueOnWhatsapp?: (a: { tenantId: string; conversation: any; phone: string; consentText: string; locale: "he" | "en"; lane: string }) => Promise<ContinueResult>;
  /** Skill-run recording (skill-runs.ts); a seam for tests. Absent: the live one. */
  skillRuns?: SkillRunDeps;
  /** The turn's image parts (images.ts); a seam for tests. */
  images?: (tenantId: string, rows: TurnMediaRow[]) => Promise<any[] | TurnImages>;
  /** The picture match (Instagram plan P2): injectable for tests. */
  visual?: VisualDeps;
  /** The turn's voice notes as text (voice-transcribe.service). */
  transcribe?: (tenantId: string, rows: any[], opts: { persist: boolean }) => Promise<TurnTranscripts>;
  /** The business's time zone, for the owner's time-of-day opener (default: its business hours' zone). */
  timeZone?: (tenantId: string) => Promise<string>;
  embed: (inputs: string[]) => Promise<number[][]>;
  knowledge: (tenantId: string, query: string, aiAgentId: string) => Promise<string>;
  adapter: typeof executeAdapterTool;
  runTools: typeof runToolRound;
  now: () => number;
  /** The pipeline's cancel guard: called BEFORE anything outside the reply can happen. */
  markSideEffect: (turnId: string, kind: "tool_write" | "approval") => Promise<void>;
  audit: (data: any) => Promise<{ id: string } | null>;
  /** v2's product turn for this conversation (Shopify chat, else a web chat with Woo products on); null elsewhere. */
  productTurn: (tenantId: string, conversationId: string) => Promise<CardTurn | null>;
  /** The tenant's store hosts (a link in the reply is a product page only on them). */
  storeHosts: (tenantId: string) => Promise<ReadonlySet<string>>;
  /** The store's catalogue this process holds, for naming a product with no link (no store read); null when none. */
  catalogue: (turn: CardTurn, locale: string) => ShownProduct[] | null;
  /** The store's own category names (and held titles), for the store-word cue. Optional: none, no such cue. */
  storeNames?: (tenantId: string, turn: CardTurn, locale: string) => Promise<string[] | null>;
  /** The business's language, for a conversation with no words in it (business-language.ts). */
  businessLanguage?: (tenantId: string) => Promise<"he" | "en">;
  /** The coupons the business chose to show on its website widget (v2's webchatPromotionsFor). Optional. */
  promotions?: (tenantId: string, conversationId: string) => Promise<Array<{ code: string; amount: string; discountType: string; expiresAt: string | null; minimumAmount: string | null }>>;
  /** The site's stored banners document (site-banners.service), or "" when none was read. Optional: the default reads it. */
  banners?: (tenantId: string) => Promise<string>;
  /** The store's shipping rates as a source text (its zones and enabled methods), or null when they cannot be read. */
  shippingRates?: (tenantId: string, platform: "woocommerce" | "shopify") => Promise<string | null>;
  /** The store's catalogue read now, when this process holds none (bounded by the caller). */
  readCatalogue: (tenantId: string, turn: CardTurn, locale: string) => Promise<ShownProduct[] | null>;
  /** Which system serves each part of the business (part-systems.ts). Optional: the default reads it. */
  coreMap?: (tenantId: string) => Promise<PartSystem[]>;
  /** The tool names a connected integration offers. Optional: the default reads the adapter registry. */
  toolsOf?: (slug: string) => string[];
  /** A category ask's whole shelf, by sub-category, from the store's index (price and stock live within ms). Optional. */
  overview?: (tenantId: string, query: string, locale: string, ms: number) => Promise<{ title: string; text: string; ids: string[]; live: boolean } | null>;
  /** What is in stock on the shelf of products found out of stock. Optional. */
  siblings?: (tenantId: string, productIds: string[], locale: string, ms: number) => Promise<{ title: string; text: string; ids: string[] } | null>;
  /** The business's videos this turn may send (product-video.service, v2 2026-12-06): read beside the prefetch; the
   * turn's closed list is picked from it once the products in play are known. Optional: no dep, no video. */
  videos?: (a: { tenantId: string; aiAgentId: string | null; conversationId: string; query: string }) => Promise<VideoPool | null>;
  /** "What goes with it" on a WooCommerce store (woo-chat-turn's complementary tool; Supervisor 12-14: every channel,
   * gated by the tenant's "suggest complementary products" toggle). Optional: the default is the live one. */
  complementary?: V3ComplementaryDeps;
}
export interface V3ComplementaryDeps {
  on: (tenantId: string, conversationId: string) => Promise<boolean>;
  run: typeof wooComplementaryProducts;
  claim: (conversationId: string, anchorId: string) => Promise<boolean>;
  release: (conversationId: string, anchorId: string) => Promise<void>;
  /** The product ids the conversation's product cards showed. */
  shown: (tenantId: string, conversationId: string) => Promise<string[]>;
}
const liveComplementary: V3ComplementaryDeps = {
  on: complementaryOnFor,
  run: wooComplementaryProducts,
  claim: claimCrossSell,
  release: releaseCrossSell,
  shown: async (t, c) => (await shownProducts(t, c)).map((p) => p.productId),
};
/** The live knowledge search; a test that passes its own knowledge never gets the live facts search. */
const defaultKnowledgeDep = (t: string, q: string, a: string) => defaultKnowledge(t, q, a);
/**
 * The conversation's product turn: the same choice as v2 (engine.ts: shopifyTurn ?? wooTurn), then Instagram and
 * Messenger DMs (Instagram plan cards, Backend-Team agreed 12-14; null on every other channel). The first that
 * answers wins, so a conversation never gets two card turns.
 */
export async function defaultProductTurn(tenantId: string, conversationId: string): Promise<CardTurn | null> {
  return ((await prepareShopifyTurn({ tenantId, conversationId }).catch(() => null)) as CardTurn | null)
    ?? ((await prepareWebchatCommerceTurn({ tenantId, conversationId }).catch(() => null)) as CardTurn | null)
    ?? ((await prepareMessagingCardsTurn({ tenantId, conversationId }).catch(() => null)) as CardTurn | null);
}

const defaultDeps = (tenantId: string): V3Deps => ({
  generate: generateResponse,
  embed: (inputs) => generateEmbeddings({ tenantId, inputs, feature: "reply_engine_v3_cues" }),
  knowledge: defaultKnowledgeDep,
  adapter: executeAdapterTool,
  coreMap: (t) => getBusinessCoreMap(t),
  toolsOf: (slug) => { try { return (getAdapter(slug)?.tools() ?? []).map((x) => x.name); } catch { return []; } },
  runTools: runToolRound,
  now: () => Date.now(),
  markSideEffect: async (turnId, kind) => { const f = (shared as any).markV3SideEffect; if (typeof f === "function") await f(turnId, kind); },
  audit: (data) => prisma.auditLog.create({ data, select: { id: true } }).catch(() => null),
  productTurn: defaultProductTurn,
  storeHosts: (tenantId) => storeHostsFor(tenantId),
  catalogue: (turn, locale) => {
    const t: any = turn;
    if (t?.provider !== "woocommerce" || typeof t.storeUrl !== "string") return null;
    return heldCatalogue(t.storeUrl, locale)?.map((p) => ({ ref: p.id, title: p.name, url: p.permalink, handle: p.slug })) ?? null;
  },
  promotions: (tenantId, conversationId) => webchatPromotionsFor(tenantId, conversationId),
  banners: async (tenantId) => {
    const row = await prisma.knowledgeDocument.findFirst({ where: { tenantId, sourceType: BANNER_SOURCE_TYPE }, orderBy: { updatedAt: "desc" }, select: { content: true } });
    return String(row?.content ?? "");
  },
  storeNames: async (tenantId, turn, locale) => {
    const t: any = turn;
    if (t?.provider !== "woocommerce") return null;
    const conn: any = await loadConnection({ tenantId, slug: "woocommerce" } as any).catch(() => null);
    if (!conn?.credentials) return null;
    const cats = (await wooCategoryNames(conn.credentials, conn.config ?? {}, locale).catch(() => null)) ?? [];
    const titles = typeof t.storeUrl === "string" ? (heldCatalogue(t.storeUrl, locale) ?? []).map((p) => p.name) : [];
    return cats.length || titles.length ? [...cats, ...titles] : null;
  },
  // Shopify's delivery profiles need read_shipping, which the app does not request: none there (the turn says what is
  // known and that the cost shows at checkout).
  shippingRates: async (tenantId, platform) => {
    if (platform !== "woocommerce") return null;
    const conn: any = await loadConnection({ tenantId, slug: "woocommerce" } as any).catch(() => null);
    if (!conn?.credentials) return null;
    const zones = await wooShippingRates(conn.credentials, conn.config ?? {}).catch(() => null);
    return zones ? shippingRatesText(zones) : null;
  },
  overview: async (tenantId, query, locale, ms) => {
    const conn: any = await loadConnection({ tenantId, slug: "woocommerce" } as any).catch(() => null);
    if (!conn?.credentials) return null;
    return wooCategoryOverview(tenantId, conn.credentials, conn.config ?? {}, query, locale, ms);
  },
  siblings: async (tenantId, ids, locale, ms) => {
    const conn: any = await loadConnection({ tenantId, slug: "woocommerce" } as any).catch(() => null);
    if (!conn?.credentials) return null;
    return wooInStockSiblings(tenantId, conn.credentials, conn.config ?? {}, ids, locale, ms);
  },
  videos: (a) => videoPool(a),
  readCatalogue: async (tenantId, turn, locale) => {
    if ((turn as any)?.provider !== "woocommerce") return null;
    const conn: any = await loadConnection({ tenantId, slug: "woocommerce" } as any).catch(() => null);
    if (!conn?.credentials) return null;
    return (await loadWooCatalogue(conn.credentials, conn.config ?? {}, locale))?.map((p) => ({ ref: p.id, title: p.name, url: p.permalink, handle: p.slug })) ?? null;
  },
});

/**
 * The store's own discounts, read on a deal ask (2026-11-30): WooCommerce's coupons, Shopify's code and automatic
 * discounts, as StoreRules. Shaping (promos.ts) decides what of them the turn may see; nothing is filtered here but
 * what is not a discount at all. Empty on any failure.
 */
async function readStoreRules(d: V3Deps, tenantId: string, conversationId: string, platform: "woocommerce" | "shopify"): Promise<StoreRule[]> {
  const call = (toolFunctionName: string, args: Record<string, unknown>) => d.adapter({ tenantId, conversationId, toolFunctionName, args, accessScope: "internal" } as any).catch(() => null);
  const list = (r: any): any[] => (r?.ok && Array.isArray(r.result) ? r.result : []);
  if (platform === "woocommerce") return list(await call("woocommerce.list_coupons", { per_page: 100 })).map((c) => wooRule(c, d.now())).filter((x): x is StoreRule => !!x);
  const [codes, auto] = await Promise.all([call("shopify.list_discounts", { limit: 50 }), call("shopify.list_discounts", { limit: 50, automatic: true })]);
  return [...list(auto).map((x) => shopifyRule(x, true)), ...list(codes).map((x) => shopifyRule(x, false))].filter((x): x is StoreRule => !!x);
}

/** The fixed short line for small talk whose drafts failed: a greeting is greeted, anything else acknowledged. */
export function smallTalkLine(incoming: string, locale: "he" | "en"): string {
  const greet = /^\s*(?:היי+|הי+|שלום|בוקר טוב|ערב טוב|צהריים טובים|אהלן|hello|hi+|hey|good (?:morning|evening))/iu.test(String(incoming ?? ""));
  if (locale === "he") return greet ? "היי, איך אפשר לעזור?" : "בשמחה!";
  return greet ? "Hi, how can I help?" : "You're welcome!";
}
/**
 * A reply in the customer's language (2026-11-25, live-build replay, Tehila: "תודה" -> "אYou're welcome", sent).
 * wrongScript: a Hebrew conversation's reply with no Hebrew word at all and some Latin text, or the other way round.
 * Links and emails do not count. Product names in English inside a Hebrew reply are fine: one Hebrew word is enough.
 */
export function wrongScript(reply: string, locale: "he" | "en"): boolean {
  const t = String(reply ?? "").replace(/https?:\/\/\S+|\S+@\S+/g, " ");
  const heWords = (t.match(/[\u0590-\u05FF]{2,}/g) ?? []).length;
  const enWords = (t.match(/[A-Za-z]{2,}/g) ?? []).length;
  return locale === "he" ? heWords === 0 && enWords > 0 : enWords === 0 && heWords > 0;
}
/**
 * A single letter of the other script glued to the front of a word ("אYou're", "aשלום"): dropped. A Hebrew prefix
 * letter before a Latin name in a Hebrew reply ("בPVC") is Hebrew grammar and stays.
 */
export function withoutStrayLetter(reply: string, locale: "he" | "en"): string {
  const s = String(reply ?? "");
  return locale === "he"
    ? s.replace(/(^|[\s"'(\[])[A-Za-z](?=[\u0590-\u05FF]{2,})/g, "$1")
    : s.replace(/(^|[\s"'(\[])[\u0590-\u05FF](?=[A-Za-z]{2,})/g, "$1");
}
/** A hand-over reason that cites an owner rule ("owner rule 1: ...", as V3_OWNER_HANDOVER_HOW asks). */
const OWNER_RULE_CITED = /\bowner[_\s]+rule:?\s*\d|כלל\s+(?:של\s+)?(?:הבעלים|העסק)\s*\d?/iu;
/** The reason says the rule's condition does not hold (yet): "not met", "not yet", "לא נשלחו", "עדיין לא", "כעת נשלח דגם בלבד". */
const CONDITION_NOT_MET = /\b(?:not|isn['’]t|wasn['’]t|hasn['’]t|haven['’]t|aren['’]t)\s+(?:yet\s+)?(?:been\s+)?(?:met|satisfied|fulfilled|the\s+case|given|sent|provided)\b|\bnot\s+yet\b|(?<![\u0590-\u05FF])(?:לא\s+(?:מתקיים|מתקיימ(?:ת|ים|ות)|התקיים|התקיימ(?:ה|ו)|נשלח(?:ה|ו)?|ניתנ(?:ה|ו)|ניתן|סופק(?:ה|ו)?)|עדיין\s+לא|טרם|(?:כעת|עכשיו|רק)\s+נשלח(?:ה|ו)?[^;.\n]{0,40}בלבד)(?![\u0590-\u05FF])/iu;
export function ownerRuleNotMet(reason: string | null | undefined): boolean {
  const r = String(reason ?? "");
  return OWNER_RULE_CITED.test(r) && CONDITION_NOT_MET.test(r);
}
/** The banned list less what the approved greeting itself says ("היי, איך אפשר לעזור?" holds "איך אפשר לעזור"). */
const MICRO_BANNED = BANNED_HE.filter((b) => !"היי, איך אפשר לעזור?".includes(b));
/**
 * Pushing the customer elsewhere (2026-11-23, prod replay: "אפשר גם לשלוח פנייה דרך עמוד «צור קשר» באתר כדי שנציג
 * יחזור", "שירות הלקוחות זמין בוואטסאפ בלבד"): a pass line too.
 */
const PUSH_BACK = /(?<![\u0590-\u05FF])(?:צור\s+קשר|יצירת\s+קשר|[למב]?שירות\s+(?:ה)?לקוחות|מוקד\s+(?:ה)?שירות|(?:כדי\s+)?ש(?:נציג|נציגה)\s+(?:י|ת)חזור|נציג(?:ה)?\s+(?:י|ת)חזור|(?:י|נ)חזרו\s+אלי(?:ך|כם)|לפנות\s+(?:ל|אל)|תפנו\s+(?:ל|אל)|לשלוח\s+פנייה|טופס\s+(?:ה)?פנייה|מול\s+(?:ה)?עסק|(?:ל)?כתובת\s+(?:ה)?מייל\s+של\s+(?:ה)?עסק|(?:לבדוק|לברר|לפנות|להתקשר|לשאול)[^.!?\n]{0,30}בטלפון[^.!?\n]{0,6}\d{2,3}[-\s]?\d{3})(?![\u0590-\u05FF])|\b(?:contact (?:us|page|form|customer service)|customer service|reach out to)\b/iu;
/** v3's own not-known forms seen on dev and in the prod replay ("לא מופיעות לי שעות", "לא מצוין", "אין לי דרך לוודא"). */
const V3_NOT_KNOWN = /(?<![\u0590-\u05FF])ו?(?:לא\s+מופיע(?:ה|ים|ות)?\s+(?:לי|אצלי|במידע)|לא\s+מצוין|לא\s+מצוינ(?:ת|ים|ות)|לא\s+ידוע|אין\s+לי\s+(?:מידע|פרטים|דרך|אפשרות|זמן|מועד|תאריך|תשובה|עדכון)|אין\s+(?:לנו\s+)?מידע)(?![\u0590-\u05FF])|\b(?:i don'?t have (?:that|this|the) information|not (?:listed|stated|mentioned))\b/iu;
export const V3_TOOL_FLOOR_MS = 3000;
/**
 * The matter handed on in words (Hebrew phrasing, no business named): it must be moved ("צריך להעביר את הבחירה
 * לבדיקה", "אעביר לצוות"), it is checked by the store or the team ("נבדקת בחנות", "נבדק על ידי הצוות"), or the store or
 * the team chooses or checks it ("החנות בוחרת את המשטח", "הצוות יבדוק"). claimsTeam and defersCheck catch the rest.
 */
const PASSES_ON = new RegExp([
  // Moved to a check, the team or the store, whatever is moved ("את הבחירה", "את המידות", nothing): 2026-11-25, replay of
  // e0e49965: "צריך להעביר את המידות לבדיקה" slipped past a fixed noun list.
  "(?:צריך|צריכה|צריכים|יש|נצטרך|אצטרך|אפשר)\\s+להעביר\\s+(?:את\\s+)?(?:[\\u0590-\\u05FF\"׳״']+\\s+){0,2}?(?:ל|אל\\s+)(?:ה)?(?:בדיקה|צוות|חנות|נציג|נציגה|מחלקה)",
  "[וש]?(?:אעביר|נעביר|מעבירה|מעביר|מעבירים)\\s+(?:את\\s+)?(?:[\\u0590-\\u05FF\"׳״']+\\s+){0,2}?(?:ל|אל\\s+)(?:ה)?(?:בדיקה|צוות|חנות|נציג|נציגה)",
  "(?:נבדק|נבדקת|נבדקים|נבדקות|נקבע|נקבעת)\\s+(?:ב|על\\s+ידי\\s+|ע\"י\\s+|אצל\\s+)(?:ה)?(?:חנות|צוות|נציג|נציגה|מחלקה)",
  "[וש]?(?:ה)?(?:חנות|צוות|נציג|נציגה)\\s+(?:[\\u0590-\\u05FF]+\\s+){0,1}?(?:בוחר|בוחרת|בוחרים|יבחר|תבחר|יבחרו|יבדוק|תבדוק|יבדקו|יתאים|תתאים|קובע|קובעת|יקבע|תקבע)",
  // The modal forms (2026-11-25, replay of f5a1c7f2: "...החנות יכולה לבחור את המשטח המתאים לפי המידות... צריך לבדוק").
  "[וש]?(?:ה)?(?:חנות|צוות|נציג|נציגה)\\s+(?:יכול|יכולה|יכולים|תוכל|יוכל|יוכלו|צריך|צריכה|צריכים|אמור|אמורה|אמורים)\\s+(?:ל)?(?:בחור|בדוק|קבוע|התאים|לבחור|לבדוק|לקבוע|להתאים)",
  // A check left to someone, ending its clause: "צריך לבדוק." (not "צריך לבדוק את המידות של המכשיר").
  "(?:צריך|צריכה|צריכים|יש)\\s+(?:עוד\\s+)?לבדוק(?=\\s*(?:[.!…]|$))",
  // Sent or moved to a check, in the passive (2026-11-25: "המידות נשלחו לבדיקת התאמה." beside the line).
  "(?:נשלח|נשלחה|נשלחו|הועבר|הועברה|הועברו)\\s+(?:ל|אל\\s+)(?:ה)?(?:בדיקה|בדיקת|צוות|חנות|נציג|נציגה|מחלקה)",
].map((x) => `(?<![\\u0590-\\u05FF])${x}(?![\\u0590-\\u05FF])`).join("|"), "u");
export const passesOn = (t: string) => PASSES_ON.test(String(t ?? ""));
/** A promise of our own for later ("אחפש", "אבדוק", "אחזור אלייך", "נעדכן", "I'll check"). */
const SELF_PROMISE = /(?<![\u0590-\u05FF])[וש]?(?:אחפש|נחפש|אבדוק|נבדוק|אברר|נברר|אעדכן|נעדכן|אחזור\s+(?:אלי(?:ך|יך|כם))|נחזור\s+(?:אלי(?:ך|יך|כם))|אשלח\s+(?:לך|לכם)\s+(?:בהמשך|אחר\s+כך|מאוחר))(?![\u0590-\u05FF])|\b(?:i(?:'ll| will) (?:look|search|check|get back)|we(?:'ll| will) (?:look|search|check|get back))\b/iu;
/**
 * A check of our own in the present, as the whole statement (2026-11-26, prod Teva: "בודקת אילו אגוזים ופירות יבשים יש
 * כרגע." went out as the reply, and nothing came after). Only a sentence that asks nothing: "מחפשים משהו מסוים?" is
 * a question to the customer, not a promise.
 */
// Any of "רגע", "שנייה", "אני", "עכשיו" in front, more than one too ("רגע, אני בודקת").
const CHECKING_NOW = /^(?:(?:רגע|שנייה|שניה|אני|עכשיו)[,.]?\s+)*(?:בודקת|בודק|בודקים|מחפשת|מחפש|מחפשים|מבררת|מברר|מבררים)(?=\s|$)|^let me (?:check|look)\b|^checking\b/iu;
/**
 * Each clause on its own, not only the sentence's start (2026-11-29, prod Teva: "היי, בודק אם יש לנו לדר בקטלוג." went
 * out and nothing came after; the greeting in front hid the check). A sentence that asks something is never one.
 */
/**
 * A question that offers to search or check instead of doing it (2026-12-04, dev rerun, Strongful c860855f turn 3:
 * "אפשר לחפש לך אחד מהם בשחור?"): the store is searched now, not after a yes.
 */
const OFFERS_SEARCH = /(?<![\u0590-\u05FF])(?:אפשר|רוצה|רוצים|תרצי|תרצה|תרצו|שאני|ש)\s*(?:ש)?(?:לחפש|אחפש|נחפש|לבדוק|אבדוק|נבדוק)(?![\u0590-\u05FF])[^?？.!\n]*[?？]|\b(?:shall|should|can|may)\s+i\s+(?:search|look|check)\b[^?]*\?|\bwant\s+me\s+to\s+(?:search|look|check)\b[^?]*\?/iu;
/**
 * A colour or size called missing from the information (2026-12-04, dev rerun of c5b7daf76, Strongful cb20e368 turn 3:
 * "לגבי הצבע השחור, הוא לא מופיע במידע שמצאתי עבור החלקים העליונים" with no variations read): read them first.
 */
const VARIANT_UNREAD = /(?:צבע|גוון|מידה|מידות|שחור|לבן|בצבע|במידה)[^.!?\n]{0,60}(?:לא\s+(?:מופיע|מופיעה|מופיעים|מצוין|מצוינת|רשום|רשומה)\s+(?:ב|ל)?(?:מידע|פרטים|נתונים)|אין\s+(?:לי\s+)?מידע)|(?:אין\s+(?:לי\s+)?מידע|לא\s+(?:מופיע|מצוין)\s+(?:ב|ל)?(?:מידע|פרטים|נתונים))[^.!?\n]{0,60}(?:צבע|גוון|מידה|מידות|שחור|לבן)|\b(?:colou?r|size)\b[^.!?]{0,60}\b(?:not\s+(?:listed|shown|mentioned)\s+in\s+the\s+(?:info|information|details)|no\s+information)\b/iu;
/**
 * The reply says a product does not come in an option its read options have (2026-12-15, dev demo2 cab59a: "צמיד ה-ME
 * קישורים מופיע בכסף סטרלינג, ולא מופיע בזהב", and its variations were כסף/זהב/זהב ורוד; the title's "כסף סטרלינג" won).
 * The options of this turn's product reads (a variation's option, an attribute's options, a variant's "size / colour"
 * title) beat a material word in a title. Returns the denied options that are in them.
 */
const OPTION_DENIED = /(?:לא\s+(?:מופיע|מופיעה|מופיעים|קיים|קיימת|קיימים|זמין|זמינה|זמינים|מגיע|מגיעה|מגיעים|נמכר|נמכרת|יוצר|מיוצר|מיוצרת)|אין\s+(?:אותו|אותה|אותם|לנו|לו|לה)?)\s*(?:גם\s+)?ב-?([\u0590-\u05FF"'׳״]{2,}(?:\s+[\u0590-\u05FF"'׳״]{2,})?)|\b(?:not\s+(?:available|offered|sold|made)|doesn'?t\s+come|does\s+not\s+come)\s+in\s+([a-z]+(?:\s+[a-z]+)?)/giu;
const escRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * The option lists of this turn's product reads (2026-12-15, demo2 18:50: the search's store text said «מידה: 16 ס"מ,
 * ... · צבע: זהב, זהב ורוד, כסף» and the reply said the gold was not stated): from a product JSON (its attributes'
 * options, its variations' or variants' "size / colour") and from a search summary line (PRODUCT_n: "title" | ...
 * store text: «name: a, b, c · ...»). Only lists of two values or more.
 */
export type ProductOptions = { title: string; options: Array<{ name: string; values: string[] }> };
export function productOptionLists(sourceTexts: string[]): ProductOptions[] {
  const out: ProductOptions[] = [];
  const add = (title: string, name: string, values: string[]) => {
    const v = [...new Set(values.map((x) => String(x ?? "").trim()).filter(Boolean))];
    if (!title || !name || v.length < 2) return;
    let p = out.find((x) => x.title === title);
    if (!p) { p = { title, options: [] }; out.push(p); }
    if (!p.options.some((o) => o.name === name)) p.options.push({ name, values: v.slice(0, 12) });
  };
  const fromJson = (o: any) => {
    if (!o || typeof o !== "object") return;
    if (Array.isArray(o)) { o.forEach(fromJson); return; }
    const title = String(o.name ?? o.title ?? "").trim();
    if (title && Array.isArray(o.attributes)) for (const a of o.attributes) {
      const opts = Array.isArray(a?.options) ? a.options.map(String) : typeof a?.options === "string" ? a.options.split(/,\s*/) : [];
      if (opts.length) add(title, String(a?.name ?? "").trim(), opts);
    }
    const vs = Array.isArray(o.product_variations) ? o.product_variations.map((v: any) => v?.option) : Array.isArray(o.variants) ? o.variants.map((v: any) => v?.title) : [];
    const parts = vs.filter((x: any) => typeof x === "string" && x.includes("/")).map((x: string) => x.split("/").map((y) => y.trim()));
    if (title && parts.length) for (let k = 0; k < Math.max(...parts.map((x: string[]) => x.length)); k++) add(title, `option ${k + 1}`, parts.map((x: string[]) => x[k]).filter(Boolean));
    for (const k of ["result", "products", "items"]) if (o[k]) fromJson(o[k]);
  };
  for (const text of sourceTexts) {
    const t = String(text ?? "");
    const j = t.indexOf("{") >= 0 || t.indexOf("[") >= 0 ? t.slice(Math.min(...[t.indexOf("{"), t.indexOf("[")].filter((x) => x >= 0))) : "";
    try { if (j) fromJson(JSON.parse(j)); } catch { /* not JSON: a summary */ }
    for (const m of t.matchAll(/PRODUCT_\d+:\s*"([^"]+)"[^\n]*?store text:\s*«([^»]*)»/g)) {
      for (const seg of m[2].split(/\s·\s/)) {
        const f = /^([^:]{1,24}):\s*(.+)$/.exec(seg.trim());
        if (f && f[2].includes(",")) add(m[1], f[1].trim(), f[2].split(/,\s*/));
      }
    }
  }
  return out;
}
const optionKey = (w: string) => wordKey(String(w ?? "").replace(HE_PREFIX, ""));
export function deniedOptions(reply: string, sourceTexts: string[]): string[] {
  const out: string[] = [];
  const listed = new Set(productOptionLists(sourceTexts).flatMap((p) => p.options.flatMap((o) => o.values.map((v) => v.trim()))));
  for (const m of String(reply ?? "").matchAll(OPTION_DENIED)) {
    const words = String(m[1] ?? m[2] ?? "").trim().split(/\s+/);
    // The longest leading run that is an option ("זהב ורוד" before "זהב").
    for (let n = words.length; n >= 1; n--) {
      const t = words.slice(0, n).join(" ");
      const e = escRe(t);
      // A JSON string's content, its escaped quotes too ("17 ס\"מ / זהב").
      const c = String.raw`(?:[^"\\]|\\.)*`;
      const inOptions = new RegExp(String.raw`"option"\s*:\s*"${c}(?<![\u0590-\u05FFa-z])${e}(?![\u0590-\u05FFa-z])|"options"\s*:\s*\[[^\]]*"${e}"|"title"\s*:\s*"(?:${c}/\s*${e}\s*(?:/|")|${e}\s*/)`, "iu");
      if (listed.has(t) || sourceTexts.some((x) => inOptions.test(x))) { out.push(t); break; }
    }
  }
  return [...new Set(out)];
}
export const variantUnread = (reply: string) => VARIANT_UNREAD.test(String(reply ?? ""));
export const offersSearch = (reply: string) => OFFERS_SEARCH.test(String(reply ?? ""));
export function selfPromise(reply: string): boolean {
  if (SELF_PROMISE.test(String(reply ?? ""))) return true;
  return (String(reply ?? "").match(/[^.!?？\n]+[.!?？]*/g) ?? []).some((x) => !/[?？]/.test(x) && x.split(/[,،;:]\s*/).some((c) => CHECKING_NOW.test(c.trim())));
}
/**
 * The reply is the bot's previous line again (2026-11-26, prod Teva: "אפשר לכתוב את השאלה?" then "אפשר לכתוב את השאלה
 * כאן?" twice in a row): the same words, punctuation and a trailing "כאן" aside. A short line (under three words) is
 * not judged: "בשמחה!" twice is fine.
 */
export function repeatsPrevious(reply: string, previous: string): boolean {
  const norm = (t: string) => String(t ?? "").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/(?<![\u0590-\u05FF])כאן(?![\u0590-\u05FF])/gu, " ").replace(/\s+/g, " ").trim().toLowerCase();
  const a = norm(reply), b = norm(previous);
  return !!a && !!b && a.split(" ").length >= 3 && a === b;
}
/**
 * The same point said again, in other words (2026-11-29, prod Smoovee: 16 bot turns saying the item "needs a check by
 * the measurements" before the hand-over; the pickup case said "צריך לתאם מראש" six times). Against the bot's last few
 * lines: most of the reply's content words (three letters or more, prefixes off) were already in one of them. A short
 * reply (under five content words) is not judged.
 */
export function repeatsRecent(reply: string, recent: string[]): boolean {
  const words = (t: string) => new Set((String(t ?? "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").match(/[\p{L}\p{N}]+/gu) ?? [])
    .map((w) => (/^[\u0590-\u05FF]/.test(w) && w.length > 4 ? w.replace(/^[והבלמשכ]/, "") : w)).filter((w) => w.length >= 3));
  const a = words(reply);
  if (a.size < 5) return false;
  return recent.some((r) => {
    const b = words(r);
    if (b.size < 5) return false;
    let shared = 0;
    for (const w of a) if (b.has(w)) shared++;
    // Of the reply's own words: a reply that says the earlier line AND something new is not a repeat.
    return shared / a.size >= 0.7;
  });
}
/**
 * The customer asks again what she asked before (2026-11-29, prod replay of 3d518c4c: "which shades does the powder
 * makeup come in" right after the bot had answered the shades): then saying the earlier answer again is the honest
 * reply, and the repeat guard does not hold it back. Most of her message's content words (two at least) are in one of
 * her own last few messages.
 */
export function asksAgain(incoming: string, earlier: string[]): boolean {
  const words = (t: string) => new Set((String(t ?? "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").match(/[\p{L}\p{N}]+/gu) ?? [])
    .map((w) => (/^[֐-׿]/.test(w) && w.length > 4 ? w.replace(/^[והבלמשכ]/, "") : w)).filter((w) => w.length >= 3));
  const a = words(incoming);
  if (a.size < 2) return false;
  return earlier.some((e) => {
    const b = words(e);
    let shared = 0;
    for (const w of a) if (b.has(w)) shared++;
    return shared >= 2 && shared / a.size >= 0.6;
  });
}
/** A word's consonants, Hebrew or Latin, in one alphabet, so "המאסט" and "must" can meet. Vowel letters go. */
const HE_CONSONANT: Record<string, string> = { ב: "b", ג: "g", ד: "d", ז: "z", ח: "k", ט: "t", כ: "k", ך: "k", ל: "l", מ: "m", ם: "m", נ: "n", ן: "n", ס: "s", פ: "p", ף: "p", צ: "s", ץ: "s", ק: "k", ר: "r", ש: "s", ת: "t" };
function consonants(word: string): string {
  const w = word.toLowerCase();
  const c = /[֐-׿]/.test(w)
    ? w.replace(/[֐-׿]/g, (ch) => HE_CONSONANT[ch] ?? "")
    : w.replace(/ph/g, "p").replace(/[ck]h/g, "k").replace(/sh|ts|tz/g, "s").replace(/ck|c|q/g, "k").replace(/[vw]/g, "b").replace(/f/g, "p").replace(/x/g, "ks").replace(/[^bdgklmnprstz]/g, "");
  return c.replace(/(.)\1+/g, "$1");
}
const LATIN_TITLE_STOP = new Set(["with", "have", "from", "your", "this", "that", "kit", "set", "pack", "mini", "size", "new", "the", "and", "for"]);
/**
 * Store products the customer names in Hebrew letters by a Latin word of their title (2026-11-29, prod replay of
 * 3d518c4c, chanivainberger: "מה המאסט הבסיסי?" is the "קיט must have"; the store search for her words found nothing, so
 * the price she asked was handed over as missing). A Latin title word of four letters or more whose consonants are
 * those of one of her Hebrew words (a one-letter prefix off or on). The products in play are not given again.
 */
export function namedAcrossScripts(text: string, catalogue: ShownProduct[], skipRefs: string[] = [], max = 2): ShownProduct[] {
  const hebrew = new Set<string>();
  for (const w of String(text ?? "").match(/[א-ת]{4,}/g) ?? []) {
    for (const v of [w, /^[והבלמשכ]/.test(w) ? w.slice(1) : ""]) {
      const c = consonants(v);
      if (v.length >= 4 && c.length >= 3) hebrew.add(c);
    }
  }
  if (!hebrew.size) return [];
  const skip = new Set(skipRefs.map(String));
  const hits: ShownProduct[] = [];
  for (const p of catalogue) {
    if (hits.length >= max) break;
    if (skip.has(String(p.ref))) continue;
    const latin = (String(p.title ?? "").toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => !LATIN_TITLE_STOP.has(w));
    if (latin.some((w) => { const c = consonants(w); return c.length >= 3 && hebrew.has(c); })) hits.push(p);
  }
  return hits;
}
/** A question that asks her to choose an option ("איזו אפשרות מתאימה לך?", "איזה מהם?", "which one?"). */
const DEAD_CHOICE = /(?<![\u0590-\u05FF])(?:איזו|איזה|אילו)\s+(?:מ?ה?)?(?:אפשרות|אפשרויות|מהם|מהן|מהאפשרויות|מהדגמים|מהמוצרים|דגם|מוצר)[^?？\n]{0,30}[?？]|\b(?:which (?:one|option|of (?:them|these))|what option)\b[^?\n]{0,30}\?/iu;
/** A request to the customer for a detail, without a question mark ("אם תשלח את המידות", "שלחו לי", "אפשר לשלוח"). */
const ASKS_FOR = /(?<![\u0590-\u05FF])(?:(?:אם\s+)?(?:תשלח|תשלחי|תשלחו|תכתוב|תכתבי|תכתבו|תמדוד|תמדדי|תמדדו)|שלח(?:י|ו)?\s+(?:לי|לנו|את)|כתב(?:י|ו)\s+(?:לי|לנו)|אפשר\s+לשלוח|אשמח\s+(?:ש|ל)(?:תשלח|תשלחי|תשלחו|קבל))(?![\u0590-\u05FF])|\b(?:(?:if you )?(?:send|tell) (?:me|us)|please send)\b/iu;
/** An owner_rule hand-over: the business's own rule says a person continues ("owner_rule: ...", "owner rule 3: ..."). */
export function isOwnerRuleHandoff(h: unknown): boolean {
  return /^owner[_ ]rule\b/i.test(String(h ?? "").trim());
}
/** Still collecting what an owner's hand-over rule asks for: this reply asks, and the previous bot line did not ask. */
export function stillCollecting(reply: string, lastBotLine: string): boolean {
  const asks = (x: string) => /[?？]/.test(x) || ASKS_FOR.test(x);
  return asks(String(reply ?? "")) && !asks(String(lastBotLine ?? ""));
}
/** A check we would do, promised ("נוכל לבדוק התאמה", "נבדוק", "אבדוק"): never beside the hand-over line. */
const PROMISES_CHECK = /(?<![\u0590-\u05FF])(?:נוכל|אוכל|נשמח)\s+(?:לבדוק|לברר|להתאים|למצוא|לוודא)|[וש]?(?:נבדוק|אבדוק|נברר|אברר)(?![\u0590-\u05FF])|\b(?:we can check|we(?:'ll| will) (?:check|find))\b/iu;
/** What may stay beside the approved line: a statement, not a question, a request or a promised check. */
/**
 * A detail asked for as advice or an instruction (2026-11-29, prod replay of 3d518c4c, lck9hr: "כדאי לציין את מספר
 * ההזמנה כדי שאפשר יהיה לבדוק את הזכאות." and then the hand-over line): never beside the line, the person asks what
 * they need. Only here, not where a question drops a hand-over: an instruction is not a question.
 */
const ADVISES_ASK = /(?<![\u0590-\u05FF])(?:(?:כדאי|יש|צריך|נא|חשוב)\s+(?:גם\s+)?(?:לציין|לשלוח|לכתוב|לצרף|למסור|לעדכן)|(?:ציינ|צרפ|שלח|כתב)(?:י|ו))(?![\u0590-\u05FF])|\b(?:please (?:include|mention|provide|share)|(?:you should|it(?:'s| is) best to) (?:include|mention|send|provide))\b/iu;
const besideLine = (kept: string) => !/[?？]/.test(kept) && !ASKS_FOR.test(kept) && !ADVISES_ASK.test(kept) && !PROMISES_CHECK.test(kept) && !defersCheck(kept);
/** A clause about cards, pictures or something "below" (never said: the cards are the code's). */
// Our cards, or something "below": never a photo the customer may send ("אפשר לשלוח תמונה של המכשיר"; 2026-11-25, prod:
// the bare "תמונה" cut that clause and sent "או לכתוב את רוחב ועומק הבסיס בס״מ.").
const CARD_TALK = /(?<![\u0590-\u05FF])(?:ה?כרטיס(?:ים|יה|יות)?|בכרטיס(?:ים|יה)?|(?:ה|ב)תמונה\s+(?:ש)?(?:למטה|כאן|המצורפת|שמצורפת)|כאן\s+למטה|למטה)(?![\u0590-\u05FF])|\b(?:card|cards|below|pictured)\b/iu;
/**
 * What a cut leaves that is no sentence (2026-11-25, prod Smoovee: "או לכתוב את רוחב ועומק הבסיס בס״מ.", "אם הוא לא
 * מופיע ברשימה."): it starts with a connector, or it is a lone condition with no main clause.
 */
const CONNECTOR_START = /^(?:או|אבל|אך|אלא|כי|ולכן|וגם|ואז|ושם|or|but|and|because)(?![\u0590-\u05FF\p{L}])/iu;
/**
 * A sentence without its "not stated" clauses ("המידות המדויקות לא מצוינות; התיק מתואר כקומפקטי." keeps "התיק מתואר
 * כקומפקטי."): beside the approved line the hand-over says it (2026-11-25, prod Alea). Null when nothing is left, or a
 * fragment.
 */
export function withoutNotKnown(sentence: string): string | null {
  const t = String(sentence ?? "").trim();
  if (!saysNotKnown(t) && !V3_NOT_KNOWN.test(t)) return t || null;
  // ";" joins two sentences: each stands or goes alone. Within one, a "not stated" clause takes the whole sentence with
  // it (2026-11-25, replay of ed405a6e: a comma cut left "איך עובד הקמפיין.").
  const end = /[.!?]+$/.exec(t)?.[0] ?? ".";
  const parts = t.replace(/[.!?]+\s*$/, "").split(/\s*;\s*/).filter((c) => c && !saysNotKnown(c) && !V3_NOT_KNOWN.test(c));
  const left = parts.length ? `${parts.join("; ")}${end}` : "";
  return left && !isFragment(left) ? left : null;
}
export const isFragment = (sentence: string) => {
  const t = String(sentence ?? "").trim().replace(/^[\s"'״׳(]+/, "");
  if (!t) return true;
  if (CONNECTOR_START.test(t)) return true;
  // "אם ..." / "if ..." with nothing after the condition.
  return /^(?:ו?אם|if)(?![\u0590-\u05FF\p{L}])/iu.test(t) && !/[,،]/.test(t.replace(/[.!?]+$/, ""));
};
/** The reply without its clauses about cards (when no card went with it). Null when nothing would be left. */
export function withoutCardTalk(text: string): string | null {
  const sentences = String(text ?? "").match(/(?:https?:\/\/\S+|[^.!?\n]|(?<=\d)\.(?=\d))+[.!?]*/g) ?? [];
  const kept = sentences.map((sen) => {
    if (!CARD_TALK.test(sen)) return sen.trim();
    const end = /[.!?]+$/.exec(sen.trim())?.[0] ?? ".";
    const parts = sen.replace(/[.!?]+\s*$/, "").split(/,\s*/).filter((c) => !CARD_TALK.test(c));
    const left = parts.length ? `${parts.join(", ").trim()}${end}` : "";
    // What the cut leaves must still be a sentence; a fragment goes whole.
    return left && !isFragment(left) ? left : "";
  }).filter(Boolean).join(" ").trim();
  return kept || null;
}
/**
 * A short reply that names nothing, with no product in the conversation (2026-12-08, prod: "כמה?" was answered with a
 * random product's price): the employee asks what it is about, and no product is read this turn.
 */
/** The unclear-ask note with the question to ask, verbatim, in the conversation's language (dev 3x of 96ed47c98: a
 * paraphrase drifted back to "מה המחיר של איזה מוצר?"). */
export function unclearAskNote(locale: string): string {
  return `${UNCLEAR_ASK_NOTE}\nAsk exactly: "${locale === "he" ? "על איזה מוצר מדובר?" : "Which product do you mean?"}"`;
}
export const UNCLEAR_ASK_NOTE = "## What is the customer asking about?\nTheir message does not say what it refers to, and no product is being discussed. Ask in one short, natural question which product (or which subject) they mean, in their language, the way a person would (\"Which product do you mean?\"). Do not repeat their words back, do not offer a list of choices, and do not guess a product or quote any price.";
/** The catalogue read for a card, at most this long (inside the cards' own wait). */
export const V3_CATALOGUE_READ_MS = 1500;
/** The store-word cue's read of the store's names (the category list is cached; a cold one may miss this turn). */
export const V3_STORE_NAMES_MS = 700;
/** The read of the product a picture matched (below, "the product in her picture"); its own bound. */
export const V3_MATCH_READ_MS = 2500;
/** A medium picture match shows at most this many of its products. */
export const MEDIUM_CARDS_MAX = 3;
/** Each connected store's read of ONE product by its id: the tool and its id argument. A store not listed reads nothing. */
export const PRODUCT_BY_ID: Record<string, { tool: string; arg: string }> = {
  woocommerce: { tool: "woocommerce.get_product", arg: "product_id" },
  shopify: { tool: "shopify.get_product", arg: "product_id" },
  wix: { tool: "wix.get_product", arg: "product_id" },
  konimbo: { tool: "konimbo.get_item", arg: "item_id" },
};

/** A shipping ask, in her words or in the follow-up's folded query ("וכמה עולה משלוח" then "ואם מזמינה בפחות"). */
export const SHIPPING_ASK = /(?<![\u0590-\u05FF])[והבלמש]{0,2}(?:משלוח|משלוחים|שילוח|דמי משלוח|שליח|הובלה)(?![\u0590-\u05FF])|\b(?:shipping|delivery|postage)\b/iu;
/**
 * A short follow-up of the bot's own shipping line (2026-11-29, prod replay of NE'A: "ואם מזמינה בפחות" right after the
 * bot said "free shipping above ₪399"): her words name no shipping, the line she answers does.
 */
export function shippingFollowUp(incoming: string, lastOut: string, shortFollowUp: boolean): boolean {
  const t = String(incoming ?? "").trim();
  const short = t.split(/\s+/).filter(Boolean).length <= 6;
  return short && (shortFollowUp || FOLLOW_UP_OPENER.test(t)) && SHIPPING_ASK.test(String(lastOut ?? ""));
}
/** The platform's own fact, true on every Woo and Shopify store: the cost is calculated at checkout. A source too. */
export const STORE_SHIPPING_FACT = "the shipping cost of an order is calculated by the store and shown at checkout, before paying.";
/** A reel or post the customer shared (the Instagram adapter's placeholder): it cannot be watched here. */
export const SHARED_MEDIA = /^\s*\[Shared (?:reel|post)\b/i;
export const SHARED_MEDIA_NOTE = "## A shared reel or post\nThe customer shared a reel or a post. You cannot watch it or see its picture; you have only its caption, when the message gives one (\"[Shared reel: ...]\"). With a caption: answer from it and the context. Without one: say once, briefly, that you cannot open shared reels or posts here, and ask what they would like to know about it. Never ask about the reel again after that, never pretend to have seen it.";
/**
 * What an Instagram DM refers to, when its picture IS attached to this turn (2026-12-14, Instagram plan B1.4): the
 * brand's story she replied to, her story that mentions the brand, a post or a reel she shared. Model guidance only,
 * never customer copy. Chosen after the images are read (turnImages), so a failed download keeps SHARED_MEDIA_NOTE.
 */
export const IG_CONTEXT_NOTES: Record<"story_reply" | "story_mention" | "post_share" | "reel_share", string> = {
  story_reply: "## She is replying to the business's story\nThe customer's message is a reply to one of the business's Instagram stories; the story's picture is attached. Read her message as being about what the story shows (\"this\", \"it\", \"in black?\" mean the item in it). Answer from the picture, its caption when the line gives one, and the sources. Never claim to know more than the picture and the sources show; when the item cannot be told from the picture, ask her which one.",
  story_mention: "## She mentioned the business in her story\nThe customer mentioned the business in her Instagram story; its picture is attached. Thank her briefly and warmly, and answer about what it shows only if she asks or it is clearly a product of the business. Never claim to know more than the picture shows.",
  post_share: "## A shared post\nThe customer shared an Instagram post; its picture is attached, and its caption when the line gives one (\"[Shared post: ...]\"). Answer about what it shows from the picture, the caption and the sources. Never claim to know more than they show; when the item cannot be told, ask her which one.",
  reel_share: "## A shared reel\nThe customer shared an Instagram reel; its cover picture is attached, and its caption when the line gives one (\"[Shared reel: ...]\"). You see one picture, not the video. Answer from the picture, the caption and the sources, and never claim to have watched it.",
};
/** The igContext kind of this turn's rows whose picture was attached, or null (the first one, oldest first). */
export function attachedIgContext(rows: Array<{ id?: unknown; metadata?: any }>, attached: string[]): keyof typeof IG_CONTEXT_NOTES | null {
  for (const m of rows ?? []) {
    const kind = m?.metadata?.igContext?.kind;
    if (kind in IG_CONTEXT_NOTES && attached.includes(String(m?.id ?? ""))) return kind as keyof typeof IG_CONTEXT_NOTES;
  }
  return null;
}
export const SHIPPING_NOTE = "## A shipping ask\nAnswer it from the sources: the store's shipping rates (each method's cost, and the order amount from which it applies or is free) and what the knowledge says. Give the cost for her case when a source gives it. When no source gives the cost for her case, say what the sources do say (a free-shipping threshold, the methods) and that the exact shipping cost is shown at checkout (Store shipping fact). Never give a threshold or a method alone as if it were the price she asked for, and never hand over only because a shipping cost was asked.";
/** The business's texts say a person or the store picks it, not the bot ("החנות בוחרת את המשטח המתאים", "לא מחשבים מידות לבד"). */
export const STORE_DECIDES = /(?<![\u0590-\u05FF])(?:(?:החנות|הצוות|נציג(?:ה|ים)?|אנחנו|אנו)\s+(?:[\u0590-\u05FF]+\s+){0,2}?(?:בוחר(?:ת|ים)?|יבחר(?:ו)?|תבחר|נבחר|יתאים|תתאים|ממליצ(?:ה|ים))|לא\s+מחשבים\s+(?:[\u0590-\u05FF]+\s+){0,2}?לבד)(?![\u0590-\u05FF])|\b(?:the (?:store|team) (?:picks|chooses|selects|will (?:pick|choose|select)))\b/iu;
/** Measurements given ("38*38", "40 על 30", "35x28"). */
const GAVE_SIZE = /\d+(?:[.,]\d+)?\s*(?:[*xX×]|על)\s*\d+/u;
/** The number pairs a text gives as measurements, order-free ("38*38", "40 על 30", "35×28 ס״מ" -> "28x35"). */
const sizePairs = (t: string) => new Set([...String(t ?? "").matchAll(/(\d+(?:[.,]\d+)?)\s*(?:ס["״']?מ\s*)?(?:[*xX×]|על)\s*(\d+(?:[.,]\d+)?)/gu)].map((m) => [m[1], m[2]].map((x) => x.replace(",", ".")).sort().join("x")));
/** The bot asked for measurements. */
const ASKED_SIZE = /(?:מידות|מידה|רוחב|עומק|אורך|גודל)|\b(?:measure\w*|width|depth|size)\b/iu;
/** A product search that found nothing fitting, said to the customer. */
const NO_MATCH = /(?<![\u0590-\u05FF])(?:לא\s+(?:נמצא|מצאנו|מצאתי)\s+(?:משטח|מוצר|דגם|פריט)?\s*(?:ש)?מתאים|אין\s+(?:לנו\s+)?(?:משטח|מוצר|דגם)\s+(?:ש)?מתאים)/u;
/** Each v3 outbound text: en and em dashes and the non-breaking hyphen become "-" (Omer: no long dashes ever). */
// A dash between words reads as a pause: a comma (2026-12-01, Smoovee replay: "לא צריך לפתוח את האריזה - אפשר לשלוח").
// A range between numbers stays a range ("3-7 ימי עסקים").
// An em or en dash between two words joins two sentences: a comma, never a hyphen that glues them (2026-12-14, test
// org omer1: "מהתמונה—אפשר" went out as "מהתמונה-אפשר"). Between digits it stays a range ("1-5").
export const normaliseOutbound = (t: string) => String(t ?? "").replace(/(?<=[\p{L})"'״׳])\s*[\u2013\u2014]\s*(?=[\p{L}("'])/gu, ", ").replace(/[\u2011\u2013\u2014]/g, "-").replace(/(?<=[\p{L})"'״׳])\s+-\s+(?=[\p{L}("'])/gu, ", ");
/**
 * The reply answers from this turn's sources: with its not-known and pass clauses set aside, at least six words remain,
 * and either a declared claim verified or two of their content words are in a source.
 */
/** A word's stem for this match: one-letter prefixes off, its first three letters (מידות, המידות, מידה -> "מיד"). */
const STEM_STOPS = new Set(["של", "את", "עם", "על", "לא", "יש", "אין", "זה", "זו", "מה", "האם", "איך", "כל", "גם", "רק", "מצוין", "מצוינת", "מצוינות", "מצוינים", "ידוע", "מופיע", "מידע"]);
function askStems(t: string): string[] {
  return (String(t ?? "").match(/[\p{L}]+/gu) ?? []).map((w) => w.toLowerCase()).filter((w) => !STEM_STOPS.has(w)).map((w) => { let x = w; while (/^[והבלמשכ]/.test(x) && x.length > 4) x = x.slice(1); return x; }).filter((x) => x.length >= 3 && !STEM_STOPS.has(x)).map((x) => x.slice(0, 3));
}
/**
 * Omer: information truly missing goes to a person (2026-11-23, correcting the answer-over-hand-over rule). The
 * not-known clause is about what she asked (it shares a stem with her message) and no other sentence of the reply
 * answers that same word: the hand-over stays, beside the answer. "מה המידות של הקייס?" + "המידות לא מצוינות" is a
 * hand-over; "האם המוצרים עמידים?" + "הטינט עמיד. על עמידות הגלוס לא מצוין" is an answer.
 */
/** "Cannot confirm / cannot say" (אי אפשר לאשר, אין לי אפשרות לאשר, can't confirm): no answer, said another way. */
const CANT_CONFIRM = /(?<![\u0590-\u05FF])(?:אי\s+אפשר|לא\s+ניתן|אין\s+(?:לי\s+|לנו\s+)?(?:אפשרות|דרך))\s+ל(?:אשר|ענות|דעת|בדוק|ומר|הגיד)|(?<![\u0590-\u05FF])לא\s+(?:יכול(?:ה|ים)?|נוכל|אוכל)\s+ל(?:אשר|ענות|הגיד|ומר)|\bcan(?:no|')t\s+(?:confirm|say|tell)\b/iu;
const LEAD = /^(?:ו?אז|ולכן|לכן|so|therefore)\s+/iu;
/**
 * Every clause of the reply says only that what was asked is not known or cannot be confirmed (2026-12-08, dev 3x of
 * 2adbccb9d: "אין כאן מידע אם יש משלוחים לחו״ל, אז אי אפשר לאשר זאת כרגע." stood with no hand-over). Omer 23.11:
 * missing information is a real hand-over, never "I don't know" left standing. A question is never this.
 */
/** Claims that state something: a claim whose value only says "not known" answers nothing. */
export function realClaims(claims: unknown): any[] {
  return (Array.isArray(claims) ? claims : []).filter((c: any) => { const v = String(c?.value ?? ""); return !(saysNotKnown(v) || V3_NOT_KNOWN.test(v) || CANT_CONFIRM.test(v)); });
}

export function onlyNotKnown(reply: string): boolean {
  const t = String(reply ?? "");
  if (!t.trim() || /[?？]/.test(t)) return false;
  const clauses = t.split(/[.;,!\n]+/).map((x) => x.trim().replace(LEAD, "")).filter((x) => x && /\p{L}{2,}/u.test(x));
  return clauses.length > 0 && clauses.every((x) => saysNotKnown(x) || V3_NOT_KNOWN.test(x) || CANT_CONFIRM.test(x));
}

export function missingWhatSheAsked(reply: string, incoming: string): boolean {
  const clauses = String(reply ?? "").split(/[.;,!?\n]+/).map((x) => x.trim()).filter(Boolean);
  const nk = clauses.filter((x) => saysNotKnown(x) || V3_NOT_KNOWN.test(x));
  if (!nk.length) return false;
  const asked = new Set(askStems(incoming));
  const answered = new Set(clauses.filter((x) => !nk.includes(x)).flatMap(askStems));
  return nk.some((x) => askStems(x).some((st) => asked.has(st) && !answered.has(st)));
}

/** What a missing FACT is about (a price, a policy, a time): never a variant, always a person (Omer 2026-11-24/25). */
const FACT_ASK = /(?<![\u0590-\u05FF])[והבלמש]?(?:מחיר|מחירים|עולה|עולים|עלות|תשלום|משלוח|משלוחים|מדיניות|החזר|החזרה|החלפה|אחריות|מתי|זמן|זמנים|שעות|שעה|תאריך|מועד|הנחה|הנחות|קופון|מבצע)(?![\u0590-\u05FF])|₪|\b(?:price|cost|shipping|delivery|policy|refund|return|warranty|when|time|hours|date|discount|coupon)\b/iu;
/**
 * The not-stated part is a VARIANT of a product this turn's data has (Omer, 2026-11-25, via the Supervisor: "יש קמח
 * תורמוס במשקל; לבן מתוק לא מופיע אצלנו כרגע" is the answer, with no hand-over; it replaces the 24.11 "שקוף" hand-over
 * for variants): the answered part names a product of the turn's data, and no not-stated clause is about a fact
 * (price, policy, time). A missing fact, or no product named (whether it exists at all), stays a person's.
 */
export function variantAnswered(reply: string, shown: ShownProduct[]): boolean {
  const clauses = String(reply ?? "").split(/[.;,!?\n]+/).map((x) => x.trim()).filter(Boolean);
  const nk = clauses.filter((x) => saysNotKnown(x) || V3_NOT_KNOWN.test(x) || VARIANT_MISSING.test(x));
  if (!nk.length || nk.some((x) => FACT_ASK.test(x))) return false;
  // "Not there" (the data shows what exists, and the asked one is not among it), never "not stated" (the data is silent:
  // "לא מצוין אם יש יותר ממידה אחת" stays a person's, the bubon replay of 2026-11-25).
  if (nk.some((x) => !VARIANT_MISSING.test(x) || NOT_STATED_WORD.test(x))) return false;
  const answered = clauses.filter((x) => !nk.includes(x)).join(". ");
  return !!answered && (shown ?? []).length > 0 && namedByWord(answered, shown).length > 0;
}
const NOT_STATED_WORD = /(?<![\u0590-\u05FF])(?:מצוין|מצוינ(?:ת|ים|ות)|מפורט|מפורטת|ידוע|ידועה)(?![\u0590-\u05FF])|\b(?:stated|listed|mentioned|known)\b/iu;
/** The reply says something is not there ("לא מופיע אצלנו"), not that it is not stated. */
/** The reply says nothing was found or is there (trace only: cards under it are flagged for the ids shadow). */
export const saysNoneFound = (reply: string) => saysNotThere(reply) || V3_NOT_KNOWN.test(reply) || /(?<![\u0590-\u05FF])לא\s+(?:מצאתי|מצאנו|נמצא|נמצאו)(?![\u0590-\u05FF])|\b(?:couldn'?t|could not|didn'?t) find\b|\bnothing (?:came up|found)\b/iu.test(String(reply ?? ""));
export const saysNotThere = (reply: string) => String(reply ?? "").split(/[.;,!?\n]+/).some((x) => VARIANT_MISSING.test(x) && !NOT_STATED_WORD.test(x));
/** "לא מופיע אצלנו", "אין ... ב...", "לא קיים": what a reply says of a variant the data does not have. */
const VARIANT_MISSING = /(?<![\u0590-\u05FF])(?:לא\s+(?:מופיע(?:ה|ים|ות)?|קיים|קיימת|קיימים|קיימות|זמין|זמינה)|אין\s+(?:לנו\s+)?(?:[\u0590-\u05FF]+\s+){0,2}?(?:ב|כרגע))(?![\u0590-\u05FF])/u;

export function groundedAnswer(reply: string, claims: V3Claim[], sources: Map<string, V3Source>): boolean {
  const kept = String(reply ?? "").split(/[.;,!?\n]+/).map((x) => x.trim()).filter((x) => x && !saysNotKnown(x) && !V3_NOT_KNOWN.test(x) && !claimsTeam(x) && !PUSH_BACK.test(x)).join(" ");
  const ws = kept.split(/\s+/).filter(Boolean);
  if (ws.length < 6) return false;
  if ((claims ?? []).some((c) => c.kind !== "action" && !checkClaim(c, sources))) return true;
  const src = [...sources.values()].filter((s) => s.kind !== "tool" || !s.action).map((s) => s.text).join("\n").toLowerCase();
  return ws.map((w) => w.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase()).filter((w) => w.length >= 4).filter((w, i, a) => a.indexOf(w) === i && src.includes(w)).length >= 2;
}
/** A yes, a no, an okay, a number: an answer, never small talk. */
const YES_NO = /^(?:כן|לא|אוקיי?|אוקי|בטח|בסדר|סבבה|נכון|ok(?:ay)?|yes|no|sure|\d+)[\s!.?🙏😊👍]*$/iu;
class CallTimeout extends Error { constructor(ms: number) { super(`the model call ran past ${ms} ms`); this.name = "CallTimeout"; } }
/** The one retry after a timed-out model call: shorter, so the turn still ends inside the worker's clock. */
export const retryCeilingMs = (env: NodeJS.ProcessEnv = process.env) => { const n = Number(env.ENGINE_V3_RETRY_TIMEOUT_MS); return Number.isFinite(n) && n >= 1000 && n <= 30000 ? n : 8000; };
const callCeilingMs = (env: NodeJS.ProcessEnv = process.env) => { const n = Number(env.ENGINE_V3_CALL_TIMEOUT_MS); return Number.isFinite(n) && n >= 1000 && n <= 60000 ? n : 12000; };
class Aborted extends Error { constructor() { super("v3 turn aborted"); this.name = "AbortError"; } }
const WRITE_TOOL = (t: string) => !/(?:^|[._])(?:get|list|search|find|lookup|read|check|fetch|track)[a-z_]*$/i.test(t.split(".").pop() ?? t) && t !== "search_knowledge";

function parseArgs(raw: string | undefined): any { try { return JSON.parse(raw || "{}"); } catch { return null; } }

/** The employee's tool to continue a website chat on WhatsApp (item E). */
export const CONTINUE_ON_WHATSAPP = "continue_on_whatsapp";
export const CONTINUE_ON_WHATSAPP_TOOL = {
  type: "function",
  function: {
    name: CONTINUE_ON_WHATSAPP,
    description: "Continue this website chat on WhatsApp: the business's WhatsApp number sends the customer a message, and the conversation goes on there with everything said here. Call it only after the customer agreed and wrote their phone number.",
    parameters: { type: "object", properties: { phone: { type: "string", description: "The customer's phone number, as they wrote it." } }, required: ["phone"], additionalProperties: false },
  },
};
/** When to offer it, from the employee's setting; the turn context gets it. */
export function continueOnWhatsappNote(s: { when: string; rule?: string }): string {
  const when = s.when === "on_handover" ? "before you hand the conversation to a person, and when the customer wants to go on later"
    : s.when === "custom" && s.rule ? `when this is true: ${s.rule}` : "when the customer asks to talk on WhatsApp or to go on later";
  return `## Continue on WhatsApp\nYou may offer the customer to continue this chat on WhatsApp ${when}. Offer it once; when they agree, ask for their phone number, then call continue_on_whatsapp with it. Say it was sent only after the tool says so.`;
}
async function defaultContinue(a: { tenantId: string; conversation: any; phone: string; consentText: string; locale: "he" | "en"; lane: string }): Promise<ContinueResult> {
  // A replay never sends.
  if (a.lane !== "live") return { outcome: "unavailable" };
  const conv = { id: String(a.conversation.id), tenantId: a.tenantId, channelAccountId: a.conversation.channelAccountId ?? null };
  const config = await websiteChatConfig(conv);
  if (!config) return { outcome: "no_number" };
  return continueOnWhatsapp({ conv, config, mode: "phone", phone: a.phone, consent: { text: String(a.consentText ?? "").slice(0, 300) || "the customer agreed in the chat", source: "ai_employee" }, locale: a.locale });
}

/** Committing the business on a claim: a defect confirmed, a refund / replacement / repair promised. */
const COMMIT_ON_CLAIM = /(?:זה|זהו|מדובר ב|אכן|יש)\s*(?:פגם|מוצר פגום)|(?<![\u0590-\u05FF])(?:נחליף|נזכה|נחזיר לך|נחזיר לכם|נתקן)(?![\u0590-\u05FF])|(?:תקבל|תקבלי|תקבלו)\s+(?:החזר|זיכוי|מוצר חדש|החלפה)|\b(?:we(?:'| wi)ll (?:refund|replace|repair)|it is (?:a )?defect(?:ive)?|you(?:'| wi)ll (?:get|receive) a (?:refund|replacement))\b/i;
export const commitsOnClaim = (reply: string): boolean => COMMIT_ON_CLAIM.test(String(reply ?? ""));

/** A phone number (7+ digits, with spaces, dashes or a +) kept as its last two digits. */
export function maskPhones(t: string | null | undefined): string {
  return String(t ?? "").replace(/\+?\d[\d\s-]{5,}\d/g, (m) => {
    const digits = m.replace(/\D/g, "");
    return digits.length >= 7 ? `***${digits.slice(-2)}` : m;
  });
}
/** A hand-over reason without the customer's phone or name ("the customer" instead; 2026-11-27). */
export function maskPersonal(t: string | null | undefined, names: string[] = []): string {
  let out = maskPhones(t);
  for (const n of names) {
    const w = String(n ?? "").trim();
    if (w.length < 2) continue;
    out = out.replace(new RegExp(`(?<![\\p{L}])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}])`, "gu"), "the customer");
  }
  return out;
}
function maskTracePhones(trace: any, names: string[] = []): any {
  const m = (x: string) => maskPersonal(x, names);
  const t = { ...trace };
  if (typeof t.handoffWhy === "string") t.handoffWhy = m(t.handoffWhy);
  if (t.resolveRound) t.resolveRound = { ...t.resolveRound, why: m(t.resolveRound.why), modelHandoff: t.resolveRound.modelHandoff ? m(t.resolveRound.modelHandoff) : null, ...(t.resolveRound.stillHandoff ? { stillHandoff: m(t.resolveRound.stillHandoff) } : {}), ...(t.resolveRound.handoffDropped ? { handoffDropped: m(t.resolveRound.handoffDropped) } : {}) };
  if (typeof t.ownerRuleNotMet === "string") t.ownerRuleNotMet = m(t.ownerRuleNotMet);
  if (typeof t.handoffDroppedForAnswer === "string") t.handoffDroppedForAnswer = m(t.handoffDroppedForAnswer);
  if (typeof t.handoffDroppedForQuestion === "string") t.handoffDroppedForQuestion = m(t.handoffDroppedForQuestion);
  return t;
}

/** How long a turn may run before a resolve round is no longer tried. */
export const V3_RESOLVE_MAX_MS = 30_000;
/** The sentences of a reply without the ones a style reason quotes ('style: x ("...")'). */
export function withoutStyleSentences(reply: string, failed: any[]): string {
  const quoted = (failed ?? []).map((f: any) => /\("(.+)"\)$/.exec(String(f?.reason ?? ""))?.[1]?.trim()).filter((x): x is string => !!x && x.length >= 2);
  const pieces = (String(reply ?? "").match(/(?:https?:\/\/\S+|[^.!?\n]|(?<=\d)\.(?=\d))+[.!?]*/g) ?? []).map((x) => x.trim()).filter(Boolean);
  return pieces.filter((x) => !quoted.some((q) => x.includes(q.slice(0, 25)))).join(" ").trim();
}
/** A hand-over reason that stands even after a checked draft: the allowed codes, a binding missing fact, the fixed cases. */
export function allowedHandoffReason(h: string, trace: Record<string, any> = {}): boolean {
  // "It goes to the store or the team" is always a real hand-over (Omer 2026-11-23).
  if (trace.damaged || trace.storeDecidesHandoff || trace.edge || trace.transferHandoff || trace.ownerPriceHeld || trace.ownerRuleHeld || trace.onlyNotKnownHandoff || trace.deadEndHandoff || trace.answeredNoHandoff) return true;
  const r = String(h ?? "").trim();
  if (/^missing_fact\b/i.test(r)) return bindingMissingFact(r);
  return ALLOWED_HANDOFF.test(r) || /^nothing known to answer with/.test(r);
}
/** Every failure is about how the reply reads (style lines and the soft voice checks), none about a fact. */
/**
 * The reply's links as every channel opens them: a link with letters outside ASCII (the context gives product links
 * decoded so the model copies them whole; prefetch.ts readableLink) goes out percent-encoded, an already encoded
 * part kept as it is. Nothing else of the text changes.
 */
/** How recent a reply of ours makes a new greeting a repeat: a conversation picked up again a day later may open anew. */
export const V3_REGREET_AFTER_MS = 12 * 60 * 60_000;
/**
 * No greeting opener once we have written in this conversation (2026-11-28, prod, Alea: "היי, איך אפשר לעזור?", then
 * "שלום :) מה תרצו לדעת על האתר? 👋" and "שלום :) מה תרצו לדעת לגבי ההזמנה?" two minutes apart). The opener goes
 * (the style check's own greeting_after_first fix, with the smiley or wave after it); nothing is added. A reply that
 * is only a greeting stays as it is.
 */
export function withoutRepeatedGreeting(reply: string, history: Array<{ direction?: string; createdAt?: unknown }>, now: number): string {
  const t = String(reply ?? "");
  const ours = (history ?? []).filter((m) => m?.direction === "OUTBOUND").map((m) => new Date(m.createdAt as any).getTime()).filter((x) => Number.isFinite(x));
  if (!ours.length || now - Math.max(...ours) > V3_REGREET_AFTER_MS) return t;
  const cut = fixInCode(t, [{ kind: "greeting_after_first" } as any]);
  if (cut === t.trim()) return t;
  const left = cut.replace(/^(?:[\s,!.:;()]|:\)|🙂|😊|👋)+/u, "").trim();
  return left && /[\p{L}\p{N}]/u.test(left) ? left : t;
}
/**
 * The owner's opener on the first reply of a conversation (2026-11-30, Alea: "... עם בוקר טוב , צהריים טובים , ערב טוב
 * או שלום יקירה" and Noa: "לפתוח שיחות כמו היי איזה כיף!! וכדומה" opened none of their first replies). Set in code, not
 * asked of the model again: the opener for this hour goes first; a greeting the draft opened with is replaced, not
 * doubled. A draft that already opens with it stands, and so does one that opens the same way as an example rule's
 * words ("היי ..." for "כמו היי איזה כיף!! וכדומה").
 */
export function withOwnerOpener(reply: string, o: OwnerOpener | null, now: number, timeZone: string): string {
  const t = String(reply ?? "").trim();
  if (!t || !o) return String(reply ?? "");
  const words = openerFor(o, now, timeZone);
  if (opensWith(t, words) || (o.likeThis && opensLike(t, o))) return String(reply ?? "");
  const cut = fixInCode(t, [{ kind: "greeting_after_first" } as any]);
  const rest = cut === t ? t : cut.replace(/^(?:[\s,!.:;()]|:\)|🙂|😊|👋)+/u, "").trim();
  return `${words} ${rest && /[\p{L}\p{N}]/u.test(rest) ? rest : t}`;
}
/** Rows that do not make a conversation started for the opener: a flow step, the system, a broadcast (Alea's flow sends "היי {{first_name}}!" first). */
/** The couriers (business-roles: the integrations that serve shipping). */
export const COURIER_SLUGS: string[] = Object.keys(ROLE_CAPABILITIES).filter((slug) => ROLE_CAPABILITIES[slug].includes("shipping"));
/** A delivery that has not arrived, or where it is ("עדיין לא קיבלתי", "לא הגיע", "איפה החבילה", "מתי יגיע", "where is my order"). */
export const DELIVERY_ASK = /(?<![\u0590-\u05FF])(?:(?:עדיין\s+)?לא\s+(?:קיבלתי|קיבלנו|הגיע|הגיעה|הגיעו)|איפה\s+(?:ה)?(?:חבילה|משלוח|הזמנה|שליח)|מתי\s+(?:יגיע|תגיע|יגיעו|אקבל|נקבל)|מעקב\s+(?:משלוח|הזמנה)|מספר\s+מעקב|סטטוס\s+(?:ה)?(?:משלוח|הזמנה))(?![\u0590-\u05FF])|\b(?:never arrived|hasn'?t arrived|didn'?t arrive|not (?:arrived|received)|where is my (?:order|package|delivery)|tracking)\b/iu;
/** The turn's note for a delivery question with a courier connected: what to look up, in which order, and when a person. */
export const courierNote = (slug: string, phone: string) =>
  `## A delivery question, and the business's courier is connected\nBefore you answer: find the order (the store's order tools, by the number the customer gave or their orders), then the courier's delivery (the ${slug}.* tools with the order number as the reference${phone ? `, the customer's phone ${phone}` : ""} and their name; some couriers' records carry no phone, so the order number and the name are what find them; or the delivery number). With a status or a date from the courier: answer with it, no hand-over. When the courier has no record of the order, or its status is returned, failed or stuck: say what you found AND set handoff to "needs_human_action: ..." in the same reply. Hand over too when neither finds it.`;
/** The courier's answer is no delivery for the customer, or one that went wrong: a person has to act (Omer 2026-11-23). */
const COURIER_WRONG = /(?<![\u0590-\u05FF])(?:הוחזר|הוחזרה|החזרה\s+לשולח|חזר\s+לשולח|נכשל|נכשלה|לא\s+נמסר|לא\s+נמסרה|תקוע|תקועה|בוטל|בוטלה|כתובת\s+שגויה)(?![\u0590-\u05FF])|\b(?:returned|failed|undeliver\w*|stuck|cancell?ed|wrong address)\b/iu;
/** Still waiting at the courier's or the store's end: in the warehouse, not collected yet. */
const COURIER_WAITING = /(?<![\u0590-\u05FF])(?:במחסן|ממתין\s+לאיסוף|ממתינה\s+לאיסוף|ממתין\s+למשלוח|טרם\s+נאסף|טרם\s+נאספה|לא\s+נאסף|לא\s+נאספה|טרם\s+יצא|טרם\s+יצאה)(?![\u0590-\u05FF])|\b(?:in (?:the )?warehouse|awaiting (?:pick-?up|collection)|not (?:yet )?(?:collected|picked up|shipped))\b/iu;
/** A delivery on its way to the customer: the one courier answer a "not arrived" question can take without a person. */
const COURIER_MOVING = /"stage"\s*:\s*"(?:collected|out_for_delivery)"|(?<![\u0590-\u05FF])(?:נאס(?:ף|פה)|יצא(?:ה)?\s+(?:ל)?(?:חלוקה|מסירה|משלוח)|ב(?:דרך|חלוקה)(?:\s+(?:אלי(?:ך|כם|ה)|ללקוח))?|נמצא(?:ת)?\s+(?:אצל\s+)?(?:ה)?שליח\s+(?:ב)?(?:דרך|חלוקה)|בהפצה|במסירה)(?![\u0590-\u05FF])|\b(?:out for delivery|in transit|on (?:its|the) way|with the (?:driver|courier) for delivery)\b/iu;
/** Waiting longer than this many working days after the order (no shipping time stated by the store) is stuck. */
export const WAITING_STUCK_WORKDAYS = 3;
/** Working days from one date to another (Friday and Saturday off, the Israeli week). */
export function workdaysBetween(from: Date, to: Date): number {
  let n = 0;
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  const end = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  while (d.getTime() < end) { d.setUTCDate(d.getUTCDate() + 1); const w = d.getUTCDay(); if (w !== 5 && w !== 6) n++; }
  return n;
}
export function courierLeavesHerStuck(contents: string[], when?: { orderDate?: Date | null; now?: number; deliveryAsk?: boolean }): "no_record" | "went_wrong" | null {
  if (!contents.length) return null;
  // The tool asked for her phone or name: no evidence either way.
  if (contents.some((c) => /pass the customer's phone or name|carry no phone, so a phone cannot find them/.test(c))) return null;
  const empty = (c: string) => /"deliveries"\s*:\s*\[\s*\]/.test(c) || /"found"\s*:\s*false/.test(c);
  if (contents.every(empty)) return "no_record";
  if (contents.some((c) => !empty(c) && COURIER_WRONG.test(c))) return "went_wrong";
  // Still in the warehouse days after the order (2026-11-30, replay of Teva's turn: ordered 18.11, "still in the
  // warehouse" on 30.11 and no hand-over): stuck. A fresh order in the warehouse is a normal answer.
  // On a delivery question (she asks because it is late), a waiting status is stuck, whatever the dates say (2026-11-30,
  // Teva x3 on 6f16496a: "המשלוח עדיין במחסן" twice with no hand-over). Without the ask, the age decides.
  const waiting = contents.some((c) => !empty(c) && COURIER_WAITING.test(c));
  // On a delivery question, only a delivery that is moving (out for delivery, on its way) is an answer; any other
  // status the courier gives (in the warehouse, received, being handled, or "delivered" when she says she does not
  // have it) needs a person. The courier's own words vary, so the rule names the few that are fine, not the many
  // that are not (2026-11-30, Teva x3 on 81b6d6b8: the model said "במחסן" and no waiting word matched the status).
  if (when?.deliveryAsk && contents.some((c) => !empty(c)) && !contents.some((c) => !empty(c) && COURIER_MOVING.test(c))) return "went_wrong";
  // Moving, but long after the order (picked up and still not with her): a person too.
  if (when?.deliveryAsk && when.orderDate && workdaysBetween(when.orderDate, new Date(when.now ?? Date.now())) > WAITING_STUCK_WORKDAYS * 2) return "went_wrong";
  if (waiting && when?.deliveryAsk) return "went_wrong";
  if (waiting && when?.orderDate && workdaysBetween(when.orderDate, new Date(when.now ?? Date.now())) > WAITING_STUCK_WORKDAYS) return "went_wrong";
  return null;
}
/** At most this long for the business core map (part-systems.ts) beside the turn. */
export const V3_CORE_MAP_MS = Number(process.env.V3_CORE_MAP_MS ?? 800);
/** The reply carries this link (its host and path; the link may be decoded or re-encoded on the way). */
export function replySendsLink(reply: string, url: string): boolean {
  try {
    const u = new URL(url);
    const r = String(reply ?? "");
    return r.includes(url) || (r.includes(u.host) && r.includes(u.pathname));
  } catch { return false; }
}
import { orderNumberIn } from "./engine-order-ref";
export { orderNumberIn };
/** A claim about what the courier shows (its tracking, its records, its status). */
export const COURIER_CLAIM = /(?:במעקב(?:\s+(?:ה)?משלוחים)?|אצל\s+(?:חברת\s+)?(?:ה)?שליח(?:ויות|ים)?|בחברת\s+(?:ה)?שליחויות|(?:חברת\s+)?(?:ה)?שליחויות\s+(?:לא\s+)?(?:מציג|מראה|רואה|מופיע)|יצא(?:ה)?\s+למשלוח|נמצא(?:ת)?\s+במחסן|עדיין\s+במחסן|בדרך\s+אלי(?:ך|כם)|נאסף|נאספה|נמסר(?:ה)?\s+ל(?:שליח|חברת))|\b(?:the courier(?:'s)? (?:shows|has no|tracking|record)|out for delivery|in (?:the )?warehouse|picked up by the courier)\b/iu;

/** The order's date from the turn's store read, else the courier row's date. */
export function orderDateOf(storeContents: string[], courierContents: string[], customerSaid = ""): Date | null {
  // The EARLIEST of the store's order date, the date the customer wrote beside the order, and the courier row's date
  // (2026-11-30, replay of Teva's turn: with no order read, the courier's latest scan was taken as the order date and
  // a 12-day-old order looked fresh).
  const dates: Date[] = [];
  for (const c of storeContents) { const m = /"date_created(?:_gmt)?"\s*:\s*"([^"]+)"/.exec(c) ?? /"(?:created_at|createdAt|processed_at)"\s*:\s*"([^"]+)"/.exec(c); if (m && !isNaN(Date.parse(m[1]))) dates.push(new Date(m[1])); }
  for (const c of courierContents) for (const m of c.matchAll(/"(?:date|ExeTime)"\s*:\s*"([^"]+)"/g)) { const v = m[1].replace(" ", "T"); if (!isNaN(Date.parse(v))) dates.push(new Date(v)); }
  const said = customerOrderDate(customerSaid);
  if (said) dates.push(said);
  return dates.length ? new Date(Math.min(...dates.map((d) => d.getTime()))) : null;
}
/** A date the customer wrote beside her order ("ההזמנה מתאריך 18/11/26", "הזמנתי ב-18.11"): dd/mm[/yy]. */
export function customerOrderDate(text: string, now: Date = new Date()): Date | null {
  const t = String(text ?? "");
  const m = /(?:הזמנ\S*|הוזמנ\S*|order\w*)[^.\n]{0,30}?(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?/iu.exec(t);
  if (!m) return null;
  const day = Number(m[1]), month = Number(m[2]);
  let year = m[3] ? Number(m[3]) : now.getUTCFullYear();
  if (year < 100) year += 2000;
  if (!(day >= 1 && day <= 31 && month >= 1 && month <= 12)) return null;
  const d = new Date(Date.UTC(year, month - 1, day, 12));
  // No year given and the date would be ahead: last year.
  if (!m[3] && d.getTime() > now.getTime()) d.setUTCFullYear(year - 1);
  return isNaN(d.getTime()) ? null : d;
}
/** Telling the customer our own lookup failed ("ובדיקת הפרטים נכשלה", "התקבלה שגיאה"): never said; a failed read is no evidence. */
export const TOOL_FAILURE_TALK = /(?<![\u0590-\u05FF])[ושב]?(?:(?:ה)?בדיק(?:ה|ת)\s+(?:\S+\s+){0,2}?נכשל(?:ה)?|נכשל(?:ה)?\s+(?:ה)?בדיקה|התקבלה\s+שגיאה|(?:ה)?שגיאה\s+(?:ב|ב?)(?:בדיקה|מעקב|מערכת|קריאה)|לא\s+הצלחתי\s+(?:לבדוק|לקרוא|למשוך|לאתר)|(?:ה)?מערכת\s+(?:לא\s+(?:עונה|זמינה)|נפלה)|תקלה\s+(?:ב)?(?:מערכת|בדיקה|מעקב))(?![\u0590-\u05FF])|\b(?:the (?:check|lookup|system) failed|an error (?:occurred|came back)|i couldn'?t (?:check|look (?:it )?up|retrieve))\b/iu;
/**
 * The reply itself says a person or a check is needed ("נדרש טיפול", "צריך לטפל", "דורש בדיקה", "needs attention"): with
 * no hand-over nobody is told (2026-11-30, replay of Teva's turn: "ההזמנה עדיין במחסן, ולכן נדרש טיפול." went out).
 */
// "צריך בדיקה לפי המידות" asks the customer for a detail (the measurements): a check "by" something of hers is no
// hand-over, so a check followed by לפי / של / עם / עבור is left out.
export const SAYS_HANDLING_NEEDED = /(?<![\u0590-\u05FF])(?:נדרש(?:ת)?\s+(?:טיפול|בדיקה|התערבות)|דורש(?:ת|ים)?\s+(?:טיפול|בדיקה)|צריך\s+(?:ל)?טפל|צריך\s+(?:טיפול|בדיקה)|יש\s+לטפל|צריכה\s+טיפול|מצריך\s+(?:טיפול|בדיקה))(?![\u0590-\u05FF])(?!\s+(?:לפי|של|עם|עבור)(?![\u0590-\u05FF]))|\b(?:needs? (?:attention|handling|to be (?:handled|checked))|requires? (?:attention|handling|a check))\b/iu;
/** The business's time zone, from its business hours (the zone its people work in); "UTC" when none is set. */
async function tenantTimeZone(tenantId: string): Promise<string> {
  try { return shared.parseBusinessHours(await shared.readDurableSetting(tenantId, "businessHours"))?.timezone || "UTC"; } catch { return "UTC"; }
}
const NOT_A_REPLY = new Set(["flow", "system", "broadcast"]);
export const repliedBefore = (history: Array<{ direction?: string; senderName?: string | null }>) =>
  (history ?? []).some((m) => m?.direction === "OUTBOUND" && !NOT_A_REPLY.has(String(m?.senderName ?? "").trim().toLowerCase()));
/**
 * Our own chat windows (the site widget, the Shopify chat) show a link as the text it is, so there it stays readable
 * (2026-11-29, prod NE'A: the web chat showed "https://chanivainberger.co.il/product/%D7%A1%D7%95..."; Omer: a link
 * the customer can read). Every other channel's app opens only an encoded one.
 */
export const READABLE_LINK_CHANNELS = new Set(["WEBCHAT", "SHOPIFY_LIVE_CHAT"]);
/** A product page's address without its query, fragment, trailing slash or percent-encoding, for comparing. */
const pageKey = (u: string): string => {
  let x = String(u ?? "").trim().replace(/[)\].,!?:;'"׳״]+$/u, "");
  try { x = decodeURI(x); } catch { /* as it is */ }
  return x.replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/^https?:\/\/(?:www\.)?/i, "").toLowerCase();
};
/**
 * The customer's voice fixes of a reply, in code (Supervisor 2026-12-15, the late-match proof):
 * - look-alikes (a medium match) never open with a yes: "כן, זה נראה כמו X או Y" says we have her item;
 * - a past-tense "you" in the singular ("איזה מהם התכוונת?") to a customer whose address is not known: the plural,
 *   as the rest of the reply speaks to her ("התכוונתם");
 * - our own voice in the plural where the turn speaks as "we" ("אנחנו בודקים", then "לא הצלחתי"): "לא הצלחנו".
 */
const YES_OPENING = /^\s*(?:כן|yes|yep|yeah)\s*(?:[,.!:\-–]\s*|\s+(?=[\u0590-\u05FFA-Za-z]))/iu;
export function withoutYesOpening(reply: string): string {
  const t = String(reply ?? "");
  return YES_OPENING.test(t) ? t.replace(YES_OPENING, "") : t;
}
/** Second-person singular past forms that are nothing else (no noun spelled the same), to their plural. */
const YOU_PAST_PLURAL: Record<string, string> = {
  התכוונת: "התכוונתם", חיפשת: "חיפשתם", רצית: "רציתם", ראית: "ראיתם", התעניינת: "התעניינתם", קנית: "קניתם", ביקשת: "ביקשתם", שלחת: "שלחתם", בחרת: "בחרתם",
};
const YOU_PAST = new RegExp(`(?<![\u0590-\u05FF])([וש]?)(${Object.keys(YOU_PAST_PLURAL).join("|")})(?![\u0590-\u05FF])`, "gu");
export function pluralPastYou(reply: string): string {
  return String(reply ?? "").replace(YOU_PAST, (_m, lead: string, w: string) => `${lead}${YOU_PAST_PLURAL[w]}`);
}
/**
 * "לך" in a question to her, when her address is not known: "לכם" (Supervisor 12-15, Omer's retest: "איזו מהן נראית
 * לך?"). Only inside a sentence that asks her (ends in "?"); "לך" elsewhere ("לך ל..." as an order, "שלך") is left.
 */
export function pluralYouInQuestion(reply: string): string {
  return String(reply ?? "").replace(/[^.!?\n]*\?/g, (q) => q.replace(/(?<![\u0590-\u05FF])(ו?)לך(?![\u0590-\u05FF])/gu, "$1לכם"));
}
/** Our own first-person singular past forms, to "we". */
const WE_PAST_PLURAL: Record<string, string> = {
  הצלחתי: "הצלחנו", מצאתי: "מצאנו", בדקתי: "בדקנו", זיהיתי: "זיהינו", ראיתי: "ראינו", חיפשתי: "חיפשנו", הבנתי: "הבנו", שלחתי: "שלחנו", הספקתי: "הספקנו",
};
const WE_PAST = new RegExp(`(?<![\u0590-\u05FF])([וש]?)(${Object.keys(WE_PAST_PLURAL).join("|")})(?![\u0590-\u05FF])`, "gu");
export function ourVoicePlural(reply: string): string {
  return String(reply ?? "").replace(WE_PAST, (_m, lead: string, w: string) => `${lead}${WE_PAST_PLURAL[w]}`);
}
/** The bot's earlier lines speak as "I" (then the follow-up keeps "I"); otherwise "we" is the voice. */
export function speaksAsI(bodies: string[]): boolean {
  const t = bodies.join("\n");
  return /(?<![\u0590-\u05FF])(?:אני|[וש]?(?:בדקתי|מצאתי|הצלחתי|ראיתי|אבדוק|אחפש))(?![\u0590-\u05FF])/u.test(t) && !/(?<![\u0590-\u05FF])(?:אנחנו|בודקים|נבדוק|מצאנו)(?![\u0590-\u05FF])/u.test(t);
}
/** The text holds the product's whole title (one family's titles share most words: a loose match names them all). */
/**
 * The text names a product by its own words (Supervisor 2026-12-15, demo2 web chat: "כבר יש לה צמיד פנדורה?" carded
 * the ME bracelet, "שרשרת עם חריטה" a bracelet with a plate for engraving, "תליון לב עם זרקונים" the bee pendant, and a
 * care answer or a privacy ask carded the product in play). A title's distinctive words are those few of the store's
 * titles carry (df at most DISTINCT_DF); it is named when a sentence of the text holds half of them or more. A sentence
 * that offers to show products, or asks what she has already, names none. A title with none: its full title.
 */
const DISTINCT_DF = 3;
const OFFER_TO_SHOW = /(?:רוצה|רוצים|תרצי|תרצה|תרצו|אפשר)\s+ש(?:אציג|אראה|נציג|נראה|אשלח|נשלח|אחפש|נחפש)|\b(?:want|like)\s+me\s+to\s+(?:show|send|find)|\bshall\s+i\s+show\b/iu;
/** A question about what the customer (or the one the gift is for) has already: it names no store product. */
const OWNS_ASK = /(?<![\u0590-\u05FF])(?:כבר\s+)?יש\s+(?:לה|לך|לו|לכם|לכן)(?![\u0590-\u05FF])|\b(?:do|does)\s+(?:you|she|he|they)\s+(?:already\s+)?(?:have|own)\b/iu;
const HE_PREFIX = /^(?:וה|וב|ול|ומ|וש|שה|שב|של|מה|ו|ה|ב|ל|מ|ש|כ)(?=[\u0590-\u05FF]{2,})/u;
const wordKey = (w: string) => {
  const t = w.toLowerCase().replace(/[׳'`"״]/g, "");
  if (!/[\u0590-\u05FF]/.test(t)) return t;
  return t.replace(/[הת]$/u, "");
};
const titleWords = (t: string) => [...new Set((String(t ?? "").match(/[\p{L}\p{N}׳'"״]+/gu) ?? []).map(wordKey).filter((w) => /[a-z0-9]/i.test(w) ? w.length >= 1 : w.length >= 2))];
export function namesByOwnWords(text: string, title: string, titles: string[]): boolean {
  const df = new Map<string, number>();
  for (const t of titles) for (const w of titleWords(t)) df.set(w, (df.get(w) ?? 0) + 1);
  const ownOf = (t: string) => titleWords(t).filter((w) => (df.get(w) ?? 0) <= DISTINCT_DF);
  const own = ownOf(title);
  if (!own.length) return fullTitleIn(text, title);
  // Clauses of the sentences that do not only offer products or ask what she has.
  const clauses = (String(text ?? "").match(/[^.!?\n]+[.!?]*/g) ?? [])
    .filter((x) => !OFFER_TO_SHOW.test(x) && !(/[?？]/.test(x) && OWNS_ASK.test(x)))
    .flatMap((x) => x.split(/[,;:،]|\s(?:או|or)\s/u));
  // Half its own words or more in one clause ("צמיד טניס" names "צמיד טניס כסף סטרלינג נוצץ"; "תליון לב עם זרקונים"
  // does not name "תליון ציפוי זהב 14K דבורה עם זרקונים"), and no other title fits that clause better ("מומנטס עם
  // סוגר לב ועץ משפחה" names the family clasp, not the halo clasp it shares two words with).
  const hits = (t: string, words: Set<string>) => { const o = ownOf(t); const n = o.filter((w) => words.has(w)).length; return o.length && n >= Math.max(1, Math.ceil(o.length / 2)) ? n : 0; };
  return clauses.some((x) => {
    const words = new Set((x.match(/[\p{L}\p{N}׳'"״]+/gu) ?? []).flatMap((w) => [wordKey(w), wordKey(w.replace(HE_PREFIX, ""))]));
    const mine = hits(title, words);
    return mine > 0 && titles.every((t) => t === title || hits(t, words) <= mine);
  });
}
/**
 * She asks whether a product the turn has read comes in an option its list holds ("יש את צמיד ME קישורים גם בזהב?
 * במידה 17"): the product (named in her message by its own words, else the only one with lists) and the values she
 * asked that the list has.
 */
export function askedOptionsOf(incoming: string, lists: ProductOptions[], titles: string[]): { p: ProductOptions; asked: string[] } | null {
  if (!lists.length || !VARIANT_ASK.test(String(incoming ?? ""))) return null;
  const all = [...new Set([...titles, ...lists.map((l) => l.title)])];
  const named = lists.filter((l) => namesByOwnWords(incoming, l.title, all));
  const p = named.length === 1 ? named[0] : !named.length && lists.length === 1 ? lists[0] : null;
  if (!p) return null;
  const words = new Set((String(incoming).match(/[\p{L}\p{N}׳'"״]+/gu) ?? []).flatMap((w) => [wordKey(w), optionKey(w)]));
  const text = String(incoming);
  const asked = p.options.flatMap((o) => o.values).filter((v) => {
    const vw = (v.match(/[\p{L}\p{N}׳'"״]+/gu) ?? []).map(wordKey);
    if (!vw.length) return false;
    // A number value ("17 ס"מ") by its number; a word value by all its words.
    const num = /^\d+/.exec(v)?.[0];
    return num ? new RegExp(`(?<!\\d)${num}(?!\\d)`).test(text) : vw.every((w) => words.has(w));
  });
  return asked.length ? { p, asked: [...new Set(asked)] } : null;
}
/** The product's options, said from its read, when nothing else could answer (wording pending Omer). */
export function optionsLine(p: ProductOptions, locale: string): string {
  const named = p.options.filter((o) => !/^option \d+$/.test(o.name));
  const opts = (named.length ? named : p.options).map((o) => `${/^option \d+$/.test(o.name) ? "" : `${o.name}: `}${o.values.join(", ")}`).join("; ");
  return locale === "he" ? `${p.title} קיים באפשרויות האלה: ${opts}.` : `${p.title} comes in these options: ${opts}.`;
}
const normTitle = (t: string) => String(t ?? "").replace(/[׳'`"״]/g, "").replace(/\s+/g, " ").trim();
export function fullTitleIn(text: string, title: string): boolean {
  const t = normTitle(title);
  return t.length >= 3 && normTitle(text).includes(t);
}
/**
 * "We don't have it" (2026-12-15, AMITTA prod 12-14 09:42: "לא מצאתי בחיפוש צ׳ארם שמתאים במיוחד למזל שור, לים או לחורף"
 * after searches in English that were throttled, timed out or found the wrong items, for charms the store sells).
 */
const NEG_AVAIL = /(?<![\u0590-\u05FF])(?:אין\s+(?:לנו|אצלנו|בחנות|במבחר|בקטלוג|באתר)|לא\s+(?:מצאתי|מצאנו|מוכרים|מוכרות|מחזיקים|קיימ?(?:ת|ים|ות)?\s+(?:אצלנו|בחנות|בקטלוג|באתר|במבחר)|נמצא(?:ה|ו)?\s+(?:בחנות|בחיפוש|בקטלוג|אצלנו)|מופיע(?:ה|ים|ות)?\s+(?:בין\s+(?:ה)?מוצרים|בחנות|באתר|בקטלוג|במבחר|אצלנו)))(?![\u0590-\u05FF])|\b(?:we\s+(?:don'?t|do\s+not)\s+(?:seem\s+to\s+)?(?:have|carry|sell|stock|offer)|(?:isn'?t|is\s+not|aren'?t|are\s+not)\s+(?:something\s+)?(?:we\s+)?(?:stocked|carried|sold|available)\s+(?:here|in\s+(?:our|the)\s+(?:store|shop))|(?:i|we)\s+(?:couldn'?t|could\s+not|didn'?t|did\s+not)\s+find|(?:not|isn'?t)\s+something\s+we\s+(?:carry|sell)|(?:is\s+)?not\s+(?:in|part\s+of)\s+our\s+(?:store|shop|catalog(?:ue)?|range|products))\b/iu;
export const saysNotCarried = (reply: string) => (String(reply ?? "").match(/[^.!?\n]+[.!?]*/g) ?? []).some((x) => NEG_AVAIL.test(x) && !/במלאי|in\s+stock|out\s+of\s+stock/i.test(x));
/** A store search of the turn, for the per-item rule: its query (and that query in the store's script), and its standing. */
export interface ItemSearch { queries: string[]; state: string }
/** Words that say "not carried" or name the store, never the item. */
const NOT_ITEM = /^(?:לא|אין|לנו|אצלנו|בחנות|החנות|חנות|במבחר|בקטלוג|קטלוג|באתר|מצאתי|מצאנו|בחיפוש|מוכרים|מוכרות|מחזיקים|קיים|קיימת|קיימים|קיימות|מופיע|מופיעה|מופיעים|מופיעות|נמצא|נמצאה|נמצאו|בין|המוצרים|מוצרים|במיוחד|שמתאים|שמתאימה|כרגע|עדיין|גם|או|של|את|עם|הם|היא|הוא|we|don|do|not|have|carry|sell|stock|offer|seem|find|found|could|couldn|didn|did|our|the|store|shop|catalog|catalogue|range|products|in|is|isn|are|aren|any|something|here|currently|right|now)$/i;
const itemWords = (sentence: string) => (String(sentence ?? "").toLowerCase().match(/[\u0590-\u05FF]+|[a-z]+/g) ?? []).filter((w) => !NOT_ITEM.test(w) && (/[a-z]/.test(w) ? w.length >= 3 : w.length >= 2));
const bare = (w: string) => (/^[\u0590-\u05FF]/.test(w) && w.length >= 3 ? w.replace(/^[והבלכמש]/, "") : w);
const sameWord = (a: string, b: string) => { const x = bare(a), y = bare(b); return a === b || x === y || (Math.min(x.length, y.length) >= 4 && (x.startsWith(y) || y.startsWith(x))); };
/**
 * The "not carried" sentences no search about their item backs (Supervisor 12-16, dev web chat c8b99ddf: "מסכת שנורקל
 * לא מופיעה בין המוצרים בחנות" went out with no search for it). Per sentence: a search is about it when a word of its
 * query (or of that query in the store's script) is a word of the sentence's item. It is backed by such a search that
 * came back with results none titled with its words ("miss"); a "hit" contradicts it, and one that did not run or
 * found nothing rules nothing out. A search of a whole mixed message is no search about one item (the caller leaves it out).
 */
export function unbackedNotCarried(reply: string, searches: ItemSearch[], namesReadProduct: (sentence: string) => boolean = () => false): string[] {
  // Not an item at all (a coupon, a code, a discount, shipping), and a variant or another item said beside a product
  // read this turn ("יש קמח תורמוס במשקל, לבן מתוק לא מופיע אצלנו": Omer 25.11, the variant rules answer it).
  const sentences = (String(reply ?? "").match(/[^.!?\n]+[.!?]*/g) ?? []).filter((x) => NEG_AVAIL.test(x) && !/במלאי|in\s+stock|out\s+of\s+stock/i.test(x)
    && !/(?<![\u0590-\u05FF])[והבל]?(?:קופון|קוד|הנחה|הנחות|משלוח|משלוחים|מבצע)|\b(?:coupon|code|discount|shipping|promo)/iu.test(x) && !namesReadProduct(x));
  return sentences.filter((x) => {
    const items = itemWords(x);
    const about = searches.filter((s) => s.queries.some((q) => (String(q ?? "").toLowerCase().match(/[\u0590-\u05FF]+|[a-z]+/g) ?? []).some((w) => items.some((it) => sameWord(it, w)))));
    if (!about.length || about.some((s) => s.state !== "miss")) return true;
    return false;
  }).map((x) => x.trim());
}
/** The reply without its "we don't have" sentences. */
export const withoutNotCarried = (reply: string) => (String(reply ?? "").match(/(?:https?:\/\/\S+|[^.!?\n]|(?<=\d)\.(?=\d))+[.!?]*/g) ?? []).map((x) => x.trim()).filter((x) => x && !(NEG_AVAIL.test(x) && !/במלאי|in\s+stock|out\s+of\s+stock/i.test(x))).join(" ").trim();
/** The business's rules speak of a damaged item: its warranty, a repair, a defect (Hebrew or English). */
const RULES_DAMAGE = /(?<![\u0590-\u05FF])(?:ה|ב|ו|ל|של)?(?:אחריות|תיקון|תיקונים|לתקן|נשבר|נשברה|שבור|שבורה|פגום|פגומה|פגם|פגמים|תקלה|תקלות)(?![\u0590-\u05FF])|\b(?:warrant(?:y|ies)|repairs?|damaged?|broken|defect(?:s|ive)?|faulty)\b/iu;
/** Harm beyond the break itself (an injury, fire, smoke...): the safety words with "broken" and "defective" taken out. */
const BREAK_WORDS = /(?<![\u0590-\u05FF])[וש]?(?:נשבר|נשברה|נשברו|פגום|פגומה|פגומים)(?![\u0590-\u05FF])|\b(?:broke|broken|defective)\b/giu;
export const harmBeyondBreak = (inbound: string[]) => safetyCase(inbound.map((t) => String(t ?? "").replace(BREAK_WORDS, " ")));
export const rulesCoverDamage = (rulesText: string | null | undefined) => RULES_DAMAGE.test(String(rulesText ?? ""));
/** The late follow-up's fixed ask when the check found nothing sure and no draft could go (pending Omer's wording). */
export const LATE_ASK_LINE = {
  he: "לא הצלחנו לזהות בוודאות מהתמונה. אפשר לשלוח לנו את שם הפריט או קישור אליו?",
  en: "We couldn't tell the item for sure from the picture. Could you send us its name or a link to it?",
} as const;
/**
 * The checking reply, in Omer's wording (2026-12-15): "שנייה, כבר מוצאים לכם את {item}", {item} a short noun phrase for
 * what is in the picture ("החולצה הזאת", "הג׳קט הזה"), "זה" when it cannot be told. Anything else the model wrote
 * becomes the "זה" form. English keeps the model's line.
 */
const CHECKING_HE = /^שנייה, כבר מוצאים לכם את (?:[\u0590-\u05FF׳"'-]+\s?){1,4}[.!]?$/u;
export function checkingLine(reply: string, locale: string): string {
  const t = String(reply ?? "").trim();
  if (locale !== "he") return t;
  return CHECKING_HE.test(t) ? t : "שנייה, כבר מוצאים לכם את זה";
}
/** The reply without the links of the products its cards show (each card carries its own); a colon left before a cut
 * link goes too. Links of anything else stay. */
export function withoutCardLinks(reply: string, cards: Array<{ messageType?: string; metadata?: unknown }>): { text: string; dropped: number } {
  const carded = new Set<string>();
  for (const c of cards) {
    if (!/product/i.test(String(c?.messageType ?? ""))) continue;
    for (const u of JSON.stringify(c?.metadata ?? {}).match(/https?:\/\/[^"\s\\]+/g) ?? []) if (/\/products?\//i.test(u)) carded.add(pageKey(u));
  }
  if (!carded.size) return { text: reply, dropped: 0 };
  let dropped = 0;
  const text = reply.replace(/\s*[:：]?\s*(https?:\/\/[^\s<>"]+)/g, (all, url: string) => {
    if (!carded.has(pageKey(url))) return all;
    dropped++;
    return " ";
  }).replace(/[ \t]{2,}/g, " ").replace(/ +([.!?,])/g, "$1").trim();
  return text ? { text, dropped } : { text: reply, dropped: 0 };
}

export function outboundLinks(text: string, channel: unknown): string {
  return READABLE_LINK_CHANNELS.has(String(channel ?? "").toUpperCase()) ? readableLinks(String(text ?? "")) : encodedLinks(text);
}
export function encodedLinks(text: string): string {
  return String(text ?? "").replace(/https?:\/\/[^\s<>"'`]+/giu, (u) => {
    if (!/[^\x00-\x7F]/.test(u)) return u;
    const tail = /[.,!?;:…»"'*_~)\]]+$/u.exec(u)?.[0] ?? "";
    const core = tail ? u.slice(0, -tail.length) : u;
    let d = core;
    try { d = decodeURI(core); } catch { d = core; }
    try { return encodeURI(d) + tail; } catch { return u; }
  });
}
/** The products a product read returned this turn ({ ok, result: [...] } from list/search/get product tools). */
export function productsFromRecords(records: Array<{ tool: string; outcome?: string; content?: string }>): ShownProduct[] {
  const out: ShownProduct[] = [];
  for (const r of records ?? []) {
    if (r?.outcome !== "ok" || !/(?:list_products|search_products|get_product)$/.test(String(r.tool ?? ""))) continue;
    let parsed: any = null;
    try { parsed = JSON.parse(String(r.content ?? "")); } catch { continue; }
    for (const p of itemsOf(parsed)) {
      const title = String(p?.name ?? p?.title ?? "").trim();
      if (title && p?.id != null) out.push({ ref: String(p.id), title, url: typeof p?.permalink === "string" ? p.permalink : typeof p?.url === "string" ? p.url : null, handle: typeof p?.slug === "string" ? p.slug : typeof p?.handle === "string" ? p.handle : null });
    }
  }
  return out;
}

/**
 * A failed check that may cost the turn a hand-over (Omer, 2026-12-06: "better a mistake from too little control than
 * control that blocks correct answers"): an invented fact that matters. A price, stock, order status or done-action
 * nothing backs (declared or not), a material the data contradicts, a promise of a time or visit nothing backs, a
 * promotion or a link no source gives, and a reply that leaks a source id or is in another script. Everything else (the
 * length, naming the product by its own name, asking again for what the card holds, a general fact or a computed or
 * image-read one, a service line no source states) is never a hand-over: after the one re-ask the best draft goes.
 */
export function bindingFailure(f: { claim?: { kind?: string } | null; reason?: string }): boolean {
  const r = String(f?.reason ?? "");
  if (f?.claim && ["price", "stock", "status", "action"].includes(String(f.claim.kind))) return true;
  return /^the reply states an? (?:price|stock|status) it did not declare|^the material the reply states is not the one|^the reply says the store does not have|^the reply says something was done, and no tool did it|^the reply states a commitment|^the reply states a promotion|^the reply states a link|^style: (?:source leak|foreign script)/.test(r);
}
/** A draft that may go out as it is: it failed, but on nothing binding. */
export function sendableDespite(v: { ok: boolean; failed: any[] }): boolean {
  return !v.ok && v.failed.length > 0 && !v.failed.some((f: any) => bindingFailure(f));
}

export function styleOnlyFailure(v: { failed: any[] }): boolean {
  return v.failed.length > 0 && v.failed.every((f: any) => !f.claim && /^style:|far longer than this business writes|opens a conversation with a greeting|repeats your previous message|promises to search, check or come back|asks which option fits but names none|copies one of the business's example replies|asks again for what the customer cannot give|names a product with words its data does not have|counts the store's products from one search|the card already holds|says again what you already told the customer|says the team or a person will check/.test(String(f.reason ?? "")));
}
/** A missing fact the business would be bound by: a price, a policy, a date or time, stock, an order, a commitment. */
const BINDING_FACT = /price|cost|₪|מחיר|עלות|policy|מדיניות|refund|return|exchange|החזר|החלפ|warranty|אחריות|shipping|delivery|משלוח|deliver|date|time|hours|when|תאריך|מתי|שעות|stock|in stock|availability|available|מלאי|זמין|order|הזמנה|discount|coupon|הנחה|קופון|guarantee|commit|התחייב/i;
export const bindingMissingFact = (reason: string): boolean => BINDING_FACT.test(String(reason ?? "").replace(/^missing_fact:\s*/i, ""));

/** A hand-over for something not found (not the customer asking for a person, not an action, not an owner rule). */
export function factHandoff(h: string | null | undefined): boolean {
  const r = String(h ?? "").trim();
  return !!r && !/^(?:person_requested|needs_human_action|owner[_ ]rule)\b|^owner rule \d/i.test(r);
}
/** How recent her previous message makes a short message a follow-up of it. */
export const V3_FOLLOW_UP_MS = 30 * 60_000;
const FOLLOW_UP_OPENER = /^(?:ו(?:מתי|איפה|מה|כמה|איך|האם|יש|למה|מי|אם)(?![\u0590-\u05FF])|(?:אז|וגם|גם)(?![\u0590-\u05FF])|and\b|also\b|so\b|what about\b)/iu;
const FOLLOW_UP_POINTER = /(?:^|[^\p{L}])(?:זה|זאת|הוא|היא|הם|אותו|אותה|שלו|שלה|it|that|this|they|them)(?=$|[^\p{L}])/iu;
/**
 * The search words for a short follow-up (2026-11-29, prod Amazonas: "ומתי נפתח?" right after "מה הכתובת של החנות"
 * searched the knowledge for "ומתי נפתח?" alone, found no hours, and was handed over): her previous message, when it
 * is recent and the new one is a short follow-up of it (opens with "and", points back, or has no cue of its own), goes
 * in front of it. For the knowledge search only; the store is searched for her own words.
 */
export function standaloneQuery(incoming: string, history: Array<{ direction?: string; body?: unknown; createdAt?: unknown }>, now: number, shortFollowUp = false): string {
  const t = String(incoming ?? "").trim();
  if (!t || t.split(/\s+/).filter(Boolean).length > 4) return t;
  if (!shortFollowUp && !FOLLOW_UP_OPENER.test(t) && !FOLLOW_UP_POINTER.test(t)) return t;
  const prev = (history ?? []).filter((m) => m?.direction === "INBOUND" && String(m.body ?? "").trim() && String(m.body ?? "").trim() !== t && /\p{L}{2,}/u.test(String(m.body ?? "").replace(/\[[^\]]*\]/g, " "))).at(-1);
  if (!prev) return t;
  const at = new Date(prev.createdAt as any).getTime();
  if (!Number.isFinite(at) || now - at > V3_FOLLOW_UP_MS) return t;
  return `${String(prev.body).trim()} ${t}`.slice(0, 400);
}

/** A hand-over reason that is allowed as it stands (the prompt's codes, and the code's own fixed cases). */
const ALLOWED_HANDOFF = /^(?:person_requested|needs_human_action|missing_fact|owner[_ ]rule)\b|^owner rule \d/i;
/** Whether a hand-over should first get a resolve round: not an allowed reason, not a damaged item, not the business
 * picking the fit, not an edge (an outside rule's own hand-over). */
/** A product fact the store's catalogue holds: its price or stock. */
const PRODUCT_FACT = /price|cost|₪|מחיר|עלות|כמה\s+עול|stock|in stock|available|availability|מלאי|זמין/i;
/** A product tool the model called this turn (a search, a list, one product, its variations). */
export const productToolCalled = (tools: unknown) => Array.isArray(tools) && tools.some((t: any) => /(?:^|\.)(?:search_products|list_products|get_product|list_product_variations|search_catalog|products?_search)\b/i.test(String(t?.tool ?? "")));
export function resolvableHandoff(handoff: string | null, trace: Record<string, any> = {}): boolean {
  if (!handoff) return false;
  if (trace.damaged || trace.storeDecidesHandoff || trace.edge || trace.resolveRound || trace.ownerPriceHeld || trace.ownerRuleHeld) return false;
  const h = String(handoff).trim();
  // An owner rule for information not found (2026-12-05, Omer: search before "don't know"): the round runs like a
  // missing fact's, and the rule's hand-over stands only when the model still hands over after it.
  if (notFoundHandover(h, Array.isArray(trace.notFoundRules) ? trace.notFoundRules : [])) return true;
  // A missing_fact the business is not bound by (a country of origin, which shade is which) is resolved first:
  // what is known, that this detail is not listed, the closest or a question (2026-11-27, prod replay).
  // A shipping cost on a store is never missing: the checkout shows it (SH2), so the turn gets its round (2026-11-29,
  // prod replay of NE'A: "the price below ₪399 is not stated" was handed over with the checkout fact unused).
  if (/^missing_fact\b/i.test(h) && trace.shippingAsk && /משלוח|לשלוח|שולח|shipping|ship|deliver/i.test(h)) return true;
  // A product's price or stock "missing" on a store the model never searched with a tool this turn (2026-12-03, b8ad
  // replay, Amazonas: "the price of scoops is not in the context or the search", after the knowledge search alone): the
  // round runs, and its instruction says to search the store again with other words. The prefetch's one literal search
  // is not a look.
  if (/^missing_fact\b/i.test(h) && trace.storeProducts && !productToolCalled(trace.tools) && PRODUCT_FACT.test(h)) return true;
  // A knowledge search that timed out this turn found nothing and ruled nothing out (2026-12-03, replay of 311162152):
  // a missing fact after it gets the round.
  if (/^missing_fact\b/i.test(h) && Array.isArray(trace.tools) && trace.tools.some((t: any) => t?.tool === "search_knowledge" && t?.outcome === "timeout")) return true;
  if (/^missing_fact\b/i.test(h)) return !bindingMissingFact(h);
  return !ALLOWED_HANDOFF.test(h);
}
/**
 * A hand-over a tool result asks for: an ok read whose result carries `"handoff": "needs_human_action: ..."`
 * (monday.order_status when nothing about the customer's order may be said). Only that allowed code, never free text.
 */
export function toolHandoffOf(records: Array<{ outcome?: string; content?: unknown }>): string | null {
  for (const r of records) {
    if (r.outcome !== "ok") continue;
    // Plain or once more JSON-escaped (a result nested as a string).
    const m = /\\?"handoff\\?"\s*:\s*\\?"(needs_human_action:[^"\\]{1,200})/.exec(String(r.content ?? ""));
    if (m) return m[1];
  }
  return null;
}
/** What the model is told in the resolve round: the reason, and how to resolve instead. */
export function resolveInstruction(why: string, partLeft = false): string {
  return (partLeft
    ? `Not sent: the reply answers only part of what the customer asked, and you wanted to hand over the rest (${why.slice(0, 200)}). Answer the whole of it. `
    : `Not sent: this reply would hand the customer to a person (${why.slice(0, 200)}). `) + "Your goal is to resolve what the customer asked. " +
    "Instead: search again with other words (the product or knowledge tools) when something was not found; when the closest product is obviously what " +
    "the customer means, name it and answer from its data (price, unit, stock); when it is not there, say so and name the closest that are; give the " +
    "part the context does answer; when you need one detail to answer, ask for it. Write it in the customer's language, as a direct answer, never " +
    "saying it still has to be checked or that someone will get back. Set handoff only with one of its allowed codes, when that is really true.";
}

/** An ask about the business itself: its hours, being open, its address or how to get there, a visit, its phone. */
export const BUSINESS_FACTS_ASK = /(?<![\u0590-\u05FF])[והבלמש]{0,2}(?:שעות|שעה|פתוחים|פתוח|פתוחה|נפתח|נפתחים|נסגר|סגורים|סגור|כתובת|מיקום|איפה\s+(?:אתם|נמצאים|החנות|העסק)|להגיע|לבוא|לקפוץ|לבקר|ביקור|חנות\s+פיזית|טלפון)(?![\u0590-\u05FF])|\b(?:hours|open|opening|closed?|address|located|location|visit|come (?:by|over|to the (?:shop|store))|phone)\b/iu;
/** The words the business's contact facts are written in, searched beside the customer's own. */
/** The kind of a variation attribute by its name: a colour, a size, or not known. */
const COLOUR_ATTR = /צבע|גוון|colou?r|shade/iu;
const SIZE_ATTR = /מידה|מידות|גודל|size/iu;
const attrKind = (name: unknown): "colour" | "size" | null => (COLOUR_ATTR.test(String(name ?? "")) ? "colour" : SIZE_ATTR.test(String(name ?? "")) ? "size" : null);
/** A size asked about ("יש במידה M?", "size L?"). */
const SIZE_ASK = /(?<![\u0590-\u05FF])[ובה]?(?:מידה|מידות|במידה|מידת)(?![\u0590-\u05FF])|\b(?:sizes?|XXS|XS|S|M|L|XL|XXL)\b/gu;
/** What her colour or size ask is about: a size, a colour (any other variant word), or both. */
export function variantAskKinds(incoming: string): Array<"colour" | "size"> {
  const t = String(incoming ?? "");
  if (!VARIANT_ASK.test(t)) return [];
  const kinds: Array<"colour" | "size"> = [];
  if (new RegExp(SIZE_ASK.source, "u").test(t)) kinds.push("size");
  if (VARIANT_ASK.test(t.replace(SIZE_ASK, " "))) kinds.push("colour");
  return kinds;
}
/**
 * The option values (a colour, a size) of the product variations a tool read this turn, with the attribute's kind when
 * its name tells it: WooCommerce's attributes as an object ({ Color: "Black" }) or a list ([{ name, option }]), and the
 * option1..3 / selectedOptions of other stores. With kinds, only values of those kinds (or of an unnamed attribute).
 */
export function variationValues(records: Array<{ tool?: string; outcome?: string; content?: unknown }>, kinds?: Array<"colour" | "size">): string[] {
  const out = new Set<string>();
  const add = (v: unknown, name: unknown) => {
    const t = typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
    if (!t || t.length > 40) return;
    const k = attrKind(name);
    if (kinds && k && !kinds.includes(k)) return;
    out.add(t);
  };
  for (const r of records ?? []) {
    if (r?.outcome !== "ok" || !/(?:list_product_variations|product_variants?|get_variants?)$/.test(String(r.tool ?? ""))) continue;
    let j: any;
    try { j = JSON.parse(String(r.content ?? "")); } catch { continue; }
    for (const it of itemsOf(j) as any[]) {
      const a = it?.attributes;
      if (Array.isArray(a)) for (const x of a) add(x?.option ?? x?.value, x?.name);
      else if (a && typeof a === "object") for (const [k, v] of Object.entries(a)) add(v, k);
      for (const k of ["option1", "option2", "option3"]) add(it?.[k], null);
      if (Array.isArray(it?.selectedOptions)) for (const x of it.selectedOptions) add(x?.value, x?.name);
    }
  }
  return [...out];
}
/** The sentence names one of the values as a whole word (any case). */
export function namesValue(sentence: string, values: string[]): boolean {
  const t = ` ${String(sentence ?? "").toLowerCase()} `;
  return values.some((v) => {
    const w = v.toLowerCase();
    const i = t.indexOf(w);
    if (i < 0) return false;
    const ok = (c: string) => !/[\p{L}\p{N}]/u.test(c);
    // A Hebrew prefix letter may lead it ("במוקה", "והשחור").
    const before = (k: number) => ok(t[k - 1] ?? " ") || (/[ובהלמש]/.test(t[k - 1] ?? "") && ok(t[k - 2] ?? " "));
    for (let k = i; k >= 0; k = t.indexOf(w, k + 1)) if (before(k) && ok(t[k + w.length] ?? " ")) return true;
    return false;
  });
}
/** Her need or an ask to see: a preference verb, or a see/show word. */
export const NEED_OR_SEE = /(?<![\u0590-\u05FF])[ו]?(?:אוהבת|אוהב|אוהבים|מחפשת|מחפש|מחפשים|רוצה|רוצים|מעדיפה|מעדיף|בא\s+לי|מתאים\s+לי|לראות|תראי|תראו|תראה|הראי|להראות|להציג|תציגי|תציגו|תשלחי|תשלחו)(?![\u0590-\u05FF])|\b(?:looking\s+for|i\s+(?:like|love|want|prefer)|show\s+me|can\s+i\s+see|see\s+(?:some|the))\b/iu;
/** A question about a size or a colour ("יש במידה M?", "באיזה צבעים?"). */
export const VARIANT_ASK = /(?<![\u0590-\u05FF])[ובה]?(?:מידה|מידות|במידה|מידת|צבע|צבעים|בצבע|גוון|גוונים|שחור|שחורה|לבן|לבנה|חום|חומה|אדום|אדומה|כחול|כחולה|ירוק|ירוקה|ורוד|ורודה|אפור|אפורה|סגול|סגולה|צהוב|צהובה|כתום|כתומה|בז׳|בז'|נוד|זית|בורדו|מוקה|תכלת|קרם|זהב|בזהב|וזהב)(?![\u0590-\u05FF])|\b(?:size|sizes|colou?rs?|gold|silver|black|white|brown|red|blue|green|pink|grey|gray|beige|navy|XXS|XS|S|M|L|XL|XXL)\b/u;
export const BUSINESS_FACTS_QUERY = "סניפים שעות פתיחה שעות פעילות כתובת יצירת קשר טלפון opening hours branches address contact";
/** Her search and the business-facts search, merged: the facts' best two sources first, each source once (by title). */
export async function withBusinessFacts(q: string, search: (q: string) => Promise<string>, factsSearch?: (q: string) => Promise<string>): Promise<string> {
  const safe = (f: (q: string) => Promise<string>, x: string) => Promise.resolve().then(() => f(x)).then((v) => String(v ?? ""), () => "");
  const [mine, facts] = await Promise.all([safe(search, q), safe(factsSearch ?? search, BUSINESS_FACTS_QUERY)]);
  const split = (t: string) => String(t ?? "").split(/^(?=### Source \d+: )/m).filter((x) => /^### Source \d+: /.test(x));
  const title = (x: string) => x.slice(0, x.indexOf("\n") < 0 ? x.length : x.indexOf("\n")).replace(/^### Source \d+: /, "").replace(/\s*\(weak match[^)]*\)\s*$/, "").trim();
  const seen = new Set<string>();
  // Three from the dedicated facts search (one per document already), two from a plain search.
  const out = [...split(facts).slice(0, factsSearch ? 3 : 2), ...split(mine)].filter((x) => { const k = title(x); if (seen.has(k)) return false; seen.add(k); return true; });
  return out.length ? out.join("") : mine;
}

/** The customer's line beside a partial answer whose rest went to the team (B; Omer approved the copy 2026-12-15). */
export const TEAM_ASK_LINE = { he: "על שאר השאלה נענה לכם כאן בהקדם.", en: "We'll answer the rest of your question here soon." } as const;
/** B's switch: on unless ENGINE_V3_TEAM_ASK=off. */
export const teamAskOn = (env: NodeJS.ProcessEnv = process.env) => String(env.ENGINE_V3_TEAM_ASK ?? "").toLowerCase() !== "off";

/** The turn's note on an account with no person (mode "none"). */
export const NO_PERSON_NOTE = "## No person on this chat (the business's setting)\nNobody from the team answers this chat. Never offer, promise or mention a person, a representative, a call or the team, and never set handoff. Answer from what you have; when you cannot, say so plainly in one sentence.";

/**
 * The order the pair check read, as a source the model cites (live test 2026-12-15: in a note only, its facts named no
 * source and the claim check handed the turn over). Personal details are already out (orderForModel). Adds to pf.
 */
export const PAIR_ORDER_SOURCE = "PO1";
export function withPairOrder(pf: { blocks: any[]; sources: Map<string, V3Source> }, g: PairGate): any[] {
  const order = g.kind === "matched" ? (g as any).order : null;
  if (!order || pf.sources.has(PAIR_ORDER_SOURCE)) return pf.blocks;
  pf.blocks.push({ id: PAIR_ORDER_SOURCE, title: `The customer's order ${(g as any).ref}, checked with the phone or email used on it (personal details removed)`, text: String(order) });
  pf.sources.set(PAIR_ORDER_SOURCE, { id: PAIR_ORDER_SOURCE, kind: "order", text: String(order) });
  return pf.blocks;
}

export async function runV3Turn(input: V3TurnInput, depsIn: Partial<V3Deps> = {}): Promise<V3TurnResult> {
  // Its own replay lane: a side-by-side replay never lets v2 and v3 share a card.
  const lane = (input.replay ? "replay_v3" : "live") as StateLane;
  // The turn's knowledge searches with their scores go into its trace (tools.ts knowledgeTraceScope).
  // What the bot is doing now, for the web chat widget (2026-12-15): "done" whatever the turn's end, even a throw.
  const phase = depsIn.phase ?? phaseReporter({ tenantId: input.tenantId, conversationId: input.conversationId, turnId: input.turnId, live: lane === "live" });
  try {
    const run = () => knowledgeTraceScope.run([], () => turn(input, { ...defaultDeps(input.tenantId), ...depsIn, phase }, lane));
    const r = await (lane !== "live" ? platformPaidScope.run({ reason: "reply_engine_v3_replay" }, run) : run());
    const out = r.handoff ? await withoutHandoverWhenOff(r, input, depsIn) : r;
    if (out.handoff) phase.report("handing_over");
    return out;
  } finally {
    phase.done();
  }
}

/**
 * The account is set to "none" (the owner turned off "Talk to a person", 2026-12-09, Omer): nobody takes a hand-over
 * there, so every hand-over the turn decided (a gate, an edge, the model) becomes an honest answer. The hand-over and
 * team sentences go, what the reply really answered stays, and the no-person line closes it. The AI keeps the
 * conversation. One place for every path, early edges included.
 */
async function withoutHandoverWhenOff(r: V3TurnResult, input: V3TurnInput, depsIn: Partial<V3Deps>): Promise<V3TurnResult> {
  try {
    const conv = await prisma.conversation.findFirst({ where: { id: input.conversationId, tenantId: input.tenantId }, select: { channelAccountId: true } });
    const mode = await (depsIn.handoverMode ?? savedHandoverMode)(input.tenantId, conv?.channelAccountId ?? null);
    if (mode !== "none") return r;
    const inbound = (await prisma.message.findMany({ where: { tenantId: input.tenantId, conversationId: input.conversationId, direction: "INBOUND" }, orderBy: { createdAt: "desc" }, take: 4, select: { body: true } })).map((m: any) => String(m.body ?? "")).reverse();
    const last = inbound.at(-1) ?? "";
    const locale: "he" | "en" = r.reply ? (/[\u0590-\u05FF]/.test(String(r.reply)) ? "he" : "en") : (/[\u0590-\u05FF]/.test(last) || !inbound.length ? "he" : "en");
    const ownerAlert = noPersonAlertOf(r.handoff!.reason, r.trace, last, inbound.slice(0, -1));
    return { ...r, handoff: null, reply: noPersonReply(r.reply, locale), ...(ownerAlert ? { ownerAlert } : {}), trace: { ...(r.trace as any), handoverOff: { suppressed: r.handoff!.reason, ...(ownerAlert ? { ownerAlert } : {}) } } as any };
  } catch (err: any) {
    // Unreadable setting: the hand-over stands (the worker's own check still stops an escalation on a "none" account).
    console.warn(`[v3] hand-over mode unreadable for conv ${input.conversationId}: ${err?.message ?? err}`);
    return r;
  }
}

/**
 * Which suppressed hand-over the owner hears about (Omer, 2026-12-09): the customer asked for a person (or a call), or a
 * damaged item / harm. Read from the turn's own decision and from the customer's message itself.
 */
export function noPersonAlertOf(reason: string, trace: unknown, incoming: string, earlier: string[] = []): NoPersonAlert | null {
  if ((trace as any)?.damaged || /damaged or broken/i.test(reason) || damagedCase(incoming, earlier)) return "damaged_item";
  if (/asked for a person or a call/i.test(reason) || asksForPerson(incoming) || CALL_ME.test(incoming)) return "asked_for_person";
  return null;
}

/** The reply without hand-over or team sentences, closed by the no-person line (never empty). */
export function noPersonReply(reply: string | null | undefined, locale: "he" | "en"): string {
  let t = String(reply ?? "");
  for (const l of [HANDOFF_LINE.he, HANDOFF_LINE.en]) t = t.split(l).join(" ");
  t = withoutTeamClaims(t).replace(/\s+/g, " ").trim();
  return t ? `${t}\n${NO_PERSON_LINE[locale]}` : NO_PERSON_LINE[locale];
}

async function turn(input: V3TurnInput, d: V3Deps, lane: StateLane): Promise<V3TurnResult> {
  const t0 = d.now();
  const stageMs: Record<string, number> = {};
  if (input.pipelineMs?.queue != null) stageMs.queue = input.pipelineMs.queue;
  if (input.pipelineMs?.lock != null) stageMs.lock = input.pipelineMs.lock;
  const mark = (k: string) => { stageMs[k] = d.now() - t0; };
  let sideEffect = false;
  const live = () => { if (input.signal?.aborted && !sideEffect) throw new Aborted(); };
  live();

  // ── Load ──
  const conversation: any = await prisma.conversation.findFirst({ where: { id: input.conversationId, tenantId: input.tenantId } });
  if (!conversation) throw Object.assign(new Error("Conversation not found"), { status: 404 });
  d.phase?.setChannel(conversation.channel);
  d.phase?.report("thinking");
  const aiAgentId = input.aiAgentId ?? conversation.aiAgentId;
  const handoverModeP = Promise.resolve().then(() => (d.handoverMode ?? savedHandoverMode)(input.tenantId, conversation.channelAccountId ?? null)).catch(() => null);
  const config: any = aiAgentId ? await prisma.aIAgent.findUnique({ where: { id: aiAgentId } }) : null;
  if (!config || config.tenantId !== input.tenantId) throw Object.assign(new Error("AI Agent not found for tenant"), { status: 404 });
  // The conversation's product cards, if its channel shows them: read beside the turn, used at its end.
  const productTurnP = Promise.resolve().then(() => d.productTurn(input.tenantId, input.conversationId)).catch(() => null);

  const [state, history, company, stores, approvals, policyRow, memory, contact, picked] = await Promise.all([
    loadState(input.tenantId, input.conversationId, lane),
    input.replay
      ? prisma.message.findMany({ where: { tenantId: input.tenantId, conversationId: input.conversationId, createdAt: { lte: input.replay.asOf } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 40 }).then((r: any[]) => withDeletedRedacted(r).reverse())
      : loadRecentHistory<any>(input.tenantId, input.conversationId, 40),
    getCompanyContext(input.tenantId).catch(() => null),
    prisma.tenantIntegration.findMany({ where: { tenantId: input.tenantId, status: "CONNECTED", integration: { slug: { in: [...new Set(["shopify", "woocommerce", ...Object.keys(ROLE_CAPABILITIES)])] } } }, select: { integration: { select: { slug: true } } } }).catch(() => [] as any[]),
    prisma.approvalRequest.findMany({ where: { tenantId: input.tenantId, conversationId: input.conversationId, status: "PENDING" }, select: { id: true, tool: true, summary: true }, take: 5 }).catch(() => [] as any[]),
    Promise.resolve((prisma as any).businessPolicy?.findUnique?.({ where: { tenantId: input.tenantId }, select: { data: true } })).catch(() => null),
    renderHistoricalMemoryBlock({ tenantId: input.tenantId, customerExternalId: conversation.customerExternalId }).catch(() => ""),
    prisma.contact.findFirst({ where: { tenantId: input.tenantId, channel: conversation.channel, externalId: conversation.customerExternalId }, select: { id: true } }).catch(() => null),
    input.inboundIds?.length
      ? prisma.message.findMany({ where: { tenantId: input.tenantId, conversationId: input.conversationId, id: { in: input.inboundIds } }, orderBy: { createdAt: "asc" }, select: { id: true, direction: true, body: true, messageType: true, mediaUrl: true, metadata: true } }).then((r: any[]) => withDeletedRedacted(r))
      : Promise.resolve([] as any[]),
  ]);
  mark("load");
  live();

  // Which store product is in her picture (Instagram plan P2): started first thing in the turn, before transcripts,
  // cues and prefetch (Supervisor 12-14, test org set 1: started 1 s in and waited 10 s, the match was late on 11 of 22
  // photos and the reply said 7 times that the store does not carry an item it does). Her own photo of this turn, else
  // a photo of her last few messages (a question a turn later is about it; a late match finished since is cached by
  // message id, so it comes back at once). Only for tenants with product cards on; a turn the model skips ignores it.
  const ownTurnRows: any[] = (picked as any[]).length ? (picked as any[]) : (history as any[]).filter((m) => m.direction === "INBOUND").slice(-1);
  // Her last few MESSAGES, not rows (2026-12-15, P0 cf72710c: the reply and its card took two of four rows, and the
  // story she asked about a turn later fell out of reach, so no match ran and the reply denied the item).
  const ownPic = visualMatchOn() && messagingCardsEnabled(input.tenantId) ? pictureToMatch(ownTurnRows) : null;
  const matchPic = visualMatchOn() && messagingCardsEnabled(input.tenantId)
    ? ownPic ?? pictureToMatch((history as any[]).filter((m) => m?.direction === "INBOUND").slice(-PHOTO_FOLLOW_UP_ROWS))
    : null;
  const matchStarted = Date.now();
  const matchP = matchPic ? matchTurnPicture(input.tenantId, matchPic, ownTurnRows.map((m) => String(m?.body ?? "")).filter(Boolean).join("\n") || null, d.visual) : null;
  // The wait runs from her message, not from the match's start; a replay waits from now (its messages are old).
  // A video waits longer than a photo (visualVideoWaitMs: its frames, speech and description take longer).
  const matchWaitMs = matchPic?.kind === "video" ? visualVideoWaitMs() : visualMatchWaitMs();
  const matchFrom = input.replay ? matchStarted : matchClock(history as any[], ownTurnRows, matchStarted, matchWaitMs);

  // The customer's voice notes of this turn as text (item 3, 2026-11-30): stored transcripts as they are, the rest
  // transcribed now (VOICE_TRANSCRIBE_VENDOR; off by default). A replay reads stored ones and writes none.
  const voiceRows: any[] = ((picked as any[]).length ? (picked as any[]) : (history as any[]).filter((m) => m.direction === "INBOUND").slice(-1)).filter((m) => m?.id && isAudioRow(m));
  const voice: TurnTranscripts = voiceRows.length
    ? await Promise.resolve((d.transcribe ?? transcribeTurnAudio)(input.tenantId, voiceRows, { persist: !input.replay })).catch(() => ({ texts: new Map(), failed: voiceRows.map((m) => ({ id: String(m.id), reason: "vendor_failed" as const })) }))
    : { texts: new Map(), failed: [] };
  const heard = (m: any) => { const t = voice.texts.get(String(m?.id ?? "")); return t ? transcriptLine(t) : null; };
  // The history was read before the transcript was stored: its rows carry it now, so the renderer shows the text.
  for (const m of history as any[]) {
    const t = voice.texts.get(String(m?.id ?? ""));
    if (t) m.metadata = { ...(m.metadata && typeof m.metadata === "object" ? m.metadata : {}), transcript: { ...((m.metadata as any)?.transcript ?? {}), text: t } };
  }
  const inboundAll: string[] = (history as any[]).filter((m) => m.direction === "INBOUND").map((m) => heard(m) ?? String(m.body ?? ""));
  const incoming = (picked as any[]).length ? (picked as any[]).map((m) => heard(m) ?? String(m.body ?? "")).filter(Boolean).join("\n")
    : (voiceRows.length && heard(voiceRows[0])) || String(input.incomingMessage ?? inboundAll.at(-1) ?? "");
  // The customer's own words, without the voice note's label: what every search and word count reads (2026-12-09).
  const said = spokenOnly(incoming);
  const voiceHeard = [...voice.texts.values()].some((t) => !!t);
  // A note that came with no words (empty, or not readable with the vendor on): ask once to write it, never guess.
  const voiceUnheard = voiceRows.length > 0 && !voiceHeard && (voice.texts.size > 0 || voice.failed.some((f) => f.reason !== "off"));
  // With no words of the customer's anywhere (a sticker, "[Unknown message]"): the business's language (2026-11-26).
  const businessLang = await Promise.resolve().then(() => (d.businessLanguage ?? businessLanguage)(input.tenantId)).catch(() => "en" as const);
  const locale = conversationLocale([...inboundAll, incoming], (history as any[]).filter((m) => m.direction === "OUTBOUND").map((m) => String(m.body ?? "")), businessLang);
  // Which system serves each part (2026-12-02, Omer's source chain): read beside the turn, never blocking it.
  // Bounded: late or failed, no map (the courier and invoice reads then go by what is connected).
  const coreMapP: Promise<PartSystem[]> = Promise.race([
    (d.coreMap ? d.coreMap(input.tenantId) : Promise.resolve([] as PartSystem[])).catch(() => [] as PartSystem[]),
    new Promise<PartSystem[]>((r) => setTimeout(() => r([]), V3_CORE_MAP_MS)),
  ]);
  const connectedSlugs: string[] = (stores as any[]).map((r) => String(r.integration?.slug ?? "")).filter(Boolean);
  const storePlatform: "shopify" | "woocommerce" | null = (stores as any[]).some((r) => r.integration?.slug === "shopify") ? "shopify"
    : (stores as any[]).some((r) => r.integration?.slug === "woocommerce") ? "woocommerce" : null;

  // ── Cues and the budget ──
  // The edge cases decided in code, before any model call (the doc's "מקרי קצה").
  const lastInboundRow = (history as any[]).filter((m) => m.direction === "INBOUND").at(-1) ?? null;
  const edge0: EdgeDecision = beforeModel({ incoming, conversation, lastInbound: lastInboundRow });
  // Order verification by code (2026-12-04): on a channel that proves no identity, an order number opens a
  // challenge and gets the one neutral line; a code typed back is checked. Decided before the model, so nothing of
  // the order reaches it or the reply until the code is right. A failure here leaves the model and the guard as
  // before (the guard still refuses another customer's order).
  const lastOutRow = String((history as any[]).filter((m) => m.direction === "OUTBOUND").at(-1)?.body ?? "");
  const orderGate: OrderGate = edge0.action !== "model" || lane !== "live" ? { kind: "none", why: lane !== "live" ? "replay" : "edge" }
    : await orderVerifyGate({
      tenantId: input.tenantId, conversationId: input.conversationId, channel: conversation.channel,
      enabled: readOrderVerification(config.interactiveMessages).enabled, storePlatform, incoming, lastOut: lastOutRow,
      locale: locale === "he" ? "he" : "en", channelSenderId: conversation.customerExternalId ?? null,
    }, d.orderGate ?? liveOrderGateDeps).catch((err: any) => ({ kind: "none" as const, why: `error: ${String(err?.message ?? err).slice(0, 80)}` }));
  const edge: EdgeDecision = orderGate.kind === "reply" ? { action: "reply", why: orderGate.why, lead: ORDER_VERIFY_LINES[orderGate.line] }
    : orderGate.kind === "handoff" ? { action: "handoff", why: orderGate.why, lead: ORDER_VERIFY_LINES.capped }
    : edge0;
  const verifiedOrder = orderGate.kind === "verified" ? orderGate.scope : null;
  // Verification off on a channel that proves nothing (2026-12-15, Omer): the order number and the phone or email used
  // on it, checked in code before the model. Never a hand-over for it; the model is told the outcome (pairNote).
  const pairGate: PairGate = edge.action !== "model" || lane !== "live" || orderGate.kind !== "none" ? { kind: "none", why: lane !== "live" ? "replay" : "edge" }
    : await orderPairGate({
      tenantId: input.tenantId, conversationId: input.conversationId, channel: conversation.channel,
      enabled: readOrderVerification(config.interactiveMessages).enabled, storePlatform, incoming,
      // The customer's earlier messages: the stored ones, without this one when it is already stored.
      earlierInbound: inboundAll.at(-1) === incoming ? inboundAll.slice(0, -1) : inboundAll,
      lastOut: lastOutRow, channelSenderId: conversation.customerExternalId ?? null,
    }, d.pairGate ?? livePairGateDeps).catch((err: any) => ({ kind: "none" as const, why: `error: ${String(err?.message ?? err).slice(0, 80)}` }));
  const pairOrder = pairGate.kind === "matched" ? pairGate.scope : null;
  const verifiedAgain = orderGate.kind === "verified" && !!orderGate.again;
  const skipModel = edge.action !== "model";
  // Discovery first (the employee's style.discoveryFirst; 2026-11-23): held, no product is fetched or offered.
  // No product asked yet, with discovery first on (2026-12-04, dev rerun, Medina ccf5d0f0 turn 2: "בספטמבר הבא" after
  // "אני מתחתנת!" fetched gowns on the short follow-up and the reply named three before any style was given): nothing
  // of the store is fetched, offered or carded until she asks or her need is understood. v3 only.
  // Only BEFORE any need is given (2026-12-04, dev rerun of 45e6f2351, Medina cbb8a32b turns 3-4: "אוהבת תחרה ומחוך" and
  // "אפשר לראות שמלות?" were held too, no tool ran, and the reply said there were no dresses to show): a style or an
  // attribute, a preference ("אוהבת", "מחפשת") or an ask to see ("לראות", "תראי") in any of her messages opens it.
  const discovery0 = discoveryState(config.style, incoming, inboundAll.slice(-12));
  const needGiven = [...inboundAll.slice(-12), incoming].some((m) => attributeGiven(String(m ?? "")) || NEED_OR_SEE.test(String(m ?? "")));
  const discovery = discovery0.why === "no_product_ask" && !needGiven ? { ...discovery0, noCards: true } : discovery0;
  // Micro only for a greeting or a thanks with nothing open (2026-11-24, replay 10: a "כן" to the bot's question about
  // volume discounts went to the small model, which promised the team): a yes, a no, a number, or any short reply
  // after the bot asked something, or while the card holds an open question, is the main model's, and its cues are
  // read from the question it answers.
  const lastOut = String((history as any[]).filter((m) => m.direction === "OUTBOUND").at(-1)?.body ?? "");
  // The bot's own last line (not a person's: an email sender or the business app), for the repeat guard.
  // Not the add-to-cart cross-sell either (2026-12-09, dev: "עוד מוצרים שיכולים להתאים לך:" and its card were read as
  // the last reply, so the shorts it offered became the product in play and "מה מתאים לזה?" was about them, not the
  // shirt just added). Its line and card are the system's, marked crossSell / complementaryFor.
  const crossSellMsg = (m: any) => !!(m?.metadata as any)?.crossSell || !!(m?.metadata as any)?.complementaryFor;
  const botLines = (history as any[]).filter((m) => m.direction === "OUTBOUND" && !String(m.senderName ?? "").includes("@") && (m.metadata as any)?.source !== "whatsapp_business_app" && !crossSellMsg(m)).map((m) => String(m.body ?? ""));
  const lastBotLine = botLines.at(-1) ?? "";
  // The bot's last few lines, for the same point said again (repeatsRecent).
  const recentBotLines = botLines.slice(-3);
  // The conversation with this turn's message, for a fact asked again that the customer cannot give (asked.ts).
  const askedRows = () => { const lastIn = (picked as any[]).at(-1) ?? lastInboundRow; return [...(history as any[]), { direction: "INBOUND", body: incoming, messageType: lastIn?.messageType ?? "text" }]; };
  const photoOffered = () => botLines.some((l) => /(?<![\u0590-\u05FF])[ו]?(?:תמונה|תמונת|צילום)|\bphoto\b|\bpicture\b/iu.test(l));
  // Her own earlier messages, this one left out (the history may hold it last), for a question asked again (asksAgain).
  const earlierAsks = (() => { const a = inboundAll.slice(-5); return a.length && a.at(-1) === incoming ? a.slice(0, -1) : a; })();
  const askedAgain = asksAgain(incoming, earlierAsks);
  // The order pair asked for again (item 2): on a mismatch or a part still missing it is the reply, never a repeat.
  const pairAskAgain = pairGate.kind === "mismatch" || pairGate.kind === "ask_contact";
  const openQ = /[?？]/.test(lastOut) || !!(state.facts as any)?.["_v3.openQuestion"];
  const answersBot = smallTalk(said) && (YES_NO.test(String(said ?? "").trim()) || openQ);
  const kw0 = answersBot ? keywordCues(`${lastOut}\n${spokenOnly(incoming)}`.slice(-400), { stage: state.stage }) : keywordCues(spokenOnly(incoming), { stage: state.stage, pendingOrder: (state.pending ?? []).length > 0 && /order|הזמנ/i.test(JSON.stringify(state.pending)) });
  // A short reply that is not small talk ("תמי 4", "38*38", "לבן"; 2026-11-24, prod replay: "תמי 4" alone had no cue
  // and the answer the catalogue text gives, "סמובי אלכסה מתאימה לתמי 4", was never read): it answers or follows up
  // the conversation, so the knowledge and the store are read for it.
  // Only when it has no cue of its own: a short question ("מה שעות הפעילות?") keeps its own cues and budget.
  // A bare "?" or "מצאת?" asks again (2026-12-02, Amazonas: its question mark cued the knowledge alone, so it was not a
  // follow-up, nothing was searched, and the reply was "בשמחה!"): a question mark alone is no cue of its own.
  const bareAgain = String(incoming ?? "").trim().split(/\s+/).filter(Boolean).length <= 2 && !KNOWLEDGE_CUE.test(incoming);
  const shortFollowUp = !answersBot && (!kw0.knowledge || bareAgain) && !kw0.products && !kw0.orders && !smallTalk(said) && String(said ?? "").trim().split(/\s+/).filter(Boolean).length <= 4 && (/[\p{L}\p{N}]/u.test(said) || bareAgain && /\?/.test(said));
  // A short reply with nothing to search for (2026-12-08, prod: "שלום\nכמה?" with no product in the conversation searched
  // the store for those words, the model read a random hit and quoted its price): no content word and no number. It is
  // read with the product in play when there is one (products:in_play below); with none, the employee asks what is meant.
  const noTarget = shortFollowUp && !contentStems(incoming).size && !/\p{N}/u.test(String(incoming ?? ""));
  const kw1 = shortFollowUp ? { ...kw0, knowledge: true, products: kw0.products || (!!storePlatform && !noTarget), why: [...kw0.why, noTarget ? "short_follow_up:no_target" : "short_follow_up"] } : kw0;
  // A word of the store's own (2026-11-25, live-build replay, Tehila: "מה לגבי סוליקה בנדנה גינס?" cued no product, no
  // search ran, and it was handed over; "בנדנה" is her category): when no fixed product word is in the message, the
  // store's category names and held titles are, so its products are read. Bounded; late or failed, no cue.
  let kw2 = kw1;
  // A short ask about the product in play that names none of the store's words ("מה המחיר ?", "איפה המוצר ?"; 2026-11-28,
  // prod, Teva: the store was searched for "המחיר" and "איפה המוצר", the lupin flour was lost, and "where" was handed
  // over): the search is for the product in focus, not the literal words.
  // Nothing in play: the product the bot's own last reply named or linked, found through the store's catalogue
  // (2026-11-29, prod replay of dad6ed1f, NE'A: the state held nothing for "מה ההבדל בין שתי האפשרויות קריסטל או
  // פטאל" right after a reply that linked the highlighter). By its link's slug or its whole title, as the cards are.
  // The product the bot's own last reply showed (a link to it, or its whole title) is the one in play, over what the
  // state held: the newest shown wins (2026-11-29, Supervisor, replay of 08953455: the reply linked the highlighter and
  // the blush stayed). A link the catalogue does not hold (a cold process) is read from the store by its slug, bounded.
  const replyFocus: ShownProduct | null = !lastBotLine.trim() || skipModel || storePlatform !== "woocommerce" ? null
    : await (async () => {
      const pt = await productTurnP;
      if (!pt) return null;
      const catalogue = d.catalogue(pt, locale);
      const hosts = /https?:\/\//i.test(lastBotLine) ? await d.storeHosts(input.tenantId).catch(() => new Set<string>()) : new Set<string>();
      const hit = shownLastIn(lastBotLine, catalogue, hosts);
      if (!hit) return null;
      if ("product" in hit) return hit.product;
      const got: any = await Promise.race([
        d.adapter({ tenantId: input.tenantId, conversationId: input.conversationId, contactId: (contact as any)?.id, accessScope: "customer", toolFunctionName: "woocommerce.get_product", args: { slug: hit.slug, lang: locale } }).catch(() => null),
        new Promise((r) => setTimeout(() => r(null), V3_STORE_NAMES_MS)),
      ]);
      const p = itemsOf(got)[0];
      return p?.id != null && p?.name ? { ref: String(p.id), title: String(p.name), url: typeof p.permalink === "string" ? p.permalink : null, handle: typeof p.slug === "string" ? p.slug : null } : null;
    })().catch(() => null);
  const inPlay = ((state.offeredItems ?? []) as any[]).length > 0 || !!replyFocus;
  const askCandidate = inPlay && FOLLOW_UP_ASK.test(incoming) && String(incoming ?? "").trim().split(/\s+/).filter(Boolean).length <= 5;
  let aboutFocus = false;
  // The store's own category names, when read: quick replies may be one of them (quick-replies.ts).
  let storeNamesSeen: string[] | null = null;
  if ((!kw1.products || askCandidate) && !skipModel && !discovery.noCards && storePlatform && d.storeNames && !smallTalk(incoming)) {
    const pt = await productTurnP;
    const names = pt ? await Promise.race([d.storeNames(input.tenantId, pt, locale).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), V3_STORE_NAMES_MS))]) : null;
    const storeWord = !!names && namesStoreWord(incoming, names);
    storeNamesSeen = names;
    if (storeWord && !kw1.products) kw2 = { ...kw1, products: true, why: [...kw1.why, "products:store_word"] };
    // Unread names (late, failed): not known to be about the focus; the literal search stands.
    if (askCandidate && names && !storeWord) { aboutFocus = true; kw2 = { ...kw2, products: true, why: [...kw2.why, "products:focus_ask"] }; }
  }
  // A worded question with no cue of its own while a product is in play (2026-11-29, prod NE'A: "מה ההבדל בין שתי
  // האפשרויות קריסטל או פטאל" about the highlighter just linked): it is read with that product, never with nothing.
  // A question too (it has a knowledge cue, "מה ההבדל..."): the store is searched for her own words beside the
  // product in play, so a product she names that is not the one in play is read as well.
  if (inPlay && !kw2.products && !kw2.orders && !skipModel && !smallTalk(incoming) && /[\p{L}]{2,}/u.test(String(incoming ?? "").replace(/\[[^\]]*\]/g, " "))) {
    kw2 = { ...kw2, products: true, why: [...kw2.why, "products:in_play"] };
  }
  // Nothing named and nothing in play: no product is read or offered this turn (unclearAsk: the tools too, and a note).
  const unclearAsk = noTarget && !inPlay && !skipModel && !kw2.products;
  const kw = discovery.noCards ? { ...kw2, products: false } : kw2;
  const cues0 = await embeddingCues(incoming, kw, d.embed, 300);
  // An invoice of her order (2026-12-02, Teva): her orders are read, and the invoice chain runs (invoice.ts).
  const invoiceTurn = !skipModel && storePlatform === "woocommerce" && invoiceAsk(incoming, inboundAll.slice(-5));
  const cues1 = invoiceTurn && !cues0.orders ? { ...cues0, orders: true, why: [...cues0.why, "orders:invoice"] } : cues0;
  // A pair or order-code turn reads no products (2026-12-15, Supervisor; live pair runs 4 and 5: the matched turn
  // carried the order and a product search, about 30k tokens, and two of four ran past the model's time limit).
  const orderOnlyTurn = pairGate.kind !== "none" || orderGate.kind !== "none";
  const cues = skipModel ? { knowledge: false, products: false, orders: false, why: [`edge:${edge.action}`] }
    : discovery.noCards || orderOnlyTurn ? { ...cues1, products: false, ...(orderOnlyTurn ? { why: [...cues1.why, "products:order_turn"] } : {}) } : cues1;
  const type = taskType(incoming, cues);
  const budget = TASK_BUDGET[type];
  // The model's share of the turn: counted from when the context is ready.
  let deadline = t0 + budget.ms;
  mark("cues");

  // ── Prefetch ──
  // A picture of her own in this turn (a photo, a story or a post she shared) is what the turn is about (2026-12-15,
  // P0 4f6fac07: the shared post's "and the link to this shirt?" was answered with the earlier shirt in play and its
  // link): the product in play from earlier turns is not the focus.
  const focus = ownPic ? "" : String((state.facts as any)?.["_v3.focus"] ?? "");
  // Its id from the products the card says were shown.
  // No focus set: the last product shown is the one in play (2026-11-23, replay: "איך נראה כל צבע" after the lipsticks
  // were discussed had no product to read; v2 read it from its state).
  const lastShown: any = ownPic ? null : replyFocus ?? ((state.offeredItems ?? []) as any[]).at(-1) ?? null;
  // A focus title no longer among the shown products falls back to the last shown, never to none.
  const focusRef = ownPic ? "" : replyFocus ? String(replyFocus.ref) : (focus ? String(((state.offeredItems ?? []) as any[]).filter((o) => String(o?.title ?? "") === focus).at(-1)?.ref ?? "") : "") || String(lastShown?.ref ?? "");
  const focusTitle = ownPic ? "" : replyFocus ? String(replyFocus.title) : focus || String(lastShown?.title ?? "");
  // The products the last reply showed: the shown items with the latest time.
  const offeredNow = ((state.offeredItems ?? []) as any[]);
  const lastAt = offeredNow.length ? String(offeredNow.at(-1)?.at ?? "") : "";
  const lastReplyItems: ShownProduct[] = lastAt ? offeredNow.filter((o) => String(o?.at ?? "") === lastAt && o?.ref && o?.title).map((o) => ({ ref: String(o.ref), title: String(o.title) }) as ShownProduct) : [];
  const lastReplyShown = lastAt ? offeredNow.filter((o) => String(o?.at ?? "") === lastAt).map((o) => String(o?.ref ?? "")).filter((r) => /^\d+$/.test(r)) : [];
  // A turn with no words (a sticker, "[Unknown message]") after a real question (2026-11-26, replay: Teva's nuts turn
  // searched for the placeholder and answered "לא התקבלה הודעה"): the store and the knowledge are read for the
  // customer's latest worded message instead.
  const hasWords = (t: string) => /[\p{L}]{2,}/u.test(String(t ?? "").replace(/\[[^\]]*\]/g, " "));
  const searchText = spokenOnly(hasWords(incoming) ? incoming : ([...inboundAll].reverse().find(hasWords) ?? incoming));
  const queryFrom = searchText !== spokenOnly(incoming) ? "last_worded_message" : null;
  // The product in play is read on its own (focusProduct below): the search is for her words alone, never pulled
  // toward that product's title (2026-11-29, replay: "קריסטל או פטאל" searched with the shimmer's title found the
  // shimmer again). With no product read of its own, the focus title still goes with the words.
  const focusRead = !!focusRef && /^\d+$/.test(focusRef) && storePlatform === "woocommerce";
  // A short follow-up searches with what it follows (2026-12-02, Amazonas: "מצאת?" after "snake bedding" searched the
  // store for "מצאת" and the reply sent her to the site's search box).
  const productText = shortFollowUp ? standaloneQuery(searchText, history as any[], input.replay?.asOf ? new Date(input.replay.asOf).getTime() : d.now(), true) : searchText;
  const query = (aboutFocus && focusTitle ? focusTitle : focusRead ? productText : [productText, focus].filter(Boolean).join(" ")).slice(0, 400);
  const pdeps: PrefetchDeps = {
    knowledge: (q) => d.knowledge(input.tenantId, q, config.id),
    // purpose "prefetch": a complete, fresh product copy that finds nothing ends the read (woocommerce adapter).
    products: storePlatform ? (q) => d.adapter({ tenantId: input.tenantId, conversationId: input.conversationId, contactId: (contact as any)?.id, accessScope: "customer", purpose: "prefetch",
      toolFunctionName: storePlatform === "woocommerce" ? "woocommerce.list_products" : "shopify.search_products",
      args: storePlatform === "woocommerce" ? cleanSearchArgs({ query: q, per_page: 6, lang: locale } as any, spokenOnly(incoming)) : { query: q, first: 6 } }) : null,
    // A product the knowledge names, by the catalogue the cards read (cards.ts namedInReply): read by its id so its
    // price and stock are in the turn (2026-12-14, Smoovee 39102fbf). Woo only: the id read is woocommerce.get_product.
    namedIn: storePlatform === "woocommerce"
      ? async (text, have) => {
        const pt = await productTurnP;
        if (!pt) return null;
        let catalogue: ShownProduct[] | null = null;
        try { catalogue = d.catalogue(pt, locale); } catch { catalogue = null; }
        const refs = namedInReply(text, catalogue ?? []).map((p) => p.ref).filter((r) => /^\d+$/.test(r) && !have.has(r)).slice(0, NAMED_MAX);
        if (!refs.length) return null;
        const got = await Promise.all(refs.map((ref) => d.adapter({ tenantId: input.tenantId, conversationId: input.conversationId, contactId: (contact as any)?.id, accessScope: "customer", toolFunctionName: "woocommerce.get_product", args: { product_id: ref, lang: locale } }).catch(() => null)));
        return got.flatMap((g) => itemsOf(g).slice(0, 1));
      }
      : null,
    // The product in play, and its variations when it has them (prefetch.ts withVariations): a question about its
    // options is answered from them.
    focusProduct: focusRef && /^\d+$/.test(focusRef) && storePlatform === "woocommerce"
      ? async () => {
        const call = (toolFunctionName: string, args: any) => d.adapter({ tenantId: input.tenantId, conversationId: input.conversationId, contactId: (contact as any)?.id, accessScope: "customer", toolFunctionName, args });
        // Side by side, not one after the other (2026-11-29, replay of 08953455: p50 rose 0.7 s): a simple product's
        // variations read answers empty and is dropped.
        const readOne = async (ref: string) => {
          const [one, varsRead]: any[] = await Promise.all([
            call("woocommerce.get_product", { product_id: ref, lang: locale }),
            call("woocommerce.list_product_variations", { product_id: ref, per_page: FOCUS_VARIATIONS_MAX, lang: locale }).catch(() => null),
          ]);
          const vid = variableProductId(one);
          if (!vid) return one;
          const p = itemsOf(one)[0];
          const withV = withVariations(p, varsRead);
          return withV === p ? one : { ok: true, result: withV };
        };
        // A size or colour ask after a reply that showed several products (2026-12-04, dev rerun, Strongful c860855f
        // turn 2: "יש במידה M?" after two leggings; only the last one's variations were read, the model's own read
        // failed, and the reply sent her to the product page): every product of that reply, the focus first, up to three.
        const others = VARIANT_ASK.test(incoming) ? lastReplyShown.filter((r) => r !== focusRef).slice(0, 2) : [];
        if (!others.length) return readOne(focusRef);
        const all = await Promise.all([focusRef, ...others].map((r) => readOne(r).catch(() => null)));
        const items = all.flatMap((x) => itemsOf(x));
        return items.length ? { ok: true, result: items } : all[0];
      }
      : null,
    orders: storePlatform ? () => d.adapter({ tenantId: input.tenantId, conversationId: input.conversationId, contactId: (contact as any)?.id, accessScope: "customer",
      toolFunctionName: storePlatform === "woocommerce" ? "woocommerce.list_customer_orders" : "shopify.find_latest_order", args: {} })
      .then((o: any) => labelInactiveOrders(storePlatform === "woocommerce" ? "woocommerce.list_customer_orders" : "shopify.find_latest_order", input.replay ? o : o)) : null,
  };
  // The playbooks and the tool surface need nothing the prefetch reads: they load beside it, not after it (2026-11-24,
  // prod: a 2.0 s prompt stage after a 1.2 s prefetch, skills then surface one after the other). Each one's own time
  // is in stageMs (skills_ms, surface_ms).
  const router: "micro" | "main" = smallTalk(incoming) && !YES_NO.test(String(incoming ?? "").trim()) && !openQ ? "micro" : "main";
  const took = <T,>(k: string, p: Promise<T>): Promise<T> => { const s0 = d.now(); return p.finally(() => { stageMs[`${k}_ms`] = d.now() - s0; }); };
  const skillsP = took("skills", Promise.resolve().then(() => loadEngineSkills({ tenantId: input.tenantId, aiAgentId: config.id, conversationId: input.conversationId, role: config.role, storePlatform, locale } as any)).catch(() => [] as any[]));
  const noSurface = { tools: [] as any[], names: [] as string[], dropped: { policy: [] as string[], cap: [] as string[] } };
  // "What goes with it" (Supervisor 12-14): v3 had it off on every channel (the tool was never offered nor run, so the
  // model paired items from general knowledge). On for a WooCommerce store whose "suggest complementary products"
  // toggle is on, on every channel. Bought-together pairs inside it keep their own switch.
  const complement = d.complementary ?? liveComplementary;
  const complementOnP: Promise<boolean> = router === "main" && storePlatform === "woocommerce"
    ? complement.on(input.tenantId, input.conversationId).catch(() => false)
    : Promise.resolve(false);
  const surfaceP = router === "micro" ? Promise.resolve(noSurface)
    : took("surface", Promise.resolve().then(async () => buildSurface({ tenantId: input.tenantId, aiAgentId: config.id, hasContact: !!(contact as any)?.id, calendarBookable: false, hasBooking: false, productCards: false, wooComplementary: await complementOnP })).catch(() => noSurface));
  // Its own window, not what is left of the task budget (2026-11-23, dev: the hours were in the knowledge, and the
  // 3 s budget left the search too little time; late, the turn was a hand-over).
  // The turn's own time, not the clock's (2026-11-29, prod replay: every follow-up's previous message was hours older
  // than the replay's clock, so no follow-up was ever folded there; live, the two are the same).
  const turnAt = input.replay?.asOf ? new Date(input.replay.asOf).getTime() : d.now();
  const knowledgeQuery = standaloneQuery(searchText, history as any[], turnAt, shortFollowUp);
  // The business's videos (v2, 2026-12-06): read beside the prefetch, for the customer's words; bounded, never fails.
  const videosP: Promise<VideoPool | null> = d.videos && router === "main" && !skipModel
    ? Promise.race([d.videos({ tenantId: input.tenantId, aiAgentId: config.id ?? null, conversationId: input.conversationId, query: knowledgeQuery }).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 1500))])
    : Promise.resolve(null);
  const firstDeps0: PrefetchDeps = knowledgeQuery !== searchText && !aboutFocus ? { ...pdeps, knowledge: (q) => pdeps.knowledge(q === query ? query.replace(searchText, knowledgeQuery).slice(0, 400) : q) } : pdeps;
  // The business's own facts on an hours, address or visit ask (2026-12-02, Amazonas: "מה שעות הפתיחה?" was handed over
  // as missing and "אפשר לבוא לראות את החיות בחנות?" asked which day, with the hours in "על העסק ויצירת קשר"; a search for
  // her words ranked 370 imported Q&As above it): the same knowledge search for the business's contact facts too, its
  // best two sources first.
  const factsSearch = d.knowledge === defaultKnowledgeDep ? (q: string) => businessFactsKnowledge(input.tenantId, q, config.id) : undefined;
  const firstDeps1: PrefetchDeps = BUSINESS_FACTS_ASK.test(incoming) ? { ...firstDeps0, knowledge: (q) => withBusinessFacts(q, firstDeps0.knowledge, factsSearch) } : firstDeps0;
  // No product the knowledge names and no product in focus either, on a pair or order-code turn (orderOnlyTurn).
  const firstDeps: PrefetchDeps = orderOnlyTurn ? { ...firstDeps1, products: null, namedIn: null, focusProduct: null } : firstDeps1;
  // A category ask's whole shelf (2026-12-02, Amazonas: "איזה זוחלים יש כרגע במלאי?" was answered from the category's
  // newest six, a tarantula and a hermit crab among them, or from the knowledge when the slow store was late, and
  // differently every time): every product of the category the ask names, grouped by sub-category, from the store's
  // index; price and stock read live by id. Beside the prefetch; null for an ask that names no category.
  const wantShelf = !skipModel && router === "main" && storePlatform === "woocommerce" && cues.products && !aboutFocus && !!d.overview;
  const overviewP = wantShelf
    ? Promise.race([
      d.overview!(input.tenantId, searchText, locale, Math.max(1000, productWaitMs() - 1500)).catch(() => null),
      new Promise<null>((r) => setTimeout(() => r(null), productWaitMs())),
    ])
    : Promise.resolve(null);
  // A product ask waits for the store (2026-12-02, Omer: "שיחכה לתשובה"): never an answer from the knowledge alone
  // because the product read was late.
  d.phase?.report(cues.products ? "searching_products" : cues.orders ? "checking_order" : cues.knowledge ? "reading_knowledge" : null);
  const pf = await prefetch({ cues, query, timeoutMs: prefetchTimeoutMs(), deps: firstDeps, ...(cues.products ? { productTimeoutMs: productWaitMs() } : {}) });
  const shelf = await overviewP;
  const shelfTrace: Record<string, unknown> = {};
  if (shelf?.text) {
    pf.blocks.unshift({ id: "C1", title: shelf.title.slice(0, 200), text: shelf.text.slice(0, 4000) });
    pf.sources.set("C1", { id: "C1", kind: "product", text: shelf.text });
    shelfTrace.shelf = { live: shelf.live, items: shelf.ids.length };
  }
  // Out of stock, and nothing found in stock (2026-12-02, Amazonas: the snake bedding was sold out; three reptile
  // substrates in stock on its own shelf were never offered): what is in stock on that product's shelf.
  if (!skipModel && router === "main" && storePlatform === "woocommerce" && d.siblings && !shelf) {
    const stockOfBlock = (id: string) => { try { return String(JSON.parse(pf.sources.get(id)?.text ?? "{}")?.stock_status ?? ""); } catch { return ""; } };
    const prods = pf.blocks.filter((b) => /^P\d+$/.test(b.id));
    // The best match is out of stock (the search's first; the others may be anything that shares a word).
    const outIds = prods.slice(0, 2).filter((b) => stockOfBlock(b.id) === "outofstock").map((b) => { try { return String(JSON.parse(pf.sources.get(b.id)!.text).id ?? ""); } catch { return ""; } }).filter((x) => /^\d+$/.test(x));
    if (outIds.length && prods[0] && stockOfBlock(prods[0].id) === "outofstock") {
      const sib = await Promise.race([
        d.siblings(input.tenantId, outIds, locale, Math.max(1000, productWaitMs() - 2000)).catch(() => null),
        new Promise<null>((r) => setTimeout(() => r(null), productWaitMs())),
      ]);
      if (sib?.text) {
        pf.blocks.push({ id: "C2", title: sib.title.slice(0, 200), text: sib.text.slice(0, 3000) });
        pf.sources.set("C2", { id: "C2", kind: "product", text: sib.text });
        shelfTrace.siblings = sib.ids.length;
      }
    }
  }
  mark("prefetch");
  live();

  deadline = Math.max(deadline, d.now() + budget.ms);
  if (pf.late.length) console.warn(`[reply-engine-v3] prefetch late: ${pf.late.join(",")} conv=${input.conversationId}`);
  // A coupon or discount ask (2026-11-25, live-build replay, Tehila: "מה קוד קופון לרכישה" was handed over; v2 answered
  // with her club's 5%): as v2, the codes the business chose to show are a source, and the ask is answered from them and
  // the knowledge. Never a hand-over for asking. Bounded; late or failed, no promotions block, the note still stands.
  // A deal ask more widely (2026-11-30, Omer: basket deals were missed in production, a "3+1", a "37% vs 40%", a "no
  // VAT", a "25%"): the store's promotions are read LIVE, in parallel and bounded, before the model: the products on
  // sale, the site's stored banners, and the store's own discounts (only the ones it shows: promos.ts). Each is a source
  // with an id, and a reply that states a deal or a way to redeem no source holds is asked again (verify.ts).
  const couponAsk = !skipModel && router === "main" && promoAsk(incoming);
  let couponNote: string | undefined;
  let couponTrace: { promotions: boolean } | null = null;
  let promoTrace: { ok: boolean; ms: number; sale: number; banners: number; rules: number } | null = null;
  if (couponAsk) {
    const tp0 = d.now();
    const ms = prefetchTimeoutMs();
    // One read, bounded: its value, and whether it came back in time without failing.
    const bounded = <T,>(p: Promise<T>, limit: number): Promise<{ v: T | null; ok: boolean }> => Promise.race([
      p.then((v) => ({ v, ok: true }), () => ({ v: null, ok: false })),
      new Promise<{ v: null; ok: false }>((r) => setTimeout(() => r({ v: null, ok: false }), limit)),
    ]);
    const storeOn = storePlatform === "woocommerce" || storePlatform === "shopify";
    const [promosR, moreR, saleR, bannersR, rulesR] = await Promise.all([
      d.promotions ? bounded(d.promotions(input.tenantId, input.conversationId), V3_STORE_NAMES_MS) : Promise.resolve({ v: [] as any[], ok: true }),
      // The discounts the knowledge states (a club, a sale) are read for the ask too: the customer's words alone ("מה קוד
      // קופון לרכישה") may not retrieve the club's 5% that v2 answered with.
      bounded(prefetch({ cues: { knowledge: true, products: false, orders: false, why: ["coupon"] }, query: `${spokenOnly(incoming)} הנחה מועדון מבצע קופון הטבה discount club sale deal`.slice(0, 400), timeoutMs: ms, deps: { ...pdeps, products: null, orders: null, focusProduct: null } as any }), ms + 200),
      // The products on sale now (2026-11-29): the store's own on-sale listing, with each sale's price and its dates.
      storePlatform === "woocommerce"
        ? bounded(d.adapter({ tenantId: input.tenantId, conversationId: input.conversationId, contactId: (contact as any)?.id, accessScope: "customer", toolFunctionName: "woocommerce.list_products", args: { on_sale: true, per_page: 6, lang: locale } }), ms)
        : Promise.resolve(null),
      d.banners ? bounded(d.banners(input.tenantId), ms) : Promise.resolve({ v: "", ok: true }),
      storeOn ? bounded(readStoreRules(d, input.tenantId, input.conversationId, storePlatform as "woocommerce" | "shopify"), ms) : Promise.resolve(null),
    ]);
    const promos = (promosR.v ?? []) as Array<{ code: string; amount: string; discountType: string; expiresAt: string | null; minimumAmount: string | null }>;
    if (promos.length) {
      const id = "D1";
      const text = promos.map((p) => `${p.code}: ${p.discountType === "percent" ? `${p.amount}% off` : p.discountType === "fixed_product" ? `${p.amount} off each eligible product` : `${p.amount} off the cart`}${p.minimumAmount ? `, on orders from ${p.minimumAmount}` : ""}${p.expiresAt ? `, until ${String(p.expiresAt).slice(0, 10)}` : ""}`).join("\n");
      pf.blocks.push({ id, title: "Promotions the business shows on its website (codes exactly as written)", text });
      pf.sources.set(id, { id, kind: "knowledge", text });
    }
    // Where a code is entered: the platform's fact the prefix states, a source too (2026-11-25, replay of 0fbca75a: "a
    // coupon code is entered in the קוד קופון field", the prefix's own words, failed the check and was handed over).
    if (storeOn) {
      const text = STORE_CODE_FACT[storePlatform as "woocommerce" | "shopify"];
      pf.blocks.push({ id: "S1", title: "Store facts (the platform's, always true)", text });
      pf.sources.set("S1", { id: "S1", kind: "knowledge", text });
    }
    {
      const more = moreR.v;
      const have = new Set([...pf.sources.values()].map((x) => x.text));
      for (const b of more?.blocks ?? []) {
        const src = more!.sources.get(b.id);
        if (!src || have.has(src.text)) continue;
        const nid = `C${b.id}`;
        pf.blocks.push({ ...b, id: nid });
        pf.sources.set(nid, { ...src, id: nid });
      }
    }
    let saleCount = 0;
    if (saleR) {
      const have = new Set([...pf.sources.values()].map((x) => x.text));
      itemsOf(saleR.v).slice(0, 6).forEach((p: any, n: number) => {
        const sid = `SALE${n + 1}`;
        const text = JSON.stringify(compactProduct(p));
        if (have.has(text)) return;
        pf.blocks.push({ id: sid, title: `On sale now: ${String(p?.name ?? "").slice(0, 100)}`, text: text.slice(0, 3000) });
        pf.sources.set(sid, { id: sid, kind: "product", text });
        saleCount++;
      });
    }
    // The site's banners and the store's discounts it shows (never a private code: promos.ts).
    const shaped = promoBlocks({ banners: String(bannersR.v ?? ""), rules: ((rulesR?.v ?? []) as StoreRule[]), widget: promos });
    for (const b of shaped.blocks) {
      pf.blocks.push(b);
      pf.sources.set(b.id, { id: b.id, kind: "knowledge", text: b.text });
    }
    couponNote = "## A coupon or discount ask\nAnswer it from the sources above: a promotion code exactly as written, the products on sale and their sale prices, the site's banners, the store's discounts, and any discount the knowledge states (a club, a sale, a first-order discount, a bundle, prices without VAT). A deal, a percentage or a condition only as a source states it, and never a code no source writes. Say only what a source says about how or where a code is used; when no source gives a code promotion, say nothing of how one is redeemed (no code field, no checkout step). Until when a sale or a code lasts: only a date a source states (a sale's date_on_sale_to, a code's \"until\"); with none stated, say nothing of when it ends. No code is created, checked or applied in this chat: when no source gives one, say so briefly and carry on. Never hand over only because a discount was asked.";
    couponTrace = { promotions: pf.sources.has("D1") };
    promoTrace = { ok: promosR.ok && moreR.ok && (saleR?.ok ?? true) && bannersR.ok && (rulesR?.ok ?? true), ms: d.now() - tp0, sale: saleCount, banners: shaped.banners, rules: shaped.rules + promos.length };
  }
  // A shipping ask on a store (2026-11-29, prod NE'A: "how much is shipping" got "free above ₪399", and "and under it?"
  // was handed over; the price below it is in the store's shipping settings, never in the knowledge): the store's
  // rates are read as a source, the platform's checkout fact beside them, and the turn is told to answer, never to
  // give the threshold as the price. Bounded; late or unreadable, the note and the checkout fact still stand.
  let shippingNote: string | undefined;
  let shippingTrace: { rates: boolean } | null = null;
  if (!skipModel && router === "main" && (storePlatform === "woocommerce" || storePlatform === "shopify") && (SHIPPING_ASK.test(incoming) || SHIPPING_ASK.test(knowledgeQuery) || shippingFollowUp(incoming, lastOut, shortFollowUp))) {
    const rates = d.shippingRates
      ? await Promise.race([d.shippingRates(input.tenantId, storePlatform).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), prefetchTimeoutMs()))])
      : null;
    if (rates) {
      pf.blocks.push({ id: "SH1", title: "The store's shipping rates (its own shipping settings; amounts in the store's currency)", text: rates.slice(0, 3000) });
      pf.sources.set("SH1", { id: "SH1", kind: "knowledge", text: rates });
    }
    pf.blocks.push({ id: "SH2", title: "Store shipping fact (the platform's, always true)", text: STORE_SHIPPING_FACT });
    pf.sources.set("SH2", { id: "SH2", kind: "knowledge", text: STORE_SHIPPING_FACT });
    shippingNote = SHIPPING_NOTE;
    shippingTrace = { rates: !!rates };
  }
  // The turn's videos as a closed list (v2): the ones confirmed for a product in play, then the words' best matches.
  const videoOffers: VideoOffer[] = pickVideoOffers(await videosP, [pf.focus?.ref, ...pf.shown.map((p) => p.ref)].filter((x): x is string => !!x).map(String));
  if (videoOffers.length) pf.blocks.push({ id: "VIDEOS", title: "Videos you may send (send_video)", text: renderVideoOffers(videoOffers) });
  // ── Prompt ──
  const ownerRules = readOwnerRules(config, (policyRow as any)?.data ?? null);
  // The workspace's conversation tags, by name (live lane only; a slow or failed read is no tags this turn).
  const tagNames: string[] = lane === "live" && !skipModel
    ? await Promise.race([(d.tags ?? liveTagDeps).names(input.tenantId).catch(() => [] as string[]), new Promise<string[]>((r) => setTimeout(() => r([]), 1500))])
    : [];
  // A voice note's word the business spells with a sound-alike letter ("טמי 4" for "תמי 4", 2026-12-09): the model is
  // told the business's spelling, so its rules and the knowledge's fits apply to it.
  const voiceSpelling = voiceHeard ? heardAsWritten(said, [JSON.stringify(ownerRules ?? ""), ...pf.blocks.map((b) => String(b.text ?? ""))].join("\n").slice(0, 60_000)) : [];
  const spellingNote = heardAsNote(voiceSpelling);
  // A courier the business connected, and a delivery that did not arrive (2026-11-30, Teva/Baldar): the order and the
  // courier are looked up before anything is said, and a hand-over only when neither finds it.
  // The system the business elected for shipping first, then any other connected courier (Omer's source chain).
  const coreMap = await coreMapP;
  const shippingSlug = coreMap.find((m) => m.part === "shipping")?.slug ?? null;
  const courier = (shippingSlug && COURIER_SLUGS.includes(shippingSlug) && connectedSlugs.includes(shippingSlug) ? shippingSlug : null)
    ?? connectedSlugs.find((x) => COURIER_SLUGS.includes(x)) ?? null;
  const deliveryNote = courier && DELIVERY_ASK.test(incoming) ? courierNote(courier, String(conversation.channel).toUpperCase() === "WHATSAPP" ? String(conversation.customerExternalId ?? "") : "") : null;
  // The owner's list for several questions (1b, 2026-11-30, Noa): asked of the model in the context, held in code.
  const ownerList = ownerQuestionList(ownerRules.rules);
  // A rule that sends the customer to the channel they are on means "continue here" (same-channel.ts).
  const hereRules = rulesSendingHere(numberedRules(ownerRules).filter((r) => r.source === "rule").map((r) => r.text), conversation.channel);
  // The owner's rule, else the owner's choice on the employee, else the address the business's own people write in
  // (learned into the voice, Omer 2026-11-30), else neutral.
  const styleAddress = (styleAddressChoice(config.style) ?? voiceAddressForm((company as any)?.observedVoice)) === "feminine" ? "feminine" : null;
  const skills = await skillsP;
  const feminine = (ownerAddressForm(ownerRules.rules) ?? styleAddress) === "feminine";
  const prefix = router === "micro"
    ? buildV3MicroPrefix({ businessName: String((company as any)?.organizationName ?? ""), agentName: String(config.name ?? ""), locale, feminine, banned: MICRO_BANNED, persona: (config as any).persona, voice: voiceForPrompt(voiceWithoutLength((company as any)?.observedVoice), feminine ? "feminine" : null) })
    : buildV3Prefix({
    customerAddress: (ownerAddressForm(ownerRules.rules) ?? styleAddress) === "feminine" ? "feminine" : null,
    agent: { name: config.name, role: config.role, persona: config.persona, goal: config.goal, successCriteria: config.successCriteria, salesContext: config.salesContext, escalationMessage: config.escalationMessage },
    // The channel shows cards when its product turn can stage them (cards.ts): the model is told so, as v2 tells it.
    // No word-count target in v3 (2026-12-15): the voice goes without its length line; the reply rule asks for a
    // reasonable, to-the-point length instead.
    company: (company ? { ...(company as any), observedVoice: voiceWithoutLength((company as any).observedVoice) } : company) as any, locale, skills: skills as any, channel: String(conversation.channel), cardsChannel: !!(await productTurnP)?.sendShopifyProducts, storePlatform, ownerRules,
  });
  const surface = await surfaceP;
  // The order's code was checked by the gate (2026-12-14, AMITTA c814e46b): the model's own submit_verification_code
  // then failed on the used code, and the reply said both "verified" and "the code was not verified" and never read
  // the order. On a verified-order turn the order tools are the way; the code tool is not offered.
  // The pair (item 2, live test 2026-12-15): while it is being asked for, failed, locked or unreadable the model has no
  // order tool (it called get_order on a mismatch, was refused, and asked for "the phone", naming the wrong field);
  // on a match it has the order in its note already.
  const pairNoOrderTools = pairFlow(pairGate) || (pairGate.kind === "matched" && !!(pairGate as any).order);
  const lookups0 = surface.tools.filter((t: any) => !["respond", "read_skill"].includes(t?.function?.name)
    && !(verifiedOrder && t?.function?.name === "submit_verification_code")
    && !(pairNoOrderTools && PAIR_ORDER_TOOL.test(String(t?.function?.name ?? ""))));
  const lookups = discovery.hold || (discovery.why === "no_product_ask" && discovery.noCards) || unclearAsk ? withoutHeldTools(lookups0) : lookups0;
  // Tools sorted by name: the tools array is part of the cached prefix, so its order must not move.
  // "Offer to continue on WhatsApp" (2026-11-27, item E): a website chat, the employee's setting on, and the
  // workspace able to (a connected number; the template for the phone send, else the link).
  const waSetting = readWhatsappContinue(config?.interactiveMessages);
  const waOffer = String(conversation.channel).toUpperCase() === "WEBCHAT" && waSetting.enabled && !skipModel
    ? await (d.whatsappAvailable ?? continueAvailability)(input.tenantId).then((a) => a.ok).catch(() => false)
    : false;
  const tools = [v3RespondTool(), ...lookups.sort((a: any, b: any) => String(a.function?.name).localeCompare(String(b.function?.name))), ...(waOffer ? [CONTINUE_ON_WHATSAPP_TOOL] : [])];
  // No person on this account (mode "none"): the model is told, so it answers and never offers one.
  const handoverOff = (await handoverModeP) === "none";
  // This turn's rows that refer to an Instagram story, post or reel (igContext): their note is chosen after the images
  // are read, below, so SHARED_MEDIA_NOTE ("you cannot see it") is kept out of the context until then.
  const igTurnRows: any[] = ((picked as any[]).length ? (picked as any[]) : (history as any[]).filter((m) => m.direction === "INBOUND").slice(-1)).filter((m) => m?.metadata?.igContext?.kind);
  const context0 = renderTurnContext({
    card: renderCard(state, approvals as any[]), memory: String(memory ?? ""), blocks: withPairOrder(pf, pairGate),
    ownerFirst: !ownerFirstOn() ? null : renderOwnerFirst({ rules: contentRules(ownerRules).filter((r) => r.source === "rule").map((r) => r.text), never: ownerRules.never }),
    now: new Date(input.replay?.asOf ?? d.now()).toISOString().slice(0, 16),
    budgetNote: [couponNote, shippingNote, deliveryNote ?? undefined, voiceHeard ? VOICE_TRANSCRIPT_NOTE : voiceUnheard ? VOICE_UNHEARD_NOTE : undefined, spellingNote, ownerList ? questionListNote(ownerList) : undefined, SHARED_MEDIA.test(String(incoming ?? "")) && !igTurnRows.length ? SHARED_MEDIA_NOTE : undefined, waOffer ? continueOnWhatsappNote(waSetting) : undefined, unclearAsk ? unclearAskNote(locale) : undefined, sameChannelRuleNote(hereRules, conversation.channel), handoverOff ? NO_PERSON_NOTE : undefined, discovery.hold ? "## Discovery first (the business's setting)\nThe customer's ask is still general. Ask one or two short questions about what they need (when it is for, what style, colour or size) and show NO product yet: no product name, no price, nothing \"below\"." : undefined].filter(Boolean).join("\n\n") || undefined,
  });
  // The customer's images, as image input (2026-11-27, item D): the turn's own messages (else the latest inbound), and
  // her photos of the last messages before it (2026-11-30, Alea: a photo, then the question a turn later, and the model
  // saw only "you cannot see it"). At most MAX_TURN_IMAGES, the latest kept. Read before the history is rendered, so
  // the line for an attached photo says it is attached and the one for a photo that is not keeps "cannot see".
  const asRow = (m: any): TurnMediaRow => ({ id: String(m.id ?? ""), messageType: m.messageType ?? null, mediaUrl: m.mediaUrl ?? null, mimeType: m.metadata?.media?.mimeType ?? null });
  const turnRows: TurnMediaRow[] = ((picked as any[]).length ? (picked as any[]) : (history as any[]).filter((m) => m.direction === "INBOUND").slice(-1)).map(asRow).filter((m) => m.id);
  // Earlier photos only when this turn has none of its own (2026-12-14, test org A2: a new photo's turn was answered
  // about the previous photo too, "in the first one ... in the second one"). A turn with its own photo is about that
  // photo; a turn without one (a question a turn later, "and the one before?") still gets her recent photos.
  const ownImage = turnRows.some(isImageRow);
  const earlierRows: TurnMediaRow[] = ownImage ? [] : (history as any[]).slice(-8).filter((m) => m?.direction === "INBOUND").map(asRow).filter((m) => m.id && isImageRow(m) && !turnRows.some((t) => t.id === m.id));
  const mediaRows: TurnMediaRow[] = [...earlierRows, ...turnRows].filter(isImageRow).slice(-MAX_TURN_IMAGES);
  // Which store product is in her picture (Instagram plan P2, Backend-Team agreed 12-14): only when the turn has one (her
  // own image, or the saved picture of the story / post / reel she refers to); started now, in parallel with the image
  // reads; the reply waits for it at most VISUAL_MATCH_WAIT_MS, a late one is dropped. Fixed note, catalogue ids/titles.
  // Only for tenants with product cards on (Supervisor 12-14): the measured path (0 wrong-confident) had the photo
  // descriptions, which the describe job makes only for them. Every other tenant keeps the shared-media note, no match.
  const gotImages: TurnImages = skipModel || !mediaRows.length ? { parts: [], attached: [], failed: [] } : await Promise.resolve((d.images ?? turnImages)(input.tenantId, mediaRows))
    .then((r: any) => (Array.isArray(r) ? { parts: r, attached: mediaRows.slice(Math.max(0, mediaRows.length - r.length)).map((m) => m.id), failed: [] } : r))
    .catch((e: any) => ({ parts: [], attached: [], failed: mediaRows.map((m) => ({ id: m.id, reason: "fetch_failed" as const, detail: String(e?.message ?? "").slice(0, 40) })) }));
  const imageParts = gotImages.parts;
  // Instagram context (B1.4): its note when its picture is attached; otherwise, as before, the shared-media note.
  const igKind = igTurnRows.length ? attachedIgContext(igTurnRows, gotImages.attached) : null;
  const igNote = igKind ? IG_CONTEXT_NOTES[igKind] : igTurnRows.length && SHARED_MEDIA.test(String(incoming ?? "")) ? SHARED_MEDIA_NOTE : null;
  if (matchP && !skipModel) d.phase?.report(matchPic?.kind === "video" ? "watching_video" : "looking_at_picture");
  const matched = matchP && !skipModel ? await waitForMatch(matchP, matchFrom, matchWaitMs) : null;
  // A late-match follow-up sends only a match that is now there and not yet named (before any write).
  if (input.lateFollowUp) {
    if (skipModel || !matchP) throw new LateMatchNothing("no_picture_turn");
    // A none, or no result at all: the follow-up closes the check the first reply promised (CHECKED_NOTHING_NOTE).
    const said = input.lateFollowUp.sentBodies.join("\n");
    if (matched?.products.length && matched.confidence !== "none" && matched.products.some((p) => p.title && said.includes(String(p.title)))) throw new LateMatchNothing("already_named");
  }
  const lateNothing = !!input.lateFollowUp && (!matched || matched.confidence === "none" || !matched.products.length);
  // A video: the model's own budget starts once its match is known (the wait can take most of it).
  if (matchP && !skipModel && matchPic?.kind === "video") deadline = Math.max(deadline, d.now() + budget.ms);
  // A late match: a fixed note so the reply neither claims nor denies the item (visual-note LATE_PICTURE_NOTE).
  // Still running at the wait's end, and a follow-up will come (the switch on, a live turn, the picture's row known):
  // the reply says it is checking now (CHECKING_PICTURE_NOTE), never asks for the name. Switch off: the late note as before.
  const latePicId = matchP && !skipModel && !matched && !input.replay && !input.lateFollowUp && lateMatchOn(input.tenantId) && matchPic
    ? pictureRowId([...(history as any[]), ...ownTurnRows], matchPic.cacheKey) : null;
  const pictureNote = input.lateFollowUp ? (lateNothing ? CHECKED_NOTHING_NOTE : visualNote(matched))
    : latePicId ? CHECKING_PICTURE_NOTE
    : matchP && !skipModel && !matched ? LATE_PICTURE_NOTE : visualNote(matched);
  // The checking reply's own "we're checking it now" (no team, no person): the follow-up keeps it, so neither the team
  // check nor the last gate takes it as a push-back.
  const keepsCheck = (x: string) => pictureNote === CHECKING_PICTURE_NOTE && !/צוות|נציג|team|person|representative|agent/i.test(x)
    && (selfPromise(x) || /(?<![\u0590-\u05FF])(?:בודקים|בודקות|בודקת|בודק|מבררים|מחפשים|מוצאים)(?![\u0590-\u05FF])|\b(?:we'?re|we are|i'?m|i am)\s+(?:checking|finding)\b/iu.test(x));
  const withoutOwnCheck = (t: string) => (String(t ?? "").match(/[^.!?？\n]+[.!?？]*/g) ?? []).filter((x) => !keepsCheck(x)).join(" ");
  // The product in her picture, read by its id (2026-12-14, test org ec0e14cc: "יש לכם את זה?" with a high match on a
  // blazer in stock, nothing read it, and the reply handed over for "no stock data"). The note says its price and stock
  // come from the store's live data: this is that data, a source like any product block. Any connected store that reads
  // a product by its id (PRODUCT_BY_ID), the first one connected; bounded; a product the turn already read is not read again.
  let matchRead: string | null = null;
  const matchedTop = matched?.confidence === "high" ? matched.products[0] : null;
  let matchedBlock: string | null = null;
  const byId = connectedSlugs.map((slug) => PRODUCT_BY_ID[slug]).find(Boolean) ?? null;
  if (matchedTop && byId && String(matchedTop.productId ?? "").trim() && !pf.shown.some((x) => x.ref === String(matchedTop.productId))) {
    const got: any = await Promise.race([
      d.adapter({ tenantId: input.tenantId, conversationId: input.conversationId, contactId: (contact as any)?.id, accessScope: "customer", toolFunctionName: byId.tool, args: { [byId.arg]: String(matchedTop.productId), lang: locale } }).catch(() => null),
      new Promise((r) => setTimeout(() => r(null), V3_MATCH_READ_MS)),
    ]);
    const p = itemsOf(got)[0];
    if (p?.id != null) {
      const text = JSON.stringify(compactProduct(p));
      const name = String(p.name ?? p.title ?? matchedTop.title);
      const title = `Product: ${name.slice(0, 100)} (the product in the customer's picture)`;
      pf.blocks.push({ id: "M1", title, text: text.slice(0, 3000) });
      pf.sources.set("M1", { id: "M1", kind: "product", text });
      pf.shown.push({ ref: String(p.id), title: name, url: typeof p.permalink === "string" ? p.permalink : typeof p.url === "string" ? p.url : null, handle: typeof p.slug === "string" ? p.slug : typeof p.handle === "string" ? p.handle : null });
      matchedBlock = `## [M1] ${title}\n${text.slice(0, 3000)}`;
      matchRead = String(p.id);
    } else matchRead = "unread";
  }
  const context = [context0, matchedBlock, igNote, pictureNote, input.lateFollowUp && !lateNothing ? LATE_FOLLOW_UP_NOTE : null].filter(Boolean).join("\n\n");
  // Never silent: which photo did not reach the model and why (ids and reasons only).
  for (const f of gotImages.failed) console.warn(`[reply-engine:v3] image not attached tenant=${input.tenantId} message=${f.id} reason=${f.reason}${f.detail ? ` detail=${f.detail}` : ""}`);
  const attachedIds = new Set(gotImages.attached);
  // Earlier lines' links decoded, a cut one taken out: the model copies from history too (2026-11-28, chanivainberger).
  const chat = historyToChat(history as any[], attachedIds).slice(router === "micro" ? -4 : -12)
    .map((m: any) => (typeof m?.content === "string" ? { ...m, content: readableLinks(m.content) } : m));
  const lastUser = chat.at(-1)?.role === "user" ? chat.pop() : null;
  // She sent an image this turn or in her last messages: a figure read from it may be said back as hers (verify.ts).
  const customerImage = imageParts.length > 0 || (history as any[]).slice(-8).some((m) => m?.direction === "INBOUND" && (!!m?.mediaUrl || /image|photo/i.test(String(m?.messageType ?? ""))));
  const userText = typeof lastUser?.content === "string" ? lastUser.content : incoming;
  const userMessage = imageParts.length
    ? { role: "user", content: [{ type: "text", text: `${userText}\n(${imageParts.length === 1 ? "The customer's photo is attached" : `The customer's ${imageParts.length} photos are attached, oldest first`}: look at ${imageParts.length === 1 ? "it" : "them"}.)` }, ...imageParts] }
    : (lastUser ?? { role: "user", content: incoming });
  const messages: any[] = [{ role: "system", content: prefix }, ...chat, { role: "system", content: context }, userMessage];
  mark("prompt");

  // ── Model ──
  const models = v3Models(resolveAgentModel(config.model));
  const trace: V3Trace = {
    engine: "v3", promptVersion: V3_PROMPT_VERSION, turnId: input.turnId ?? null, lane, taskType: type, router, cues, stageMs,
    prefetchMs: pf.ms, prefetchLate: pf.late, ...(pf.rewrite?.length ? { productRewrite: pf.rewrite } : {}), knowledge: pf.knowledge, ...(knowledgeTraceScope.getStore() ? { knowledgeScores: knowledgeTraceScope.getStore() } : {}), calls: [], rounds: 0, tokens: { input: 0, output: 0, cached: 0 },
    claims: { declared: 0, verified: 0, failed: 0, reasons: [] }, reasked: false, outcome: "answered", handoffWhy: null,
    prefixHash: prefixHash(prefix), tools: [], budget, overBudget: false,
  };
  if (voiceSpelling.length) (trace as any).voiceSpelling = voiceSpelling;
  Object.assign(trace as any, shelfTrace);
  // How many inbound rows this turn took (a message split across rows, a burst).
  (trace as any).inboundCount = (picked as any[]).length || 1;
  if (aboutFocus) (trace as any).focusAsk = true;
  // What this turn took to be in play, and from where (the replay report prints it beside the prefetch's reads).
  (trace as any).inPlay = focusRef ? { ref: focusRef, title: String(focusTitle).slice(0, 80), from: replyFocus ? "last_reply" : "state" } : null;
  if (couponTrace) (trace as any).couponAsk = couponTrace;
  if (promoTrace) (trace as any).promoPrefetch = promoTrace;
  if (shippingTrace) (trace as any).shippingAsk = shippingTrace;
  if (queryFrom) (trace as any).queryFrom = queryFrom;
  if (knowledgeQuery !== searchText && !aboutFocus) (trace as any).followUpQuery = knowledgeQuery.slice(0, 160);
  if (imageParts.length) (trace as any).images = imageParts.length;
  // fromInboundMs: how long before the match started her message came (the wait counts from it).
  if (matchP && !skipModel) (trace as any).visualMatch = { ...(matched ? { confidence: matched.confidence, source: matched.source, products: matched.products.map((p) => p.productId), ...(matchRead ? { read: matchRead } : {}) } : { late: true }), fromInboundMs: matchStarted - matchFrom };
  if (voiceRows.length) (trace as any).voice = { notes: voiceRows.length, heard: [...voice.texts.values()].filter(Boolean).length, empty: [...voice.texts.values()].filter((t) => !t).length, failed: voice.failed.map((f) => f.reason) };
  if (gotImages.attached.some((id) => earlierRows.some((m) => m.id === id))) (trace as any).imagesEarlier = gotImages.attached.filter((id) => earlierRows.some((m) => m.id === id)).length;
  if (gotImages.failed.length) (trace as any).imagesFailed = gotImages.failed.map((f) => f.reason);
  const call = async (choice: any, ceilingMs?: number) => {
    live();
    const s0 = d.now();
    const model = router === "micro" && trace.calls.length === 0 ? models.micro : models.main;
    // The call's own ceiling. The task budget decides whether ANOTHER call starts; a call that runs past its ceiling is
    // a hand-over, never an abort (2026-11-23, dev: the budget timer's abort read as "a newer turn took over" and the
    // turn's reply was dropped).
    const ceiling = ceilingMs ?? callCeilingMs();
    const ac = new AbortController();
    let timedOut = false;
    const onAbort = () => { if (!sideEffect) ac.abort(); };
    input.signal?.addEventListener("abort", onAbort);
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, ceiling);
    try {
      const r = await d.generate({
        tenantId: input.tenantId, model, messages, tools, toolChoice: choice, sessionId: `v3:${input.tenantId}:${config.id}`, signal: ac.signal,
        reasoningEffort: model === models.micro ? "minimal" : ((process.env.ENGINE_V3_EFFORT || process.env.REPLY_ENGINE_EFFORT || "low") as any), maxTokens: 1200,
        metadata: { type: lane === "live" ? "ai_bot" : "ai_bot_replay", conversationId: input.conversationId, aiAgentId: config.id, engine: "v3", turnId: input.turnId, systemPromptHash: trace.prefixHash } as any,
      });
      const u: any = r.usage ?? {};
      trace.calls.push({ model, ms: d.now() - s0, input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cached: u.cached_tokens ?? 0, tools: (r.toolCalls ?? []).map((c) => c.function?.name) });
      trace.tokens.input += u.input_tokens ?? 0; trace.tokens.output += u.output_tokens ?? 0; trace.tokens.cached += u.cached_tokens ?? 0;
      trace.rounds++;
      return r;
    } catch (err: any) {
      if (timedOut && !input.signal?.aborted) throw new CallTimeout(ceiling);
      throw err;
    } finally { clearTimeout(timer); input.signal?.removeEventListener("abort", onAbort); }
  };

  const turnTools = newTurnTools();
  // The store's product pages this process holds: a link the reply carries from an earlier turn is checked against them.
  const heldTitles: ShownProduct[] = await (async () => {
    const pt = await productTurnP;
    return pt ? d.catalogue(pt, locale) ?? [] : [];
  })().catch(() => []);
  const heldLinks: string[] = heldTitles.map((p) => String(p.url ?? "")).filter(Boolean);
  const env: RunnerEnv = {
    incoming, tenantId: input.tenantId, conversationId: input.conversationId, aiAgentId: config.id, lane, locale, cardChannel: false, skills: skills as any,
    refuse: (tool) => refuseOrderRead(tool, incoming, history as any[]) ?? refuseWrite(tool, incoming) ?? alreadyPending(tool, state.pending as any[]),
    prepare: (tool, args) => (/(?:list_products|search_products)$/.test(tool) ? cleanSearchArgs(args as any, incoming) : args),
    // The held catalogue's titles for a product search that timed out (tools.ts): a title with a word of the search.
    catalogueMatches: heldTitles.length ? (q: string) => {
      const ws = String(q ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3).map((w) => w.replace(/^[הולבמש](?=[\u0590-\u05FF]{3,})/u, ""));
      if (!ws.length) return [];
      return heldTitles.filter((p) => { const t = String(p.title ?? "").toLowerCase(); return ws.some((w) => t.includes(w)); }).map((p) => ({ title: p.title, url: p.url ?? null }));
    } : undefined,
    toolTimeoutMs: 4000, turn: turnTools,
    ctx: {
      tenantId: input.tenantId, aiAgentId: config.id, conversationId: input.conversationId, contactId: (contact as any)?.id, authToken: process.env.INTERNAL_SERVICE_TOKEN,
      runAdapterTool: async ({ toolFunctionName, args: raw }: any) => {
        let args: Record<string, unknown> = raw ?? {};
        if (isOrderStateChangingTool(toolFunctionName)) {
          const v = assertOrderTargetMatchesTurn({ message: incoming, args, isStateChanging: true });
          if (!v.ok) return { ok: false as const, reason: `wrong_order: ${v.reason}` };
        }
        // The complementary tool is the AI service's own read (woo-chat-turn), not a store endpoint: run here, as v2 does
        // (reply-engine/engine.ts), with the anchor checked against what this chat really showed (v3's records: the
        // product cards sent, the items offered, this turn's product data), offered once per product.
        if (toolFunctionName === WOO_COMPLEMENTARY_TOOL.function.name) {
          if (!(await complementOnP)) return { ok: false as const, reason: "complementary products are off for this business" };
          const anchorId = String((args as any)?.product_id ?? "").trim();
          const cardIds = await complement.shown(input.tenantId, input.conversationId).catch(() => [] as string[]);
          const seen = new Set<string>([...cardIds, ...((state.offeredItems ?? []) as any[]).map((o) => String(o?.ref ?? "")), ...pf.shown.map((p) => String(p.ref ?? "")), ...(focusRef ? [focusRef] : [])].filter(Boolean));
          if (!anchorId || !seen.has(anchorId)) {
            return { ok: false as const, reason: `Product ${anchorId || "(none)"} was never shown to this customer. Offer add-ons only for a product from the results you presented.` };
          }
          if (/^\d{1,12}$/.test(anchorId) && !(await complement.claim(input.conversationId, anchorId))) {
            return { ok: false as const, reason: "the add-ons for this product were already offered in this conversation; do not offer them again" };
          }
          const got = await complement.run(input.tenantId, anchorId, undefined, { exclude: [...new Set([...cardIds, ...((state.offeredItems ?? []) as any[]).map((o) => String(o?.ref ?? ""))])].filter((x) => x && x !== anchorId) });
          if (!got.ok || !got.result.length) await complement.release(input.conversationId, anchorId).catch(() => undefined);
          if (!got.ok) return got;
          // Empty: the store has nothing to offer with it, and the model must not fill that from general knowledge.
          return got.result.length
            ? { ok: true as const, result: got.result }
            : { ok: true as const, result: { products: [], note: "This store has nothing to offer with this product. Do not suggest items or kinds of items from general knowledge; search the store for a real item, or say nothing about what goes with it." } };
        }
        if (/^woocommerce\.(list_products|get_product|list_product_variations)$/.test(toolFunctionName)) args = { ...args, lang: locale };
        const dropped = droppedOrderSelectors(toolFunctionName, args);
        args = scrubOrderSelectors(toolFunctionName, args);
        const out: any = await d.adapter({ tenantId: input.tenantId, conversationId: input.conversationId, contactId: (contact as any)?.id, toolFunctionName, args, accessScope: "customer" });
        const asOf = labelInactiveOrders(toolFunctionName, out);
        return dropped ? withOwnNumberNote(asOf) : ownOrderNote(toolFunctionName, asOf);
      },
    } as any,
    deps: { knowledge: (t, q, a) => d.knowledge(t, q, a) },
  };

  const sources = new Map<string, V3Source>(pf.sources);
  // The bot's own earlier replies and the business profile are sources too (the model cites them as such).
  const earlierOut = (history as any[]).filter((m) => m.direction === "OUTBOUND").slice(-3).map((m) => String(m.body ?? "")).join("\n");
  if (earlierOut) sources.set("previous_reply", { id: "previous_reply", kind: "knowledge", text: earlierOut });
  // Without the voice's real example replies: an example is style, never a source of a fact (2026-11-24).
  if (company) sources.set("business", { id: "business", kind: "knowledge", text: JSON.stringify({ ...(company as any), observedVoice: voiceWithoutLength(voiceWithoutExamples((company as any).observedVoice)) }) });
  // The business's own rules (2026-11-23, replay 6: the measurement guide's link is in a rule, and the claim failed).
  const rulesText = [renderOwnerRules(ownerRules), config.customInstructions, config.instructions].filter((x) => typeof x === "string" && x.trim()).join("\n");
  if (rulesText) sources.set("business_rules", { id: "business_rules", kind: "knowledge", text: rulesText });
  const records: Array<{ tool: string; outcome?: string; decision?: string; args: any; content: string }> = [];
  // The turn's store searches for the per-item "not carried" rule: the model's, with the query in the store's script
  // when one was made, and the prefetch's only when its query is one item's (three words at most, not a mixed message).
  const itemSearches = (): ItemSearch[] => {
    const out: ItemSearch[] = records.filter((r: any) => r.searchState).map((r: any) => {
      const q = String(r.args?.query ?? "");
      let cached: string | null = null;
      try { cached = cachedQueryInScript(input.tenantId, q, "hebrew") ?? cachedQueryInScript(input.tenantId, q, "arabic"); } catch { cached = null; }
      return { queries: [q, r.translatedQuery, cached].filter(Boolean) as string[], state: String(r.searchState) };
    });
    const pq = String((pf as any).searchedQuery ?? "").trim();
    if (pq && pq.split(/\s+/).length <= 3) out.push({ queries: [pq], state: (pf.late ?? []).includes("products") ? "unknown" : pf.searched == null ? "unknown" : pf.searched > 0 ? "miss" : "empty" });
    return out;
  };
  // The courier, read by the code on a delivery question (2026-11-30, replay of Teva's turn on 0e47bfcb: the model read
  // the order only and said the courier had no record of it, a fact nothing read). With an order number in her
  // message, the courier is read here, before the model: the order number as the reference, her phone beside it. The
  // model answers from it, and the courier rule always has its evidence.
  const courierRef = courier && deliveryNote && !skipModel ? orderNumberIn(incoming) : null;
  if (courier && courierRef) {
    const args = { reference: courierRef, ...(String(conversation.channel).toUpperCase() === "WHATSAPP" && conversation.customerExternalId ? { phone: String(conversation.customerExternalId) } : {}) };
    const tool = `${courier}.list_recent_deliveries`;
    const t0 = d.now();
    // The store's order by the same number, beside the courier read: its date and status are the turn's evidence too.
    const orderTool = storePlatform === "woocommerce" ? "woocommerce.get_order" : null;
    const [got, order]: any[] = await Promise.all([
      d.adapter({ tenantId: input.tenantId, conversationId: input.conversationId, contactId: (contact as any)?.id, accessScope: "customer", toolFunctionName: tool, args }).catch((e: any) => ({ ok: false, reason: String(e?.message ?? "error").slice(0, 120) })),
      orderTool ? d.adapter({ tenantId: input.tenantId, conversationId: input.conversationId, contactId: (contact as any)?.id, accessScope: "customer", toolFunctionName: orderTool, args: { order_id: courierRef } }).catch(() => null) : Promise.resolve(null),
    ]);
    if (orderTool && order?.ok) {
      const oc = JSON.stringify(order.result);
      records.push({ tool: orderTool, outcome: "ok", decision: "allow", args: { order_id: courierRef }, content: oc });
      sources.set("O1", { id: "O1", kind: "tool", text: `${orderTool} ok ${oc}`, action: false, ok: true });
      messages.splice(messages.length - 1, 0, { role: "system", content: `## The store's order ${courierRef} (read now; source O1 for your claims)\n${oc.slice(0, 3000)}` });
    }
    const ok = !!got?.ok;
    const content = JSON.stringify(ok ? got.result : { ok: false, reason: got?.reason ?? "error" });
    records.push({ tool, outcome: ok ? "ok" : "error", decision: "allow", args, content });
    trace.tools.push({ tool, outcome: ok ? "ok" : "error", ms: d.now() - t0, boundMs: null } as any);
    sources.set("C1", { id: "C1", kind: "tool", text: `${tool} ${ok ? "ok" : "error"} ${content}`, action: false, ok });
    messages.splice(messages.length - 1, 0, { role: "system", content: `## The courier's deliveries for order ${courierRef} (read now; source C1 for your claims)\n${content.slice(0, 3000)}` });
    (trace as any).courierPrefetch = { ok, ms: d.now() - t0 };
  }
  // The invoice of her order, by the source chain (invoice.ts): the link on the order, then the connected systems that
  // serve invoices (the elected payments system first), then a person. Read in her scope: the guard decides it is hers.
  let invoice: InvoiceChainResult | null = null;
  if (invoiceTurn) {
    const t0i = d.now();
    const scoped = (toolFunctionName: string, args: Record<string, unknown>) => d.adapter({ tenantId: input.tenantId, conversationId: input.conversationId, contactId: (contact as any)?.id, accessScope: "customer", toolFunctionName, args });
    const tools = invoiceToolsInOrder(connectedSlugs, d.toolsOf ?? (() => []), coreMap);
    invoice = await invoiceChain({
      orderNumber: orderNumberIn(incoming) ?? inboundAll.slice(-5).map((m) => orderNumberIn(m)).filter(Boolean).at(-1) ?? null,
      tools,
      deps: {
        readOrder: (n) => scoped("woocommerce.get_order", { order_id: n }),
        listOrders: () => scoped("woocommerce.list_customer_orders", {}),
        callTool: (tool, args) => scoped(tool, args),
      },
    });
    if (invoice.url) sources.set("I1", { id: "I1", kind: "tool", text: `invoice of order ${invoice.orderNumber ?? ""} ok ${JSON.stringify({ order_number: invoice.orderNumber, invoice_url: invoice.url })}`, action: false, ok: true });
    const sentBefore = !!invoice.url && (history as any[]).some((m) => m.direction === "OUTBOUND" && replySendsLink(String(m.body ?? ""), invoice!.url!));
    (invoice as any).sentBefore = sentBefore;
    messages.splice(messages.length - 1, 0, { role: "system", content: invoiceNote(invoice, sentBefore) });
    (trace as any).invoice = { source: invoice.source, found: !!invoice.url, reason: invoice.reason ?? null, tried: invoice.tried, sentBefore, ms: d.now() - t0i };
  }
  // Which system serves each part (Omer's source chain), on a turn about an order, a delivery or an invoice: a fact of a
  // part is read from its system first, then another connected system that serves the part; an unmapped part is not
  // guessed (renderBusinessCoreBlock states it).
  // The code was right: the order it opens is the customer's now (the guard reads the grant); answer about it.
  if (verifiedOrder) messages.splice(messages.length - 1, 0, { role: "system", content: `## The customer just verified order ${verifiedOrder.split(":").slice(2).join(":")} with a code sent to the phone or email stored on it\nRead that order with the ${verifiedOrder.split(":")[1]} order tools and answer what they asked about it in their earlier messages. Do not say anything about the code or the verification: a fixed line already thanks them.` });
  const coreBlock = !skipModel && (cues.orders || invoiceTurn || !!deliveryNote || !!verifiedOrder || !!pairOrder) ? renderBusinessCoreBlock(coreMap) : "";
  if (coreBlock) messages.splice(messages.length - 1, 0, { role: "system", content: `${coreBlock}\nA fact of a part comes from its system above first, then from another connected system that serves that part; only then a person.` });
  // An order question on a chat that proves no identity (2026-12-15, support audit item 2, live dev web chat): the
  // model asked for "the order number, or the phone or email used" before any tool ran, so the guard's refusal never
  // reached it. The same words as the guard, told before the model writes.
  const tagText = tagNote(tagNames);
  if (tagText) messages.splice(messages.length - 1, 0, { role: "system", content: tagText });
  const pairText = !skipModel ? pairNote(pairGate) : null;
  if (pairText) messages.splice(messages.length - 1, 0, { role: "system", content: pairText });
  if (pairGate.kind !== "none" || (pairGate.why && !["verification_on", "channel_proves_identity", "no_store", "no_order_talk", "no_pair_part", "edge", "replay"].includes(pairGate.why))) (trace as any).orderPair = { kind: pairGate.kind, why: (pairGate as any).why ?? null };
  // An order this chat opened earlier (a code or a pair), asked about again: read it, no new ask.
  const proofless = !IDENTITY_PROVING_CHANNELS.has(String(conversation.channel ?? "").toUpperCase());
  const openOrders = !skipModel && cues.orders && !!storePlatform && proofless && !verifiedOrder && pairGate.kind === "none" && lane === "live" && !readOrderVerification(config.interactiveMessages).enabled
    ? await (d.pairGate ?? livePairGateDeps).open(input.tenantId, input.conversationId).catch(() => [] as string[]) : [];
  const openNote = openOrderNote(openOrders);
  if (openNote) { messages.splice(messages.length - 1, 0, { role: "system", content: openNote }); (trace as any).openOrders = openOrders.length; }
  const noIdentityNote = !skipModel && cues.orders && !!storePlatform && !verifiedOrder && pairGate.kind === "none" && !openOrders.length && proofless
    ? noIdentityReason(readOrderVerification(config.interactiveMessages).enabled) : null;
  if (noIdentityNote) {
    messages.splice(messages.length - 1, 0, { role: "system", content: `## This chat cannot prove who the customer is\n${noIdentityNote.replace(/^no_customer_identity: /, "")}` });
    (trace as any).noIdentity = readOrderVerification(config.interactiveMessages).enabled ? "order_number_only" : "order_and_contact";
  }
  let out: { reply: string; claims: V3Claim[]; handoff: string | null; card?: CardUpdate; quickReplies?: unknown; sendVideo?: unknown; skill?: unknown; answered?: unknown; tag?: unknown; products?: unknown } | null = null;
  // The model's drafts as written, before any sentence was cut (newest-ask.ts: a cut never leaves a leftover as the answer).
  const modelDrafts: string[] = [];
  let handoffWhy: string | null = null;
  let respondId: string | null = null;
  if (edge.action === "handoff") { out = { reply: edge.lead ? edge.lead[locale] : "", claims: [], handoff: edge.why }; (trace as any).edge = edge.why; }
  if (edge.action === "reply") { out = { reply: edge.lead[locale], claims: [], handoff: null }; (trace as any).edge = edge.why; }
  if (orderGate.kind !== "none" || (orderGate.why && !["off", "channel_proves_identity", "no_store", "no_order_ref", "edge", "replay"].includes(orderGate.why))) (trace as any).orderVerify = orderGate.kind === "verified" ? { kind: "verified" } : { kind: orderGate.kind, why: (orderGate as any).why ?? null };
  if (edge.action === "silent") (trace as any).edge = edge.why;
  (trace as any).edgeAction = edge.action;
  for (let round = 0; !out && !skipModel; round++) {
    const lastCall = trace.calls.length + 1 >= budget.calls || d.now() > deadline - 1500;
    let r: any;
    try { r = await call(lastCall ? { type: "function", function: { name: "respond" } } : "required"); }
    catch (err: any) {
      if (err?.name !== "CallTimeout") throw err;
      // The model call timed out (2026-12-15, Support's audit: 3 of 16 gate hand-overs were "ran past 12000 ms" on the
      // first call, "אפשר להגיע לאיסוף עצמי?"): a provider stall, not a hard question. Tried ONCE more, shorter and
      // forced to answer, while nothing was written; a second stall is the hand-over, as before.
      if ((trace as any).callRetried || sideEffect) { trace.overBudget = true; handoffWhy = err.message; break; }
      (trace as any).callRetried = true;
      try { r = await call({ type: "function", function: { name: "respond" } }, retryCeilingMs()); }
      catch (err2: any) { if (err2?.name === "CallTimeout") { trace.overBudget = true; handoffWhy = err2.message; break; } throw err2; }
    }
    const allCalls = (r.toolCalls ?? []) as ModelToolCall[];
    const resp = allCalls.find((c) => c.function?.name === "respond");
    // respond beside a real tool call is not the answer (2026-11-30, replay of Teva's turn: [respond, get_order] in one
    // message; the empty respond was taken as final, get_order never ran, the turn handed over). The tools run, that
    // respond is dropped, and the round goes on with their results. Only respond on its own (or the forced last call)
    // is final.
    const others = allCalls.filter((c) => c.function?.name !== "respond");
    const final = resp && (!others.length || lastCall);
    if (resp && !final) (trace as any).respondWithTools = ((trace as any).respondWithTools ?? 0) + 1;
    const calls = final ? allCalls : others;
    if (final && resp) {
      const a = parseArgs(resp.function?.arguments);
      if (a && typeof a.reply === "string") { out = { reply: a.reply, claims: Array.isArray(a.claims) ? a.claims : [], handoff: a.handoff ? String(a.handoff) : null, card: a.card, quickReplies: a.quick_replies, sendVideo: a.send_video, skill: a.skill !== undefined ? a.skill : (out as any)?.skill, answered: a.answered, tag: a.tag !== undefined ? a.tag : (out as any)?.tag, products: a.products }; respondId = resp.id; }
      else { handoffWhy = "the model's answer could not be read"; break; }
      break;
    }
    if (!calls.length) { if (r.content?.trim()) out = { reply: r.content.trim(), claims: [], handoff: null }; else handoffWhy = "the model gave no answer"; break; }
    if (lastCall || trace.calls.length >= budget.calls) { trace.overBudget = true; handoffWhy = `over the ${type} budget (${budget.calls} calls, ${budget.ms} ms)`; break; }
    live();
    if (calls.some((c) => WRITE_TOOL(String(c.function?.name ?? "")))) {
      // Before the round: an approval request or a write may happen inside it, and from here the turn is not cancelled.
      // The pipeline's guard first: a turn already cancelled throws here (V3TurnCancelled) and writes nothing.
      if (input.turnId && lane === "live") await d.markSideEffect(input.turnId, "tool_write");
      sideEffect = true;
    }
    const s0 = d.now();
    d.phase?.report(calls.map((c: any) => toolPhase(String(c.function?.name ?? ""))).find(Boolean) ?? null);
    // A store call is never started with too little time to finish (2026-11-23, prod: searches timed out at 1.8 and
    // 3.3 s): at least 3 s; an order read of her own gets the runner's 10 s rule on top (SINGLE_ORDER_READ).
    // continue_on_whatsapp is the engine's own (the widget's send), never the shared runner's.
    const waCalls = waOffer ? calls.filter((c: any) => c.function?.name === CONTINUE_ON_WHATSAPP) : [];
    const otherCalls = calls.filter((c: any) => !waCalls.includes(c));
    const recs = [
      ...(otherCalls.length ? await d.runTools({ ...env, toolTimeoutMs: Math.max(V3_TOOL_FLOOR_MS, Math.min(4000, deadline - d.now() - 1500)), stageMs } as any, otherCalls) : []),
      ...(await Promise.all(waCalls.map(async (c: any) => {
        const t = d.now();
        const args = parseArgs(c.function?.arguments) ?? {};
        const r: ContinueResult = await (d.continueOnWhatsapp ?? defaultContinue)({ tenantId: input.tenantId, conversation, phone: String(args.phone ?? ""), consentText: incoming, locale, lane })
          .catch(() => ({ outcome: "unavailable" as const }));
        (trace as any).whatsappContinue = r.outcome;
        const content = r.outcome === "sent" ? "{\"ok\":true,\"status\":\"sent\",\"note\":\"a WhatsApp message from the business's number was sent to the customer's phone\"}"
          : r.outcome === "link" ? JSON.stringify({ ok: true, status: "link", url: r.url, note: "no phone send possible: give the customer this link to continue on WhatsApp" })
          : JSON.stringify({ ok: false, status: r.outcome });
        return { callId: c.id, tool: CONTINUE_ON_WHATSAPP, args, decision: "allow", content, ms: d.now() - t, outcome: r.outcome === "sent" || r.outcome === "link" ? "ok" : "error" } as any;
      }))),
    ];
    stageMs[`tools_${round + 1}`] = d.now() - s0;
    d.phase?.report("writing");
    messages.push({ role: "assistant", content: r.content ?? "", tool_calls: calls });
    for (const rec of recs) {
      records.push(rec);
      messages.push({ role: "tool", tool_call_id: rec.callId, content: rec.content });
      trace.tools.push({ tool: rec.tool, outcome: rec.outcome, ms: rec.ms, boundMs: (rec as any).boundMs ?? null, ...((rec as any).searchState ? { searchState: (rec as any).searchState } : {}), ...((rec as any).translatedQuery ? { translatedQuery: (rec as any).translatedQuery } : {}) } as any);
      const id = `T${trace.tools.length}`;
      const action = WRITE_TOOL(rec.tool);
      if (action && (rec.outcome === "ok" || rec.outcome === "approval")) sideEffect = true;
      sources.set(id, { id, kind: "tool", text: `${rec.tool} ${rec.outcome ?? ""} ${rec.content}`, action, ok: rec.outcome === "ok" || rec.outcome === "approval" || rec.outcome === "simulated" });
      messages.push({ role: "system", content: `(The result of ${rec.tool} above is source ${id} for your claims.)` });
    }
  }
  mark("model");

  // The owner-rule judge on the first draft, started now, beside the checks that follow (Supervisor 12-14: the judge
  // took ~3 s after verify on every turn, gpt-6-luna). Its verdict is used only for the very reply it judged: a reply
  // that any later step changed is judged again, as before. Same judge, same inputs, same rules for when it runs.
  const ruleList = contentRules(ownerRules);
  const ruleJudge: RuleCheck | null = !skipModel && router === "main" && ruleList.length && ownerRuleCheckOn()
    ? (d.ruleCheck ?? (d.generate === generateResponse ? judgeWith(d.generate, { tenantId: input.tenantId, model: models.main, signal: input.signal, metadata: { type: lane === "live" ? "ai_bot" : "ai_bot_replay", conversationId: input.conversationId, aiAgentId: config.id, engine: "v3", turnId: input.turnId } }) : null))
    : null;
  const judgeIncoming = voiceSpelling.length ? `${said}\n(The business writes ${voiceSpelling.map((p) => `"${p.heard}" as "${p.written}"`).join(", ")}.)` : said;
  type JudgeRun = { reply: string; p: Promise<{ verdict: Awaited<ReturnType<RuleCheck>> | null; error: string | null }> };
  const runJudge = (reply: string): JudgeRun => ({
    reply,
    p: ruleJudge!({ rules: ruleList, incoming: judgeIncoming, reply, locale })
      .then((verdict) => ({ verdict, error: null }), (e: any) => ({ verdict: null, error: e?.name === "CallTimeout" || /timeout|abort/i.test(String(e?.message ?? "")) ? "late" : "error" })),
  });
  // Not when the owner-price check below would hold this draft: the judge is then never asked (as before).
  const priceHoldsDraft = (o: NonNullable<typeof out>): boolean => !!heldPrice(String(o.reply), incoming, ownerPriceBans(ownerRules), (sentence: string) => (o.claims ?? []).some((c: any) => {
    const kind = sources.get(String(c?.sourceId ?? ""))?.kind;
    const nums = String(c?.value ?? "").match(/\d+/g) ?? [];
    return (kind === "product" || kind === "order") && nums.length > 0 && nums.every((n) => sentence.includes(n));
  }));
  const earlyJudge: JudgeRun | null = ruleJudge && out?.reply && String(out.reply).split(/\s+/).filter(Boolean).length >= 3 && !priceHoldsDraft(out) ? runJudge(String(out.reply)) : null;

  // Look before handing over (2026-11-23, prod replay: v3 handed over with "אבדוק איזה משטח מתאים" after the customer
  // gave "רוחב 18 ס״מ ועומק 35 ס״מ"; v2's unlooked_pass rule). A hand-over for missing information with no lookup this
  // turn is not taken: the engine looks (the store on her last messages, the knowledge when none was fetched) and the
  // model answers again from what was found. Once.
  // By kind (2026-11-23, prod replay: a knowledge search alone ran, and the measurements turn never read the store).
  const productLooked = records.some((r) => /(?:list_products|search_products|get_product)$/.test(r.tool)) || pf.blocks.some((b) => b.id.startsWith("P"));
  const knowledgeLooked = records.some((r) => r.tool === "search_knowledge") || pf.blocks.some((b) => b.id.startsWith("K"));
  // Looked, but only for her own last words (2026-11-29, prod Amazonas "ומתי נפתח?", Teva "שקד תבור", "בעלת המקום"): a
  // hand-over for something not found gets one wider search first, on her recent messages and the product in play,
  // the knowledge and (with a product in play or asked about) the store, whatever this turn already read.
  // An owner rule for information not found is a missing fact here (2026-12-05, prod replay of c0df2214b: rule 1 "not in
  // the knowledge or the store" cited with no store search): it gets the wider look first, the store included.
  const notFoundRules = notFoundRuleNumbers(numberedRules(ownerRules));
  if (notFoundRules.length) (trace as any).notFoundRules = notFoundRules;
  const ownerNotFound = !!out?.handoff && notFoundHandover(out.handoff, notFoundRules);
  const factHo = !!out?.handoff && !skipModel && (factHandoff(out.handoff) || ownerNotFound) && d.now() - t0 < V3_RESOLVE_MAX_MS;
  const wider = factHo && (productLooked || knowledgeLooked);
  if (out?.handoff && !skipModel && (!(productLooked && knowledgeLooked) || factHo) && !discovery.hold && !discovery.noCards) {
    const recent = spokenOnly([...inboundAll.slice(-3), incoming, wider ? focusTitle : ""].filter((m, i, a) => m && a.indexOf(m) === i).join(" ")).slice(0, 400);
    // A product she named in Hebrew letters by its Latin title (namedAcrossScripts): read by its id beside the search,
    // which her words never find (2026-11-29, prod replay of 3d518c4c: "המאסט" for "קיט must have").
    const named: ShownProduct[] = wider && !!pdeps.products && storePlatform === "woocommerce"
      ? await (async () => {
        const pt = await productTurnP;
        const cat = pt ? d.catalogue(pt, locale) : null;
        return cat ? namedAcrossScripts([...inboundAll.slice(-3), incoming].join(" "), cat, [focusRef, ...pf.shown.map((x) => x.ref)]) : [];
      })().catch(() => [])
      : [];
    const wantProducts = !!pdeps.products && (cues.products || attributeGiven(incoming) || (wider && !!focusTitle) || named.length > 0 || ownerNotFound) && (!productLooked || wider);
    const wantKnowledge = !knowledgeLooked || wider;
    if (wantProducts || wantKnowledge) {
      const lookDeps: PrefetchDeps = named.length && pdeps.products
        ? { ...pdeps, products: async (q) => {
          const [found, ...reads] = await Promise.all([
            pdeps.products!(q).catch(() => null),
            ...named.map((n) => d.adapter({ tenantId: input.tenantId, conversationId: input.conversationId, contactId: (contact as any)?.id, accessScope: "customer", toolFunctionName: "woocommerce.get_product", args: { product_id: n.ref, lang: locale } }).catch(() => null)),
          ]);
          return { ok: true, result: [...reads.flatMap((r) => itemsOf(r)), ...itemsOf(found)] };
        } }
        : pdeps;
      const more = await prefetch({ cues: { knowledge: wantKnowledge, products: wantProducts, orders: false, why: ["before_handoff"] }, query: recent, timeoutMs: prefetchTimeoutMs(), deps: lookDeps });
      // Ids after the ones the turn already has; what the turn already read is not given again.
      const had = new Set([...sources.values()].map((x) => String(x?.text ?? "")));
      const renum = more.blocks.filter((b) => !had.has(String(more.sources.get(b.id)?.text ?? "\u0000"))).map((b) => ({ ...b, id: `L${b.id}` }));
      for (const b of renum) sources.set(b.id, { ...(more.sources.get(b.id.slice(1)) as V3Source), id: b.id });
      (trace as any).lookedBeforeHandoff = { products: wantProducts, knowledge: wantKnowledge, found: renum.length, read: more.blocks.length, query: recent.slice(0, 160), titles: renum.slice(0, 4).map((b) => String(b.title ?? "").slice(0, 60)), ...(wider ? { wider: true } : {}), ...(named.length ? { named: named.map((n) => String(n.title).slice(0, 60)) } : {}) };
      if (renum.length) {
        messages.push({ role: "assistant", content: "", tool_calls: [{ id: respondId ?? "respond_1", type: "function", function: { name: "respond", arguments: JSON.stringify(out) } }] });
        messages.push({ role: "tool", tool_call_id: respondId ?? "respond_1", content: `${wider ? "Not sent: you handed over after looking only for the customer's last words. Here is what a wider search on the conversation found" : "Not sent: you handed over without looking. Here is what the business has for the customer's words"}:\n\n${renum.map((b) => `## [${b.id}] ${b.title}\n${b.text}`).join("\n\n")}\n\nAnswer from it (claims cite these ids). Hand over only if it truly does not answer.` });
        const r2 = await call({ type: "function", function: { name: "respond" } }).catch(() => null);
        const a = parseArgs(r2?.toolCalls?.find((c: any) => c.function?.name === "respond")?.function?.arguments);
        if (a && typeof a.reply === "string") { out = { reply: a.reply, claims: Array.isArray(a.claims) ? a.claims : [], handoff: a.handoff ? String(a.handoff) : null, card: a.card ?? out.card, quickReplies: a.quick_replies, sendVideo: a.send_video, skill: a.skill !== undefined ? a.skill : (out as any)?.skill, answered: a.answered, tag: a.tag !== undefined ? a.tag : (out as any)?.tag, products: a.products }; respondId = r2?.toolCalls?.[0]?.id ?? respondId; }
        pf.shown.push(...more.shown);
      }
    }
  }

  // An owner rule's hand-over whose own reason says the rule's condition is not met (2026-11-25, prod Smoovee: "owner rule
  // 1: צריך להעביר לנציג כשנשלחות מידות רוחב ועומק בסיס המכשיר; כעת נשלח דגם בלבד"): not taken. The model is asked
  // again, once, to answer; it hands over on the rule only once the condition holds.
  if (out?.handoff && !skipModel && ownerRuleNotMet(out.handoff)) {
    (trace as any).ownerRuleNotMet = String(out.handoff).slice(0, 200);
    messages.push({ role: "assistant", content: "", tool_calls: [{ id: respondId ?? "respond_1", type: "function", function: { name: "respond", arguments: JSON.stringify(out) } }] });
    messages.push({ role: "tool", tool_call_id: respondId ?? "respond_1", content: "Not sent: your handoff reason says the owner rule's condition is not met yet. Hand over on an owner rule only when its condition is met in this conversation now. Answer the customer instead; when the rule waits for details she has not given, ask for them. Set handoff only for another real reason." });
    const r2 = await call({ type: "function", function: { name: "respond" } }).catch(() => null);
    const a = parseArgs(r2?.toolCalls?.find((c: any) => c.function?.name === "respond")?.function?.arguments);
    if (a && typeof a.reply === "string") {
      out = { reply: a.reply, claims: Array.isArray(a.claims) ? a.claims : [], handoff: a.handoff ? String(a.handoff) : null, card: a.card ?? out.card, quickReplies: a.quick_replies, sendVideo: a.send_video, skill: a.skill !== undefined ? a.skill : (out as any)?.skill, answered: a.answered, tag: a.tag !== undefined ? a.tag : (out as any)?.tag, products: a.products ?? (out as any)?.products };
      respondId = r2?.toolCalls?.[0]?.id ?? respondId;
    }
    // Still the same rule, still not met: the question the rule waits for is better than a wrong hand-over, but the
    // engine cannot write it; the hand-over stands, and the trace says so.
    if (out?.handoff && ownerRuleNotMet(out.handoff)) (trace as any).ownerRuleNotMetAgain = true;
  }

  // Her invoice was found and the reply does not send it (handed over, or "it is sent by mail"): asked again, once, to
  // send the link (2026-12-02, Teva; the model answered from a knowledge sentence about how invoices are sent).
  if (out && !skipModel && invoice?.url && !(invoice as any).sentBefore && !replySendsLink(out.reply, invoice.url)) {
    (trace as any).invoiceAskedAgain = true;
    messages.push({ role: "assistant", content: "", tool_calls: [{ id: respondId ?? "respond_1", type: "function", function: { name: "respond", arguments: JSON.stringify(out) } }] });
    messages.push({ role: "tool", tool_call_id: respondId ?? "respond_1", content: `Not sent: the customer asked for her invoice, and source I1 has the invoice link of her order ${invoice.orderNumber ?? ""}. Send her that link in the reply (claims cite I1), with no hand-over.` });
    const r2 = await call({ type: "function", function: { name: "respond" } }).catch(() => null);
    const a = parseArgs(r2?.toolCalls?.find((c: any) => c.function?.name === "respond")?.function?.arguments);
    if (a && typeof a.reply === "string" && replySendsLink(a.reply, invoice.url)) {
      out = { reply: a.reply, claims: Array.isArray(a.claims) ? a.claims : [], handoff: a.handoff ? String(a.handoff) : null, card: a.card ?? out.card, quickReplies: a.quick_replies, sendVideo: a.send_video, skill: a.skill !== undefined ? a.skill : (out as any)?.skill, answered: a.answered, tag: a.tag !== undefined ? a.tag : (out as any)?.tag, products: a.products ?? (out as any)?.products };
      respondId = r2?.toolCalls?.[0]?.id ?? respondId;
    }
  }

  // The verifier, for the resolve round after the gates (2026-11-27).
  let checkDraft: ((o: { reply: string; claims: V3Claim[]; handoff: string | null }) => { ok: boolean; failed: any[]; verified: number }) | null = null;
  let lastV: { ok: boolean; failed: any[] } | null = null;
  let lastSecond: { reply: string; claims: V3Claim[]; handoff: string | null; card?: any } | null = null;
  // ── Verify: one re-ask with the reason, then a hand-over ──
  if (out && !skipModel) {
    const firstReply = !(history as any[]).some((m) => m.direction === "OUTBOUND");
    const styleOf = (text: string) => styleReasons(text, { locale, incoming, firstReply, addressForm: feminine ? "feminine" : null, smallTalk: router === "micro" });
    const voiceExamples = examplesFromVoice((company as any)?.observedVoice);
    const greetShare = voiceGreetingShare((company as any)?.observedVoice);
    // What the knowledge gave this turn (the prefetched sources), for "no exact range" against a stated one.
    const knowledgeText = () => [...sources.values()].filter((x: any) => x.kind === "knowledge").map((x: any) => String(x.text ?? "")).join("\n");
    // Options the reply names: a product of this turn's data (the cards' own matcher), "X או Y", or a list.
    const namesAnOption = (t: string) => namedByWord(t, pf.shown).length > 0 || /[\p{L}\d]\s+או\s+[\p{L}]/u.test(t) || /\n\s*(?:[-*•]|\d+[.)])\s/.test(t);
    const check = (o: { reply: string; claims: V3Claim[]; handoff: string | null }) => {
      // A fact asked again that the customer cannot give (asked.ts; Omer 2026-12-01: answer with the best match, never
      // ask it again, no hand-over for it; a photo offered once).
      const again = !o.handoff ? repeatedAsk(o.reply, askedRows()) : null;
      // The other repeat checks judge the reply without that question (already reported above, cut if it stays).
      const rest = again ? withoutRepeatedAsk(o.reply, askedRows()) : o.reply;
      // What is NOT stated is no claim (2026-11-24, replay 11: "הדף מציג את הבובון... בלי לציין מידות" failed as a fact).
      const claims = (o.claims ?? []).filter((c) => !(saysNotKnown(String(c?.value ?? "")) || V3_NOT_KNOWN.test(String(c?.value ?? "")) || /(?<![\u0590-\u05FF])(?:בלי|ללא)\s+(?:לציין|פירוט|ציון)|לא\s+(?:מצוין|מפורט|מופיע|ידוע)/u.test(String(c?.value ?? ""))));
      // A gendered address on a neutral business is fixed in code, never a re-ask (2026-12-03, b8ad replay, Smoovee:
      // "תרצי" was one of three reasons and the turn was handed over): the neutral form (gates neutralSecondPerson),
      // kept only when it leaves no gendered address behind.
      if (locale === "he" && !feminine && o.reply && styleOf(o.reply).some((x) => x.startsWith("style: gendered address"))) {
        const fixed = neutralSecondPerson(o.reply);
        if (fixed !== o.reply && !styleOf(fixed).some((x) => x.startsWith("style: gendered address"))) {
          o.reply = fixed;
          (trace as any).addressFixed = ((trace as any).addressFixed ?? 0) + 1;
        }
      }
      // A composed link with a product of this turn behind it: that product's own link, in code (verify.ts withRealLinks).
      const composed = linksNotInSources(o.reply, sources, heldLinks);
      if (composed.length) {
        const fixedLinks = withRealLinks(o.reply, composed, [...pf.shown, ...productsFromRecords(records)]);
        if (fixedLinks.replaced) { o.reply = fixedLinks.text; (trace as any).linkReplaced = ((trace as any).linkReplaced ?? 0) + fixedLinks.replaced; }
      }
      const r = verifyTurn({ reply: o.reply, claims, sources, handoff: !!o.handoff, customerSaid: [...inboundAll.slice(-6), incoming].join("\n"), customerImage, knownLinks: heldLinks });
      // Not on a pair ask (live test 2026-12-15): "the card already holds order_number" made the model drop the number
      // and ask only for "the phone", naming the field that did not match.
      const st = [...styleOf(o.reply), ...(pairAskAgain ? [] : asksCollectedAgain(o.reply, (state.facts ?? {}) as any))];
      // A real example reply is the business's style, never this customer's answer (voice-examples.ts, 2026-11-24).
      const copied = copiedExample(o.reply, voiceExamples);
      // No length re-ask (2026-12-15, Support's all-tenant audit: "far longer than this business writes" fired on about half
      // the turns of Teva, Alea, NE'A and Amazonas and gave telegraphic replies). The prompt asks for a reasonable length.
      // A choice with nothing to choose from ("איזו אפשרות מתאימה לך?" after "אין דגם בדיוק 40×40", replay of c458051e
      // with Smoovee's owner rule): name the closest options from the context, or ask what she needs.
      // A search, a check or a reply promised for later (2026-11-25, replay: "היי! אחפש משטח במידה הזו."): there is no
      // later. Search now with a tool, answer, or set handoff.
      // The pair asked again on a mismatch is the point (live test 2026-12-15: the repeat checks turned it into a hand-over).
      if (again && !pairAskAgain) st.push(`the reply asks again for what the customer cannot give ("${again.question.slice(0, 80)}"): never ask it again. Answer with the best match from the context: name the closest product and what its listed fits say${photoOffered() ? ", and do not ask for a photo again" : "; you may offer a photo once"}`);
      if (!o.handoff && !pairAskAgain && rest && repeatsPrevious(rest, lastBotLine)) st.push("the reply repeats your previous message word for word: answer what the customer just wrote, in other words, or set handoff");
      // Not style only (styleOnlyFailure does not list it): said again after the re-ask, the turn hands over, once,
      // instead of sending the same point a third time. A short line ("אפשר לכתוב את השאלה כאן?") is not judged here.
      // Not when she asked the same again: the earlier answer is the answer (asksAgain).
      // A late follow-up names the found product: that IS its point, even when an earlier turn named it (P0 16:14 b1b5ebbb).
      if (!o.handoff && !askedAgain && !pairAskAgain && !input.lateFollowUp && rest && repeatsRecent(rest, recentBotLines)) st.push("the reply says again what you already told the customer: do not repeat it. Answer what the customer just wrote with something new from the context; when what is needed is still missing, or a rule says a person handles it, set handoff (once) instead of saying it again");
      // What the courier shows, said with no courier read this turn: an invented fact (2026-11-30, replay of Teva's
      // turn on 0e47bfcb: "לא קיבלתי אותה במעקב המשלוחים" after get_order only).
      if (courier && COURIER_CLAIM.test(o.reply) && !records.some((r) => r.tool.startsWith(`${courier}.`) && r.outcome === "ok")) st.push(`the reply says what the courier shows, and the courier was not read this turn: say nothing about the delivery's state; answer from what was read, or set handoff`);
      // Never to the channel she is writing on (2026-12-08, prod cmxeo3gi: "send the team a WhatsApp" on WhatsApp).
      const sameCh = sameChannelRedirect(o.reply, conversation.channel);
      if (sameCh) st.push(`style: the reply sends the customer to ${channelName(conversation.channel)}, and this conversation is already on ${channelName(conversation.channel)}: never send them to the channel they are writing on; say what happens here instead ("${sameCh.replace(/"/g, "'")}")`);
      // The business's rules are instructions to you, never news to the customer (dev 3x 8f259708e: "our rule sends
      // questions about shipping abroad to the chat"). Soft: one re-ask, then the sentence goes.
      const ruleTalk = talksAboutRules(o.reply);
      if (ruleTalk) st.push(`style: the reply tells the customer about the business's rules: never mention a rule, a policy or how questions are routed; just answer, or set handoff ("${ruleTalk.replace(/"/g, "'")}")`);
      // A rule that only sends her where she already is says nothing about the answer (dev 3x: an invented "כן" to
      // "do you ship abroad?"): a yes or no with no source claimed is an invented fact.
      if (hereRules.length && !o.handoff && OPENS_YES_NO.test(o.reply) && claims.length === 0) st.push("the reply answers yes or no and no source says so: a rule that sends the customer to the channel they are on is no answer. Answer only from the sources, or set handoff (missing_fact) so a person continues here");
      // A dead end (dev 3x f51556d75: "not stated here. You can keep asking here." with no hand-over): re-asked once;
      // the gate in decide() turns what is left into the hand-over.
      if (!o.handoff && !smallTalk(incoming) && deadEnd(o.reply, { claims: claims.length, hereRule: hereRules.length > 0, notKnown: (x) => V3_NOT_KNOWN.test(x) || saysNotKnown(x) })) st.push("the reply answers nothing and tells the customer they can keep asking here, where nobody will answer: answer from a source, or set handoff (missing_fact) so a person continues; never say both \"not stated\" and \"ask here\"");
      // Our own lookup failing is never the customer's news (2026-11-30, replay of Teva's turn: "ובדיקת הפרטים נכשלה").
      if (TOOL_FAILURE_TALK.test(o.reply)) st.push("the reply tells the customer that a lookup or a check failed: never say that; a failed read is no evidence. Answer from what was read, or set handoff");
      // Never commits the business on a claim (item D, 2026-11-27): "זה פגם", "נחליף לך", "תקבלי החזר" with no tool done.
      if (commitsOnClaim(o.reply) && !records.some((r) => WRITE_TOOL(r.tool) && r.outcome === "ok")) st.push("the reply confirms a defect or promises a refund, a replacement or a repair: never decide that; describe what is seen, collect the order number, and hand over with needs_human_action");
      // A detail the customer already gave is never asked again (newest-ask.ts asksForGiven; Medina cb3c1f64 turn 8).
      const givenAsked = !o.handoff ? asksForGiven(o.reply, (state.facts ?? {}) as Record<string, unknown>) : null;
      if (givenAsked) st.push(`the reply asks for ${givenAsked.key}, and the customer already gave it in this conversation ("${givenAsked.value.slice(0, 60)}"): use it, never ask for it again; ask only for what is still missing`);
      // "Here are" products with none named: no card can follow (newest-ask.ts promisesProducts; Medina turn 4).
      // Soft, like the given detail: one re-ask, then the draft goes.
      const shows = !o.handoff && namedInReply(o.reply, pf.shown).length === 0 ? promisesProducts(o.reply, pf.shown.map((x) => x.title)) : null;
      if (shows) st.push(`the reply says "${shows.slice(0, 40)}" but names none of the products: name the ones you mean by their names from the context, or do not say "here are"`);
      // She asks to see products and this turn has some (the prefetch's, or a product search a tool ran), and the reply
      // names none (2026-12-05, dev 3x replay of 99914b2db, Medina cc3aadbd turn 4: "אפשר לראות שמלות?" answered
      // "אחרי שתסתכלי, אפשר לתאם פגישה" with forty read): name one or two by their names, so their cards go with them.
      // Soft (styleOnlyFailure): one re-ask, then the draft goes; never a hand-over of its own.
      if (!o.handoff && asksToSee(incoming)) {
        const seen = [...pf.shown, ...productsFromRecords(records)];
        if (seen.length && namedInReply(o.reply, seen).length === 0) st.push(`style: the customer asks to see products and this turn has them (${[...new Set(seen.map((x) => x.title).filter(Boolean))].slice(0, 4).join(" | ")}): name the one or two that fit her best by their names from the context (their cards are shown with the reply); never point at products without naming them`);
      }
      // A colour or size of a named product said "not stated" while its options are in this turn's reads (2026-12-15,
      // demo2 18:50, the ME bracelet's gold): binding, asked again with the list.
      const optAsk = o.handoff || !(variantUnread(o.reply) || saysNotKnown(o.reply) || V3_NOT_KNOWN.test(o.reply)) ? null
        : askedOptionsOf(incoming, productOptionLists([...sources.values()].filter((x) => x.kind === "product" || x.kind === "tool").map((x) => x.text)), pf.shown.map((x) => x.title));
      if (optAsk) st.push(`the material the reply states is not the one its options give: the reply says it is not stated, and the options of "${optAsk.p.title}" read in this turn are ${optAsk.p.options.map((x) => `${x.name}: ${x.values.join(", ")}`).join("; ")}. Answer whether it comes in ${optAsk.asked.join(" and ")} from them`);
      const notCarried = !o.handoff && saysNotCarried(o.reply) ? unbackedNotCarried(o.reply, itemSearches(), (x) => namedByWord(x, pf.shown).length > 0) : [];
      if (notCarried.length) {
        (trace as any).notCarriedUnbacked = notCarried.map((x) => x.slice(0, 120));
        st.push("the reply says the store does not have something, and no store search for that item came back with results: a search that did not run, timed out, was throttled, found nothing, or searched other words rules nothing out. Never say the store does not have it: search for it by its own name, name the closest items the searches found, or leave that part out");
      }
      const denied = o.handoff ? [] : deniedOptions(o.reply, [...sources.values()].filter((x) => x.kind === "product" || x.kind === "tool").map((x) => x.text));
      if (denied.length) st.push(`the material the reply states is not the one its options give: the reply says a product is not available in "${denied.join(", ")}", and the options read in this turn include it. A variant option from the product's options beats a material word in its title: answer from its options`);
      if (!o.handoff && variantUnread(o.reply) && !records.some((r) => /list_product_variations$/.test(r.tool) && r.outcome === "ok")) st.push("the reply says a colour or size is not in the information, and no product's variations were read: read them with the product variations tool for the products you name, then answer");
      // A size or colour ask after a reply that showed several products, answered naming none of them (2026-12-05, live
      // rerun of 4a1bcae81, Strongful c3409338 turn 3: "כן, יש את הטייץ המתרחב בצבע חום" after Lisse and Astra flared):
      // which one, by its name, so its card can follow.
      if (!o.handoff && VARIANT_ASK.test(incoming) && lastReplyItems.length >= 2 && namedInReply(o.reply, lastReplyItems).length === 0) st.push(`the customer asks about a size or colour after you showed several products (${lastReplyItems.map((x) => x.title).slice(0, 3).join(" | ")}): say which of them by its name in the answer`);
      // Look-alikes from her picture, one singled out (2026-12-15, Omer's dev retest 37ad7734: "הנה הקישור לג׳קט בומבר
      // דאלי" over the cards of both look-alikes): every option by its name, or a question which one. Soft: one re-ask.
      const lookAlikes = matched?.confidence === "medium" && matched.products.length >= 2 && !matched.look?.length
        ? matched.products.map((p) => ({ ref: String(p.productId), title: String(p.title) })) as ShownProduct[] : [];
      if (!o.handoff && lookAlikes.length) {
        const named = namedInReply(o.reply, lookAlikes);
        if (named.length > 0 && named.length < lookAlikes.length) st.push(`style: the customer's picture is one of several look-alike products (${lookAlikes.map((x) => x.title).join(" | ")}), and the reply names only ${named.map((x) => x.title).join(" | ")} as if it were the item: name every option and let the customer say which one it is`);
      }
      if (!o.handoff && offersSearch(o.reply)) st.push("the reply asks whether to search or check: do not ask, search now with the product search tool and answer with what it finds");
      // The checking reply's own promise is kept by the late-match follow-up (pictureNote CHECKING_PICTURE_NOTE).
      if (!o.handoff && pictureNote !== CHECKING_PICTURE_NOTE && selfPromise(o.reply)) st.push("the reply promises to search, check or come back later; there is no later: search now with the tools, answer from the context, or set handoff");
      if (!o.handoff && DEAD_CHOICE.test(o.reply) && !namesAnOption(o.reply)) st.push("the reply asks which option fits but names none: name the closest options from the context (their names), or ask what the customer needs");
      // A first reply from a business that greets first (the voice's Opening line), opening without a greeting.
      if (opensUnlikeVoice(o.reply, greetShare, { isFirstReply: firstReply, handedOff: !!o.handoff })) st.push(`this business opens a conversation with a greeting (${greetShare}% of first replies: "היי", "בוקר טוב", often with the name): start with one, then the answer`);
      // "No exact range" while the knowledge states one (Smoovee 2026-11-24).
      const range = rangeDeniedButKnown(o.reply, knowledgeText());
      if (range) st.push(`the business's knowledge states it: "${range}": give that as the usual time, and do not say there is no fixed or exact range`);
      if (copied) st.push(`the reply copies one of the business's example replies ("${copied.slice(0, 80)}"): the examples show the style only; write your own words for this customer and take no fact from an example`);
      // v2's no-team-pass detectors (2026-11-23, prod replay: 20 pass lines): "בירור מול הצוות", "הועבר לצוות",
      // "כדי שנציג יחזור", a push to customer service or the contact page. Never said: answer, or set handoff.
      // Beside a hand-over these sentences are stripped (the line goes alone with the answer); on an answer, re-asked.
      if (!o.handoff && (claimsTeam(withoutOwnCheck(o.reply)) || PUSH_BACK.test(withoutOwnCheck(o.reply)))) st.push("the reply says the team or a person will check, has it, or will get back: never say that; answer from the context, or set handoff and say nothing about it");
      // Omer: search before "don't know", and missing means a real hand-over. A "not known" with no hand-over: re-ask.
      // A partial answer stands (Supervisor's item 4): what is left once every not-known or pass clause is set aside
      // ("המידות לא מצוינות; הוא מתואר כקומפקטי") is still an answer.
      const answered = o.reply.split(/[.;,!?\n]+/).map((x) => x.trim()).filter((x) => x && !saysNotKnown(x) && !V3_NOT_KNOWN.test(x) && !claimsTeam(x)).join(" ").split(/\s+/).filter(Boolean).length >= 4;
      // Not known about what she asked: the code adds the hand-over beside the answer (missingWhatSheAsked), no re-ask.
      if (!o.handoff && (saysNotKnown(o.reply) || V3_NOT_KNOWN.test(o.reply)) && !answered && !missingWhatSheAsked(o.reply, incoming) && !variantAnswered(o.reply, pf.shown)) st.push("the reply says something is not known: answer from the context or a tool, or set handoff");
      // Long dashes are no re-ask: every outbound text is normalised.
      // "No matching product" only after the store was searched (2026-11-23, prod replay: the mixer's measurements).
      if (NO_MATCH.test(o.reply) && !records.some((r) => /(?:list_products|search_products|get_product)$/.test(r.tool)) && !pf.blocks.some((b) => b.id.startsWith("P"))) st.push("the reply says no product fits, and the store was not searched: search it (the product search tool) with the customer's details first");
      return { ...r, ok: r.ok && !st.length, failed: [...r.failed, ...st.map((reason) => ({ reason }))] };
    };
    // What is left of a failing draft once its failing sentences go: sent only if it then checks out and still answers.
    const salvage = (o: typeof out, vv: ReturnType<typeof check>) => {
      if (!o) return null;
      const bad = vv.failed.map((f: any) => String(f.claim?.value ?? "").trim().slice(0, 25)).filter((x) => x.length >= 2);
      // A style failure quotes what it found ('style: slash form ("מתאר/ת")'): the sentence that holds it goes too
      // (2026-11-25, replay of f5a1c7f2: a slash form could never be salvaged, and a good answer was handed over).
      for (const f of vv.failed as any[]) {
        const m = /^style: [^(]*\("(.+)"\)$/.exec(String(f.reason ?? ""));
        // The main route's answers only: small talk failing twice keeps its fixed short line.
        if (router === "main" && !f.claim && m && m[1].trim().length >= 2) bad.push(m[1].trim().slice(0, 25));
      }
      // A dot between digits ("2.2") or inside a link ends no sentence.
      const pieces = (o.reply.match(/(?:https?:\/\/\S+|[^.!?\n]|(?<=\d)\.(?=\d))+[.!?]*/g) ?? []).map((x) => x.trim()).filter(Boolean);
      // An undeclared fact has no claim value to find it by: its sentence goes by the check's own pattern.
      const undeclared = (vv.failed as any[]).filter((f) => !f.claim).map((f) => String(f.reason ?? ""));
      const keep = pieces.filter((x) => !bad.some((b) => x.includes(b)) && !undeclared.some((r) => statesUndeclared(r, x)) && !DONE_ACTION.test(x) && !claimsTeam(x) && !PUSH_BACK.test(x) && !saysNotKnown(x) && !V3_NOT_KNOWN.test(x) && !NO_MATCH.test(x) && !/\d[\d,.]*\s*(?:₪|ש"ח|ש״ח)/.test(x));
      if (keep.length === pieces.length) return null;
      const text = keep.join(" ").trim();
      if (text.split(/\s+/).filter(Boolean).length < 4) return null;
      const claims = o.claims.filter((c) => keep.some((x) => x.includes(String(c.value ?? "").slice(0, 25))));
      const cand = { ...o, reply: text, claims };
      const cv = check(cand);
      // Length alone left is style, never a reason to hand over (2026-11-28, replay of 1f69cbef: "size not declared" +
      // "far longer" was handed over, since what was left after the size sentence went was still long).
      if (!cv.ok && !onlyLength(cv)) return null;
      if (!cv.ok) (trace as any).lengthAccepted = true;
      (trace as any).salvaged = pieces.length - keep.length;
      // The trace's claims are the SENT text's (2026-11-23, replay 6: salvaged clean replies counted as invented sent);
      // the drafts' failures stay in claimsDrafts for the invented-in-draft count.
      (trace as any).claimsDrafts = [...((trace as any).claimsDrafts ?? []), trace.claims];
      trace.claims = { declared: claims.length, verified: cv.verified, failed: 0, reasons: [] };
      return cand;
    };
    // Nothing binding failed (Omer, 2026-12-06: a hand-over only for an invented fact that matters): after the re-ask and
    // salvage, the best draft goes as it is, the second before the first.
    // A fact claim nothing backs is not sent: its sentence goes, and the rest is the answer (nothing left: the
    // hand-over). The loop guard stands: a point said a third time is never sent this way.
    const bestNonBindingDraft = (cands: Array<{ o: any; v: { ok: boolean; failed: any[] } } | null>) => {
      for (const x of cands) {
        if (!x || !x.o || !String(x.o.reply ?? "").trim() || !sendableDespite(x.v)) continue;
        if (x.v.failed.some((f: any) => /says again what you already told the customer/.test(String(f.reason ?? "")))) continue;
        const unbacked = x.v.failed.map((f: any) => String(f.claim?.value ?? "").trim().slice(0, 25)).filter((v: string) => v.length >= 2);
        const pieces = (String(x.o.reply).match(/(?:https?:\/\/\S+|[^.!?\n]|(?<=\d)\.(?=\d))+[.!?]*/g) ?? []).map((p) => p.trim()).filter(Boolean);
        const kept = unbacked.length ? pieces.filter((p) => !unbacked.some((v: string) => p.includes(v))) : pieces;
        const text = kept.join(" ").trim();
        if (text.split(/\s+/).filter(Boolean).length < 3) continue;
        (trace as any).nonBindingSent = x.v.failed.map((f: any) => String(f.reason ?? "").slice(0, 120)).slice(0, 6);
        return text === String(x.o.reply).trim() ? x.o : { ...x.o, reply: text, claims: (x.o.claims ?? []).filter((c: any) => kept.some((p) => p.includes(String(c?.value ?? "").slice(0, 25)))) };
      }
      return null;
    };
    // A composed link is never a hand-over by itself (2026-12-15, P0): its sentence goes, and a draft whose only binding
    // failures were such links is sent with what is left; a reply that was only the link still hands over.
    const linkOnlyDraft = (cands: Array<{ o: any; v: { ok: boolean; failed: any[] } } | null>) => {
      for (const x of cands) {
        if (!x?.o || !x.v) continue;
        const binding = x.v.failed.filter((f: any) => bindingFailure(f));
        if (!binding.length || !binding.every((f: any) => /^the reply states a link no source of this turn gives/.test(String(f.reason ?? "")))) continue;
        const left = dropComposedLinks(String(x.o.reply ?? ""), linksNotInSources(String(x.o.reply ?? ""), sources, heldLinks));
        if (!left) continue;
        const rest = check({ ...x.o, reply: left });
        if (!rest.ok && !sendableDespite(rest)) continue;
        (trace as any).linkDropped = true;
        return { ...x.o, reply: left, claims: (x.o.claims ?? []).filter((c: any) => left.includes(String(c?.value ?? "").slice(0, 25))) };
      }
      return null;
    };
    // A draft whose only binding failure is an unbacked "we don't have" (AMITTA 12-14): that sentence goes, and the
    // rest is sent when it still says something.
    const notCarriedOnlyDraft = (cands: Array<{ o: any; v: { ok: boolean; failed: any[] } } | null>) => {
      for (const x of cands) {
        if (!x?.o || !x.v) continue;
        const binding = x.v.failed.filter((f: any) => bindingFailure(f));
        if (!binding.length || !binding.every((f: any) => /^the reply says the store does not have/.test(String(f.reason ?? "")))) continue;
        const left = withoutNotCarried(String(x.o.reply ?? ""));
        if (left.split(/\s+/).filter(Boolean).length < 4) continue;
        const rest = check({ ...x.o, reply: left });
        if (!rest.ok && !sendableDespite(rest)) continue;
        (trace as any).notCarriedCut = true;
        return { ...x.o, reply: left, claims: (x.o.claims ?? []).filter((c: any) => left.includes(String(c?.value ?? "").slice(0, 25))) };
      }
      return null;
    };
    // The voice-length reason alone: soft (style), the reply goes out after the one re-ask whatever its length.
    // Also soft: a question for a detail the card holds (asksForGiven; 2026-12-04). One re-ask names it; a draft that
    // still asks goes out as it is, never a hand-over for it.
    const onlyLength = (vv: { ok: boolean; failed: any[] }) => !vv.ok && vv.failed.length > 0 && vv.failed.every((f: any) => !f.claim && /^the reply (?:is far longer than this business writes|asks for .+, and the customer already gave it|says ".+" but names none of the products|asks whether to search or check|a colour or size is not in the information|say which of them by its name)/.test(String(f.reason ?? "")));
    checkDraft = check as any;
    let v = check(out);
    trace.claims = { declared: out.claims.length, verified: v.verified, failed: v.failed.length, reasons: v.failed.map((f) => f.reason).slice(0, 6) };
    // For the replay's count (2026-12-02): the draft promised a time, a visit, a hold or a call-back nothing backs.
    const unbacked = v.failed.map((f: any) => COMMITMENT_REASON.exec(String(f.reason ?? ""))?.[1]).find(Boolean);
    if (unbacked) (trace as any).commitment = { match: unbacked, backed: false };
    const firstOut = out;
    const firstV = v;
    modelDrafts.push(out.reply);
    lastV = v;
    // Only style-type reasons failed (a slash form, a promise for later, a dead choice; no claim): the draft invents
    // nothing, so it is asked again even when the turn is late, never handed over on its first try (2026-11-25, replay
    // of e9c01a90: "שלח/י" + "אחפש" went straight to a hand-over).
    const styleOnly = !v.ok && v.failed.every((f: any) => !f.claim && !/^the reply states an? /.test(String(f.reason ?? "")));
    if (styleOnly) (trace as any).styleOnlyReask = true;
    if (!v.ok && !styleOnly && d.now() >= deadline + 3000) {
      // No time to ask again: never the failing draft (2026-11-23, prod replay: two invented facts SENT this way).
      out = salvage(out, v) ?? bestNonBindingDraft([{ o: firstOut, v: firstV }]) ?? linkOnlyDraft([{ o: firstOut, v: firstV }]) ?? notCarriedOnlyDraft([{ o: firstOut, v: firstV }]);
      if (!out) handoffWhy = `the claims did not check out: ${trace.claims.reasons.join("; ").slice(0, 200)}`;
    } else if (!v.ok) {
      trace.reasked = true;
      // The first draft's result, kept: a second draft that checks out overwrote it, and the replay could not tell what
      // a re-ask was for (2026-11-28: 26 of 35 re-asks with no reason left).
      (trace as any).firstDraft = { ...trace.claims, reasons: [...trace.claims.reasons] };
      messages.push({ role: "assistant", content: "", tool_calls: [{ id: respondId ?? "respond_1", type: "function", function: { name: "respond", arguments: JSON.stringify(out) } }] });
      messages.push({ role: "tool", tool_call_id: respondId ?? "respond_1", content: `Not sent. The check failed: ${v.failed.map((f) => f.reason).join("; ")}. Write the reply again: state only what a source in the context or a tool result says, declare each sensitive claim with its source id, or set handoff.` });
      const r2 = await call({ type: "function", function: { name: "respond" } }).catch(() => null);
      const a = parseArgs(r2?.toolCalls?.find((c) => c.function?.name === "respond")?.function?.arguments);
      if (a && typeof a.reply === "string") {
        const second = { reply: a.reply, claims: Array.isArray(a.claims) ? a.claims : [], handoff: a.handoff ? String(a.handoff) : null, card: a.card ?? out.card, quickReplies: a.quick_replies, sendVideo: a.send_video, skill: a.skill !== undefined ? a.skill : (out as any)?.skill, answered: a.answered, tag: a.tag !== undefined ? a.tag : (out as any)?.tag, products: a.products ?? (out as any)?.products };
        modelDrafts.push(second.reply);
        v = check(second);
        lastV = v; lastSecond = second;
        trace.claims = { declared: second.claims.length, verified: v.verified, failed: v.failed.length, reasons: v.failed.map((f) => f.reason).slice(0, 6) };
        // A second failure: the failing sentences go when a real answer remains, else the hand-over line.
        out = v.ok ? second : salvage(second, v) ?? salvage(firstOut, firstV);
        // A length re-ask that changed the meaning (2026-12-08, prod cmxeo1s1: the short draft flipped a "no" into "it is
        // on the site"): the first draft goes, its only fault was its length.
        const lengthOnly = firstV.failed.length > 0 && firstV.failed.every((f: any) => !f.claim && /^the reply is far longer than this business writes/.test(String(f.reason ?? "")));
        const changed = out === second && lengthOnly ? shortenChangesMeaning(firstOut.reply, second.reply) : null;
        if (changed) { out = firstOut; (trace as any).lengthKeptFirst = changed; (trace as any).lengthAccepted = true; }
        // Only the length is still wrong: style, never a fact; the shorter of the drafts is sent, never a hand-over
        // (2026-11-26, replay of 3470dd85, Teva "יש מבצעים או הטבות למועדון?").
        if (!out && onlyLength(v)) { out = second; (trace as any).lengthAccepted = true; }
        else if (!out && onlyLength(firstV)) { out = firstOut; (trace as any).lengthAccepted = true; }
      } else {
        out = salvage(firstOut, firstV);
        if (!out && onlyLength(firstV)) { out = firstOut; (trace as any).lengthAccepted = true; }
      }
      // Small talk that failed twice gets the fixed short line, not a hand-over (the doc's safe template).
      if (!out && router === "micro") {
        out = { reply: smallTalkLine(incoming, locale), claims: [], handoff: null, tag: (out as any)?.tag };
        (trace as any).template = true;
        // The sent text is the template's (2026-11-24, replay 8: "בשמחה!" counted as invented sent); the drafts apart.
        (trace as any).claimsDrafts = [...((trace as any).claimsDrafts ?? []), trace.claims];
        trace.claims = { declared: 0, verified: 0, failed: 0, reasons: [] };
      }
      // Style only, twice (no fact, no claim): never a hand-over (2026-11-27, prod replay: "style: banned phrase",
      // "style: gendered address", "style: source leak" became the bare hand-over line on a greeting). The failing
      // sentences go; what is left is sent, else the fixed short line.
      // The re-ask was for style only and the second draft tripped a claim check (2026-12-01, replay of c5c78da6: 3 new
      // hand-overs, "a stock it did not declare", after a length re-ask): a style re-ask never costs the turn its
      // answer. The first draft, which invented nothing, is the one the style handling below works on.
      const firstWasStyleOnly = styleOnlyFailure(firstV) && !!lastV && !styleOnlyFailure(lastV);
      if (firstWasStyleOnly) (trace as any).styleReaskKeptFirst = true;
      const styleV = firstWasStyleOnly ? firstV : lastV;
      if (!out && router === "main" && styleV && styleOnlyFailure(styleV)) {
        const lastV = styleV;
        const lastDraft = firstWasStyleOnly ? firstOut : lastSecond ?? firstOut;
        // "The team or a person will check" (2026-12-03, replay of 311162152): those sentences go, the rest is the draft.
        const teamSaid = (lastV.failed as any[]).some((f) => /says the team or a person will check/.test(String(f.reason ?? "")));
        const draftText0 = teamSaid ? dropSentencesBy(withoutTeamClaims(lastDraft.reply), PUSH_BACK).trim() : lastDraft.reply;
        // A question asked again that the customer cannot give goes first (asked.ts; its reason quotes it mid-sentence).
        const draftText = withoutRepeatedAsk(draftText0, askedRows());
        if (draftText !== draftText0) { const a = repeatedAsk(draftText0, askedRows()); if (a) (trace as any).repeatedAsk = { why: a.why, times: a.times, question: a.question.slice(0, 120), cut: true }; }
        const pieces = (draftText.match(/(?:https?:\/\/\S+|[^.!?\n]|(?<=\d)\.(?=\d))+[.!?]*/g) ?? []).map((x) => x.trim()).filter(Boolean);
        const quoted = (lastV.failed as any[]).map((f) => /\("(.+)"\)$/.exec(String(f.reason ?? ""))?.[1]?.trim()).filter((x): x is string => !!x && x.length >= 2);
        // Said again (the loop guard of 2026-11-29: never the same point a third time) and a detail the card holds asked
        // again: those sentences go; what is new is sent; nothing new left is still the hand-over.
        const repeatSaid = (lastV.failed as any[]).some((f) => /says again what you already told the customer/.test(String(f.reason ?? "")));
        const heldAsked = (lastV.failed as any[]).some((f) => /^the card already holds/.test(String(f.reason ?? "")));
        const facts = (state.facts ?? {}) as any;
        const kept = pieces.filter((x) => !quoted.some((q) => x.includes(q.slice(0, 25)))
          && !(repeatSaid && repeatsRecent(x, recentBotLines))
          && !(heldAsked && asksCollectedAgain(x, facts).length > 0)).join(" ").trim();
        // What is left once the failing sentences go; on small talk the fixed short line; otherwise the hand-over stands.
        // A short message that is not small talk ("56 סמ", 2026-12-03 replay) gets its own draft, never the greeting line.
        const keptText = kept && kept !== lastDraft.reply && kept.split(/\s+/).filter(Boolean).length >= 2 ? kept : null;
        const unsendable0 = (lastV.failed as any[]).some((f) => /^style: (?:source leak|foreign script)/.test(String(f.reason ?? "")));
        // A detail the card holds asked again, and nothing else wrong in the draft (2026-12-15, Support's audit: "כן"
        // after "התכוונת להזמנה שכבר נשלחה?" was handed over): asking again is a style fault, never a hand-over; the
        // draft goes as it is, before the small-talk line (a "כן" is an answer, not small talk).
        const heldOnly = !keptText && heldAsked && !teamSaid && !repeatSaid && !unsendable0 ? lastDraft.reply.trim() : "";
        const cutText = keptText ?? (heldOnly || null) ?? (smallTalk(incoming) ? smallTalkLine(incoming, locale) : null);
        // Too little left on a real question (2026-11-29, prod Teva: "תרצה" twice, then the hand-over line, "it answers
        // once, then hands over"): the second draft goes with the code's own neutral address. A leak of a source id or
        // a reply in another script is never sent this way.
        const unsendable = (lastV.failed as any[]).some((f) => /^style: (?:source leak|foreign script)/.test(String(f.reason ?? "")));
        const cutOnly = teamSaid || repeatSaid || heldAsked;
        const fixedDraft = !cutText && !unsendable && !cutOnly ? neutralSecondPerson(draftText).trim() : "";
        const text = cutText ?? (fixedDraft && fixedDraft.split(/\s+/).filter(Boolean).length >= 2 ? fixedDraft : null)
          ?? (String(incoming ?? "").trim().split(/\s+/).length <= 6 && !cutOnly ? smallTalkLine(incoming, locale) : null);
        if (text) {
          out = { reply: text, claims: [], handoff: null, card: lastDraft.card, tag: (lastDraft as any)?.tag ?? (out as any)?.tag };
          (trace as any).styleOnlySent = text === kept ? "cut" : text === heldOnly ? "held_asked" : text === fixedDraft ? "fixed" : "template";
          (trace as any).claimsDrafts = [...((trace as any).claimsDrafts ?? []), trace.claims];
          trace.claims = { declared: 0, verified: 0, failed: 0, reasons: [] };
        }
      }
      if (!out) out = bestNonBindingDraft([lastSecond && lastV ? { o: lastSecond, v: lastV } : null, { o: firstOut, v: firstV }]);
      if (!out) out = linkOnlyDraft([lastSecond && lastV ? { o: lastSecond, v: lastV } : null, { o: firstOut, v: firstV }]);
      if (!out) out = notCarriedOnlyDraft([lastSecond && lastV ? { o: lastSecond, v: lastV } : null, { o: firstOut, v: firstV }]);
      if (!out) handoffWhy = `the claims did not check out: ${trace.claims.reasons.join("; ").slice(0, 200)}`;
    }
  }
  mark("verify");

  // An owner rule that holds prices back (2026-12-02, Alea: "לא לתת מחירים של התקנה בלי לבדוק איתי לפני", and the
  // knowledge's "התקנה 400 ש״ח + מע״מ" went out three times, its claim verified against the source). Held in code
  // (owner-price.ts): the sentences with that price go, and a person gives it (owner_rule).
  if (out && !skipModel && out.reply) {
    const bans = ownerPriceBans(ownerRules);
    const storeSourced = (sentence: string) => (out!.claims ?? []).some((c: any) => {
      const kind = sources.get(String(c?.sourceId ?? ""))?.kind;
      const nums = String(c?.value ?? "").match(/\d+/g) ?? [];
      return (kind === "product" || kind === "order") && nums.length > 0 && nums.every((n) => sentence.includes(n));
    });
    const held = heldPrice(out.reply, incoming, bans, storeSourced);
    if (held) {
      const words = held.cut.split(/\s+/).filter(Boolean).length;
      const reply = words >= 3 && !/[?？]\s*$/.test(held.cut) ? held.cut : "";
      out = { ...out, reply, claims: (out.claims ?? []).filter((c: any) => reply && reply.includes(String(c?.value ?? "").slice(0, 25))), handoff: heldPriceReason(held) };
      handoffWhy = null;
      (trace as any).ownerPriceHeld = { source: held.ban.source, topics: held.ban.topics, held: held.held, kept: !!reply };
    }
  }

  // Any owner rule beats the knowledge and the catalogue (2026-12-02, Omer: "the knowledge wins over the rules, and it
  // should be the other way around"). One judge call reads the rules by their meaning (owner-rule-check.ts): the
  // sentences that break one go; a person decides, or too little is left: an owner_rule hand-over. The judge failing
  // or late: the reply goes as it was, marked. Every verdict is in the trace (ownerRuleCheck).
  // The model's hand-over in an owner hand-over rule's name (2026-12-03, b8ad replay, Smoovee: "owner rule 1: a device
  // with no measurements" for an order of a product by name): one check that the rule's situation is happening; when
  // it is not, ONE re-ask says so, and the answer goes when it checks out. Otherwise the hand-over stands.
  // The order-and-contact flow never hands over unless the customer asks for a person (2026-12-15, Omer). A hand-over
  // there: ONE re-ask that says so; the second answer goes when it does not hand over, else the hand-over stands.
  // Matched too (live test 2026-12-15): the model answered the status from the order, then handed over for a tracking
  // link the order does not have. What the order holds is the answer; a person only when the customer asks.
  const pairTurn = pairFlow(pairGate) || pairGate.kind === "matched" || openOrders.length > 0 || (!!noIdentityNote && !readOrderVerification(config.interactiveMessages).enabled);
  if (out?.handoff && !skipModel && pairTurn && !asksForPerson(incoming) && !CALL_ME.test(incoming) && d.now() < deadline + 3000) {
    const prec: any = { from: String(out.handoff).slice(0, 80) };
    messages.push({ role: "assistant", content: "", tool_calls: [{ id: respondId ?? "respond_1", type: "function", function: { name: "respond", arguments: JSON.stringify(out) } }] });
    messages.push({ role: "tool", tool_call_id: respondId ?? "respond_1", content: "Not sent: do not hand this over. The customer did not ask for a person. Follow the order note above: ask for what it says to ask for, or say what it says to say; with the order in front of you, answer from it and say plainly what it does not show (no tracking link, for example). Set no handoff." });
    const r2 = await call({ type: "function", function: { name: "respond" } }).catch(() => null);
    const a2 = parseArgs(r2?.toolCalls?.find((c: any) => c.function?.name === "respond")?.function?.arguments);
    const second = a2 && typeof a2.reply === "string" && a2.reply.trim() && !a2.handoff ? { reply: a2.reply, claims: Array.isArray(a2.claims) ? a2.claims : [], handoff: null, card: a2.card ?? out.card, quickReplies: a2.quick_replies, sendVideo: a2.send_video, answered: a2.answered, tag: a2.tag !== undefined ? a2.tag : (out as any)?.tag } : null;
    if (second && (!checkDraft || checkDraft(second).ok)) {
      out = second;
      handoffWhy = null;
      prec.outcome = "reask_answered";
    } else prec.outcome = second ? "reask_failed_check" : "no_reask";
    (trace as any).pairHandover = prec;
  }
  const citedRule = out?.handoff && !skipModel && router === "main" && ownerRuleCheckOn() ? citedHandoverRule(out.handoff, numberedRules(ownerRules)) : null;
  if (out && citedRule && !(d.now() < deadline + 3000)) (trace as any).ownerHandoverCheck = { rule: citedRule.id, applies: null, outcome: "skipped: time gate" };
  if (out && citedRule && d.now() < deadline + 3000) {
    const hc: HandoverCheck | null = d.handoverCheck
      ?? (d.generate === generateResponse ? handoverCheckWith(d.generate, { tenantId: input.tenantId, model: models.main, signal: input.signal, metadata: { type: lane === "live" ? "ai_bot" : "ai_bot_replay", conversationId: input.conversationId, aiAgentId: config.id, engine: "v3", turnId: input.turnId } }) : null);
    if (hc) {
      const s0 = d.now();
      const applies = await hc({ rule: citedRule, incoming, lastReply: lastBotLine, locale }).catch(() => null);
      const hrec: any = { rule: citedRule.id, applies, ms: d.now() - s0, outcome: applies === true ? "applies" : applies === null ? "no verdict" : undefined };
      (trace as any).ownerHandoverCheck = hrec;
      if (applies === false) {
        messages.push({ role: "assistant", content: "", tool_calls: [{ id: respondId ?? "respond_1", type: "function", function: { name: "respond", arguments: JSON.stringify(out) } }] });
        messages.push({ role: "tool", tool_call_id: respondId ?? "respond_1", content: handoverNotMetNote(citedRule) });
        const r2 = await call({ type: "function", function: { name: "respond" } }).catch(() => null);
        const a2 = parseArgs(r2?.toolCalls?.find((c: any) => c.function?.name === "respond")?.function?.arguments);
        const second = a2 && typeof a2.reply === "string" && a2.reply.trim() ? { reply: a2.reply, claims: Array.isArray(a2.claims) ? a2.claims : [], handoff: a2.handoff ? String(a2.handoff) : null, card: a2.card ?? out.card, quickReplies: a2.quick_replies, sendVideo: a2.send_video, answered: a2.answered, tag: a2.tag !== undefined ? a2.tag : (out as any)?.tag } : null;
        const sameRule = second?.handoff ? citedHandoverRule(second.handoff, numberedRules(ownerRules))?.n === citedRule.n : false;
        if (second && !sameRule && (!checkDraft || checkDraft(second).ok)) {
          out = second;
          handoffWhy = null;
          hrec.outcome = second.handoff ? "reask_other_handover" : "reask_answered";
        } else hrec.outcome = second ? (sameRule ? "same_rule" : "reask_failed_check") : "no_reask";
      }
    }
  }
  if (out && !skipModel && out.reply && router === "main" && ruleList.length && !(trace as any).ownerPriceHeld && ownerRuleCheckOn()
    && String(out.reply).split(/\s+/).filter(Boolean).length >= 3) {
    const judge: RuleCheck | null = ruleJudge;
    if (judge) {
      const s0 = d.now();
      let judgeError: string | null = null;
      // The early run counts only when it judged exactly this reply.
      const reuse = earlyJudge && earlyJudge.reply === String(out.reply);
      const run = reuse ? earlyJudge! : runJudge(String(out.reply));
      const got = await run.p;
      let verdict = got.verdict;
      judgeError = got.error;
      const rec: any = { ok: !!verdict, ms: d.now() - s0, early: !!reuse };
      // A judge that failed or was late let the reply go as it was: counted, so the summary shows how often.
      if (!verdict) { rec.why = judgeError ?? "no_verdict"; (trace as any).checksFailed = [...((trace as any).checksFailed ?? []), `owner_rule_check:${rec.why}`]; }
      (trace as any).ownerRuleCheck = rec;
      // A hand-over rule whose condition is "not found / not known" never stands over an answer the turn found and
      // verified in the knowledge or the store (2026-12-09, Smoovee replay: "a device not in the known fits" handed over
      // a verified fit from the knowledge; the judge reads the rules and the reply, not the sources).
      const foundIt = (out.claims ?? []).length > 0 && (trace.claims?.verified ?? 0) > 0 && !(trace.claims?.failed ?? 0);
      if (verdict && foundIt) {
        const kept = verdict.broken.filter((b) => !(b.rule.source === "handover" && notFoundRule(b.rule.text)));
        if (kept.length !== verdict.broken.length) { rec.foundOverrides = verdict.broken.filter((b) => !kept.includes(b)).map((b) => b.rule.id); verdict = { ...verdict, broken: kept }; }
      }
      // The pair ask is never cut on a turn that must ask for it (order-pair-gate.ts sparePairAsk).
      const mustAskPair = pairAskAgain || (trace as any).noIdentity === "order_and_contact";
      if (verdict && mustAskPair) {
        const sp = sparePairAsk(verdict.broken);
        if (sp.spared) { rec.pairAskSpared = sp.spared; verdict = { ...verdict, broken: sp.broken }; }
      }
      if (verdict) {
        rec.broken = verdict.broken.map((b) => ({ rule: b.rule.id, person: b.needsPerson, sentences: b.sentences.map((x) => x.slice(0, 160)) }));
        const applied0 = applyBrokenRules(out.reply, verdict.broken);
        // A cut that would still leave the ask out (a quote that spans it): the reply as written.
        const applied = applied0 && mustAskPair && !applied0.handoff && hasPairAsk(String(out.reply)) && !hasPairAsk(String(applied0.reply ?? "")) ? null : applied0;
        if (applied0 && !applied) rec.pairAskKept = true;
        rec.outcome = !applied ? "sent" : applied.handoff ? (applied.reply ? "cut_handover" : "handover") : applied.reask ? "reask" : "cut_sent";
        if (applied && !applied.reask) {
          const reply = applied.reply;
          out = { ...out, reply, claims: (out.claims ?? []).filter((c: any) => reply && reply.includes(String(c?.value ?? "").slice(0, 25))), handoff: applied.handoff ?? out.handoff };
          if (applied.handoff) handoffWhy = null;
          (trace as any).ownerRuleHeld = applied.held;
        } else if (applied?.reask) {
          // Nothing usable left and no person decides (2026-12-02, prod replay: "too little left" was 11 hand-overs):
          // ONE re-ask with the rule stated; the second draft is judged and claim-checked again. A hand-over only when
          // it still breaks the rule with nothing left, or there is no time to ask (lastResort, in the trace).
          let second: { reply: string; claims: V3Claim[]; handoff: string | null; card?: any; quickReplies?: unknown; sendVideo?: unknown; answered?: unknown; tag?: unknown } | null = null;
          if (d.now() < deadline + 3000) {
            messages.push({ role: "assistant", content: "", tool_calls: [{ id: respondId ?? "respond_1", type: "function", function: { name: "respond", arguments: JSON.stringify(out) } }] });
            messages.push({ role: "tool", tool_call_id: respondId ?? "respond_1", content: reaskNote(verdict.broken) });
            const r2 = await call({ type: "function", function: { name: "respond" } }).catch(() => null);
            const a2 = parseArgs(r2?.toolCalls?.find((c: any) => c.function?.name === "respond")?.function?.arguments);
            if (a2 && typeof a2.reply === "string" && a2.reply.trim()) second = { reply: a2.reply, claims: Array.isArray(a2.claims) ? a2.claims : [], handoff: a2.handoff ? String(a2.handoff) : null, card: a2.card ?? out.card, quickReplies: a2.quick_replies, sendVideo: a2.send_video, answered: a2.answered, tag: a2.tag !== undefined ? a2.tag : (out as any)?.tag };
          }
          const claimsOk = (o: { reply: string; claims: V3Claim[]; handoff: string | null }) => !checkDraft || checkDraft(o).ok;
          let sent = false;
          if (second && claimsOk(second)) {
            const v2 = await judge({ rules: ruleList, incoming, reply: second.reply, locale }).catch(() => null);
            const again = v2 ? applyBrokenRules(second.reply, v2.broken) : null;
            rec.second = { ok: !!v2, broken: (v2?.broken ?? []).map((b) => b.rule.id) };
            // A clean second draft, or a judge that failed on it (fail-open, as on the first): sent.
            if (!again) { out = second; sent = true; rec.outcome = v2 ? "reask_sent" : "reask_sent_unjudged"; }
            else if (again && !again.reask) {
              out = { ...second, reply: again.reply, claims: (second.claims ?? []).filter((c: any) => again.reply && again.reply.includes(String(c?.value ?? "").slice(0, 25))), handoff: again.handoff ?? second.handoff };
              if (again.handoff) handoffWhy = null;
              sent = true; rec.outcome = again.handoff ? "reask_handover" : "reask_cut_sent";
              (trace as any).ownerRuleHeld = again.held;
            }
          }
          // Every broken rule says not to hand over for it (forbidsHandover): a hand-over would break it. The draft the
          // claim check passed goes (the second when it checks out, else the first), marked (2026-12-03, b8ad replay).
          if (!sent && verdict.broken.every((b) => forbidsHandover(b.rule) || missedStepOnly(b))) {
            const keep = second && claimsOk(second) ? second : out;
            out = keep;
            sent = true;
            const stepOnly = !verdict.broken.every((b) => forbidsHandover(b.rule));
            rec.outcome = keep === second ? (stepOnly ? "reask_sent_missed_step" : "reask_sent_rule_forbids_handover") : (stepOnly ? "sent_missed_step" : "sent_rule_forbids_handover");
          }
          if (!sent) {
            out = { ...out, reply: "", claims: [], handoff: ruleHandoff(verdict.broken[0]) };
            handoffWhy = null;
            rec.outcome = "handover";
            rec.lastResort = second ? "still_broken" : "no_reask";
            (trace as any).ownerRuleHeld = { rules: verdict.broken.map((b) => b.rule.id), sentences: 0, kept: false, person: false };
          }
        }
      }
    }
  }

  // The owner tied a hand-over to her contact details, the reply asked for them and she gave them (2026-12-04, dev
  // rerun of c5b7daf76, Medina cc3aadbd turn 8, c68ef30d turn 5: no hand-over, a summary written to her instead):
  // one re-ask to hand over with a summary; still none, the turn hands over with the draft as the summary.
  // Every condition in the trace, so a turn that did not hand over says which one failed (2026-12-04, Supervisor's 3x
  // replay of c50b5b371: no trace of the check on any run).
  const contactRule = out && !skipModel && router === "main" ? contactHandoverRule(numberedRules(ownerRules)) : null;
  if (out && contactRule) {
    const rec: any = { rule: contactRule.id, asked: askedForContact(lastBotLine), gave: givesContact(incoming), model: out.handoff ? String(out.handoff).slice(0, 80) : null };
    if (!rec.asked || !rec.gave) rec.outcome = !rec.asked ? "not_asked" : "no_contact";
    else if (out.handoff) {
      // The model handed over itself: decided in code now, so the later gates that drop a model's hand-over beside an
      // answer or a question keep it (the replay's runs where the model did hand over and nothing was sent).
      handoffWhy = String(out.handoff);
      rec.outcome = "model_handover_kept";
    } else {
      let second: { reply: string; claims: V3Claim[]; handoff: string | null } | null = null;
      if (d.now() < deadline + 3000) {
        messages.push({ role: "assistant", content: "", tool_calls: [{ id: respondId ?? "respond_1", type: "function", function: { name: "respond", arguments: JSON.stringify(out) } }] });
        messages.push({ role: "tool", tool_call_id: respondId ?? "respond_1", content: `She has just given the contact details you asked for, and the business's rule (${contactRule.text.slice(0, 200)}) says to hand the conversation to a person now. Thank her in one short sentence and set handoff to a summary for the person: what she is looking for and what she asked for, with the details she gave. Do not ask her anything.` });
        const r2 = await call({ type: "function", function: { name: "respond" } }).catch(() => null);
        const a2 = parseArgs(r2?.toolCalls?.find((c: any) => c.function?.name === "respond")?.function?.arguments);
        if (a2 && typeof a2.reply === "string") second = { reply: a2.reply, claims: Array.isArray(a2.claims) ? a2.claims : [], handoff: a2.handoff ? String(a2.handoff) : null };
      } else rec.late = true;
      if (second?.handoff) { out = { ...out, ...second }; rec.outcome = "reask_handover"; }
      else {
        out = { ...out, reply: "", claims: [], handoff: `owner rule ${contactRule.n}: she gave the contact details the rule asks for. ${String(out.reply ?? "").replace(/\d{7,}/g, "#").slice(0, 300)}` };
        rec.outcome = second ? "handover_after_reask" : "handover";
      }
      handoffWhy = String(out.handoff);
    }
    (trace as any).contactHandover = rec;
  }

  // A delivery question the courier cannot close (2026-11-30, replay of Teva's turn: "the order is completed, and the
  // courier has no record of it" went out with no hand-over, a dead end): what was found stands, and a person acts.
  if (out && !skipModel && !out.handoff && courier && deliveryNote) {
    const courierReads = records.filter((r) => r.tool.startsWith(`${courier}.`) && r.outcome === "ok").map((r) => String(r.content ?? ""));
    const storeReads = records.filter((r) => /^(?:woocommerce|shopify|konimbo)\./.test(r.tool) && r.outcome === "ok").map((r) => String(r.content ?? ""));
    const stuck = courierLeavesHerStuck(courierReads, { orderDate: orderDateOf(storeReads, courierReads, incoming), now: d.now(), deliveryAsk: true });
    if (stuck) {
      out = { ...out, handoff: stuck === "no_record" ? "needs_human_action: the order was found and the courier has no record of its delivery" : "needs_human_action: the courier's status says the delivery went wrong" };
      (trace as any).courierStuck = stuck;
    }
  }
  // The reply says handling or a check is needed and hands nothing over: it hands over, what it says stays.
  if (out && !skipModel && !out.handoff && SAYS_HANDLING_NEEDED.test(String(out.reply ?? ""))) {
    out = { ...out, handoff: "needs_human_action: the reply says the matter needs handling" };
    (trace as any).saysHandlingNeeded = true;
  }
  // A tool's own hand-over (2026-12-10, Omer 23.11): a read that answered "a person must take this" (a status the
  // business does not let us say) hands over even when the reply does not, with the normal hand-over line.
  const toolHo = out && !skipModel && !out.handoff ? toolHandoffOf(records) : null;
  if (out && toolHo) {
    out = { ...out, handoff: toolHo };
    (trace as any).toolHandoff = toolHo.slice(0, 200);
  }
  // A damaged or broken item, or harm: the answer stands, the stop-use line goes with it, and a person takes over.
  // The stop-use line only where using it is a risk (2026-12-15, Support's audit: "בינתיים מומלץ להפסיק להשתמש בזה" on a rug
  // that arrived cut, a cracked tray, a missing piece): harm, or a problem with the item in use. A damaged delivery is
  // still a person's, with no advice about using it.
  // The business's own rules for a damaged item come first (Supervisor 2026-12-15, Pandora demo: "הסוגר של הצמיד שלי
  // נשבר אחרי חודשיים, מה עושים?" was handed over before the warranty its rules explain): when its rules speak of
  // warranty, repair or damage, the model's answer under them stands, and it hands over only if it does. Harm is a
  // person's whatever the rules say.
  const rulesOwnDamage = rulesCoverDamage(rulesText) && !harmBeyondBreak([...inboundAll.slice(-3), incoming]);
  if (out && !skipModel && damagedCase(incoming, inboundAll, recentBotLines.slice(-2))) {
    const stop = STOP_USE_LINE[locale];
    const risk = useRisk([...inboundAll.slice(-3), incoming]);
    out = { ...out, reply: hasStopUse(out.reply) || !risk ? out.reply : `${out.reply.trim()} ${stop}`.trim(), handoff: out.handoff ?? (rulesOwnDamage ? null : "a damaged or broken item") };
    if (rulesOwnDamage && !out.handoff) (trace as any).damagedByRules = true;
    else (trace as any).damaged = true;
  }
  // The backstop: a held reply that still shows becomes the discovery question.
  if (out && discovery.hold && heldReplyLeaks(out.reply, records.some((r) => HELD_TOOL.test(r.tool)))) { out = { ...out, reply: productQuestionLine(locale), claims: [] }; (trace as any).discoveryLeakReplaced = true; }
  // ── The reply, the hand-over, the card ──
  // The agent's own hand-over line when set in this language (handoff-line.ts), else the platform's.
  const line = agentHandoffLine((config as any).escalationMessage, locale, HANDOFF_LINE);
  let handoff: string | null = null;
  let reply: string | null = null;
  const sideBefore = sideEffect;
  let resolvedRound = false;
  // Every gate that turns a reply into a hand-over, in one place, so a resolve round can run them again.
  let teamAsk: { question: string } | null = null;
  let langKeepDraft = false;
  const decide = () => {
  handoff = out?.handoff ?? handoffWhy;
  // A dead end (same-channel.ts deadEnd; dev 3x of f51556d75): neither an answer nor a hand-over, only "you can keep
  // asking here". A person takes it, with the approved line; "ask here" goes, and under a rule that sends the customer
  // here the "not stated" goes too.
  if (!handoff && out && !skipModel && out.reply && !smallTalk(incoming)) {
    const dead = deadEnd(out.reply, { claims: realClaims(out.claims).length, hereRule: hereRules.length > 0, notKnown: (x) => V3_NOT_KNOWN.test(x) || saysNotKnown(x) });
    if (dead) {
      out = { ...out, reply: dead.kept, handoff: "missing_fact: the reply answered nothing and only said the customer can keep asking here" };
      handoff = out.handoff;
      (trace as any).deadEndHandoff = true;
    }
  }
  // The model's own word (respond.answered, dev 3x of 96ed47c98: the regex gates lose to paraphrase): nothing from a
  // source answers her, and no hand-over. A person takes it, the line alone. Never on small talk or a question back.
  if (!handoff && out && !skipModel && out.answered === "no" && !realClaims(out.claims).length && !smallTalk(incoming) && !/[?？]/.test(String(out.reply ?? ""))) {
    out = { ...out, reply: "", handoff: "missing_fact: the reply said nothing from a source answers what the customer asked" };
    handoff = out.handoff;
    (trace as any).answeredNoHandoff = true;
  }
  // Nothing but "not known" or "cannot confirm", with no claim (onlyNotKnown; dev 3x of 2adbccb9d), even after a resolve
  // round (Omer 27.11 kept "not stated" beside what IS stated; here nothing is): a person takes it, the line alone.
  if (!handoff && out && !skipModel && out.reply && !smallTalk(incoming) && !realClaims(out.claims).length && onlyNotKnown(out.reply)) {
    out = { ...out, reply: "", handoff: "missing_fact: the reply only said that what the customer asked is not known" };
    handoff = out.handoff;
    (trace as any).onlyNotKnownHandoff = true;
  }
  // The same rule the other way (2026-11-24, replay 8): no hand-over set, but the reply says what she asked is not
  // stated and nothing else answers it ("האם יש משטח שקוף?" -> "...ולא מצוין אם יש דגם שקוף"): a person takes it, the
  // answer stays beside the approved line. Omer: truly missing goes to a human.
  // After a resolve round the model judged it: a fact the business is not bound by, said not stated beside what is,
  // is the answer (Omer 2026-11-27); a binding one it hands over itself with missing_fact.
  if (!handoff && out && !skipModel && out.reply && !resolvedRound && !/[?？]/.test(out.reply) && missingWhatSheAsked(out.reply, incoming) && !variantAnswered(out.reply, pf.shown)) {
    out = { ...out, handoff: "what the customer asked is not stated" };
    handoff = out.handoff;
    (trace as any).handoffAddedForMissing = true;
  }
  // "Not there" with no product of this turn's data named: whether the store has it at all is a person's (Omer,
  // 2026-11-25). The reply stays beside the line, as above.
  // Superseded by Omer 2026-11-27 after a resolve round: searched again, "not there" is the answer.
  if (!handoff && out && !skipModel && out.reply && !resolvedRound && !/[?？]/.test(out.reply) && saysNotThere(out.reply) && namedByWord(out.reply, pf.shown).length === 0) {
    out = { ...out, handoff: "the product she asked for is not in the data" };
    handoff = out.handoff;
    (trace as any).notThereHandoff = true;
  }
  // Superseded before anything was done: nothing is written, the next turn answers every message.
  live();
  if (handoff) sideEffect = true;
  reply = out?.reply?.trim() || null;
  // The customer's language, before every other gate (2026-11-25, Tehila "אYou're welcome"): a stray letter of the other
  // script goes; a reply in the other script is never sent. Small talk gets its fixed line; a real answer is handed over.
  if (reply && out && !skipModel) {
    // conversationLocale counts the customer's latest message first, so "תודה" is a Hebrew turn.
    const lang = locale;
    const cleaned = withoutStrayLetter(reply, lang);
    if (cleaned !== reply) { reply = cleaned; out = { ...out, reply: cleaned }; (trace as any).strayLetter = true; }
    // The customer wrote no words in this conversation (a sticker, "[Unknown message]"; 2026-11-29, prod Teva: a Hebrew
    // answer to a wordless message was handed over as "not in the customer's language"): nothing to compare against.
    const customerWrote = [...inboundAll, incoming].some((m) => !/^\s*\[[^\]]*\]\s*$/.test(String(m ?? "")) && /\p{L}{2,}/u.test(String(m ?? "")));
    // With no words to go by, a Hebrew reply where English was only guessed stands; any other mismatch is still wrong
    // (a "🙏🙏" to a Hebrew business answered in English gets the fixed Hebrew line).
    const guessedOnly = !customerWrote && lang === "en" && /[\u0590-\u05FF]/.test(reply);
    if (!guessedOnly && wrongScript(reply, lang)) {
      (trace as any).wrongScript = true;
      if (router === "micro") {
        reply = smallTalkLine(incoming, lang);
        out = { reply, claims: [], handoff: null };
        (trace as any).template = true;
      } else if (!handoff && langKeepDraft) {
        // Sent as it is after a failed rewrite (lang_rewrite_failed in the trace).
      } else if (!handoff) {
        handoff = "the reply was not in the customer's language";
        sideEffect = true;
        out = { ...out, reply: "", handoff };
        reply = null;
      } else {
        out = { ...out, reply: "" };
        reply = null;
      }
    }
  }
  // A tool's own hand-over (toolHandoffOf) is decided in code: neither rule below drops it.
  // Never a question and a hand-over together. The model's own hand-over beside a question it asks the customer: the
  // question goes and the hand-over does not (2026-11-23, prod replay: most of v3's extra hand-overs were a clarifying
  // question with the line after it). A hand-over decided in code keeps the approved line alone.
  // The model's hand-over beside a grounded answer (2026-11-23, replay: "הטינט עמיד. על עמידות הגלוס לא מצוין" + a
  // hand-over): the answer stands and the hand-over goes. One rule: hand over only when the reply does not answer.
  // Never an owner_rule hand-over (2026-12-14, dev GOTCHA Demo ce46cf4d turn 3: the rule said "ask the order number and
  // the full name, then hand over"; the reply restated the rule, counted as grounded, and the hand-over was dropped: a
  // dead end). The business's rule decides that a person continues, whatever the reply answers.
  const ownerRuleHandoff = isOwnerRuleHandoff(out?.handoff);
  if (handoff && out?.handoff && !skipModel && !handoffWhy && reply && !ownerRuleHandoff && !(trace as any).damaged && !(trace as any).toolHandoff && groundedAnswer(reply, out.claims, sources) && (!missingWhatSheAsked(reply, incoming) || variantAnswered(reply, pf.shown))) {
    (trace as any).handoffDroppedForAnswer = out.handoff;
    handoff = null;
  }
  // Only a real question: a "not known" or a pass beside it is a missing answer, and that is the hand-over.
  // A request for what the business asks for, with or without a "?" ("אם תשלח את מידות הבסיס נוכל לבדוק התאמה"; 2026-11-24,
  // prod replay of 419ae0c8: the first "יש משטח בגודל 40*40?" was handed over at once) is the question too.
  // An owner_rule hand-over goes with a question only while the rule's details are still being collected: this reply
  // asks and the previous one did not. Asked once already: the hand-over stands (2026-12-14).
  if (handoff && out?.handoff && !skipModel && !handoffWhy && reply && (!ownerRuleHandoff || stillCollecting(reply, lastBotLine)) && (/[?？]/.test(reply) || ASKS_FOR.test(reply)) && !(trace as any).damaged && !(trace as any).toolHandoff && !saysNotKnown(reply) && !V3_NOT_KNOWN.test(reply) && !claimsTeam(reply) && !PUSH_BACK.test(reply)) {
    (trace as any).handoffDroppedForQuestion = out.handoff;
    handoff = null;
  }
  // Kept by the two rules above only because it is the owner's (the trace says so, for the replay).
  if (ownerRuleHandoff && handoff && !skipModel && !handoffWhy && reply) (trace as any).ownerRuleHandoffKept = true;
  // The reply says the matter goes to the store, the team or a check (2026-11-25, replay of e9c01a90: "התאמה לפי מידות
  // נבדקת בחנות, ולכן צריך להעביר את הבחירה לבדיקה.", "...והחנות בוחרת את המשטח המתאים לפי המידות. אפשר לשלוח..."), with
  // no hand-over behind it: Omer's rule (2026-11-23), a real hand-over, the approved line alone, whatever it asks after.
  if (!handoff && out && !skipModel && reply && passesOn(reply)) {
    handoff = "the reply says it goes to the store or the team";
    sideEffect = true;
    out = { ...out, reply: "", handoff };
    reply = null;
    (trace as any).transferHandoff = true;
  }
  // A check left undone is no answer (2026-11-24, prod Smoovee WhatsApp: "תודה, קיבלתי את המידות. צריך לבדוק בחנות איזה
  // משטח מתאים." with no hand-over, a dead end). The sentence goes; what else the reply said stays beside the approved
  // line, and the hand-over is real. Omer's rule: an answer or a real hand-over, never a pass line.
  if (!handoff && out && !skipModel && reply) {
    const pieces = (reply.match(/(?:https?:\/\/\S+|[^.!?\n]|(?<=\d)\.(?=\d))+[.!?]*/g) ?? []).map((x) => x.trim()).filter(Boolean);
    const deferred = pieces.filter((x) => defersCheck(x));
    if (deferred.length) {
      handoff = "the reply said it still has to be checked: a person takes it";
      sideEffect = true;
      out = { ...out, reply: pieces.filter((x) => !defersCheck(x)).join(" ").trim(), handoff };
      reply = out.reply || null;
      (trace as any).deferralHandoff = deferred.length;
    }
  }
  // The business's texts say it picks the fit itself (Smoovee: "החנות בוחרת את המשטח המתאים. לא מחשבים מידות לבד."), the
  // bot asked for the measurements and the customer gave them: a real hand-over, never our own match (2026-11-24, prod
  // replay: after "38*38" the reply was a no-match and a guide link, no hand-over). The approved line alone.
  // The reply asks again for the measurements she just gave ("...מה רוחב ועומק בסיס המכשיר?" after "38*38", prod replay of
  // b5c26559): a defect by itself, and with the store deciding, the hand-over is due either way.
  const gaveAsked = GAVE_SIZE.test(incoming) && ASKED_SIZE.test(lastOut);
  // Or confirms them back as a question ("הבסיס הוא 38×38 ס״מ?" after "38*38", replay of 3ad80a1d): the same re-ask.
  const given = sizePairs(incoming);
  const asksSizeAgain = gaveAsked && !!reply && (reply.match(/[^.!?？\n]*[?？]/g) ?? []).some((q) => ASKED_SIZE.test(q) || [...sizePairs(q)].some((k) => given.has(k)));
  const storeDecides = [...sources.values()].some((x) => x.kind === "knowledge" && STORE_DECIDES.test(x.text));
  if (!handoff && out && !skipModel && reply && gaveAsked && (asksSizeAgain || (storeDecides && !/[?？]/.test(reply)))) {
    handoff = asksSizeAgain ? "the reply asked again for the measurements the customer just gave" : "the business picks the fit from the measurements, and the customer gave them";
    if (asksSizeAgain) (trace as any).reaskedGiven = true;
    sideEffect = true;
    out = { ...out, reply: "", handoff };
    reply = null;
    // The business's own rule (the store picks the fit) stands; asking again for what she gave is a defect, resolved.
    if (!asksSizeAgain) (trace as any).storeDecidesHandoff = true;
  }
  // A fact asked again that the customer cannot give (2026-12-01, Omer's Smoovee test: the base's width and depth asked
  // four times, after "לא יודע" and after the photo the bot asked for). Omer: no hand-over for it; the re-ask told the
  // model to answer with the best match instead, and a question still asked again is cut from the reply (asked.ts).
  if (!handoff && out && !skipModel && reply) {
    const again = repeatedAsk(reply, askedRows());
    if (again) {
      const left = withoutRepeatedAsk(reply, askedRows());
      (trace as any).repeatedAsk = { why: again.why, times: again.times, question: again.question.slice(0, 120), cut: true };
      if (left !== reply) { reply = left || null; out = { ...out, reply: left }; }
    }
  }
  // A "not stated" sentence is never the answer itself (2026-11-25, replay of ed405a6e, Alea: "...מי מתאם את הפרטים ומתי היא
  // תגיע לא מצוין" went out with no hand-over): it goes when an answer remains; when nothing does, a real hand-over.
  // A variant the data does not have, said beside the product that does exist, is the answer itself: it stays.
  if (!handoff && out && !skipModel && reply && (saysNotKnown(reply) || V3_NOT_KNOWN.test(reply)) && !variantAnswered(reply, pf.shown)) {
    const sentences = (reply.match(/(?:https?:\/\/\S+|[^.!?\n]|(?<=\d)\.(?=\d))+[.!?]*/g) ?? []).map((x) => x.trim()).filter(Boolean);
    const left = sentences.map(withoutNotKnown).filter((x): x is string => !!x && !isFragment(x)).join(" ").trim();
    if (left.split(/\s+/).filter(Boolean).length >= 4) {
      if (left !== reply) { reply = left; out = { ...out, reply: left }; (trace as any).notStatedCut = true; }
    } else {
      handoff = "nothing known to answer with: the reply only said it is not stated";
      sideEffect = true;
      out = { ...out, reply: "", handoff };
      reply = null;
      (trace as any).notStatedHandoff = true;
    }
  }
  // The newest message is answered first (newest-ask.ts; 2026-12-04, Strongful ca100be1 turn 3: the draft said the
  // Glilot hours are not stated AND gave the exchange half left over from the turn before; the cuts took the hours
  // sentence and the leftover went out as the whole answer). A cut that took every sentence about the newest message
  // leaves it unanswered: nothing known answers it, so a hand-over, with no leftover in its place.
  // Only a draft the sent reply was CUT from (each sent sentence is inside it): a rewrite is judged by the checks.
  const split = (t: string) => (t.match(/(?:https?:\/\/\S+|[^.!?\n]|(?<=\d)\.(?=\d))+[.!?]*/g) ?? []).map((x) => x.trim()).filter(Boolean);
  const bare = (t: string) => t.replace(/[.!?]+$/, "").trim();
  const sentNow = reply;
  const cutFrom = sentNow ? modelDrafts.find((dr) => dr !== sentNow && split(sentNow).every((x) => dr.includes(bare(x)))) : undefined;
  // A leftover needs something earlier (2026-12-04, Supervisor's 3x replay of d8d0bb758, c58080fe turn 1: "only a
  // leftover from an earlier message remained" on the first message): an earlier customer message and a bot reply.
  const earlierAsk = inboundAll.some((m) => String(m ?? "").trim() && String(m ?? "").trim() !== String(incoming ?? "").trim() && !String(incoming ?? "").includes(String(m ?? "").trim()));
  if (!handoff && out && !skipModel && reply && cutFrom && router === "main" && earlierAsk && botLines.length > 0) {
    // Her colour or size ask is answered by a variation value of that kind, read this turn, that a sent sentence names.
    const askKinds = variantAskKinds(String(incoming ?? ""));
    const variantValues = askKinds.length ? variationValues(records, askKinds) : [];
    if (cutLosesNewest(split(cutFrom), split(reply), incoming, variantValues.length ? (x) => namesValue(x, variantValues) : undefined)) {
      (trace as any).cutLostNewest = true;
      handoff = "missing_fact: what the customer just asked is not stated (only a leftover from an earlier message remained)";
      sideEffect = true;
      out = { ...out, reply: "", handoff };
      reply = null;
    }
  }

  // A customer's real text never ends in silence (2026-11-24, prod Smoovee ...e39853 turn eea915d9: "תמי 4", the model's
  // respond had an empty reply and no hand-over, 133 tokens of claims and card, and nothing was sent). An empty answer on
  // the main route is a real hand-over with the approved line. Small talk (the micro route) and the edges stay as they are.
  if (!handoff && out && !skipModel && router === "main" && !reply && String(incoming ?? "").trim()) {
    handoff = "the model gave an empty reply to a customer's message";
    sideEffect = true;
    out = { ...out, reply: "", handoff };
    (trace as any).emptyReplyHandoff = true;
  }
  };
  // One rewrite of a reply in the wrong script, in the customer's language, while time and no write allow it.
  const rewriteInLanguage = async (lang: "he" | "en"): Promise<boolean> => {
    if (!out || sideEffect || d.now() >= deadline + 3000) return false;
    try {
      messages.push({ role: "assistant", content: "", tool_calls: [{ id: "respond_lang", type: "function", function: { name: "respond", arguments: JSON.stringify({ reply: out.reply, claims: out.claims ?? [] }) } }] });
      messages.push({ role: "tool", tool_call_id: "respond_lang", content: `Not sent: the reply is not in the customer's language (${lang === "he" ? "Hebrew" : lang === "en" ? "English" : lang}). Write the same reply, with the same facts and claims, in that language only.` });
      const r3 = await call({ type: "function", function: { name: "respond" } }, retryCeilingMs());
      const a = parseArgs(r3?.toolCalls?.find((c: any) => c.function?.name === "respond")?.function?.arguments);
      const text = a && typeof a.reply === "string" ? a.reply.trim() : "";
      if (!text || a.handoff || wrongScript(text, lang)) return false;
      const next = { ...out, reply: text, claims: Array.isArray(a.claims) ? a.claims : [] };
      const v3 = checkDraft ? checkDraft(next) : null;
      if (!v3 || (!v3.ok && !sendableDespite(v3))) return false;
      out = next;
      return true;
    } catch { return false; }
  };
  // Before the gates (decide() is synchronous): the same test as its language gate, so a rewrite that lands is what
  // decide() then reads (2026-12-15, Support's audit: an English question answered in Hebrew was the bare hand-over line).
  if (out && !skipModel && router !== "micro" && !out.handoff && !handoffWhy && out.reply?.trim()) {
    const draft = withoutStrayLetter(out.reply.trim(), locale);
    const wrote = [...inboundAll, incoming].some((m) => !/^\s*\[[^\]]*\]\s*$/.test(String(m ?? "")) && /\p{L}{2,}/u.test(String(m ?? "")));
    const guessed = !wrote && locale === "en" && /[\u0590-\u05FF]/.test(draft);
    if (!guessed && wrongScript(draft, locale)) {
      if (await rewriteInLanguage(locale)) (trace as any).languageRewritten = true;
      else {
        // The rewrite failed or had no time: the draft goes as it is (Supervisor 2026-12-15, Omer's rule: a style
        // failure is never a hand-over; sending beats handing over). Counted in the trace.
        (trace as any).languageRewritten = false;
        (trace as any).lang_rewrite_failed = true;
        langKeepDraft = true;
      }
    }
  }
  decide();
  // A picture the turn could not name (late or not found): its note asks for the item's name or a link. A reply that
  // only describes the picture leaves her with nothing to answer (2026-12-14, test org st-not-1917: "בתמונה נראה סט שחור
  // של טופ ספורט..." and no ask). ONE more round with the note's own ask stated; its draft is taken only when it checks
  // out, asks, and hands nothing over. No new wording: the model writes the question.
  const pictureAsks = pictureNote === LATE_PICTURE_NOTE || pictureNote === NOT_FOUND_PICTURE_NOTE;
  if (pictureAsks && out && reply && !handoff && !skipModel && router === "main" && checkDraft && !input.signal?.aborted && !/[?？]/.test(reply)) {
    messages.push({ role: "assistant", content: "", tool_calls: [{ id: respondId ?? "respond_1", type: "function", function: { name: "respond", arguments: JSON.stringify(out) } }] });
    messages.push({ role: "tool", tool_call_id: respondId ?? "respond_1", content: "Your reply describes her picture but asks her nothing. As the note about her picture says, ask her for the item's name or a link to it, in one short question, in her language. Keep the rest of the reply as it was." });
    const rp = await call({ type: "function", function: { name: "respond" } }).catch(() => null);
    const a = parseArgs(rp?.toolCalls?.find((c: any) => c.function?.name === "respond")?.function?.arguments);
    const draft = a && typeof a.reply === "string" ? { reply: a.reply, claims: Array.isArray(a.claims) ? a.claims : [], handoff: a.handoff ? String(a.handoff) : null, card: a.card ?? out.card } : null;
    const cv = draft && /[?？]/.test(draft.reply) && !draft.handoff ? checkDraft(draft) : null;
    (trace as any).pictureAskRound = { ok: !!cv?.ok };
    if (draft && cv?.ok) {
      out = { ...out, ...draft };
      respondId = rp?.toolCalls?.[0]?.id ?? respondId;
      trace.claims = { declared: draft.claims.length, verified: cv.verified, failed: 0, reasons: [] };
      decide();
    }
  }
  // Resolve before handing over (Omer 2026-11-27: "hand over only when there is truly no option"). A hand-over that is
  // not one of the allowed reasons (the customer asked for a person, an action only a person can do, a binding fact
  // missing after looking, an owner rule, a damaged item, the business picking the fit) gets ONE more round: the model
  // is told why its reply would be handed over and to resolve instead. Its new draft is sent only if it checks out; then
  // the same gates decide again. Otherwise the hand-over stands as it was.
  // Or the model's own hand-over dropped beside a partial answer: what it handed over for is still unanswered (2026-11-27,
  // prod Smoovee: Tami 4 answered, the Dabo half handed over in the same reply).
  // A store whose products a tool can search (resolvableHandoff: a price or stock "missing" before any search).
  if (storePlatform) (trace as any).storeProducts = true;
  const dropped = (trace as any).handoffDroppedForAnswer as string | undefined;
  const leftOpen = !handoff && !!dropped && resolvableHandoff(dropped, trace as any);
  const resolvable = resolvableHandoff(handoff, trace as any) || leftOpen;
  // Bounded by the turn's own age, not its budget deadline (2026-11-27, prod replay of ed1ccafe: the round never ran,
  // since a turn about to hand over had always spent its 3-10 s budget on the re-ask already).
  // Why a hand-over got no round, for the replay (2026-11-27, replay of c8c00fd3: "not run" hid allowed vs time).
  if (handoff && !resolvable) (trace as any).resolveSkipped = "allowed";
  else if (resolvable && d.now() - t0 >= V3_RESOLVE_MAX_MS) (trace as any).resolveSkipped = `time ${d.now() - t0}ms`;
  else if (resolvable && input.signal?.aborted) (trace as any).resolveSkipped = "aborted";
  if (resolvable && out && !skipModel && checkDraft && !input.signal?.aborted && d.now() - t0 < V3_RESOLVE_MAX_MS) {
    const was = { handoff, reply, out, handoffWhy };
    messages.push({ role: "assistant", content: "", tool_calls: [{ id: respondId ?? "respond_1", type: "function", function: { name: "respond", arguments: JSON.stringify(out) } }] });
    messages.push({ role: "tool", tool_call_id: respondId ?? "respond_1", content: leftOpen ? resolveInstruction(String(dropped), true) : resolveInstruction(String(handoff)) });
    const r3 = await call({ type: "function", function: { name: "respond" } }).catch(() => null);
    const a = parseArgs(r3?.toolCalls?.find((c: any) => c.function?.name === "respond")?.function?.arguments);
    const draft = a && typeof a.reply === "string" ? { reply: a.reply, claims: Array.isArray(a.claims) ? a.claims : [], handoff: a.handoff ? String(a.handoff) : null, card: a.card ?? out.card, quickReplies: a.quick_replies, sendVideo: a.send_video, skill: a.skill !== undefined ? a.skill : (out as any)?.skill, answered: a.answered } : null;
    let cv = draft ? checkDraft(draft) : null;
    // Style alone never blocks the round's draft (replay of c8c00fd3: "style: gendered address (שלחי)" beside a fact):
    // the sentences that hold it go, and what is left is checked again.
    let finalDraft = draft;
    if (draft && cv && !cv.ok && styleOnlyFailure(cv)) {
      const cut = withoutStyleSentences(draft.reply, cv.failed);
      if (cut && cut !== draft.reply && cut.split(/\s+/).filter(Boolean).length >= 2) {
        const cd = { ...draft, reply: cut, claims: draft.claims.filter((c: any) => cut.includes(String(c.value ?? "").slice(0, 25))) };
        const cv2 = checkDraft(cd);
        if (cv2.ok) { finalDraft = cd; cv = cv2; (trace as any).resolveStyleCut = true; }
      }
    }
    (trace as any).resolveRound = { why: String(handoff).slice(0, 200), ok: !!cv?.ok, modelHandoff: finalDraft?.handoff ? String(finalDraft.handoff).slice(0, 120) : null };
    const draft2 = finalDraft;
    if (draft2 && cv?.ok) {
      out = draft2;
      handoffWhy = null;
      respondId = r3?.toolCalls?.[0]?.id ?? respondId;
      trace.claims = { declared: draft2.claims.length, verified: cv.verified, failed: 0, reasons: [] };
      sideEffect = sideBefore;
      resolvedRound = true;
      decide();
      if (handoff !== null) {
        (trace as any).resolveRound.stillHandoff = String(handoff).slice(0, 200);
        // The draft checked out and still answers: a hand-over for a reason that is not allowed goes (replay of
        // c8c00fd3: "asked again for the measurements", draft ok, still handed over). An allowed reason stands.
        // The draft's own words when a gate emptied the reply; a question asking again for what she gave is left out.
        let answer = String(reply ?? "").trim() || String(draft2.reply ?? "").trim();
        if ((trace as any).reaskedGiven) answer = (answer.match(/(?:https?:\/\/\S+|[^.!?？\n]|(?<=\d)\.(?=\d))+[.!?？]*/g) ?? []).map((x) => x.trim()).filter((x) => x && !/[?？]/.test(x)).join(" ").trim();
        // An "answer" that only says what was asked is not known (onlyNotKnown, or the model's own answered "no") with no
        // real claim is no answer: the hand-over stands, the line alone (2026-12-08, dev g4b of 05f8d8610: the model's own
        // missing_fact hand-over was dropped here and "לא מצוין כאן אם יש משלוחים לחו״ל." went out alone).
        const noAnswer = !realClaims(draft2.claims).length && (onlyNotKnown(answer) || (draft2 as any).answered === "no") && !smallTalk(incoming);
        if (noAnswer) (trace as any).onlyNotKnownHandoff = true;
        if (!noAnswer && !allowedHandoffReason(String(handoff), trace as any) && answer.split(/\s+/).filter(Boolean).length >= 3) {
          (trace as any).resolveRound.handoffDropped = String(handoff).slice(0, 200);
          handoff = null;
          reply = answer;
          out = { ...(out as any), reply: answer, handoff: null };
          sideEffect = sideBefore;
        }
      }
    } else {
      ({ handoff, reply, out, handoffWhy } = was);
    }
  }
  // A late follow-up keeps the "we're checking" promise: never silent, never a hand-over (Supervisor 2026-12-15, P0
  // 16:14 b1b5ebbb: the found shirt was "said again", the turn handed over, and nothing was sent). A match: its
  // products by name (their cards come with them); none: the fixed ask for the name or a link.
  // A question about a named product's options never ends in a hand-over while the turn's reads list them (Supervisor
  // 2026-12-15, demo2 18:50: "יש את צמיד ME קישורים גם בזהב? במידה 17" handed over as "not stated"): its options, said
  // from the read. Not when she asked for a person, an owner's rule hands over, or a tool did.
  if (handoff && !skipModel && !input.lateFollowUp && !isOwnerRuleHandoff(handoff) && !asksForPerson(incoming) && !(trace as any).toolHandoff && !(trace as any).damaged
    && /^(?:nothing known to answer with|the claims did not check out|missing_fact)/i.test(String(handoffWhy ?? handoff))) {
    const lists = productOptionLists([...sources.values()].filter((x) => x.kind === "product" || x.kind === "tool").map((x) => x.text));
    const hit = askedOptionsOf(incoming, lists, pf.shown.map((x) => x.title));
    if (hit) {
      reply = optionsLine(hit.p, locale);
      out = out ? { ...out, reply, handoff: null, claims: [] } : out;
      (trace as any).optionsFromRead = { title: hit.p.title.slice(0, 80), asked: hit.asked, was: String(handoffWhy ?? handoff).slice(0, 120) };
      handoff = null;
      handoffWhy = null;
    }
  }
  if (handoff && input.lateFollowUp && !skipModel) {
    const found = matched && matched.confidence !== "none" ? matched.products.filter((p) => p?.title).slice(0, MEDIUM_CARDS_MAX) : [];
    reply = found.length ? found.map((p) => `• ${p.title}`).join("\n") : LATE_ASK_LINE[locale === "he" ? "he" : "en"];
    out = out ? { ...out, reply, handoff: null } : out;
    (trace as any).lateKeptFromHandoff = { why: String(handoffWhy ?? handoff).slice(0, 120), with: found.length ? "names" : "ask" };
    handoff = null;
    handoffWhy = null;
  }
  if (handoff) {
    // Never sent elsewhere beside the line (2026-11-24, replay 11: "אפשר לבדוק מול העסק בטלפון 050-..." before it).
    // Never a "...לא מצוינים" sentence beside the line (2026-11-25, prod Alea: "פרטי תיאום הקמפיין וזמן ההגעה לא מצוינים.
    // מעבירים..."): the hand-over says it.
    const kept = reply ? (withoutTeamClaims(reply).match(/(?:https?:\/\/\S+|[^.!?\n]|(?<=\d)\.(?=\d))+[.!?]*/g) ?? []).map((x) => x.trim()).filter((x) => x && !PUSH_BACK.test(x) && !passesOn(x) && !continuesHere(x)).map(withoutNotKnown).filter((x): x is string => !!x && !isFragment(x)).join(" ").trim() : "";
    // The grounded answer stays beside the line (2026-11-23); the line goes alone when what is left asks, requests a detail
    // or promises a check ("...נוכל לבדוק התאמה. מעבירים אותך...", replay of 419ae0c8, 2026-11-24).
    // A hand-over the code forced for "nothing answers" (dead end, only not known, answered no): the line alone.
    const forced = !!((trace as any).deadEndHandoff || (trace as any).onlyNotKnownHandoff || (trace as any).answeredNoHandoff);
    reply = out?.handoff && kept && besideLine(kept) && !forced ? `${kept} ${line}` : line;
    // A real part of the answer, and only a fact missing for the rest (B, 2026-12-15, Support's audit: 7 of the gate
    // hand-overs answered part, then "מעבירים אותך..." for the rest): the part goes, the approved line says the rest is
    // answered here, and the rest goes to the team as a question (the worker's team_question line). No hand-over: the
    // AI keeps the conversation. Only with a claim of this turn that checked out, so "בודקת את המשלוח" is no part.
    const verifiedClaims = realClaims(out?.claims).filter((c: any) => !checkClaim(c, sources)).length;
    const question = String(handoff).replace(/^missing_fact:\s*/i, "").trim();
    if (teamAskOn() && !skipModel && !forced && /^missing_fact\b/i.test(String(handoff)) && kept && reply !== line && verifiedClaims > 0
      && kept.split(/\s+/).filter(Boolean).length >= 4 && !selfPromise(kept) && question.length >= 3) {
      reply = `${kept} ${TEAM_ASK_LINE[locale]}`;
      teamAsk = { question: question.slice(0, 300) };
      (trace as any).teamAsk = { question: teamAsk.question, instead: String(handoff).slice(0, 120) };
      handoff = null;
    }
  }
  // No availability sentence here (2026-12-02, prod Amazonas 96013: "נציג יהיה זמין היום בשעה 10:00." and then the
  // owner's "נציג אנושי יחזור אליך בשעות פעילות"): the hand-over path (escalateToHuman) adds the one line, the owner's
  // own copy first, the next opening time otherwise.
  // The last gate, on the text as it will go out, after every transform (2026-11-24, replay 12: a question that beat the
  // hand-over, the answer that dropped it and the strip beside the line all skipped the team and push-back checks).
  // A team, transfer, push-back or unbacked done sentence is dropped; with nothing real left, the line goes alone with
  // a real hand-over.
  if (reply && !skipModel) {
    const body = reply.split(line).join(" ").trim();
    const pieces = (body.match(/(?:https?:\/\/\S+|[^.!?\n]|(?<=\d)\.(?=\d))+[.!?]*/g) ?? []).map((x) => x.trim()).filter(Boolean);
    const actionDone = (out?.claims ?? []).some((c) => c.kind === "action" && !checkClaim(c, sources));
    const bad = (x: string) => !keepsCheck(x) && (claimsTeam(x) || PUSH_BACK.test(x) || (!actionDone && !handoff && DONE_ACTION.test(x)));
    if (pieces.some(bad)) {
      const kept = pieces.filter((x) => !bad(x)).join(" ").trim();
      (trace as any).lastGateCut = pieces.filter(bad).length;
      const real = kept.split(/\s+/).filter(Boolean).length >= 4;
      if (real && !handoff) reply = kept;
      else if (real && handoff) {
        const statement = pieces.filter((x) => !bad(x)).map(withoutNotKnown).filter((x): x is string => !!x && !isFragment(x)).join(" ").trim();
        reply = statement && besideLine(statement) ? `${statement} ${line}` : line;
      }
      else { handoff = handoff ?? "a team or push-back line was all the reply had"; sideEffect = true; reply = line; }
    }
  }
  // The last word, on what actually goes out (2026-11-30, Teva x3 on a78a8275: the first draft handed over for a
  // reason that is not allowed, so the courier and says-handling gates did not run on it; the resolve round then wrote
  // "המשלוח עדיין במחסן" with no hand-over, after them). A delivery the courier cannot close, or a reply that says
  // handling is needed, hands over here whatever path the reply came by; what it says stays beside the line.
  if (reply && !handoff && !skipModel) {
    let late: string | null = null;
    if (courier && deliveryNote) {
      const cr = records.filter((r) => r.tool.startsWith(`${courier}.`) && r.outcome === "ok").map((r) => String(r.content ?? ""));
      const sr = records.filter((r) => /^(?:woocommerce|shopify|konimbo)\./.test(r.tool) && r.outcome === "ok").map((r) => String(r.content ?? ""));
      const verdict = courierLeavesHerStuck(cr, { orderDate: orderDateOf(sr, cr, incoming), now: d.now(), deliveryAsk: true });
      // What the evaluation saw, for the replay's courier line.
      (trace as any).courierEval = {
        reads: cr.length,
        rows: cr.map((c) => (c.match(/"DeliveryNumber"/g) ?? []).length),
        statuses: [...new Set(cr.flatMap((c) => [...c.matchAll(/"(?:status|StatusName)"\s*:\s*"([^"]{0,40})"/g)].map((m) => m[1])))].slice(0, 6),
        stages: [...new Set(cr.flatMap((c) => [...c.matchAll(/"stage"\s*:\s*"([a-z_]+)"/g)].map((m) => m[1])))],
        verdict: verdict ?? "none",
      };
      if (verdict) {
        late = verdict === "no_record" ? "needs_human_action: the order was found and the courier has no record of its delivery" : "needs_human_action: the courier's status says the delivery is not on its way";
        (trace as any).courierStuck = verdict;
      }
    }
    if (!late && SAYS_HANDLING_NEEDED.test(reply)) { late = "needs_human_action: the reply says the matter needs handling"; (trace as any).saysHandlingNeeded = true; }
    if (late) {
      handoff = late;
      sideEffect = true;
      const statement = String(reply).trim();
      reply = statement && besideLine(statement) ? `${statement} ${line}` : line;
      (trace as any).lateGate = true;
    }
  }
  trace.outcome = handoff ? "handoff" : reply ? "answered" : "silent";
  // No greeting again mid-conversation; before the trace counts what goes out.
  if (reply && !handoff) reply = withoutRepeatedGreeting(reply, history as any[], d.now());
  // The business's own greeting word, when the reply opens with one its people never use (2026-12-01, Alea: "שלום" 16
  // times against her "היי", "בוקר טוב"). Before the owner's opener, which is the owner's own words.
  if (reply && !handoff) {
    const g = withBusinessGreeting(reply, voiceGreetingWords((company as any)?.observedVoice));
    if (g.swapped) { reply = g.text; (trace as any).voiceGreeting = "set"; }
  }
  // The owner's style rules hold on what goes out (1b): each checked on the final text, set in code when it did not hold,
  // so a style rule can never turn into a hand-over. The trace says which held and which were set.
  if (reply && !handoff && ownerList) {
    const listed = withQuestionList(reply, ownerList);
    if ((reply.match(/[?？]/g) ?? []).length >= 2) (trace as any).ownerStyle = { ...((trace as any).ownerStyle ?? {}), questionList: listed === reply ? "held" : "set" };
    reply = listed;
  }
  // The owner's opener, on the first reply only (the repeated-greeting cut above never touches a first reply).
  const opener = ownerOpener(ownerRules.rules);
  if (reply && !handoff && opener && !repliedBefore(history as any[])) {
    const tz = await (d.timeZone ?? tenantTimeZone)(input.tenantId).catch(() => "UTC");
    const withIt = withOwnerOpener(reply, opener, d.now(), !tz || tz === "UTC" ? DEFAULT_TIME_ZONE : tz);
    if (withIt !== reply) { reply = withIt; (trace as any).ownerOpener = true; }
    (trace as any).ownerStyle = { ...((trace as any).ownerStyle ?? {}), opener: (trace as any).ownerOpener ? "set" : "held" };
  }
  // A hedge or a system limit on what goes out, whatever path the reply came by (2026-12-01, Smoovee replay).
  if (reply && !handoff) {
    const h = withoutHedges(reply);
    if (h !== reply) { reply = h; (trace as any).hedgeCut = true; }
  }
  // Emoji as often as the business's people use them (2026-12-01, Alea: the bot 66% against 12%); an owner rule asking
  // for emoji means some (OWNER_EMOJI_SHARE), never most. Taken out in code on what goes out, after the opener.
  if (reply && !handoff) {
    const learned = voiceEmojiShare((company as any)?.observedVoice);
    const share = ownerAsksEmoji(ownerRules.rules) ? Math.max(learned ?? 0, OWNER_EMOJI_SHARE) : learned;
    const prior = (history as any[]).filter((m) => String(m?.direction ?? "").toUpperCase() === "OUTBOUND").map((m) => String(m?.body ?? ""));
    const e = withinEmojiShare(reply, prior, share);
    if (e.cut) { reply = e.text; (trace as any).emojiCut = { share, prior: prior.length }; }
  }
  if ((trace as any).tooLong) (trace as any).tooLong.sentWords = String(reply ?? "").split(/\s+/).filter(Boolean).length;
  // The question the knowledge could not answer, on the hand-over turn only, for the knowledge gaps screen.
  if (lane === "live" && handoff && !skipModel && !(trace as any).damaged && incoming.trim()) {
    void Promise.resolve(recordUnansweredQuestion({ tenantId: input.tenantId, question: incoming.slice(0, 300), reason: "no_knowledge", askerKey: input.conversationId } as any)).catch(() => {});
  }
  trace.handoffWhy = handoff;
  const statusOf = (o: string): V3TurnResult["actions"][number]["status"] => o === "ok" || o === "simulated" ? "executed" : o === "approval" ? "pending_approval" : o === "denied" ? "refused" : "failed";
  const actions = records.filter((r) => WRITE_TOOL(r.tool)).map((r) => ({ tool: r.tool, status: statusOf(String(r.outcome ?? r.decision)), approvalRequestId: turnTools.approvals.find((a) => a.tool === r.tool)?.approvalRequestId }));
  // The playbook the reply followed becomes a skill run, as legacy records it (skill-runs.ts). Live turns the model
  // answered only; after the reply, never in its way.
  if (lane === "live" && !skipModel && out) {
    void recordV3SkillRun({
      tenantId: input.tenantId, conversationId: input.conversationId, aiAgentId: config.id, skills: skills as any,
      named: out.skill, records, surface: (surface.tools ?? []).map((t: any) => String(t?.function?.name ?? "")), handedOver: !!handoff,
    }, d.skillRuns).catch((e: any) => console.warn("[v3] skill run record failed:", e?.message));
  }
  // The products the reply names, by the cards' own reading (cards.ts namedInReply: its title, its model word, or its
  // whole head in the model's own words). None named and the product in focus was read for an answer: it stays in focus
  // (2026-11-28, prod, Teva: "29 ש״ח לקילו" named nothing and the next turn had no product to read).
  // The product cards (cards.ts), as v2 sends them: only for an answer on a channel that shows cards, after the last
  // gate, beside the state write. The reply text is not changed by them. The pick comes first: the products it finds
  // in the reply are in play too (below).
  // A picture that matched two or three store products (medium): the answer asks which one, so it shows them, by name
  // and as cards (Supervisor 12-14, test org out-2557: the medium note listed both, the reply was a bare "לאיזה מהם
  // התכוונת?", no names and no card). Not named in the reply: their titles are added as a list, no new wording; their
  // cards join the pick below.
  // A look (an outfit, Omer 12-14): every item's products, high items first, each product once, at most LOOK_CARDS_MAX.
  const lookPicks: MatchedProduct[] = matched?.confidence === "medium" && (matched.look?.length ?? 0) > 1
    ? [...matched.look!.filter((l) => l.confidence === "high"), ...matched.look!.filter((l) => l.confidence !== "high")]
      .flatMap((l) => l.products.slice(0, 1)).filter((p, i, all) => p?.productId && p.title && all.findIndex((x) => x.productId === p.productId) === i).slice(0, LOOK_CARDS_MAX)
    : [];
  const mediumPicks: MatchedProduct[] = lookPicks.length ? lookPicks : matched?.confidence === "medium" ? matched.products.filter((p) => p?.productId && p.title).slice(0, MEDIUM_CARDS_MAX) : [];
  const picturePicksMax = lookPicks.length ? LOOK_CARDS_MAX : MEDIUM_CARDS_MAX;
  if (mediumPicks.length) (trace as any).picturePicks = { source: lookPicks.length ? "look" : "medium", n: mediumPicks.length };
  if (mediumPicks.length && reply && !handoff && !skipModel && router === "main") {
    const pool = mediumPicks.map((p) => ({ ref: String(p.productId), title: p.title }));
    if (!namedInReply(reply, pool).length) {
      reply = `${reply.trim()}\n${mediumPicks.map((p) => `• ${p.title}`).join("\n")}`;
      out = out ? { ...out, reply } : out;
      (trace as any).mediumNamesAdded = mediumPicks.map((p) => p.productId);
    }
  }
  let cardPick: { pool: number; catalogue: number | null; catalogueRead: boolean; named: string[]; ids: string[]; focusKept?: boolean } | null = null;
  // The tail between verify and save, measured (Supervisor 12-14: 3.5-5 s there on every turn): post_gates_ms is the
  // gates after verify; the rest are the card pick, its parts, and the state write beside the cards.
  stageMs.post_gates_ms = d.now() - t0 - (stageMs.verify ?? 0);
  const tCards = d.now();
  // Named in the reply but past the channel's card limit (WhatsApp: MAX_WHATSAPP_CARDS): their own link goes in the text.
  let uncardedNamed: ShownProduct[] = [];
  const cardChoice = await (async (): Promise<{ pt: any; refs: CardRef[]; inPlay: ShownProduct[] } | { why: string }> => {
    if (handoff || !reply || skipModel || router !== "main" || discovery.hold || discovery.noCards || (trace as any).damaged) return { why: "not_an_answer" };
    // A new picture in this turn whose match is not in (2026-12-15, P0 0b9623da: the striped shirt's "we're checking"
    // went out with the bomber jacket of an earlier turn, carded from state): the picture is the focus now, and no
    // earlier product is carded with it. Its products come with the follow-up.
    if (ownPic && !matched && !input.lateFollowUp) return { why: "picture_pending" };
    const tPt = d.now();
    const pt = await productTurnP;
    stageMs.post_product_turn_ms = d.now() - tPt;
    if (!pt?.sendShopifyProducts) return { why: "no_card_channel" };
    const hosts = /https?:\/\//i.test(reply) ? await d.storeHosts(input.tenantId).catch(() => new Set<string>()) : new Set<string>();
    let catalogue: ShownProduct[] | null = null;
    try { catalogue = d.catalogue(pt, locale); } catch { catalogue = null; }
    // None held (a cold process, another language): one bounded read of the store's catalogue, so a card never
    // depends on what the turn's search happened to return (2026-11-24, prod replay: "סמובי אלכסה" named, no card).
    let catalogueRead = false;
    if (!catalogue) {
      catalogueRead = true;
      catalogue = await Promise.race([
        d.readCatalogue(input.tenantId, pt, locale).catch(() => null),
        new Promise<null>((r) => setTimeout(() => r(null), V3_CATALOGUE_READ_MS)),
      ]);
    }
    // "What goes with it" (the ask, or the turn read complementary products): the anchor in focus and its kind get no
    // card (card task b, 2026-12-09). The anchor is the focus product by id, never a name the reply wrote.
    const complementTurn = COMPLEMENT_ASK.test(incoming) || records.some((r) => r.tool === "woocommerce.complementary_products");
    // The anchor: the product read in focus, else the product in play by id (the prefetch need not read it; 2026-12-09,
    // dev: three turns carded the shirt they complemented, no focus read).
    const anchor: ShownProduct | null = pf.focus ?? (focusRef && focusTitle ? { ref: focusRef, title: focusTitle } : null);
    const tPick = d.now();
    const pick = pickCards({ reply, shown: pf.shown, claims: out?.claims ?? [], sources, hosts, catalogue, focus: pf.focus ?? null, incoming, earlier: inboundAll.slice(-5).filter((m) => String(m ?? "").trim() !== String(incoming ?? "").trim()), anchor: complementTurn ? anchor : null });
    stageMs.post_pick_ms = d.now() - tPick;
    // The medium picture's products are carded first, whatever the reply's words matched (at most MEDIUM_CARDS_MAX).
    if (mediumPicks.length && !lookPicks.length) {
      // Look-alikes: the cards are exactly the options the text names (Supervisor 2026-12-15, dev …9b8: the text named
      // two Valerie shirts and the carousel showed four, the reply's family words having matched the rest). None
      // named (the names line was not added): all of them.
      const pool = mediumPicks.map((p) => ({ ref: String(p.productId), title: p.title }));
      // A full title in the text names it (one family's titles share most words, so a loose match names them all);
      // no full title at all: the loose match (cards.ts namedInReply).
      const exact = pool.filter((p) => fullTitleIn(String(reply ?? ""), p.title));
      const named = new Set((exact.length ? exact : namedInReply(reply, pool)).map((p) => String(p.ref)));
      const shown = named.size ? mediumPicks.filter((p) => named.has(String(p.productId))) : mediumPicks;
      if (pick.refs.some((r) => !r.productId || !shown.some((p) => String(p.productId) === r.productId))) (trace as any).mediumCardsKept = shown.map((p) => String(p.productId));
      pick.refs = shown.map((p) => ({ productId: String(p.productId) }));
    } else if (matchedTop && !lookPicks.length && namedInReply(String(reply ?? ""), [{ ref: String(matchedTop.productId), title: String(matchedTop.title) }]).length) {
      // A sure match the reply names (2026-12-15, Omer's retest db62c082: one shirt named, the carousel showed its
      // whole family of four): its card, and only another product the text names by its full title.
      const byRef = new Map<string, string>([...pf.shown, ...(catalogue ?? [])].map((p) => [String(p.ref), String(p.title)] as [string, string]));
      const top = String(matchedTop.productId);
      const others = pick.refs.filter((r) => r.productId && r.productId !== top && fullTitleIn(String(reply ?? ""), byRef.get(r.productId) ?? ""));
      if (pick.refs.some((r) => r.productId !== top && !others.includes(r))) (trace as any).highCardsKept = [top, ...others.map((r) => String(r.productId))];
      pick.refs = [{ productId: top }, ...others];
    } else if (mediumPicks.length) {
      const ids = new Set(mediumPicks.map((p) => String(p.productId)));
      pick.refs = [...mediumPicks.map((p) => ({ productId: String(p.productId) })), ...pick.refs.filter((r) => !r.productId || !ids.has(r.productId))].slice(0, Math.max(picturePicksMax, pick.refs.length));
    }
    // A text turn (no picture products): the cards are exactly the products the text names by their own words.
    if (!mediumPicks.length && !matchedTop && !lookPicks.length && pick.refs.length) {
      const byRef = new Map<string, string>([...pf.shown, ...(catalogue ?? [])].map((p) => [String(p.ref), String(p.title)] as [string, string]));
      const titles = [...new Set(byRef.values())];
      // Kept unnamed: the product in play when she asks about it (its price, where, a link: pickCards focusKept), unless
      // the turn is about an order (the privacy ask "איפה ההזמנה" is not about the product in play); and the turn's only
      // product, which the answer is about (Teva 2026-11-28).
      const onlyOne = pf.shown.length === 1 ? String(pf.shown[0].ref) : null;
      const focusOk = !!pick.focusKept && !(trace as any).cues?.orders;
      const kept = pick.refs.filter((r) => !r.productId || !byRef.has(r.productId) || r.productId === onlyOne || (focusOk && r.productId === String(pf.focus?.ref ?? ""))
        || namesByOwnWords(String(reply ?? ""), byRef.get(r.productId)!, titles));
      if (kept.length < pick.refs.length) { (trace as any).cardsNotNamed = pick.refs.filter((r) => !kept.includes(r)).map((r) => r.productId); pick.refs = kept; }
    }
    if (complementTurn && anchor) {
      const c = complementRefs(pick.refs, anchor, [...pf.shown, ...(catalogue ?? [])]);
      if (c.dropped.length) { pick.refs = c.refs; (trace as any).complementDropped = c.dropped; }
    }
    // What it chose from: the search hits and the held catalogue, and the products it named.
    cardPick = { pool: pick.pool, catalogue: catalogue?.length ?? null, catalogueRead, named: pick.named, ids: pick.refs.map((r) => r.productId ?? `slug:${r.handle}`), ...(pick.focusKept ? { focusKept: true } : {}) };
    const pool = new Map<string, ShownProduct>();
    for (const p of [...pf.shown, ...(catalogue ?? [])]) if (p?.ref && !pool.has(p.ref)) pool.set(p.ref, p);
    const inPlay = pick.refs.map((r) => (r.productId ? pool.get(r.productId) : undefined)).filter((p): p is ShownProduct => !!p?.title);
    // The model's own product ids, shadow only: compared with the text pick in the trace; the cards above stand. The
    // pool adds the products shown in the last turns (an id the model carries from an earlier answer).
    const earlierShown = ((state.offeredItems ?? []) as any[]).slice(-12).map((o) => ({ ref: String(o?.ref ?? ""), title: String(o?.title ?? "") })).filter((o) => o.ref && o.title);
    // The search results show the model keys (PRODUCT_1..N, one turn-wide envelope), not store ids: a key resolves to
    // its candidate's id (card-ids replay 2026-12-09: all 20 "unknown" turns were keys).
    const modelIds = Array.isArray(out?.products) ? (out!.products as unknown[]).map((x) => resolveProductRef(turnTools.envelope, x && typeof x === "object" ? (x as any).id : x)) : out?.products;
    const sh = idShadow(modelIds, [...pool.values(), ...earlierShown, ...(anchor ? [anchor] : [])], pick.refs.map((r) => r.productId ?? "").filter(Boolean), reply);
    if (sh) (trace as any).cardIds = sh;
    // The channel's card limit (2026-12-15, Omer: WhatsApp sends at most 2): the turn builds only that many, so the
    // rest are not carded here either, and a product the text names beyond it gets its link in the text (never "the
    // link is on the card" for a card that never went out).
    const cap = Number((pt as any)?.carouselSize ?? (pt as any)?.channel?.config?.commerce?.carouselSize);
    if (Number.isFinite(cap) && cap > 0 && pick.refs.length > cap) {
      const over = pick.refs.slice(cap);
      pick.refs = pick.refs.slice(0, cap);
      uncardedNamed = over.map((r) => (r.productId ? pool.get(r.productId) : undefined))
        .filter((p): p is ShownProduct => !!p?.title && !!p.url && namedInReply(String(reply ?? ""), [p]).length > 0);
      (trace as any).cardsOverLimit = { cap, over: over.map((r) => r.productId ?? `slug:${r.handle}`) };
    }
    // The options the shopper named, from the model's products, onto the cards they belong to (card-options.ts).
    const named = namedOptionsById(out?.products, (id) => resolveProductRef(turnTools.envelope, id));
    if (named.size) {
      pick.refs = pick.refs.map((r) => (r.productId && named.has(r.productId) ? { ...r, options: named.get(r.productId) } : r));
      const used = pick.refs.filter((r) => r.options).length;
      if (used) (trace as any).cardOptions = used;
    }
    return { pt, refs: pick.refs, inPlay };
  })().catch(() => ({ why: "error" }));
  stageMs.post_cards_ms = d.now() - tCards;
  // "Here are" products and no card came (2026-12-05, live rerun of 4a1bcae81, Medina c16e62a7 turn 4: "הנה עוד שמלות
  // עם תחרה ומחוך, כולל דגם עם צווארון גבוה..." went with nothing shown): the "here are" sentence goes when the rest
  // still says something; never a line pointing at cards that are not there.
  if (reply && !handoff && !skipModel && router === "main" && !("refs" in cardChoice && cardChoice.refs.length)) {
    const shows = promisesProducts(reply, []);
    if (shows) {
      const parts = reply.match(/[^.!?\n]+[.!?]*\s*/g) ?? [reply];
      const rest = parts.filter((x) => !x.includes(shows)).join("").trim();
      if (rest.split(/\s+/).filter(Boolean).length >= 3) { reply = rest; out = out ? { ...out, reply: rest } : out; (trace as any).showsNoCardCut = shows.slice(0, 40); }
      else (trace as any).showsNoCard = shows.slice(0, 40);
    }
  }
  const namedNow = reply ? namedInReply(reply, pf.shown) : [];
  // None named and exactly ONE product in what the model saw, answered (not handed over, not "not stated" or "not
  // there"): the answer is about it, so it is in play (the Supervisor, 2026-11-28, Teva: the model saw only the lupin
  // flour). Two or more seen and none named: nothing is put in play.
  const answered = !handoff && !!reply && !saysNotKnown(reply) && !V3_NOT_KNOWN.test(reply) && !saysNotThere(reply);
  // The products the card pick found in the reply are in play, carded or not (2026-11-29, prod NE'A: the blush and the
  // highlighter came from the knowledge and the held catalogue, never the turn's search; their cards were late, nothing
  // was in play, and "אפשר קישור" and the shades question read no product).
  const pickedInPlay = "inPlay" in cardChoice ? cardChoice.inPlay : [];
  const shown = namedNow.length ? namedNow : pickedInPlay.length ? pickedInPlay : answered && pf.focus ? [pf.focus] : answered && pf.shown.length === 1 ? [pf.shown[0]] : [];
  const card = nextCard(state, out?.card ?? null, {
    inbound: [...inboundAll, incoming], shown, handoff, at: new Date(d.now()).toISOString(),
    actions: actions.filter((a) => a.status === "pending_approval" || a.status === "executed").map((a) => `${a.tool}: ${a.status === "pending_approval" ? "waiting for approval" : "done"}`),
    focus: shown.length ? shown[shown.length - 1].title : null,
  });
  const cardsP = ("refs" in cardChoice ? stageV3Cards(cardChoice.pt, cardChoice.refs) : Promise.resolve({ cards: [] as any[], why: cardChoice.why })).catch(() => ({ cards: [] as any[], why: "error" }));
  const tSave = d.now();
  const [, staged] = await Promise.all([
    saveState(input.tenantId, input.conversationId, lane, config.id, card as any).finally(() => { stageMs.post_state_ms = d.now() - tSave; }),
    cardsP.finally(() => { stageMs.post_stage_cards_ms = d.now() - tSave; }),
  ]);
  mark("save");
  const structuredMessages = staged.cards;
  // No card went: a clause that speaks of one goes (2026-11-24, replay: "...שמופיע בכרטיס כאן למטה." with no card).
  if (!structuredMessages.length && reply && !handoff && CARD_TALK.test(reply)) {
    const cut = withoutCardTalk(reply);
    if (cut && cut !== reply) { reply = cut; (trace as any).cardTalkCut = true; }
  }
  // A product's link pasted in the text beside its card (2026-12-15, Omer's dev retest 37ad7734: the raw link with its
  // tracking, then the carousel with the same link): the card carries it, the text does not.
  if (structuredMessages.length && reply && !handoff) {
    const cut = withoutCardLinks(reply, structuredMessages);
    if (cut.dropped) { reply = cut.text; (trace as any).cardLinkCut = cut.dropped; }
  }
  if (uncardedNamed.length && reply && !handoff) {
    const missing = uncardedNamed.filter((p) => !reply!.includes(String(p.url)));
    if (missing.length) { reply = `${reply.trim()}\n${missing.map((p) => `${p.title}: ${p.url}`).join("\n")}`; (trace as any).uncardedLinks = missing.map((p) => p.ref); }
  }
  if (pictureNote === CHECKING_PICTURE_NOTE && reply && !handoff) {
    const line = checkingLine(reply, locale);
    if (line !== reply) { (trace as any).checkingLineFixed = true; reply = line; }
  }
  // The voice fixes (withoutYesOpening, pluralPastYou, ourVoicePlural), Hebrew only and never on a hand-over line.
  if (reply && !handoff && locale === "he") {
    const before = reply;
    if (matched?.confidence === "medium" && matched.products.length > 1) reply = withoutYesOpening(reply);
    // The engine's own fixed lines are approved wording and stay as written (productQuestionLine).
    if (!feminine && !reply.includes(productQuestionLine("he"))) reply = pluralYouInQuestion(pluralPastYou(reply));
    if (input.lateFollowUp && !speaksAsI(input.lateFollowUp.sentBodies)) reply = ourVoicePlural(reply);
    if (reply !== before) (trace as any).voiceFixed = true;
  }
  if (!(trace as any).cardIds && Array.isArray(out?.products) && (out!.products as unknown[]).length) (trace as any).cardIds = { given: (out!.products as unknown[]).length, why: "why" in cardChoice ? cardChoice.why : "no_pick" };
  // Not "cards": v2's trace.cards is its list of PRODUCT_n keys, and the replay report reads both.
  // Cards went under a reply that says nothing was found (2026-12-09, dev v6a: "כרגע לא מופיע בחיפוש פריט משלים" over a
  // Second Skin bra card): flagged for the ids shadow, no text rule.
  if (structuredMessages.length && reply && saysNoneFound(reply)) {
    (trace as any).cardsUnderNone = structuredMessages.length;
    if ((trace as any).cardIds && typeof (trace as any).cardIds === "object") (trace as any).cardIds.textSaysNone = true;
  }
  (trace as any).cardIdsOn = cardIdsOn();
  (trace as any).productCards = { staged: structuredMessages.length, why: staged.why, titles: structuredMessages.map((m) => String(m.body ?? "").slice(0, 120)), ...(cardPick ?? {}) };

  // The business's video the model chose from the turn's list (v2, 2026-12-06): after the text and the cards, only with
  // an answer, and only an id the list holds. The link line after it is the worker's fixed line, never the model's.
  if (out?.sendVideo != null && out.sendVideo !== "") {
    const v = answered ? chosenVideo(videoOffers, out.sendVideo) : null;
    if (v) {
      structuredMessages.push({
        messageType: "video", body: v.productTitle ?? "",
        metadata: { source: "ai_bot", video: { fileId: v.fileId, name: v.name, size: v.size, mimeType: v.mimeType, md5: v.md5, productId: v.productId, productTitle: v.productTitle, link: v.link, locale } },
      });
      (trace as any).video = { fileId: v.fileId, productId: v.productId, why: v.why, outcome: "attached", offered: videoOffers.length };
    } else {
      (trace as any).video = { outcome: answered ? "refused_unknown_id" : "refused_not_answered", asked: String(out.sendVideo).slice(0, 10), offered: videoOffers.length };
    }
  } else if (videoOffers.length) {
    (trace as any).video = { outcome: "not_chosen", offered: videoOffers.length };
  }
  // The verification lines go out exactly as written; line 6 comes before the answer about the order.
  if (edge.action === "reply") reply = edge.lead[locale];
  // The cap's line already says it is handed over: it is the hand-over's customer line as written.
  // The cap: line 4 whole, or its first half and the agent's own hand-over line when the agent has one.
  if (orderGate.kind === "handoff" && handoff) reply = line !== HANDOFF_LINE[locale] ? `${ORDER_VERIFY_LINES.cappedLead[locale]} ${line}` : ORDER_VERIFY_LINES.capped[locale];
  if (verifiedOrder && !verifiedAgain && reply && !handoff) reply = `${ORDER_VERIFY_LINES.verified[locale]} ${reply}`;
  if (reply) reply = outboundLinks(normaliseOutbound(reply), conversation?.channel);
  // Quick replies after a narrowing question (quick-replies.ts): the store's own words of this turn, web chat only.
  const qr = groundedQuickReplies({ proposed: out?.quickReplies, reply, handoff, channel: conversation?.channel, sources: sources.values(), storeNames: storeNamesSeen });
  const quickReplies = qr.options;
  if (qr.why !== "none_proposed") (trace as any).quickReplies = { why: qr.why, n: quickReplies.length };
  // A promise of a person is a hand-over, and a hand-over says a person takes it (person-promise.ts; 2026-12-04, P0:
  // "נציגת הסטודיו תמשיך איתך" went as an answer and nobody was told). Last, so no rewrite after it can undo it.
  {
    const pa = promiseAndHandover(reply, handoff, line);
    if (pa.changed) {
      reply = pa.reply; handoff = pa.handoff;
      (trace as any).personPromise = pa.changed;
      trace.handoffWhy = handoff;
      trace.outcome = handoff ? "handoff" : reply ? "answered" : "silent";
    }
  }
  const approval = turnTools.approvals[0];
  const result: AIBotReplyResult = {
    reply,
    escalation: handoff ? { reason: handoff, customerLine: reply ?? line, announce: true } : null,
    awaitingApproval: approval ? { approvalRequestId: approval.approvalRequestId, tool: approval.tool, reason: "approval required" } : null,
    toolCallLog: records.map((r) => ({ tool: r.tool, args: r.args, result: String(r.content).slice(0, 2000), decision: r.decision })),
    modelUsed: trace.calls.at(-1)?.model ?? models.main,
    totalTokens: trace.tokens.input + trace.tokens.output,
    ...(structuredMessages.length ? { structuredMessages } : {}),
    ...(quickReplies.length ? { quickReplies } : {}),
  };
  // The customer's own names (the conversation's, each word of it), never kept in a hand-over reason.
  const personNames = [conversation?.customerName, ...String(conversation?.customerName ?? "").split(/\s+/)].map((x) => String(x ?? "").trim()).filter((x) => x.length >= 2);
  // The AI's tag (conversation-tag.ts): only a name the workspace has, written by the conversation service. A hand-over
  // in the same turn keeps it. Unknown names write nothing; the trace says what was asked.
  const askedTag = (out as any)?.tag;
  if (askedTag != null && askedTag !== "") {
    const name = pickedTag(askedTag, tagNames);
    const tr: any = { asked: String(askedTag).slice(0, 80) };
    if (!name) tr.outcome = "unknown";
    else if (lane !== "live") tr.outcome = "not_live";
    else tr.outcome = (await (d.tags ?? liveTagDeps).add(input.tenantId, input.conversationId, name).catch((e: any) => ({ outcome: `error: ${String(e?.message ?? e).slice(0, 60)}` }))).outcome;
    (trace as any).tag = tr;
  }
  const row = lane !== "live" ? null : await d.audit({
    tenantId: input.tenantId, actorType: "ai", action: "ai.reply_engine_v3", targetType: "conversation", targetId: input.conversationId,
    // No customer's phone number in the audit (2026-11-27): masked in the hand-over reasons the model writes.
    metadata: { turnId: input.turnId ?? null, inboundIds: input.inboundIds ?? [], ms: d.now() - t0, reply, escalation: result.escalation ? { ...result.escalation, reason: maskPersonal(result.escalation.reason, personNames) } : null, trace: maskTracePhones(trace, personNames) },
  });
  // The match was late and is still running, the reply went and handed nothing over: one follow-up may send it.
  const lateMatch = latePicId && reply && !handoff ? { pictureMessageId: latePicId, cacheKey: matchPic!.cacheKey } : null;
  if (lateMatch) (trace as any).lateMatchAsked = lateMatch.pictureMessageId;
  return { reply, claims: out?.claims ?? [], handoff: handoff ? { reason: handoff } : null, actions, card, sideEffect, trace, result, structuredMessages, ...(quickReplies.length ? { quickReplies } : {}), ...(teamAsk && !handoff ? { teamAsk } : {}), ...(lateMatch ? { lateMatch } : {}), auditId: row?.id ?? null };
}

/** The audit row of a v3 turn (the shape replay and the dashboards read: engine, stageMs, calls, tokens, claims). */
export function v3AuditMetadata(r: V3TurnResult, ms: number) {
  return { ms, reply: r.reply, escalation: r.result.escalation, trace: r.trace };
}
export { HANDOFF };
