/**
 * Can this WhatsApp number send a business-initiated message right now (2026-12-09)?
 *
 * Two signals, both Meta's own:
 *   - health_status on the phone number (GET /<phone_number_id>?fields=health_status, read-only, the
 *     account's own token): can_send_message AVAILABLE | LIMITED | BLOCKED over the number, its WABA,
 *     the business and our app. A BLOCKED entity carries errors[{error_code}]; a LIMITED one carries
 *     additional_info strings. Meta documents no payment code here.
 *   - the payment block (whatsapp-phone-handoff.ts): a send on the number failed with 131042 ("error
 *     related to your payment method": no payment method, credit line over its limit or not set) in
 *     the last 24 hours. Meta has no field for that, so a failed send is the only signal.
 *
 * Read once per number per CACHE_SECONDS. Never blocks a send on a guess: a failed read is "unknown".
 */
import axios from "axios";
import { metaGraphBaseUrl } from "./meta-graph-version";
import { getRedis } from "./redis";
import { isPaymentBlocked } from "./whatsapp-phone-handoff";

export type NumberHealthState = "available" | "limited" | "blocked" | "unknown";

export interface NumberHealth {
  /** Meta's health_status over the number, its WABA, the business and the app. */
  state: NumberHealthState;
  /** A send on this number failed for payment (131042) in the last 24 hours. */
  paymentIssue: boolean;
  /** error_code of every BLOCKED entity (empty otherwise). */
  codes: number[];
  /**
   * The composer's words for it (Omer, 2026-12-09). noCredit = paymentIssue (blocks a template server-side);
   * metaWarning = Meta LIMITED (warns); metaBlocked = Meta BLOCKED (blocks every send). There is no lowCredit:
   * Meta exposes no balance or credit level for a WABA, only the failure once it cannot pay.
   */
  noCredit: boolean;
  metaWarning: boolean;
  metaBlocked: boolean;
}

/** Pure: the full health from Meta's state and the payment block. */
export function numberHealth(state: NumberHealthState, paymentIssue: boolean, codes: number[] = []): NumberHealth {
  return { state, paymentIssue, codes, noCredit: paymentIssue, metaWarning: state === "limited", metaBlocked: state === "blocked" };
}

export const NUMBER_HEALTH_CACHE_SECONDS = 600;
export const numberHealthCacheKey = (channelAccountId: string) => `wahealth:${channelAccountId}`;

const STATES: Record<string, NumberHealthState> = { AVAILABLE: "available", LIMITED: "limited", BLOCKED: "blocked" };

/** Pure: Meta's response body to a state and codes. */
export function healthFromGraph(body: unknown): { state: NumberHealthState; codes: number[] } {
  const hs = (body as any)?.health_status;
  const state = STATES[String(hs?.can_send_message ?? "").toUpperCase()] ?? "unknown";
  const codes: number[] = [];
  for (const e of Array.isArray(hs?.entities) ? hs.entities : []) {
    for (const err of Array.isArray(e?.errors) ? e.errors : []) {
      const c = Number(err?.error_code);
      if (Number.isFinite(c) && !codes.includes(c)) codes.push(c);
    }
  }
  return { state, codes };
}

export async function readNumberHealth(phoneNumberId: string, accessToken: string): Promise<{ state: NumberHealthState; codes: number[] }> {
  try {
    const r = await axios.get(`${metaGraphBaseUrl(process.env.FACEBOOK_API_URL)}/${encodeURIComponent(phoneNumberId)}`, {
      params: { fields: "health_status" },
      headers: { Authorization: `Bearer ${accessToken}` },
      timeout: 4000,
    });
    return healthFromGraph(r.data);
  } catch (err: any) {
    console.warn(`[whatsapp-health] could not read number ${phoneNumberId}: ${String(err?.response?.data?.error?.message ?? err?.message ?? "read failed")}`);
    return { state: "unknown", codes: [] };
  }
}

type Cache = { get: (k: string) => Promise<string | null>; set: (k: string, v: string, mode: "EX", s: number) => Promise<unknown> };

/**
 * The number's health, Meta's read cached for 10 minutes; the payment block is read fresh (it is a
 * durable setting, set by the send that failed). `token` is the decrypted access token, or null.
 */
export async function numberHealthFor(
  tenantId: string,
  account: { id: string; externalId: string },
  token: string | null,
  deps: { cache?: Cache; read?: typeof readNumberHealth; paymentBlocked?: (tenantId: string, id: string) => Promise<boolean> } = {},
): Promise<NumberHealth> {
  const cache = deps.cache ?? (getRedis() as unknown as Cache);
  const read = deps.read ?? readNumberHealth;
  const paymentIssue = await (deps.paymentBlocked ?? ((t, id) => isPaymentBlocked(t, id)))(tenantId, account.id).catch(() => false);
  let meta: { state: NumberHealthState; codes: number[] } | null = null;
  try {
    const raw = await Promise.race([cache.get(numberHealthCacheKey(account.id)), new Promise<null>((r) => setTimeout(() => r(null), 500))]);
    if (raw) meta = JSON.parse(raw);
  } catch { /* read Meta */ }
  if (!meta) {
    meta = token ? await read(account.externalId, token) : { state: "unknown", codes: [] };
    if (meta.state !== "unknown") await Promise.resolve(cache.set(numberHealthCacheKey(account.id), JSON.stringify(meta), "EX", NUMBER_HEALTH_CACHE_SECONDS)).catch(() => undefined);
  }
  return numberHealth(meta.state, paymentIssue, meta.codes ?? []);
}

/** What outbound may do on this number: a refusal code, a warning code, or neither. */
export function outboundVerdict(h: Pick<NumberHealth, "state" | "paymentIssue">, kind: "template" | "text"): { refuse?: "NUMBER_BLOCKED" | "PAYMENT_ISSUE"; warn?: "NUMBER_LIMITED" | "PAYMENT_ISSUE" } {
  if (h.state === "blocked") return { refuse: "NUMBER_BLOCKED" };
  // A template is what the WABA pays for; a free reply inside the 24-hour window goes, with the warning.
  if (h.paymentIssue) return kind === "template" ? { refuse: "PAYMENT_ISSUE" } : { warn: "PAYMENT_ISSUE" };
  if (h.state === "limited") return { warn: "NUMBER_LIMITED" };
  return {};
}
