/**
 * The relevance label BEFORE anything acts (2026-11-22, Omer: a business number that is also used personally).
 *
 * On a conversation's first inbound (and on an unlabelled old one's next inbound) the label is made now, by
 * the ai service (POST /api/internal/relevance/classify: the override first, the account filter, the sender
 * rule, the fast rules, then one model call), and the worker waits for it at most INLINE_WAIT_MS. Then the
 * inbound path asks one question, `hidden`, before each automation, push and responder
 * (packages/shared relevance-hidden.ts).
 *
 * No call when the conversation already has a label or a person's mark (the stored one decides), when the
 * tenant RELEVANCE_CLASSIFY_EXCLUDE names, on a site, store or voice chat, on an account whose filter
 * is off, or in a sandbox rehearsal. A timeout or an error: not hidden, the path runs as before, and the
 * 2-minute job labels it.
 *
 * The 2-minute job is enqueued on every inbound as before; after a model label made here it is told to
 * refine it once.
 */
import * as shared from "@chatcenter/shared";
import { relevanceChannel } from "@chatcenter/shared/src/lib/conversation-relevance";
import { relevanceHidden } from "@chatcenter/shared/src/lib/relevance-hidden";

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || "http://ai:4006";
/** The longest a customer's message waits for its label. */
export const INLINE_WAIT_MS = 3000;
/** A brand-new conversation's first inbound waits longer (2026-11-22): its reply must never answer a personal message. */
export const INLINE_WAIT_NEW_MS = 8000;
/**
 * The classify request itself may run this long (2026-11-26): the inbound stops waiting at the wait above, but the
 * label still lands, and on the reply engine v3 path a pending label holds the turn's first write until it does.
 */
export const INLINE_REQUEST_MAX_MS = 20_000;

export interface InlineRelevance {
  hidden: boolean;
  /** What happened, for the one log line and the tests. */
  outcome: "stored" | "labelled" | "no_label" | "timeout" | "error" | "not_classified";
  category: string | null;
  ms: number;
  /** On a timeout: the same request, still going; it settles with the label (or no label). */
  late?: Promise<InlineRelevance>;
}

type ConversationLike = {
  id: string;
  channel?: string | null;
  channelAccountId?: string | null;
  customerExternalId?: string | null;
  relevanceCategory?: string | null;
  relevanceConfidence?: number | null;
  relevanceOverriddenBy?: string | null;
};

export interface InlineDeps {
  fetch?: typeof fetch;
  enqueue?: typeof shared.enqueueRelevanceClassification;
  db?: any;
  waitMs?: number;
  /** This inbound opened the conversation (its first message). */
  newConversation?: boolean;
}

async function accountFilterOn(tenantId: string, channelAccountId: string | null | undefined, db: any): Promise<boolean> {
  if (!channelAccountId) return true;
  const acct = await Promise.resolve(db.channelAccount?.findFirst?.({ where: { id: channelAccountId, tenantId }, select: { relevanceFilterEnabled: true } })).catch(() => null);
  return !(acct && acct.relevanceFilterEnabled === false);
}

/** Never throws. */
export async function relevanceBeforeDispatch(tenantId: string, conversation: ConversationLike, deps: InlineDeps = {}): Promise<InlineRelevance> {
  const started = Date.now();
  const done = (r: Omit<InlineRelevance, "ms">): InlineRelevance => ({ ...r, ms: Date.now() - started });
  try {
    // Read from the shared index inside the try: a failure here is "not hidden", never a lost message.
    const db = deps.db ?? shared.prisma;
    if (String(conversation.customerExternalId ?? "").startsWith("sandbox:")) return done({ hidden: false, outcome: "not_classified", category: null });
    // A person's mark decides on every channel and tenant, with no read: the filter does not apply to it.
    if (conversation.relevanceOverriddenBy) {
      return done({ hidden: relevanceHidden(conversation, true), outcome: "stored", category: conversation.relevanceCategory ?? null });
    }
    const eligible = relevanceChannel(conversation.channel) && shared.relevanceClassifyEnabled(tenantId);
    // Said once per process (2026-11-26, prod: no inline label for 22 h and not one log line): a relevance channel
    // with the classifier off in THIS process is otherwise silent.
    if (relevanceChannel(conversation.channel) && !eligible) noteNotClassified(tenantId);
    // Nothing stored and nothing to classify (a site chat, a tenant the classifier does not cover): one read less.
    if (!conversation.relevanceCategory && !eligible) return done({ hidden: false, outcome: "not_classified", category: null });

    const filterOn = await accountFilterOn(tenantId, conversation.channelAccountId, db);
    const classifies = eligible && filterOn;
    let result: Omit<InlineRelevance, "ms"> & { source?: string | null };
    if (conversation.relevanceCategory) {
      result = { hidden: relevanceHidden(conversation, filterOn), outcome: "stored", category: conversation.relevanceCategory };
    } else if (classifies) {
      result = await classifyNow(tenantId, conversation.id, filterOn, deps);
    } else {
      result = { hidden: false, outcome: "not_classified", category: null };
    }
    if (classifies) {
      // The 2-minute job, as on every inbound since 2026-11-17 (debounced per conversation). After a model
      // label made here it refines it once.
      const refine = result.outcome === "labelled" && result.source === "model";
      void Promise.resolve((deps.enqueue ?? shared.enqueueRelevanceClassification)(tenantId, conversation.id, undefined, { refine })).catch(() => undefined);
    }
    const { source: _source, ...clean } = result;
    return done(clean);
  } catch (err) {
    console.warn("[relevance] inline label failed, the message goes on as before:", (err as Error)?.message);
    return done({ hidden: false, outcome: "error", category: null });
  }
}

const notedOff = new Set<string>();
function noteNotClassified(tenantId: string): void {
  // Every tenant is labelled unless RELEVANCE_CLASSIFY_EXCLUDE names it (2026-11-29); "*" there is everyone.
  const all = String(process.env.RELEVANCE_CLASSIFY_EXCLUDE ?? "").split(",").map((x) => x.trim()).includes("*");
  const key = all ? "*" : tenantId;
  if (notedOff.has(key)) return;
  notedOff.add(key);
  console.warn(all
    ? "[relevance] inline not_classified: RELEVANCE_CLASSIFY_EXCLUDE is \"*\" in this process, so no conversation is labelled before it is answered"
    : `[relevance] inline not_classified: tenant ${tenantId} is in RELEVANCE_CLASSIFY_EXCLUDE of this process`);
}

async function classifyNow(tenantId: string, conversationId: string, filterOn: boolean, deps: InlineDeps): Promise<Omit<InlineRelevance, "ms"> & { source?: string | null }> {
  const started = Date.now();
  const waitMs = deps.waitMs ?? (deps.newConversation ? INLINE_WAIT_NEW_MS : INLINE_WAIT_MS);
  // The request runs to INLINE_REQUEST_MAX_MS; the inbound waits waitMs for it. On a timeout the rest of the
  // request is the `late` label.
  const request = classifyRequest(tenantId, conversationId, filterOn, deps, started);
  let timer: NodeJS.Timeout | undefined;
  const waited = await Promise.race([request, new Promise<null>((r) => { timer = setTimeout(() => r(null), waitMs); })]);
  if (timer) clearTimeout(timer);
  if (waited) return waited;
  console.log(`[relevance] inline conv=${conversationId} outcome=timeout ms=${Date.now() - started} (the label still lands, up to ${INLINE_REQUEST_MAX_MS} ms)`);
  const late = request.then((r) => ({ ...r, ms: Date.now() - started } as InlineRelevance));
  return { hidden: false, outcome: "timeout", category: null, late } as any;
}

async function classifyRequest(tenantId: string, conversationId: string, filterOn: boolean, deps: InlineDeps, started: number): Promise<Omit<InlineRelevance, "ms"> & { source?: string | null }> {
  try {
    const res = await (deps.fetch ?? fetch)(`${AI_SERVICE_URL.replace(/\/$/, "")}/api/internal/relevance/classify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Internal-Key": shared.getInternalServiceKey() },
      body: JSON.stringify({ tenantId, conversationId, ...(deps.newConversation ? { newConversation: true } : {}) }),
      signal: AbortSignal.timeout(Math.max(INLINE_REQUEST_MAX_MS, deps.waitMs ?? 0)),
    });
    if (!res.ok) throw new Error(`classify ${res.status}`);
    const body: any = await res.json();
    const d = body?.data ?? {};
    const ms = Date.now() - started;
    if (!d.category || d.source === "error") {
      console.log(`[relevance] inline conv=${conversationId} outcome=no_label source=${d.source ?? "-"} ms=${ms}`);
      return { hidden: false, outcome: "no_label", category: null, source: d.source ?? null };
    }
    const confidence = typeof d.confidence === "number" ? d.confidence : null;
    // An override answers as source "override" (it was read, not made): it counts as a person's mark.
    const hidden = relevanceHidden({ relevanceCategory: d.category, relevanceConfidence: confidence, relevanceOverriddenBy: d.source === "override" ? "person" : null }, filterOn);
    console.log(`[relevance] inline conv=${conversationId} outcome=labelled source=${d.source} category=${d.category} hidden=${hidden} ms=${ms}`);
    return { hidden, outcome: "labelled", category: d.category, source: d.source ?? null };
  } catch (err) {
    const ms = Date.now() - started;
    const timeout = (err as Error)?.name === "TimeoutError" || (err as Error)?.name === "AbortError";
    console.log(`[relevance] inline conv=${conversationId} outcome=${timeout ? "timeout" : "error"} ms=${ms}${timeout ? "" : ` error=${(err as Error)?.message}`}`);
    return { hidden: false, outcome: timeout ? "timeout" : "error", category: null };
  }
}
