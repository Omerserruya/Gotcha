/**
 * Replay real conversations through reply engine v2, AS OF each customer
 * message, before v2 goes autonomous (Omer 2026-11-16). Runs INSIDE the ai
 * container (it needs its env and its code):
 *
 *   npx tsx src/scripts/replay-v2.ts --tenants <id,id> [--per-tenant 15] [--cap 150] [--dry] [--keep] [--out /tmp/replay-v2.md]
 *   npx tsx src/scripts/replay-v2.ts --turns @/tmp/turns.txt [--dry] [--out ...]
 *
 * --turns pins exact turns: the customer messages' ids (one per line or comma separated, or @file). Their
 * tenants and conversations come from the messages, and only those messages are replayed (each with its whole
 * history as of it). The report then adds a team-pass verdict per turn (2026-11-23, Omer's rule: answer, or a
 * real hand-over; never "passed to the team"): what live sent against what v2 does now.
 *
 * What it does, per tenant: the last N conversations with at least one customer
 * message (no sandbox, test or imported ones); for each customer message, in
 * order, one v2 turn with history cut at that message, on lane "replay".
 *   - Store reads are real. Writes, approvals, cards, team questions and sends
 *     are simulated, exactly as shadow (nothing reaches a customer or the store).
 *   - Billed to the platform (platformPaidScope), never the tenant.
 *   - The employee is the conversation's assigned AI employee, else the tenant's
 *     first ACTIVE one: its own config, as autonomous would use.
 *   - At the end the replay-lane conversation_states rows of the replayed
 *     conversations are deleted (one statement, count printed), unless --keep.
 * --dry lists what it would replay and calls no model and writes nothing.
 *
 * The markdown holds customer messages: it is written to --out for the person
 * the replay is for. The console prints the numeric summary only.
 */
import { reasonBucket, firstDraftReasons, tallyBuckets, bucketTable, type BucketTally } from "./replay-reask-kinds";
import fs from "fs";
import { AsyncLocalStorage } from "async_hooks";
import { prisma, withCrossTenantAccess, withHistoricalRecords } from "@chatcenter/shared";
import { isPersonOutbound } from "../services/conversation-history.service";
import { initAIService } from "../services/ai.service";
import "../services/connectors";
import { getAdapter } from "../services/connectors/integration-framework";
import { cacheCounts, searchRequestCounts } from "../services/connectors/woocommerce.adapter";
import { WARM_EVERY_MS, warmWooCachesOnce } from "../services/woo-cache-warmer.service";
import { runReplyEngineTurn } from "../services/reply-engine/engine";
import { ENGINE_PROMPT_VERSION } from "../services/reply-engine/prompt";
import { isCannedTeamLine, automatedInbound, claimsTeam, promisesPerson, defersCheck } from "../services/reply-engine/gates";
import { HANDOFF_LINE } from "../services/reply-engine/engine";
import { runV3Turn } from "../services/reply-engine/v3/engine";
import { replayVoiceOverride } from "../services/company-context.service";
import { collectHumanVoice, learnVoice } from "../services/voice-learn";
import { machineReason, toRawVoiceMessage } from "../services/historical-intelligence/brand-voice-input";
import { isPlaceholder } from "../services/historical-intelligence/brand-voice";
import { judgeTurn, judgeRow, JUDGE_TABLE_HEAD, newTally as newStyleTally, tally as tallyStyle } from "./replay-voice-judge";

interface Args { tenants: string[]; perTenant: number; cap: number; dry: boolean; keep: boolean; out: string; before: Date | null; ids: string[] | null; turns: string[] | null; engine: "v2" | "v3" | "both"; voice: "stored" | "memory"; judge: boolean; judgeDays: number | null; judgeCap: number }

export function parseArgs(argv: string[]): Args {
  const get = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const tenants = String(get("--tenants") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const turns = parseIds(get("--turns"));
  if (!tenants.length && !turns) throw new Error("--tenants <id,id> (or --turns) is required");
  const n = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : d);
  return {
    tenants,
    perTenant: n(get("--per-tenant"), 15),
    cap: n(get("--cap"), 150),
    dry: argv.includes("--dry"),
    keep: argv.includes("--keep"),
    // Each run its own file: the default carries the run's time, and "{run}" in --out is replaced by it.
    out: reportPath(get("--out")),
    // A frozen set: only conversations whose last message is before this time (2026-11-18: new live chats pushed
    // the payment thread out of the 15 most recent, so two runs replayed different conversations).
    before: parseBefore(get("--before")),
    // A pinned set: exactly these conversations (2026-11-18: --before still drifted as last messages moved).
    ids: parseIds(get("--ids")),
    // Pinned turns: exactly these customer messages (2026-11-23: the 51 team-pass turns of the Q1b list).
    turns,
    // Which engine answers the same turns: v2 (default), v3, or both side by side with a comparison table (2026-11-23).
    engine: parseEngine(get("--engine")),
    // "memory": the voice is built from the tenant's history in this process and used instead of the
    // stored observedVoice; nothing is written (2026-11-24). Default: the stored voice.
    voice: parseVoice(get("--voice")),
    // The blind judge: on turns a person really answered, "which reply did the business write?".
    judge: argv.includes("--judge"),
    // With --judge: also every customer message of the last N days a person answered within 2 h (judge-only), up to
    // --judge-cap of them per tenant (2026-11-24, Alea: the replay set alone gave 7 pairs).
    judgeDays: get("--judge-days") ? n(get("--judge-days"), 30) : null,
    judgeCap: n(get("--judge-cap"), 120),
  };
}

export function parseEngine(v: string | undefined): "v2" | "v3" | "both" {
  const e = String(v ?? "v2").trim().toLowerCase();
  if (e !== "v2" && e !== "v3" && e !== "both") throw new Error(`--engine is v2, v3 or both (got ${v})`);
  return e;
}

/** One engine's numbers over a run, for the side-by-side table. */
export interface EngineTally { turns: number; errors: number; ms: number[]; calls: number; passLines: number; invented: number; inventedSent: number; styleReasks: number; handoffs: number; answered: number; silent: number; cached: number; input: number }
export const newTally = (): EngineTally => ({ turns: 0, errors: 0, ms: [], calls: 0, passLines: 0, invented: 0, inventedSent: 0, styleReasks: 0, handoffs: 0, answered: 0, silent: 0, cached: 0, input: 0 });

/**
 * A verifier reason that is about how the reply reads, not about a fact (2026-11-26, the Supervisor: style re-asks
 * showed as "invented facts sent"): style lines, the voice's length and opening, a repeat, a promise, a dead choice.
 */
const STYLE_REASON = /^style:|far longer than this business writes|opens a conversation with a greeting|repeats your previous message|promises to search, check or come back|asks which option fits but names none|asks again for/i;
export const factReasons = (reasons: unknown): string[] => (Array.isArray(reasons) ? reasons.map(String) : []).filter((x) => !STYLE_REASON.test(x));
const bucketTally: BucketTally = {};

/** A first draft with a fact no source holds: v2's gate3 factual problems, v3's failed claims (caught, re-asked). */
const V2_INVENTED = /^(?:ungrounded_|unread_|price_of_other_product|order_state_unread|material)/;
export function tallyTurn(t: EngineTally, engine: "v2" | "v3", r: any, ms: number, sentAfter: string[]): void {
  t.turns++;
  t.ms.push(ms);
  const v = teamPassVerdict(sentAfter, r?.reply, r?.escalation ?? r?.result?.escalation ?? null);
  t.passLines += v.passLines;
  if (v.after === "handoff") t.handoffs++; else if (v.after === "answered") t.answered++; else t.silent++;
  if (engine === "v2") {
    t.calls += Number(r?.trace?.rounds ?? 0) + Number(r?.trace?.rewriteRounds ?? 0);
    if ((r?.trace?.gate3?.problems ?? []).some((p: any) => V2_INVENTED.test(String(p?.kind ?? "")))) t.invented++;
    t.cached += Number(r?.trace?.tokens?.cached ?? 0); t.input += Number(r?.trace?.tokens?.input ?? 0);
  } else {
    t.calls += (r?.trace?.calls ?? []).length;
    // A first draft with a FACT that did not check out; a style re-ask is counted apart.
    const drafts = [...(r?.trace?.claimsDrafts ?? []), r?.trace?.claims].filter(Boolean);
    // A failed draft with no reasons recorded counts as a fact (the safe side).
    const factFailed = (x: any) => Number(x?.failed ?? 0) > 0 && (!Array.isArray(x?.reasons) || !x.reasons.length || factReasons(x.reasons).length > 0);
    if (drafts.some(factFailed)) t.invented++;
    else if (r?.trace?.reasked) t.styleReasks++;
    // Sent with a failed claim: never by construction (a second failure is a hand-over); counted to prove it.
    if (inventedSentV3(r)) t.inventedSent++;
    t.cached += Number(r?.trace?.tokens?.cached ?? 0); t.input += Number(r?.trace?.tokens?.input ?? 0);
  }
}
/** A v3 turn that went out as an answer with its claims still failed: the reason, else null. */
export function inventedSentV3(r: any): string | null {
  if (!r?.reply || r?.handoff || Number(r?.trace?.claims?.failed ?? 0) <= 0) return null;
  // Only a fact: a long reply sent as it is (lengthAccepted) or a style line is not an invented fact.
  const all = factReasons(r?.trace?.claims?.reasons);
  if (Array.isArray(r?.trace?.claims?.reasons) && r.trace.claims.reasons.length && !all.length) return null;
  // A reason whose quoted words are not in the reply that went out was not sent: the sentence was cut after the check
  // (2026-12-05, dev 3x replay of 99914b2db, Medina cc3aadbd turn 4: "הנה עוד שמלות..." with no card was cut by
  // showsNoCardCut, and the turn still counted as an invented fact sent).
  const norm = (t: string) => String(t ?? "").replace(/\s+/g, " ").trim();
  const sent = norm(r.reply);
  const facts = all.filter((x) => { const q = /"([^"]+)"/.exec(x)?.[1]; return !q || sent.includes(norm(q)); });
  if (all.length && !facts.length) return null;
  return facts.join("; ") || "a failed claim";
}

export function compareTable(v2: EngineTally, v3: EngineTally): string[] {
  const row = (name: string, t: EngineTally) => `| ${name} | ${t.turns} | ${t.errors} | ${pct(t.ms, 50)} | ${pct(t.ms, 95)} | ${t.turns ? (t.calls / t.turns).toFixed(2) : "-"} | ${t.passLines} | ${t.invented} | ${t.inventedSent} | ${t.styleReasks} | ${t.handoffs} | ${t.answered} | ${t.silent} | ${t.input ? Math.round((100 * t.cached) / t.input) : 0}% |`;
  return [
    "## v2 and v3 on the same turns", "",
    "| engine | turns | errors | p50 ms | p95 ms | model calls per turn | pass lines | invented facts in a first draft | invented facts sent | style re-asks | hand-overs | answered | silent | cached input |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    row("v2", v2), row("v3", v3),
  ];
}

/** One sentence per element (the reply's own sentence split, links kept whole). */
const sentencesOf = (t: string) => (String(t ?? "").match(/(?:https?:\/\/[^\s]*[^\s.!?,;:)\]"'״]|[^.!?\n]|(?<=[A-Za-z0-9])\.(?=[A-Za-z0-9])|(?<=[\u0590-\u05FF0-9])\.(?=[\u0590-\u05FF0-9]))+[.!?]*/g) ?? []).map((x) => x.trim()).filter(Boolean);

export interface TeamPassVerdict {
  /** What live sent after the message: a team pass, a hand-over line, an answer, or nothing. */
  before: "team_pass" | "handoff" | "answer" | "nothing";
  /** What v2 does now: a real hand-over (an escalation), an answer, or silence. */
  after: "handoff" | "answered" | "silent";
  /** Sentences of v2's reply that still say the team has it, will answer, or is checking: must be 0. */
  passLines: number;
  /** v2 says a person or the team has it with no hand-over behind it: must never happen. */
  transferClaim: boolean;
}
/** The team-pass verdict of one replayed turn (2026-11-23). */
export function teamPassVerdict(sentAfter: string[], reply: string | null | undefined, escalation: unknown): TeamPassVerdict {
  const live = sentAfter.map((x) => x.replace(/^[^:]{0,40}:\s*/, ""));
  const before = !live.length ? "nothing" : live.some((x) => claimsTeam(x)) ? "team_pass" : live.some((x) => promisesPerson(x)) ? "handoff" : "answer";
  const text = String(reply ?? "");
  const own = text.replace(HANDOFF_LINE.he, "").replace(HANDOFF_LINE.en, "");
  // A check left undone with no hand-over is a pass line too (defersCheck, 2026-11-24).
  const passLines = sentencesOf(own).filter((x) => claimsTeam(x) || (!escalation && defersCheck(x))).length;
  const handedOver = !!escalation;
  return { before, after: handedOver ? "handoff" : text.trim() ? "answered" : "silent", passLines, transferClaim: !handedOver && (passLines > 0 || promisesPerson(own)) };
}

/** "--voice stored|memory"; anything else is refused, never ignored. */
export function parseVoice(v: string | undefined): "stored" | "memory" {
  if (v === undefined || v === "stored") return "stored";
  if (v === "memory") return "memory";
  throw new Error(`--voice must be stored or memory, got ${JSON.stringify(v)}`);
}

/** "--ids a,b,c" or "--ids @file" (one id per line or comma separated); null when absent; empty is refused. */
export function parseIds(v: string | undefined, read: (p: string) => string = (p) => fs.readFileSync(p, "utf8")): string[] | null {
  if (v === undefined) return null;
  const raw = v.startsWith("@") ? read(v.slice(1)) : v;
  const ids = [...new Set(raw.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean))];
  if (!ids.length) throw new Error("--ids names no conversation");
  return ids;
}

/** "--before <ISO>": a valid time, or null when absent; an invalid one is refused, never ignored. */
export function parseBefore(v: string | undefined): Date | null {
  if (v === undefined) return null;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) throw new Error(`--before must be an ISO time, got ${JSON.stringify(v)}`);
  return new Date(t);
}

/** One v3 turn's shape for the card-ids drift compare: no customer text, the reply only by length. */
export interface TurnRow { id: string; outcome: string | null; handoff: boolean; answered: string | null; cards: string[]; replyWords: number; cardIdsOn: boolean | null; cardIds: any; cardsUnderNone: number }
export const turnRows: TurnRow[] = [];
export function turnRow(id: string, r: any): TurnRow {
  const tr = r?.trace ?? {};
  return { id, outcome: tr.outcome ?? null, handoff: !!tr.handoffWhy, answered: tr.answered ?? null, cards: [...(tr.productCards?.ids ?? [])].map(String).sort(), replyWords: String(r?.reply ?? "").split(/\s+/).filter(Boolean).length, cardIdsOn: typeof tr.cardIdsOn === "boolean" ? tr.cardIdsOn : null, cardIds: tr.cardIds ?? null, cardsUnderNone: Number(tr.cardsUnderNone ?? 0) };
}
/** The trace's ids shadow, one line. */
export function cardIdsLine(tr: any): string | null {
  const c = tr?.cardIds;
  if (!c) return tr?.cardsUnderNone ? `- v3 card ids: none given; cards under a "none found" text: ${tr.cardsUnderNone}` : null;
  if (!Array.isArray(c.valid)) return `- v3 card ids: given ${c.given}, not compared (${c.why ?? "-"})`;
  return `- v3 card ids: given ${c.given}; valid [${c.valid.join(",")}]; text [${c.text.join(",")}]; ${c.agree ? "AGREE" : "DIFFER"}${c.onlyIds.length ? `; only ids [${c.onlyIds.join(",")}]` : ""}${c.onlyText.length ? `; only text [${c.onlyText.join(",")}]` : ""}${c.unknown.length ? `; unknown [${c.unknown.join(",")}]` : ""}${c.unmentioned.length ? `; not in the text [${c.unmentioned.join(",")}]` : ""}${c.textSaysNone ? "; TEXT SAYS NONE, CARDS SHOWN" : ""}`;
}
/** Agreement over the turns the ids shadow compared. */
export function cardIdsTally(rows: TurnRow[]) {
  const cmp = rows.filter((r) => r.cardIds && Array.isArray(r.cardIds.valid));
  const n = (f: (r: TurnRow) => boolean) => cmp.filter(f).length;
  return { turns: cmp.length, agree: n((r) => r.cardIds.agree), bothEmpty: n((r) => r.cardIds.agree && !r.cardIds.valid.length), onlyIds: n((r) => r.cardIds.onlyIds.length > 0), onlyText: n((r) => r.cardIds.onlyText.length > 0), unknown: n((r) => r.cardIds.unknown.length > 0), unmentioned: n((r) => r.cardIds.unmentioned.length > 0), textSaysNone: rows.filter((r) => r.cardsUnderNone > 0).length, noField: rows.filter((r) => r.cardIdsOn && !r.cardIds).length };
}

export interface PlannedTurn { conversationId: string; messageId: string; asOf: Date; body: string; sentAfter: string[]; aiAgentId: string; skip?: ReplaySkip; sentAfterHuman?: string[]; judgeOnly?: true }

/**
 * With --judge, a turn live left to a person (they owned it, it was handed over, the owner wrote from the phone) and a
 * person really answered is replayed anyway, judge-only (2026-11-24, Alea: every turn with a person's reply was one of
 * these, so the judge found no pair). The bot answers as if it owned the conversation, from the history up to that
 * message; it is judged and its style tallied, and it counts in nothing else (turns, handoffs, latency).
 */
export const JUDGE_ONLY_SKIPS: ReadonlySet<ReplaySkip> = new Set<ReplaySkip>(["human_owned", "handed_over", "owner_recent"]);

/** Why live would not have called the AI for this message (the worker's Gate 1, as of it). */
export type ReplaySkip = "handed_over" | "human_owned" | "owner_recent" | "automated" | "over_cap" | "no_agent";
/** Skips that are the replay's own limits, not something live would have done. */
const NOT_RUN = new Set<ReplaySkip>(["over_cap", "no_agent"]);
const HANDOVER_EVENTS = new Set(["ai_bot_escalation", "visitor_requested_human", "whatsapp_app_takeover", "flow_ended_handoff", "agent_transferred"]);
const OWNER_RECENT_MS = 24 * 60 * 60 * 1000;

/**
 * The worker's Gate 1 rebuilt as of message i (prod replay 4: the replay ran v2
 * on turns a person owned, which live never would). From the handover history
 * and the messages before it:
 *   - the last handover before it went to a person, or a handover event since the
 *     last hand-back to the AI -> handed_over;
 *   - a person wrote (inbox or phone) since the last hand-back -> human_owned
 *     (a takeover lasts until someone hands it back);
 *   - nothing sent yet in this conversation and the owner wrote to this customer
 *     from the phone in the 24h before -> owner_recent.
 * Not rebuilt: business hours, the autonomy budget, an inactive routing flow.
 */
export function gateAsOf(msgs: any[], i: number, handovers: Array<{ toHandler: string; at: Date }>, ownerRecent: boolean): ReplaySkip | null {
  const asOf = new Date(msgs[i].createdAt).getTime();
  const before = handovers.filter((h) => new Date(h.at).getTime() < asOf);
  const last = before.at(-1);
  if (last?.toHandler === "human") return "handed_over";
  const since = last ? new Date(last.at).getTime() : -Infinity;
  const earlier = msgs.slice(0, i).filter((m) => new Date(m.createdAt).getTime() >= since);
  if (earlier.some((m) => HANDOVER_EVENTS.has((m.metadata as any)?.systemEvent))) return "handed_over";
  if (earlier.some((m) => isPersonOutbound(m))) return "human_owned";
  if (ownerRecent && !msgs.slice(0, i).some((m) => m.direction === "OUTBOUND")) return "owner_recent";
  return null;
}

/**
 * Where one turn's time went, numbers and tool names only (no customer text): the
 * engine's cumulative stage marks, rounds, the rewrite and its own lookups, and each tool.
 */
/**
 * What the cleanup cut and why the rewrite stopped (replay on 1b35c535, Tehila: a noun fragment opened the reply and
 * the printout could not show what was cut). The bot's own words only, never the customer's.
 */
export function cutLine(trace: any): string {
  const parts: string[] = [];
  if (trace?.cutSentences != null) parts.push(`cutSentences=${trace.cutSentences}`);
  if (trace?.rewriteCut) parts.push(`rewriteCut=${trace.rewriteCut}`);
  if (Array.isArray(trace?.fallbackKinds) && trace.fallbackKinds.length) parts.push(`fallback=${trace.fallbackKinds.join("/")}`);
  if (Array.isArray(trace?.cutWhy) && trace.cutWhy.length) parts.push(`cutWhy=${trace.cutWhy.join(",")}`);
  if (Array.isArray(trace?.cutText) && trace.cutText.length) parts.push(`cut: ${trace.cutText.map((x: string) => JSON.stringify(String(x).slice(0, 120))).join(" ")}`);
  if (Array.isArray(trace?.teamItemUpdated) && trace.teamItemUpdated.length) parts.push(`teamItemUpdated=${trace.teamItemUpdated.length}`);
  for (const k of ["waitingClaimCut", "cardCountFixed", "orphanAlsoCut", "closingQuestionKept", "checkedClaimCut", "selfSearchHelp", "namedFromData", "linkInsteadOfTeam", "teamPassDeduped", "addedClaimCut", "silenceAvoided", "styleOnlyKept", "memberCut", "statementKept", "hedgeKept"]) if (trace?.[k]) parts.push(k);
  // The bare product header replaced at send: by the header that names the cards, or by the product question.
  if (trace?.hollowHeader) parts.push(`hollowHeader=${trace.hollowHeader}`);
  // Every turn: the style codes that fired on the first draft, the owner's rules it carried, a hand-over that named one.
  const style = [...new Set((trace?.gate3?.problems ?? []).flatMap((p: any) => (p?.kind === "style" && Array.isArray(p.codes) ? p.codes : [])))];
  if (style.length) parts.push(`style=${style.join(",")}`);
  const o = trace?.ownerRules;
  if (o && (o.rules || o.handover || o.never)) parts.push(`ownerRules=rules:${o.rules ?? 0},handover:${o.handover ?? 0},never:${o.never ?? 0}`);
  if (trace?.ownerHandoverRule != null) parts.push(`ownerHandoverRule=${trace.ownerHandoverRule}`);
  if (trace?.ownerAddress) parts.push(`ownerAddress=${trace.ownerAddress}`);
  if (trace?.neverListHit) parts.push(`neverListHit=${trace.neverListHit}`);
  if (trace?.urlsRepaired) parts.push(`urlsRepaired=fixed:${trace.urlsRepaired.fixed ?? 0},dropped:${trace.urlsRepaired.dropped ?? 0}`);
  // The model's first draft on a rewritten, cleaned, replaced or silent turn (the bot's own words).
  if (trace?.firstDraft) parts.push(`draft: ${JSON.stringify(String(trace.firstDraft).slice(0, 400))}`);
  return parts.length ? ` | ${parts.join(" | ")}` : "";
}

/** The store searches as the store got them: the query, the customer's own words, the filters (60 characters each). */
export function searchArgsLine(list: any[]): string {
  const q = (v: unknown) => JSON.stringify(String(v ?? "").slice(0, 60));
  return list.map((a) => `${String(a?.tool ?? "").replace(/^.*\./, "")} q=${q(a?.q)}${a?.cq ? ` cq=${q(a.cq)}` : ""}${a?.audience ? ` audience=${a.audience}` : ""}${a?.in_stock != null ? ` in_stock=${a.in_stock}` : ""}${a?.price?.some((x: any) => x != null) ? ` price=${a.price.map((x: any) => x ?? "-").join("..")}` : ""}`).join("; ");
}

/** The report's own line: the model and the prompt wording that ran. */
export function reportHeadLine(model: string): string {
  return `Model: ${model}. Prompt: ${ENGINE_PROMPT_VERSION}. Lane: replay (writes simulated, platform-paid).`;
}

/**
 * The server's warmer runs on a timer (woo-cache-warmer.service, every WARM_EVERY_MS); the replay warmed once, at
 * its start. A replay longer than the catalogue stays fresh then asked the store what the server answers from its
 * own copy. The same pass on the same timer; stop() ends it.
 */
export function startReplayWarmer(pass: () => Promise<unknown>, everyMs: number = WARM_EVERY_MS): { passes: () => number; stop: () => void } {
  let n = 0;
  const timer = setInterval(() => { n++; void pass().catch(() => undefined); }, everyMs);
  timer.unref?.();
  return { passes: () => n, stop: () => clearInterval(timer) };
}

type RequestCounts = { local: number; live: number; capped: number };
/** One product search call of a turn, as the store's connector got it, with how its requests were answered. */
export interface StoreSearchCall {
  args: Record<string, unknown>;
  /** The connector's own count line for the call. It prints none for a call that failed. */
  counted?: RequestCounts;
  /** How the call ended; absent while it still runs (the engine stopped waiting for it). */
  ended?: "ok" | "failed";
  /** The process's counts from the call's start to its end (or to now): what a call with no line of its own shows. */
  during: RequestCounts;
  /** Another search ran at the same time: the process's counts are of both. */
  shared: boolean;
}
/** The line the connector prints once per search call (woocommerce.adapter, list_products). */
const REQUESTS_LINE = /^\[woo-search\] requests local=(\d+) live=(\d+) capped=(\d+)$/;

/**
 * Each product search call that reaches the store's connector while this watches, with the connector's own
 * "[woo-search] requests" line read in the call it was printed in. take() hands over the calls since the last
 * take (one turn's); stop() puts the connector and the console back.
 */
export function watchStoreSearches(
  adapter: { execute: (a: any) => Promise<any> } | null,
  total: () => RequestCounts = () => searchRequestCounts,
  out: { log: (...a: any[]) => void } = console,
): { take: () => StoreSearchCall[]; stop: () => void } {
  if (!adapter) return { take: () => [], stop: () => undefined };
  type Open = Omit<StoreSearchCall, "during"> & { from: RequestCounts; to?: RequestCounts };
  const inCall = new AsyncLocalStorage<Open>();
  const running = new Set<Open>();
  let calls: Open[] = [];
  const execute = adapter.execute, log = out.log;
  adapter.execute = async function (this: unknown, a: any) {
    // The connector calls itself for its retries: those are requests of the same call.
    if (a?.toolName !== "list_products" || inCall.getStore()) return execute.call(this, a);
    const call: Open = { args: { ...(a.args ?? {}) }, from: { ...total() }, shared: running.size > 0 };
    for (const o of running) o.shared = true;
    running.add(call);
    calls.push(call);
    const end = (how: "ok" | "failed") => { call.ended = how; call.to = { ...total() }; running.delete(call); };
    try {
      const found = await inCall.run(call, () => execute.call(this, a));
      end("ok");
      return found;
    } catch (err) {
      end("failed");
      throw err;
    }
  };
  out.log = (...a: any[]) => {
    const m = typeof a[0] === "string" ? REQUESTS_LINE.exec(a[0]) : null;
    const call = m ? inCall.getStore() : undefined;
    if (m && call) call.counted = { local: Number(m[1]), live: Number(m[2]), capped: Number(m[3]) };
    return log.apply(out, a);
  };
  return {
    take: () => {
      const now = total();
      const taken = calls.map(({ from, to = now, ...c }) => ({ ...c, during: { local: to.local - from.local, live: to.live - from.live, capped: to.capped - from.capped } }));
      calls = [];
      return taken;
    },
    stop: () => { adapter.execute = execute; out.log = log; },
  };
}

/** A turn's store search calls for the report: the args the connector got, then local, live and capped requests. */
export function storeRequestsLine(calls: StoreSearchCall[]): string {
  const n = (c: RequestCounts) => `local=${c.local} live=${c.live} capped=${c.capped}`;
  return calls.map((c) => {
    const args = JSON.stringify(Object.fromEntries(Object.entries(c.args).filter(([k, v]) => !k.startsWith("_") && v != null))).slice(0, 120);
    if (c.counted) return `${args} ${n(c.counted)}`;
    const during = `${n(c.during)}${c.shared ? " (with another search running)" : ""}`;
    if (c.ended === "failed") return `${args} failed, no count line; store requests while it ran: ${during}`;
    if (c.ended === "ok") return `${args} no count line; store requests while it ran: ${during}`;
    return `${args} still running when the turn ended; store requests so far: ${during}`;
  }).join("; ");
}

/** A call the engine made itself (its lookups before a rewrite), not the model: the ids it gives them. */
export const engineCall = (t: any): boolean => /^auto_/.test(String(t?.callId ?? ""));
/**
 * A turn's calls in two parts: up to the first draft's check, and after it. A trace that does not say where the
 * draft was (an older one) is all first part.
 */
export function aroundDraft<T>(trace: any): { before: T[]; after: T[] } {
  const all = (Array.isArray(trace?.tools) ? trace.tools : []) as T[];
  const at = Number.isInteger(trace?.toolsAtFirstGate) && trace.toolsAtFirstGate >= 0 ? Number(trace.toolsAtFirstGate) : all.length;
  return { before: all.slice(0, at), after: all.slice(at) };
}

export function searchLine(trace: any, storeCalls: StoreSearchCall[] = []): string {
  const asked = Array.isArray(trace?.searchArgs) && trace.searchArgs.length ? searchArgsLine(trace.searchArgs) : "";
  const product = (list: any[]) => list
    .filter((t: any) => /(?:list_products|search_products|get_product|complementary_products)$/.test(String(t?.tool ?? "")))
    .map((t: any) => {
      // The first three products it returned (C pinned rating: which two titles answered every appliance).
      const titles = [...String(t.content ?? "").matchAll(/PRODUCT_\d+:\s*"([^"]+)"/g)].slice(0, 3).map((m) => JSON.stringify(m[1].slice(0, 60)));
      return `${engineCall(t) ? "engine: " : ""}${String(t.tool).replace(/^.*\./, "")} ${JSON.stringify(t.args ?? {}).slice(0, 120)}${t.idOrigin ? ` id=${t.idOrigin}` : ""} -> ${t.outcome ?? "?"}${t.resultCount != null ? ` (${t.resultCount})` : ""}${titles.length ? ` [${titles.join(", ")}]` : ""}`;
    });
  const parts = aroundDraft<any>(trace);
  const ran = product(parts.before);
  // A call after the first draft's check never shaped that draft (prod replay 2026-11-22: a search the engine
  // ran for the rewrite read as the model's own).
  const later = product(parts.after);
  // "sent": the args the store got, cleaned; "model args": what the model asked for (an audience there may
  // never have been sent).
  // "store requests": each search call as the store's connector got it, answered from the cached catalogue
  // (local), by the store (live), or not asked because the call's live requests were used up (capped).
  return [asked ? `sent: ${asked}` : "", ran.length ? `model args: ${ran.join("; ")}` : "", later.length ? `after the draft: ${later.join("; ")}` : "", storeCalls.length ? `store requests: ${storeRequestsLine(storeCalls)}` : ""].filter(Boolean).join(" | ") || "none";
}

export function stagesLine(trace: any): string {
  const st = trace?.stageMs ?? {};
  const marks = Object.entries(st).filter(([, v]) => Number.isFinite(Number(v))).map(([k, v]) => `${k}=${Number(v)}`).join(" ");
  // Argument NAMES only (never values: a search value is the customer's words).
  const each = (list: any[]) => list.map((x) => `${engineCall(x) ? "engine:" : ""}${x.tool}:${x.outcome ?? x.decision ?? "?"}:${Number(x.ms) || 0}ms${x.retried ? ":retried" : ""}${x.args && Object.keys(x.args).length ? `:{${Object.keys(x.args).join(",")}}` : ""}`).join(" ");
  const parts = aroundDraft<any>(trace);
  const tools = each(parts.before);
  const later = each(parts.after);
  return `- stages: ${marks || "-"} | rounds=${trace?.rounds ?? "?"} rewriteRounds=${trace?.rewriteRounds ?? 0} autoLookupMs=${trace?.autoLookupMs ?? 0} rewriteMs=${trace?.rewriteMs ?? 0} | tools: ${tools || "-"}${later ? ` | after the draft: ${later}` : ""}`;
}

/** The report's path: --out as given, "{run}" in it replaced by the run's time; by default /tmp/replay-v2-<time>.md. */
export function reportPath(out: string | undefined, now = new Date()): string {
  const run = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return out ? out.replace("{run}", run) : `/tmp/replay-v2-${run}.md`;
}

/** The turns to replay: per tenant, newest conversations first, each one's customer messages in order; capped. */
/** A person's reply counts for the judge only within this long after the customer's message. */
export const JUDGE_REPLY_WITHIN_MS = 2 * 60 * 60 * 1000;

/**
 * The judge's own turns: every customer message of the tenant's last args.judgeDays days that a PERSON at the business
 * answered within JUDGE_REPLY_WITHIN_MS (before the customer's next message), newest first, up to args.judgeCap, skipping
 * the ones the replay already plans. All judge-only: the bot answers as of that message, read-only, for the judge.
 */
export async function planJudgeTurns(db: any, tenantId: string, args: Args, fallbackAgent: string | null, planned: Set<string>, now = new Date()): Promise<PlannedTurn[]> {
  const since = new Date(now.getTime() - (args.judgeDays ?? 30) * 86_400_000);
  const convs: any[] = await db.conversation.findMany({
    where: { tenantId, isTest: false, origin: "LIVE", NOT: { customerExternalId: { startsWith: "sandbox:" } }, lastMessageAt: { gte: since } },
    orderBy: { lastMessageAt: "desc" },
    select: { id: true, assignedAiAgentId: true },
  });
  const out: PlannedTurn[] = [];
  for (const c of convs) {
    if (out.length >= args.judgeCap) break;
    const aiAgentId = c.assignedAiAgentId ?? fallbackAgent;
    if (!aiAgentId) continue;
    const msgs: any[] = await db.message.findMany({
      where: { tenantId, conversationId: c.id, origin: "LIVE", createdAt: { gte: since } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, direction: true, body: true, createdAt: true, senderName: true, metadata: true, origin: true, messageType: true, broadcastId: true },
    });
    for (let i = msgs.length - 1; i >= 0 && out.length < args.judgeCap; i--) {
      const m = msgs[i];
      if (m.direction !== "INBOUND" || !String(m.body ?? "").trim() || (m.messageType ?? "text") === "system" || planned.has(m.id)) continue;
      const sentAfterHuman: string[] = [];
      for (let j = i + 1; j < msgs.length && msgs[j].direction !== "INBOUND"; j++) {
        if (new Date(msgs[j].createdAt).getTime() - new Date(m.createdAt).getTime() > JUDGE_REPLY_WITHIN_MS) break;
        const raw = toRawVoiceMessage({ ...msgs[j], conversationId: c.id });
        if (!machineReason(raw) && String(raw.body).trim() && !isPlaceholder(raw.body)) sentAfterHuman.push(String(raw.body).trim());
      }
      if (!sentAfterHuman.length) continue;
      out.push({ conversationId: c.id, messageId: m.id, asOf: m.createdAt, body: String(m.body), sentAfter: [], aiAgentId, sentAfterHuman, judgeOnly: true });
    }
  }
  return out;
}

/**
 * Why a pinned turn was not planned, one code each, never its text (2026-11-29: "in no replayable conversation (test,
 * sandbox, not LIVE...)" named four causes at once, and the closed conversations were blamed for it): not_a_message,
 * message_<origin>, not_inbound, no_text, system_message, no_conversation, conversation_test, conversation_sandbox,
 * conversation_<origin>, or no_customer_message_in_conversation; with the conversation's status beside it.
 */
export async function pinnedDropReasons(db: any, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const msgs: any[] = await withHistoricalRecords(() => db.message.findMany({ where: { id: { in: ids }, origin: { in: ["LIVE", "HISTORICAL_IMPORT"] } }, select: { id: true, conversationId: true, direction: true, body: true, messageType: true, origin: true } }));
  const convIds = [...new Set(msgs.map((m) => m.conversationId).filter((x): x is string => !!x))];
  const convs: any[] = convIds.length ? await withHistoricalRecords(() => db.conversation.findMany({ where: { id: { in: convIds }, origin: { in: ["LIVE", "HISTORICAL_IMPORT"] } }, select: { id: true, isTest: true, origin: true, status: true, customerExternalId: true } })) : [];
  const byId = new Map(convs.map((c) => [c.id, c]));
  for (const id of ids) {
    const m = msgs.find((x) => x.id === id);
    if (!m) { out.set(id, "not_a_message"); continue; }
    const c = m.conversationId ? byId.get(m.conversationId) : null;
    const status = c?.status ? `, ${String(c.status).toLowerCase()}` : "";
    const code = m.origin !== "LIVE" ? `message_${String(m.origin).toLowerCase()}`
      : m.direction !== "INBOUND" ? "not_inbound"
      : !String(m.body ?? "").trim() ? "no_text"
      : (m.messageType ?? "text") === "system" ? "system_message"
      : !c ? "no_conversation"
      : c.isTest ? "conversation_test"
      : String(c.customerExternalId ?? "").startsWith("sandbox:") ? "conversation_sandbox"
      : c.origin !== "LIVE" && c.origin !== "HISTORICAL_IMPORT" ? `conversation_${String(c.origin).toLowerCase()}`
      : "planned_elsewhere_or_filtered";
    out.set(id, `${code}${status}`);
  }
  return out;
}

/** A shipping ask's line: whether the store's own rates were read for it (else the checkout fact alone). */
export function shippingLine(s: any): string {
  return `- v3 shipping ask: ${s?.rates ? "store rates read" : "store rates not readable: free threshold and checkout fact only"}`;
}

/** The look before a hand-over, for the report: which look, what it read, what was new, and the words it used. */
export function lookLine(l: any): string {
  const what = [l.knowledge ? "knowledge" : "", l.products ? "store" : ""].filter(Boolean).join(" + ") || "nothing";
  const found = l.found ? `found ${l.found} new [${(l.titles ?? []).map((x: string) => oneLine(x, 60)).join(" | ")}]` : `nothing new${l.read ? ` (${l.read} read, all already given)` : ""}: the hand-over stands`;
  const named = (l.named ?? []).length ? `; named across scripts [${l.named.map((x: string) => oneLine(x, 60)).join(" | ")}]` : "";
  return `- v3 look before hand-over: ${l.wider ? "wider" : "first"}; ${what}; ${found}${named}; query: ${oneLine(String(l.query ?? ""), 160)}`;
}

/**
 * The turn's courier and gate fields, per turn (2026-11-30: Teva's no-hand-over runs could not be explained from the
 * report): the courier prefetch, the courier verdict, respond beside tools, the says-handling gate, the inbound rows
 * the turn took, and the other per-turn flags.
 */
export function courierLine(tr: any): string {
  const parts = [
    `prefetch ${tr.courierPrefetch ? `${tr.courierPrefetch.ok ? "ok" : "error"} ${tr.courierPrefetch.ms}ms` : "none"}`,
    `stuck ${tr.courierStuck ?? "none"}`,
    `respond beside tools ${tr.respondWithTools ?? 0}`,
    `says handling needed ${tr.saysHandlingNeeded ? "yes" : "no"}`,
    `inbound rows ${tr.inboundCount ?? "?"}`,
    ...(tr.courierEval ? [`eval reads ${tr.courierEval.reads} rows [${(tr.courierEval.rows ?? []).join(",")}] statuses [${(tr.courierEval.statuses ?? []).join(" | ")}] stages [${(tr.courierEval.stages ?? []).join(",")}] verdict ${tr.courierEval.verdict}`] : []),
    ...(tr.lateGate ? ["late gate"] : []),
    ...(tr.emptyReplyHandoff ? ["empty-reply hand-over"] : []),
    ...(tr.damaged ? ["damaged"] : []),
    ...(tr.ownerStyle ? [`owner style ${JSON.stringify(tr.ownerStyle)}`] : []),
    ...(tr.voice ? [`voice ${JSON.stringify(tr.voice)}`] : []),
    ...(tr.imagesFailed ? [`images failed ${tr.imagesFailed.join(",")}`] : []),
  ];
  return `- v3 courier: ${parts.join("; ")}`;
}

/**
 * The deal prefetch, per turn (2026-11-30, Omer: promotions read live on a deal ask): whether it ran, in time, and what
 * it read (products on sale, banner lines, store discounts the business shows).
 */
export function promoLine(tr: any): string {
  const p = tr.promoPrefetch;
  return `- v3 promo: ${p ? `${p.ok ? "ok" : "partial"} ${p.ms}ms; sale ${p.sale}; banners ${p.banners}; rules ${p.rules}` : "none"}`;
}

/** The voice's hold on the turn (2026-12-01): length re-ask and acceptance, emoji cut, greeting set, hedge cut. */
export function voiceLine(tr: any): string {
  const t = tr.tooLong;
  return `- v3 voice: ${t ? `tooLong ${t.firstWords}w->${t.sentWords ?? "?"}w${tr.lengthAccepted ? " accepted" : ""}` : "length ok"}; emoji ${tr.emojiCut ? `cut (share ${tr.emojiCut.share}%)` : "kept"}; greeting ${tr.voiceGreeting ?? "-"}; hedge ${tr.hedgeCut ? "cut" : "-"}${tr.styleReaskKeptFirst ? "; style re-ask kept the first draft" : ""}`;
}

/** How far back a pin on a system row looks for the customer's own text (the system row follows it by seconds). */
export const PIN_STEP_BACK_MS = 2 * 60_000;
/**
 * A pin on a system row (2026-11-29, prod: every audit pin was an INBOUND system row with no text, written 8 to 13 s
 * after the customer's message, and all eight were skipped as "no_text"): the conversation's last inbound with text
 * before it, within PIN_STEP_BACK_MS, is replayed instead, and the report says so (ids only, never text).
 */
export async function stepBackFromSystemPins<T extends { id: string; tenantId: string; conversationId: string | null }>(db: any, rows: T[]): Promise<T[]> {
  if (!rows.length) return rows;
  const full: any[] = await db.message.findMany({ where: { id: { in: rows.map((r) => r.id) } }, select: { id: true, direction: true, body: true, messageType: true, createdAt: true } });
  const byId = new Map(full.map((m) => [m.id, m]));
  const out: T[] = [];
  for (const r of rows) {
    const m = byId.get(r.id);
    const systemRow = m && m.direction === "INBOUND" && (String(m.messageType ?? "") === "system" || !String(m.body ?? "").trim());
    if (!systemRow || !r.conversationId) { out.push(r); continue; }
    const at = new Date(m.createdAt);
    const prev = await db.message.findFirst({
      where: { tenantId: r.tenantId, conversationId: r.conversationId, direction: "INBOUND", id: { not: r.id }, messageType: { not: "system" }, body: { not: "" }, createdAt: { lte: at, gte: new Date(at.getTime() - PIN_STEP_BACK_MS) } },
      orderBy: { createdAt: "desc" }, select: { id: true },
    });
    if (prev?.id) { console.warn(`[replay] pin ${r.id} is a system row with no text: replaying ${prev.id}, the customer's message before it`); out.push({ ...r, id: prev.id }); }
    else out.push(r);
  }
  return out;
}

export async function planReplay(args: Args, db: any = prisma): Promise<Map<string, PlannedTurn[]>> {
  const plan = new Map<string, PlannedTurn[]>();
  let total = 0;
  // Pinned turns: their tenants and conversations come from the messages themselves.
  let pinned: Set<string> | null = null;
  let tenants = args.tenants;
  let ids = args.ids;
  if (args.turns) {
    const rows0: Array<{ id: string; tenantId: string; conversationId: string | null }> = await db.message.findMany({ where: { id: { in: args.turns } }, select: { id: true, tenantId: true, conversationId: true } });
    const rows = await stepBackFromSystemPins(db, rows0);
    pinned = new Set(rows.map((r) => r.id));
    tenants = [...new Set(rows.map((r) => r.tenantId))];
    ids = [...new Set(rows.map((r) => r.conversationId).filter((x): x is string => !!x))];
    const missing = args.turns.filter((x) => !pinned!.has(x));
    if (missing.length) console.warn(`[replay] ${missing.length} of the pinned turns are not messages: ${missing.slice(0, 5).join(",")}`);
  }
  for (const tenantId of tenants) {
    const fallbackAgent = await db.aIAgent.findFirst({ where: { tenantId, status: "ACTIVE" }, orderBy: { createdAt: "asc" }, select: { id: true } });
    const convs = await db.conversation.findMany({
      where: {
        // A pin is explicit (2026-11-29, Supervisor): its conversation is taken whatever its status, and also when the
        // conversation began in imported history and went on live; test and sandbox stay out, and the turn itself must
        // be a live inbound text (below).
        tenantId, isTest: false, ...(pinned ? { origin: { in: ["LIVE", "HISTORICAL_IMPORT"] } } : { origin: "LIVE" }),
        NOT: { customerExternalId: { startsWith: "sandbox:" } },
        messages: { some: { direction: "INBOUND" } },
        // Pinned ids: exactly those (every one of them, whatever the per-tenant count); else the newest before --before.
        ...(ids ? { id: { in: ids } } : args.before ? { lastMessageAt: { lt: args.before } } : {}),
      },
      orderBy: { lastMessageAt: "desc" },
      ...(ids ? {} : { take: args.perTenant }),
      select: { id: true, assignedAiAgentId: true, channel: true, customerExternalId: true },
    });
    const turns: PlannedTurn[] = [];
    for (const c of convs) {
      const aiAgentId = c.assignedAiAgentId ?? fallbackAgent?.id;
      // Never a silent drop (2026-11-23): no employee to answer is a skip line for each of its turns.
      if (!aiAgentId) console.warn(`[replay] conv=${c.id}: no AI employee (none assigned, no ACTIVE one): its turns are skipped`);
      const msgs = await db.message.findMany({
        // With pinned ids and --before, only the messages before it: the same turns run after run.
        where: { tenantId, conversationId: c.id, origin: "LIVE", ...(args.ids && args.before ? { createdAt: { lt: args.before } } : {}) },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, direction: true, body: true, createdAt: true, senderName: true, metadata: true, origin: true, messageType: true, broadcastId: true },
      });
      const handovers: any[] = await db.conversationHandover?.findMany({
        where: { tenantId, conversationId: c.id }, orderBy: { at: "asc" }, select: { toHandler: true, at: true },
      }).catch(() => []) ?? [];
      // The owner on the phone in the 24h before (same rule as the worker's owner-recent).
      const ownerRecentAt = async (asOf: Date): Promise<boolean> => {
        if (c.channel !== "WHATSAPP" || !c.customerExternalId) return false;
        try {
          const hit = await withHistoricalRecords(() => db.message.findFirst({
            where: {
              tenantId, channel: "WHATSAPP", direction: "OUTBOUND",
              createdAt: { gte: new Date(asOf.getTime() - OWNER_RECENT_MS), lt: asOf },
              conversation: { customerExternalId: c.customerExternalId },
              OR: [{ origin: "HISTORICAL_IMPORT" }, { metadata: { path: ["source"], equals: "whatsapp_business_app" } }],
            },
            select: { id: true },
          }));
          return !!hit;
        } catch { return false; }
      };
      for (let i = 0; i < msgs.length; i++) {
        const m: any = msgs[i];
        if (m.direction !== "INBOUND" || !String(m.body ?? "").trim() || (m.messageType ?? "text") === "system") continue;
        if (pinned && !pinned.has(m.id)) continue;
        // Pinned turns all run: the cap is for a sampled run (2026-11-23: a global cap of 150 was used up by the first
        // two tenants, and Tehila and Alea planned 0 turns with no line saying so). Over the cap: a skip line.
        const firstOfConv = !msgs.slice(0, i).some((x: any) => x.direction === "OUTBOUND");
        // Automated mail is skipped exactly as live skips it (the engine's own check, before any model call).
        const platformSender = /<([^>]+)>/.exec(String(process.env.SMTP_FROM ?? ""))?.[1] ?? process.env.SMTP_FROM ?? null;
        const skip = (!aiAgentId ? "no_agent" as const : null)
          ?? (!pinned && total >= args.cap ? "over_cap" as const : null)
          ?? gateAsOf(msgs, i, handovers, firstOfConv ? await ownerRecentAt(new Date(m.createdAt)) : false)
          ?? (automatedInbound({ channel: c.channel, sender: c.customerExternalId, body: m.body, metadata: m.metadata, platformSender }) ? "automated" as const : null);
        // What actually went out after this message, until the customer's next one.
        const sentAfter: string[] = [];
        // What a PERSON at the business sent (the judge's real reply): the voice filter's author rule.
        const sentAfterHuman: string[] = [];
        for (let j = i + 1; j < msgs.length && msgs[j].direction !== "INBOUND"; j++) {
          const kind = (msgs[j].metadata as any)?.kind;
          if (kind === "interim_ack" || kind === "holding" || msgs[j].messageType === "system") continue;
          sentAfter.push(`${msgs[j].senderName ?? "?"}: ${String(msgs[j].body ?? "").trim()}`);
          const raw = toRawVoiceMessage({ ...msgs[j], conversationId: c.id });
          if (!machineReason(raw) && String(raw.body).trim() && !isPlaceholder(raw.body)) sentAfterHuman.push(String(raw.body).trim());
        }
        const judgeOnly = !!(args.judge && skip && JUDGE_ONLY_SKIPS.has(skip) && sentAfterHuman.length);
        turns.push({ conversationId: c.id, messageId: m.id, asOf: m.createdAt, body: String(m.body), sentAfter, aiAgentId: aiAgentId ?? "", ...(skip ? { skip } : {}), ...(sentAfterHuman.length ? { sentAfterHuman } : {}), ...(judgeOnly ? { judgeOnly: true as const } : {}) });
        // A skipped turn costs no model call: only the ones that run (judge-only ones too) count against the cap.
        if (!skip || judgeOnly) total++;
      }
    }
    if (args.judge && args.judgeDays) {
      const extra = await planJudgeTurns(db, tenantId, args, fallbackAgent?.id ?? null, new Set(turns.map((x) => x.messageId)));
      turns.push(...extra);
      // Counts only (2026-11-24: "--judge-days added nothing" could not be told from the log).
      console.log(`[replay] tenant=${tenantId} --judge-days ${args.judgeDays}: ${extra.length} more judge-only turns (live conversations; the replay's own turns not repeated)`);
    }
    plan.set(tenantId, turns);
  }
  // A pinned turn that no conversation above carried (test, sandbox, not LIVE, or the message not an inbound): named.
  if (pinned) {
    const planned = new Set([...plan.values()].flat().map((t) => t.messageId));
    const lost = [...pinned].filter((id) => !planned.has(id));
    if (lost.length) {
      const why = await pinnedDropReasons(db, lost).catch(() => new Map<string, string>());
      console.warn(`[replay] ${lost.length} pinned turns not replayed: ${lost.slice(0, 20).map((id) => `${id} (${why.get(id) ?? "unknown"})`).join(", ")}`);
    }
  }
  return plan;
}

const pct = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const oneLine = (s: unknown, n = 600) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

export interface TenantSummary { tenantId: string; turns: number; errors: number; handoffs: number; teamQuestions: number; teamQuestionRepeats: number; skipped: number; skippedReasons: Record<string, number>; priceStripped: number; rewriteRounds: Record<string, number>; rewriteP95: Record<string, number>; fallbackKinds: Record<string, number>; toolP95: Record<string, number>; rewriteMsP95: number; autoLookupMsP95: number; rewriteCut: Record<string, number>; cannedFrom: Record<string, number>; handoffSetInCode: number; withCards: number; withList: number; fallbacks: number; rewrites: number; cleaned: number; silent: number; cannedLines: number; toolErrors: number; toolErrorKinds: Record<string, number>; gate3Kinds: Record<string, number>; gate1Silent: Record<string, number>; p50: number; p95: number }

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set: run this inside the ai container");
  initAIService({
    apiKey: process.env.OPENAI_API_KEY,
    baseURL: process.env.OPENAI_BASE_URL || undefined,
    defaultModel: process.env.OPENAI_DEFAULT_MODEL || undefined,
    defaultEmbeddingModel: process.env.EMBEDDING_MODEL || undefined,
  });

  const plan = await withCrossTenantAccess(() => planReplay(args));
  // This is its own process: the server's warm store caches are not here. Warm the replayed
  // tenants' stores first, so the replay measures what live (server + warmer) does.
  const warmPass = async () => {
    const warmed = await withCrossTenantAccess(() => warmWooCachesOnce({ tenants: async () => args.tenants, scope: "all" })).catch(() => []);
    return warmed.map((w: any) => `${w.tenantId}:${w.ok ? `${w.ms}ms` : "failed"}`).join(" ") || "no Woo stores";
  };
  if (!args.dry) {
    console.log(`[replay] warmed ${await warmPass()}`);
    for (const k of Object.keys(cacheCounts)) delete (cacheCounts as any)[k];
  }
  if (args.dry) {
    for (const [t, turns] of plan) {
      console.log(`[replay][dry] tenant=${t} conversations=${new Set(turns.map((x) => x.conversationId)).size} turns=${turns.filter((x) => !x.skip).length} skipped=${turns.filter((x) => x.skip).length}`);
      for (const x of turns) console.log(`  conv=${x.conversationId} msg=${x.messageId} at=${x.asOf.toISOString()} agent=${x.aiAgentId}${x.skip ? ` SKIP:${x.skip}` : ""}`);
    }
    return;
  }

  const md: string[] = [`# Reply engine v2 replay (${new Date().toISOString()})`, "", reportHeadLine(process.env.REPLY_ENGINE_MODEL || process.env.OPENAI_DEFAULT_MODEL || "default"), ""];
  const summaries: TenantSummary[] = [];
  const judgeRows: string[] = [];
  const replayed = new Set<string>();
  // The team-pass verdicts of a --turns run (numbers only: safe for the console).
  const tally = { v2: newTally(), v3: newTally() };
  const passTally = { turns: 0, before: { team_pass: 0, handoff: 0, answer: 0, nothing: 0 }, after: { handoff: 0, answered: 0, silent: 0 }, passLines: 0, transferClaims: 0, knowledgeSearched: 0, unlookedPass: 0 };
  // From here on as the server: the same warm pass on the same timer, while the turns run.
  const warmer = startReplayWarmer(async () => console.log(`[replay] re-warmed ${await warmPass()}`));
  const searches = watchStoreSearches(getAdapter("woocommerce"));

  for (const [tenantId, turns] of plan) {
    const s: TenantSummary = { tenantId, turns: 0, errors: 0, handoffs: 0, teamQuestions: 0, teamQuestionRepeats: 0, skipped: 0, skippedReasons: {}, priceStripped: 0, rewriteRounds: {}, rewriteP95: {}, fallbackKinds: {}, toolP95: {}, rewriteMsP95: 0, autoLookupMsP95: 0, rewriteCut: {}, cannedFrom: {}, handoffSetInCode: 0, withCards: 0, withList: 0, fallbacks: 0, rewrites: 0, cleaned: 0, silent: 0, cannedLines: 0, toolErrors: 0, toolErrorKinds: {}, gate3Kinds: {}, gate1Silent: {}, p50: 0, p95: 0 };
    const ms: number[] = [];
    const byRounds: Record<string, number[]> = {};
    const toolMs: Record<string, number[]> = {};
    const rewriteMs: number[] = [];
    const autoMs: number[] = [];
    md.push(`## Tenant ${tenantId}`, "");
    // The business's real writing (the judge's yardstick) and, with --voice memory, the voice built from it.
    // Per engine: with --engine both, each engine's replies are judged on their own.
    const vj = { v2: { n: 0, fooled: 0, bot: newStyleTally() }, v3: { n: 0, fooled: 0, bot: newStyleTally() } };
    const realStyle = newStyleTally();
    const judgeReply = async (eng: "v2" | "v3", t: PlannedTurn, reply: string | null | undefined): Promise<string | null> => {
      if (!args.judge || !reply) return null;
      tallyStyle(vj[eng].bot, reply);
      if (!t.sentAfterHuman?.length) return null;
      const j = await withCrossTenantAccess(() => judgeTurn({ tenantId, turnId: `${t.messageId}:${eng}`, customer: t.body, real: t.sentAfterHuman!.join("\n"), bot: reply }));
      if (!j) return null;
      vj[eng].n++;
      if (j.fooled) vj[eng].fooled++;
      return `- ${eng} judge: ${j.fooled ? "picked the bot (fooled)" : "picked the person"}; the person wrote: ${oneLine(t.sentAfterHuman.join(" / "), 400)}`;
    };
    let judgeOnlyTurns = 0;
    // Why a judge-only turn was not judged: the bot handed over or said nothing, the judge gave no verdict, an error.
    const judgeDrops: Record<string, number> = {};
    // How often the business's length sent a draft back, and how often the redraft came back shorter (trace.tooLong).
    const tooLong = { fired: 0, shorter: 0 };
    const noteTooLong = (r: any) => { const t = r?.trace?.tooLong; if (!t?.fired) return; tooLong.fired++; if (Number(t.sentWords) < Number(t.firstWords)) tooLong.shorter++; };
    let voiceLabel = "stored";
    if (args.voice === "memory" || args.judge) {
      const human = await withCrossTenantAccess(() => collectHumanVoice(tenantId));
      for (const r of human.replies) tallyStyle(realStyle, r.body);
      md.push(`- people's replies: ${human.stats.messagesAnalyzed} in ${human.stats.conversationsAnalyzed} conversations; excluded ${JSON.stringify(human.excluded)}`);
      if (args.voice === "memory") {
        const learned = await withCrossTenantAccess(() => learnVoice(tenantId, human, "replay_brand_voice"));
        replayVoiceOverride.set(tenantId, learned.status === "learned" ? learned.text : "");
        voiceLabel = learned.status === "learned" ? "memory" : `memory:${learned.status}`;
        md.push(`- voice: built in memory (${learned.status}); not stored`, ...(learned.status === "learned" ? ["", "```", learned.text, "```"] : []));
      }
      md.push("");
    }
    let lastConv = "";
    for (const t of turns) {
      replayed.add(t.conversationId);
      if (t.conversationId !== lastConv) { md.push(`### Conversation ${t.conversationId}`, ""); lastConv = t.conversationId; }
      if (t.judgeOnly) {
        // Live left it to a person, who answered: the engine(s) picked answer it anyway, for the judge only (JUDGE_ONLY_SKIPS).
        judgeOnlyTurns++;
        md.push(`**Customer:** ${oneLine(t.body)}`, "", `- judge-only (live: ${t.skip ?? "a person answered"}); the person wrote: ${oneLine(t.sentAfterHuman!.join(" / "), 400)}`, "");
        for (const eng of ["v2", "v3"] as const) {
          if ((eng === "v2" && args.engine === "v3") || (eng === "v3" && args.engine === "v2")) continue;
          try {
            const r: any = eng === "v2"
              ? await withCrossTenantAccess(() => runReplyEngineTurn(
                { tenantId, conversationId: t.conversationId, aiAgentId: t.aiAgentId, incomingMessage: t.body, replay: { asOf: t.asOf, messageId: t.messageId, judgeOnly: true } },
                "autonomous",
              ))
              : await withCrossTenantAccess(() => runV3Turn({ tenantId, conversationId: t.conversationId, aiAgentId: t.aiAgentId, incomingMessage: t.body, replay: { asOf: t.asOf } }));
            noteTooLong(r);
            const line = await judgeReply(eng, t, r.reply);
            // The bot's silence by its own reason (the gate that stopped it), so a drop says why.
            if (!line) { const why = !r.reply ? (r.escalation || r.handoff ? "handoff" : `no_reply:${r.trace?.gate1 && r.trace.gate1 !== "reply" ? r.trace.gate1 : r.trace?.gate3?.rewrite ?? r.trace?.outcome ?? "?"}`) : "judge_failed"; judgeDrops[`${eng}:${why}`] = (judgeDrops[`${eng}:${why}`] ?? 0) + 1; }
            md.push(`**${eng}:** ${oneLine(r.reply ?? "(no reply)")}`, "", line ?? `- ${eng} judge: no verdict`, "");
          } catch (err: any) {
            judgeDrops[`${eng}:error`] = (judgeDrops[`${eng}:error`] ?? 0) + 1;
            md.push(`- ${eng} judge-only ERROR: ${oneLine(err?.message ?? err, 300)}`, "");
          }
        }
        searches.take();
        continue;
      }
      if (t.skip) {
        // Live would not have called the AI here: not run, not rated.
        s.skipped++;
        s.skippedReasons[t.skip] = (s.skippedReasons[t.skip] ?? 0) + 1;
        md.push(`**Customer:** ${oneLine(t.body)}`, "", NOT_RUN.has(t.skip) ? `- skipped: ${t.skip} (not run by this replay)` : `- skipped: ${t.skip} (live would not have called the AI)`, "");
        continue;
      }
      const t0 = Date.now();
      if (args.engine !== "v3") try {
        const r: any = await withCrossTenantAccess(() => runReplyEngineTurn(
          { tenantId, conversationId: t.conversationId, aiAgentId: t.aiAgentId, incomingMessage: t.body, replay: { asOf: t.asOf, messageId: t.messageId } },
          "autonomous",
        ));
        const took = Date.now() - t0;
        ms.push(took);
        s.turns++;
        tallyTurn(tally.v2, "v2", r, took, t.sentAfter);
        const handoff = r.escalation?.reason ?? null;
        if (handoff) s.handoffs++;
        if (r.trace?.gate3?.rewrite === "fallback") s.fallbacks++;
        if (r.trace?.gate3?.rewrite === "rewritten") s.rewrites++;
        if (r.trace?.gate3?.rewrite === "cleaned") s.cleaned++;
        if (r.trace?.priceStripped) s.priceStripped++;
        // Where the time goes: turns by the number of model calls the rewrite took, and the p95 of each group.
        const rr = String(r.trace?.rewriteRounds ?? 0);
        s.rewriteRounds[rr] = (s.rewriteRounds[rr] ?? 0) + 1;
        (byRounds[rr] ??= []).push(took);
        for (const k of (r.trace?.fallbackKinds ?? []) as string[]) s.fallbackKinds[k] = (s.fallbackKinds[k] ?? 0) + 1;
        if (r.trace?.gate3?.rewrite === "silent") s.silent++;
        if (isCannedTeamLine(r.reply)) {
          s.cannedLines++;
          // The engine's fallback, or the model writing the same words itself (with a real team question).
          const from = r.trace?.gate3?.rewrite === "fallback" ? "fallback" : "model";
          s.cannedFrom[from] = (s.cannedFrom[from] ?? 0) + 1;
        }
        for (const x of (r.trace?.tools ?? []) as any[]) (toolMs[x.tool] ??= []).push(Number(x.ms) || 0);
        if (r.trace?.rewriteMs != null && (r.trace?.rewriteRounds ?? 0) > 0) rewriteMs.push(r.trace.rewriteMs);
        if (r.trace?.autoLookupMs != null) autoMs.push(r.trace.autoLookupMs);
        if (r.trace?.handoffSetInCode) s.handoffSetInCode++;
        if ((r.trace?.cards ?? []).length) s.withCards++;
        if ((r.trace?.listedProducts ?? []).length) s.withList++;
        if (r.trace?.rewriteCut) s.rewriteCut[r.trace.rewriteCut] = (s.rewriteCut[r.trace.rewriteCut] ?? 0) + 1;
        const tools = (r.trace?.tools ?? []) as any[];
        const errored = tools.filter((x) => x.outcome === "error" || x.outcome === "timeout");
        s.toolErrors += errored.length;
        // Codes only (tool name + error code), never arguments or results: safe for the console.
        for (const x of errored) { const k = `${x.tool}:${x.errorKind ?? x.outcome}`; s.toolErrorKinds[k] = (s.toolErrorKinds[k] ?? 0) + 1; }
        // Silent by Gate 1 inside the engine (internal sender, automated mail): counted by reason.
        if (r.trace?.gate1 && r.trace.gate1 !== "reply") { const g = String(r.trace.gate1).split(":")[0]; s.gate1Silent[g] = (s.gate1Silent[g] ?? 0) + 1; }
        for (const p of (r.trace?.gate3?.problems ?? []) as any[]) {
          const ks = p.kind === "style" ? (p.codes ?? []).map((c: string) => `style:${c}`) : [p.kind];
          for (const k of ks) s.gate3Kinds[k] = (s.gate3Kinds[k] ?? 0) + 1;
        }
        const teamQ = r.trace?.teamQuestion ?? null;
        if (teamQ) s.teamQuestions++;
        const verdict = args.turns ? teamPassVerdict(t.sentAfter, r.reply, r.escalation) : null;
        if (verdict) {
          passTally.turns++;
          passTally.before[verdict.before]++;
          passTally.after[verdict.after]++;
          passTally.passLines += verdict.passLines;
          if (verdict.transferClaim) passTally.transferClaims++;
          if (tools.some((x) => x.tool === "search_knowledge")) passTally.knowledgeSearched++;
          if ((r.trace?.gate3?.problems ?? []).some((p: any) => p.kind === "unlooked_pass")) passTally.unlookedPass++;
        }
        if (r.trace?.teamQuestionRepeat) s.teamQuestionRepeats++;
        noteTooLong(r);
        const judgeLine = await judgeReply("v2", t, r.reply);
        md.push(
          `**Customer:** ${oneLine(t.body)}`,
          "",
          `**Actually sent:** ${t.sentAfter.length ? t.sentAfter.map((x) => oneLine(x, 400)).join(" / ") : "(nothing)"}`,
          "",
          `**v2:** ${oneLine(r.reply ?? "(no reply)")}`,
          "",
          `- tools: ${tools.length ? tools.map((x) => `${x.tool} ${x.outcome ?? x.decision}${x.errorKind ? `[${x.errorKind}]` : ""}${x.resultCount != null ? ` (${x.resultCount})` : ""} ${x.ms}ms${x.retried ? " retried" : ""} args[${Object.keys(x.args ?? {}).join(",")}]`).join("; ") : "none"}`,
          `- cards: ${(r.trace?.cards ?? []).length ? `[${r.trace.cards.join(", ")}]` : "none"}; text list: ${(r.trace?.listedProducts ?? []).length ? `[${r.trace.listedProducts.join(", ")}] (part of the reply above, as live)` : "none"}${r.trace?.handoffSetInCode ? "; handoff set in code" : ""}`,
          ...(r.trace?.gate1 && r.trace.gate1 !== "reply" ? [`- gate1: ${r.trace.gate1} (no model call)`] : []),
          `- gate3: ${r.trace?.gate3?.rewrite ?? "?"}${r.trace?.gate3?.problems?.length ? ` [${r.trace.gate3.problems.map((p: any) => p.kind).join(", ")}]` : ""}${cutLine(r.trace)}`,
          `- handoff: ${handoff ?? "none"}; team question: ${teamQ ? oneLine(teamQ, 200) : r.trace?.teamQuestionRepeat ? "(repeat of the open one, not recorded)" : "none"}`,
          ...(verdict ? [`- team pass: live ${verdict.before} -> v2 ${verdict.after}; pass lines ${verdict.passLines}; transfer claim without a hand-over: ${verdict.transferClaim ? "YES" : "no"}`] : []),
          ...(judgeLine ? [judgeLine] : []),
          `- rounds ${r.trace?.rounds ?? "?"}, ${took}ms`,
          stagesLine(r.trace),
          // Always a search line (rating 1771ba14: none for the "בובות" turn): the args the store was asked, and
          // every product search the turn's tools ran with its outcome and count, or "none".
          `- search: ${searchLine(r.trace as any, searches.take())}`,
          ...(((r.trace as any)?.knowledgeSeen ?? []).length ? [`- knowledge: ${((r.trace as any).knowledgeSeen as string[]).map((x) => `[${x}]`).join(" ")}`] : []),
          "",
        );
      } catch (err: any) {
        s.errors++;
        tally.v2.errors++;
        const storeCalls = searches.take();
        md.push(`**Customer:** ${oneLine(t.body)}`, "", `**v2 ERROR:** ${oneLine(err?.message ?? err, 300)}`, "", ...(storeCalls.length ? [`- search: ${searchLine(null, storeCalls)}`, ""] : []));
      }
      if (args.engine !== "v2") {
        const v0 = Date.now();
        try {
          const r: any = await withCrossTenantAccess(() => runV3Turn({ tenantId, conversationId: t.conversationId, aiAgentId: t.aiAgentId, incomingMessage: t.body, replay: { asOf: t.asOf } }));
          const took = Date.now() - v0;
          tallyTurn(tally.v3, "v3", r, took, t.sentAfter);
          turnRows.push(turnRow(t.messageId, r));
          const tr = r.trace ?? {};
          tallyBuckets(bucketTally, tr);
          const v3Judge = await judgeReply("v3", t, r.reply);
          md.push(
            ...(args.engine === "v3" ? [`**Customer:** ${oneLine(t.body)}`, "", `**Actually sent:** ${t.sentAfter.length ? t.sentAfter.map((x) => oneLine(x, 400)).join(" / ") : "(nothing)"}`, ""] : []),
            `**v3:** ${oneLine(r.reply ?? "(no reply)")}`,
            "",
            `- v3: ${tr.outcome} ${took}ms; type ${tr.taskType}, router ${tr.router}${tr.edge ? `; edge ${tr.edgeAction}: ${tr.edge}` : ""}; cues ${(tr.cues?.why ?? []).join(",") || "none"}${(tr.prefetchLate ?? []).length ? `; late ${tr.prefetchLate.join(",")}` : ""}`,
            `- v3 calls: ${(tr.calls ?? []).map((c: any) => `${c.model} ${c.ms}ms in ${c.input} (cached ${c.cached}) out ${c.output}${c.tools?.length ? ` [${c.tools.join(",")}]` : ""}`).join(" | ") || "none"}`,
            // The resolve round (2026-11-27): per turn, whether it ran, why, and what it gave.
            ...(tr.resolveRound ? [`- v3 resolve: ${tr.resolveRound.ok ? "draft ok" : "draft failed"}; why: ${oneLine(tr.resolveRound.why, 200)}${tr.resolveRound.modelHandoff ? `; model handoff: ${oneLine(tr.resolveRound.modelHandoff, 120)}` : ""}${tr.resolveRound.stillHandoff ? `; still handed over: ${oneLine(tr.resolveRound.stillHandoff, 160)}` : ""}`] : tr.outcome === "handoff" ? [`- v3 resolve: not run (${tr.resolveSkipped ?? "allowed reason or no time"})`] : []),
            ...(tr.styleOnlySent ? [`- v3 style only: sent (${tr.styleOnlySent})`] : []),
            // The first draft's reasons, by kind (the line below holds the final draft's).
            ...(firstDraftReasons(tr).length ? [`- v3 first draft: ${firstDraftReasons(tr).map((x) => `[${reasonBucket(x)}] ${oneLine(x, 120)}`).join("; ")}${tr.styleOnlyReask ? " (style only)" : ""}`] : []),
            `- v3 claims: declared ${tr.claims?.declared ?? 0}, verified ${tr.claims?.verified ?? 0}, failed ${tr.claims?.failed ?? 0}${tr.reasked ? " (re-asked)" : ""}${tr.salvaged ? `; salvaged ${tr.salvaged} (drafts failed: ${(tr.claimsDrafts ?? []).map((x: any) => x?.failed ?? 0).join(",")})` : ""}${(tr.claims?.reasons ?? []).length ? `: ${tr.claims.reasons.map((x: string) => oneLine(x, 160)).join("; ")}` : ""}`,
            // The look before a hand-over and the follow-up's search words (2026-11-29, fix A's replay had no line for them).
            ...(tr.followUpQuery ? [`- v3 follow-up query: ${oneLine(String(tr.followUpQuery), 160)}`] : []),
            ...(tr.shippingAsk ? [shippingLine(tr.shippingAsk)] : []),
            ...(tr.lookedBeforeHandoff ? [lookLine(tr.lookedBeforeHandoff)] : []),
            courierLine(tr),
            promoLine(tr),
            voiceLine(tr),
            ...(tr.ownerHandoverCheck ? [`- v3 owner rule check: rule ${tr.ownerHandoverCheck.rule}; applies ${tr.ownerHandoverCheck.applies === true ? "yes" : tr.ownerHandoverCheck.applies === false ? "no" : "-"}; ${tr.ownerHandoverCheck.outcome ?? "-"}${typeof tr.ownerHandoverCheck.ms === "number" ? ` ${tr.ownerHandoverCheck.ms}ms` : ""}`] : []),
            ...(tr.outcome === "handoff" && /^owner[_ ]rule/i.test(String(tr.handoffWhy ?? "")) && !tr.ownerHandoverCheck ? [`- v3 owner rule check: not run (no rule number cited, or the check is off)`] : []),
            `- v3 handoff: ${tr.handoffWhy ? oneLine(tr.handoffWhy, 200) : "none"}; tools: ${(tr.tools ?? []).map((x: any) => `${x.tool} ${x.outcome} ${x.ms}ms`).join(", ") || "none"}`,
            `- v3 stages: ${Object.entries(tr.stageMs ?? {}).map(([k, v]) => `${k}=${v}`).join(" ")}`,
            `- v3 in play: ${tr.inPlay ? `${tr.inPlay.ref} "${oneLine(String(tr.inPlay.title ?? ""), 60)}" (${tr.inPlay.from})` : "none"}; prefetch reads: ${Object.entries(tr.prefetchMs ?? {}).map(([k, v]) => `${k}=${v}ms`).join(" ") || "none"}${(tr.prefetchLate ?? []).length ? `; late: ${tr.prefetchLate.join(",")}` : ""}`,
            `- v3 product cards: ${tr.productCards?.staged ? `${tr.productCards.staged} [${(tr.productCards.titles ?? []).map((x: string) => oneLine(x, 80)).join(" | ")}]` : `none (${tr.productCards?.why ?? "-"})`}; pool ${tr.productCards?.pool ?? "-"} (catalogue ${tr.productCards?.catalogue ?? "none"}${tr.productCards?.catalogueRead ? ", read now" : ""}); named [${(tr.productCards?.named ?? []).map((x: string) => oneLine(x, 60)).join(" | ")}]; ids [${(tr.productCards?.ids ?? []).join(",")}]`,
            ...(cardIdsLine(tr) ? [cardIdsLine(tr)!] : []),
            ...(inventedSentV3(r) ? [`- v3 INVENTED SENT: ${oneLine(inventedSentV3(r), 300)}`] : []),
            ...(v3Judge ? [v3Judge] : []),
            "",
          );
        } catch (err: any) {
          tally.v3.errors++;
          md.push(...(args.engine === "v3" ? [`**Customer:** ${oneLine(t.body)}`, ""] : []), `**v3 ERROR:** ${oneLine(err?.message ?? err, 300)}`, "");
        }
      }
    }
    s.p50 = pct(ms, 50);
    s.p95 = pct(ms, 95);
    for (const [k, v] of Object.entries(byRounds)) s.rewriteP95[k] = pct(v, 95);
    for (const [k, v] of Object.entries(toolMs)) s.toolP95[k] = pct(v, 95);
    s.rewriteMsP95 = pct(rewriteMs, 95);
    s.autoLookupMsP95 = pct(autoMs, 95);
    summaries.push(s);
    if (args.judge) {
      for (const eng of ["v2", "v3"] as const) {
        if ((eng === "v2" && args.engine === "v3") || (eng === "v3" && args.engine === "v2")) continue;
        judgeRows.push(judgeRow(tenantId, `${voiceLabel} ${eng}`, vj[eng].n, vj[eng].fooled, vj[eng].bot, realStyle));
      }
      console.log(`[replay] tenant=${tenantId} judge-only turns ${judgeOnlyTurns}, ${["v2", "v3"].map((e) => `${e} judged ${vj[e as "v2" | "v3"].n} fooled ${vj[e as "v2" | "v3"].fooled}`).join(", ")}, not judged ${JSON.stringify(judgeDrops)}`);
      md.push("", `- judge-only turns ${judgeOnlyTurns}; not judged: ${JSON.stringify(judgeDrops)}`, "");
      console.log(`[replay] tenant=${tenantId} too long for the voice: fired ${tooLong.fired}, the redraft shorter ${tooLong.shorter}`);
      md.push(`- too long for the voice: fired ${tooLong.fired}, the redraft came back shorter ${tooLong.shorter}`);
    }
    // As each tenant finishes (a cut run kept only the tenants written before it, 2026-11-17).
    console.log(`[replay] ${JSON.stringify(s)}`);
    try { fs.writeFileSync(args.out, [...md, "", "(partial: written as each tenant finished)"].join("\n") + "\n"); } catch { /* the final write still runs */ }
  }

  warmer.stop();
  searches.stop();

  md.push("## Summary", "", "| tenant | turns | errors | handoffs | team questions (new) | repeats | gate3 rewrites | cleaned | gate3 fallbacks | silent | canned lines | tool errors | p50 ms | p95 ms |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const s of summaries) md.push(`| ${s.tenantId} | ${s.turns} | ${s.errors} | ${s.handoffs} | ${s.teamQuestions} | ${s.teamQuestionRepeats} | ${s.rewrites} | ${s.cleaned} | ${s.fallbacks} | ${s.silent} | ${s.cannedLines} | ${s.toolErrors} | ${s.p50} | ${s.p95} |`);
  if (args.turns) {
    md.push("", "## Team pass, before and after (Omer 2026-11-23: answer, or a real hand-over)", "",
      "| turns | live: team pass | live: hand-over | live: answer | v2: answered | v2: hand-over | v2: silent | v2 pass lines (must be 0) | v2 transfer claims without a hand-over (must be 0) | knowledge searched | unlooked_pass fired |",
      "|---|---|---|---|---|---|---|---|---|---|---|",
      `| ${passTally.turns} | ${passTally.before.team_pass} | ${passTally.before.handoff} | ${passTally.before.answer} | ${passTally.after.answered} | ${passTally.after.handoff} | ${passTally.after.silent} | ${passTally.passLines} | ${passTally.transferClaims} | ${passTally.knowledgeSearched} | ${passTally.unlookedPass} |`);
    console.log(`[replay] team pass ${JSON.stringify(passTally)}`);
  }
  if (args.engine !== "v2") {
    md.push("", ...compareTable(tally.v2, tally.v3));
    md.push("", ...bucketTable(bucketTally));
    console.log(`[replay] re-ask kinds ${JSON.stringify(bucketTally)}`);
    console.log(`[replay] engines ${JSON.stringify({ v2: { ...tally.v2, ms: undefined, p50: pct(tally.v2.ms, 50), p95: pct(tally.v2.ms, 95) }, v3: { ...tally.v3, ms: undefined, p50: pct(tally.v3.ms, 50), p95: pct(tally.v3.ms, 95) } })}`);
  }
  if (args.judge) {
    md.push("", "## Voice: the blind judge and the style (bot / the business's people)", "", ...JUDGE_TABLE_HEAD, ...judgeRows);
    for (const row of judgeRows) console.log(`[replay] voice ${row.split("|").slice(1, 5).map((x) => x.trim()).join(" ")}`);
  }
  // Ends with a newline, so a report cat'ed after another starts on a line of its own.
  fs.writeFileSync(args.out, md.join("\n") + "\n");
  // The per-turn rows beside the report (no customer text): the card-ids drift compare reads two or three of them.
  try { fs.writeFileSync(args.out.replace(/\.md$/, "") + ".turns.json", JSON.stringify(turnRows)); console.log(`[replay] turn rows: ${turnRows.length} -> ${args.out.replace(/\.md$/, "")}.turns.json`); } catch { /* the report stands */ }
  const ids = cardIdsTally(turnRows);
  if (ids.turns) console.log(`[replay] card ids: ${JSON.stringify(ids)}`);

  if (!args.keep && replayed.size) {
    const del: any = await withCrossTenantAccess(() => (prisma as any).conversationState.deleteMany({ where: { lane: { in: ["replay", "replay_v3"] }, conversationId: { in: [...replayed] } } }));
    console.log(`[replay] deleted ${del.count} replay-lane conversation_states rows`);
  } else {
    console.log(`[replay] kept the replay-lane rows (${replayed.size} conversations)`);
  }
  // Store caches after the warm-up, by the turns and by the timed warm passes: hit, stale (past its fresh window,
  // served while refreshing), miss, warmReload (a warm pass reloading an entry still fresh for readers).
  console.log(`[replay] store cache ${JSON.stringify(cacheCounts)} (the turns and ${warmer.passes()} timed warm passes)`);
  // The console carries numbers only; the markdown (customer messages) is in the file.
  // Each tenant's summary was logged as it finished.
  console.log(`[replay] report written to ${args.out}`);
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch((err) => { console.error("[replay] failed:", err?.message ?? err); process.exit(1); });
}
