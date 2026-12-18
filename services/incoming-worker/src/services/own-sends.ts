import { getRedis } from "@chatcenter/shared";

/**
 * The Meta message ids of messages GOTCHA itself sent, remembered for a while (2026-12-18, prod P0 after R1216).
 * Instagram mirrors every message the business account sends (is_echo), ours included. Most of our sends store their
 * mid on their message row, which the echo handler checks; the comment automation's sends (the private reply, its
 * templates and buttons, a flow's later DMs) do not always have a row by the time the echo is read, or any row at all.
 * Remembering the mid at send time makes the mid guard hold for them too.
 */
export const OWN_SEND_TTL_S = 30 * 60;
const key = (mid: string) => `own-send:${mid}`;

/** Remember one of our sends. Never throws: a send must not fail because Redis is slow. */
export async function rememberOwnSend(mid: string | null | undefined): Promise<void> {
  const m = String(mid ?? "").trim();
  if (!m) return;
  try {
    await Promise.race([
      getRedis().set(key(m), "1", "EX", OWN_SEND_TTL_S),
      new Promise((resolve) => setTimeout(resolve, 1500).unref?.()),
    ]);
  } catch (e: any) {
    console.warn(`[own-sends] not remembered: ${String(e?.message ?? e).slice(0, 120)}`);
  }
}

/** Whether this mid is one of our sends. Unknown (Redis down or slow) is false: the other guards still apply. */
export async function isRememberedOwnSend(mid: string | null | undefined): Promise<boolean> {
  const m = String(mid ?? "").trim();
  if (!m) return false;
  try {
    const v = await Promise.race([getRedis().get(key(m)), new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500).unref?.())]);
    return v != null;
  } catch {
    return false;
  }
}

/**
 * The comment automation just wrote to this customer (2 minutes). An echo with the flow's own text counts as ours only
 * inside it: an owner who pastes the same text by hand later (prod Shani Social 12-17, 34 to 70 minutes after the
 * customer's tap) is a person answering.
 */
export const OWN_ACTIVITY_TTL_S = 120;
const activityKey = (tenantId: string, customer: string) => `own-activity:${tenantId}:${customer}`;
export async function rememberOwnActivity(tenantId: string, customer: string | null | undefined): Promise<void> {
  const c = String(customer ?? "").trim();
  if (!tenantId || !c) return;
  try {
    await Promise.race([
      getRedis().set(activityKey(tenantId, c), "1", "EX", OWN_ACTIVITY_TTL_S),
      new Promise((resolve) => setTimeout(resolve, 1500).unref?.()),
    ]);
  } catch {
    /* the remembered mid still holds */
  }
}
export async function hadOwnActivity(tenantId: string, customer: string | null | undefined): Promise<boolean> {
  const c = String(customer ?? "").trim();
  if (!tenantId || !c) return false;
  try {
    const v = await Promise.race([getRedis().get(activityKey(tenantId, c)), new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500).unref?.())]);
    return v != null;
  } catch {
    return false;
  }
}
