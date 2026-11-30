/**
 * Which run a call belongs to, for code that must not import ai.service (the audit writers): the same
 * AsyncLocalStorage ai.service exports as platformPaidScope, held here so both see one instance.
 */
import { AsyncLocalStorage } from "async_hooks";

export const platformPaidScope = new AsyncLocalStorage<{ reason: string }>();

/**
 * The audit tag of a replay (2026-11-30: a replay's adapter.ok/err and ai.responded rows landed in the real tenant's
 * audit log, indistinguishable from live turns). Spread into an audit row's metadata: { lane: "replay" } or nothing.
 */
export const auditLaneTag = (): { lane?: "replay" } => (platformPaidScope.getStore()?.reason === "reply_engine_replay" ? { lane: "replay" } : {});
