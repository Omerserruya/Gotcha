import { setV3Label } from "@chatcenter/shared/src/lib/v3-turn";
import type { InlineRelevance } from "./relevance-inline.service";

/**
 * Reply engine v3 queue path: the relevance label does not hold up the inbound (2026-11-23; it took 1.9 to
 * 3.5 s on dev before every dispatch).
 *
 * The label is waited for only ENGINE_V3_LABEL_WAIT_MS (300 ms). A stored label, a person's mark or a fast
 * rule answers well inside that, and the path is exactly today's (hidden = nothing acts). Still being made:
 * the conversation's label is "pending" in Redis, the inbound goes on as not hidden (as today's timeout
 * does), and "hidden" or "shown" is written when the label lands. The v3 turn waits for it before its
 * first write (markV3SideEffect) and says nothing when it is hidden.
 *
 * ★ A BRAND-NEW conversation waits for its label in full, exactly as today (Omer: classified at once, so
 * no automation, routing or push acts on a personal conversation). Its AI employee is chosen by routing,
 * after automations, so its turn waits too. Only an existing, unlabelled conversation (and a second message
 * landing while the first one's label is still being made) goes on with a pending label, and then only the
 * v3 turn can act on it before the label lands: it is gated at its first write.
 */
export function v3LabelWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ENGINE_V3_LABEL_WAIT_MS;
  const n = Number(raw);
  return raw !== undefined && raw !== "" && Number.isInteger(n) && n >= 0 && n <= 8000 ? n : 300;
}

export interface V3RelevanceDeps {
  setLabel: typeof setV3Label;
  waitMs: () => number;
}

const defaults: V3RelevanceDeps = { setLabel: setV3Label, waitMs: () => v3LabelWaitMs() };

export type DispatchRelevance = InlineRelevance | { hidden: false; outcome: "pending"; category: null; ms: number };

export async function relevanceWithoutWaiting(
  conversationId: string,
  labelling: Promise<InlineRelevance>,
  deps: V3RelevanceDeps = defaults,
): Promise<DispatchRelevance> {
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), deps.waitMs());
  });
  const first = await Promise.race([labelling, late]);
  if (timer) clearTimeout(timer);
  if (first) return first;
  // Pending is written BEFORE the outcome is attached, so a label that lands now still overwrites it.
  await deps.setLabel(conversationId, "pending").catch(() => undefined);
  void labelling
    .then((r) => deps.setLabel(conversationId, r.hidden ? "hidden" : "shown"))
    .catch(() => deps.setLabel(conversationId, "shown").catch(() => undefined));
  console.log(`[v3] conv=${conversationId}: relevance label not ready after ${Date.now() - started} ms, the turn waits for it before its first write`);
  return { hidden: false, outcome: "pending", category: null, ms: Date.now() - started };
}

/** The label the inbound path decides on: today's wait, or the pending one (queue path, existing conversation only). */
export async function dispatchRelevance(
  conversationId: string,
  labelling: Promise<InlineRelevance>,
  opts: { queuePath: boolean; newConversation: boolean },
  deps: V3RelevanceDeps = defaults,
): Promise<DispatchRelevance> {
  if (!opts.queuePath) return labelling;
  if (opts.newConversation) {
    // A new conversation waits in full, as before. A label that did not come in time (2026-11-26, prod: two
    // conversations labelled hidden a minute later were answered first) is pending now, as on the existing-
    // conversation path, and the v3 turn's first write waits for it.
    const r = await labelling;
    if (r.outcome !== "timeout" || !r.late) return r;
    await deps.setLabel(conversationId, "pending").catch(() => undefined);
    void r.late
      .then((l) => deps.setLabel(conversationId, l.hidden ? "hidden" : "shown"))
      .catch(() => deps.setLabel(conversationId, "shown").catch(() => undefined));
    console.log(`[v3] conv=${conversationId}: new conversation's relevance label not ready after ${r.ms} ms, the turn waits for it before its first write`);
    return { hidden: false, outcome: "pending", category: null, ms: r.ms };
  }
  return relevanceWithoutWaiting(conversationId, labelling, deps);
}
