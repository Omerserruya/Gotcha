/**
 * Can this number send MESSAGES, from Meta's health read (2026-12-01, prod: all 8 WhatsApp numbers stayed BLOCKED or
 * LIMITED while messages flowed; every snapshot carried 138024 "WhatsApp Business calling cannot use SIP because it is
 * not enabled", the CALLING capability, which messaging does not need).
 *
 * Meta's top-level can_send_message folds every entity in, calling included. This reads the entities instead: an entity
 * whose every error is about calling or SIP counts as AVAILABLE; any other error, or a non-available entity with no
 * error listed, keeps its verdict. The worst verdict left is the number's. The raw snapshot is kept as it is.
 */
import type { MetaHealthError, MetaHealthStatus } from "./meta-types";

export type MessagingVerdict = "AVAILABLE" | "LIMITED" | "BLOCKED";

/** A calling-only error: the 138xxx calling family, or one whose text is about calling or SIP. */
export function isCallingError(err: MetaHealthError | null | undefined): boolean {
  const code = Number(err?.error_code);
  if (Number.isFinite(code) && code >= 138000 && code < 139000) return true;
  return /\b(?:calling|SIP)\b/i.test(`${err?.error_description ?? ""} ${err?.possible_solution ?? ""}`) && !/\b(?:messag|payment|template|registered)\w*/i.test(String(err?.error_description ?? ""));
}

const RANK: Record<MessagingVerdict, number> = { AVAILABLE: 0, LIMITED: 1, BLOCKED: 2 };

export function messagingCanSend(health: MetaHealthStatus | null | undefined): MessagingVerdict | null {
  if (!health) return null;
  const top = health.can_send_message as MessagingVerdict | undefined;
  const entities = Array.isArray(health.entities) ? health.entities : [];
  if (!entities.length) return top && top in RANK ? top : null;
  let worst: MessagingVerdict = "AVAILABLE";
  for (const e of entities) {
    const v = e?.can_send_message as MessagingVerdict | undefined;
    if (!v || !(v in RANK) || v === "AVAILABLE") continue;
    const errors = Array.isArray(e.errors) ? e.errors : [];
    if (errors.length && errors.every(isCallingError)) continue;
    if (RANK[v] > RANK[worst]) worst = v;
  }
  return worst;
}

/** The health read without its calling-only errors (for blockers and checks shown to the customer). */
export function withoutCallingErrors(health: MetaHealthStatus | null | undefined): MetaHealthStatus | null {
  if (!health) return null;
  return { ...health, entities: (health.entities ?? []).map((e) => ({ ...e, errors: (e.errors ?? []).filter((x) => !isCallingError(x)) })) };
}
