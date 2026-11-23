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
 * Automations, routing and pushes are not held back while the label is pending, exactly as on today's
 * timeout: a brand-new conversation's automation can act before its label is known.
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
