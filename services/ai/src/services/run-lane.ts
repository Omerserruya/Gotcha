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

/**
 * Provider calls that no one is waiting on (2026-12-15, Support's audit: an import's customer lookups and the
 * per-inbound CRM identity link took a store's whole rate budget, and the bot's own search_products and
 * update_customer were refused). Inside this scope the adapter limiter keeps a share of the budget for live calls
 * and makes these wait for it, never refuse.
 */
export const adapterBackgroundLane = new AsyncLocalStorage<{ reason: string }>();
export const inBackgroundLane = <T>(reason: string, fn: () => Promise<T>): Promise<T> => adapterBackgroundLane.run({ reason }, fn);
export const isBackgroundLane = (): boolean => !!adapterBackgroundLane.getStore();
