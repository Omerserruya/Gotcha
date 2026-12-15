/**
 * Reply engine v3: the turn pipeline's shared state (2026-11-23, design doc "פירוט הרכיבים" 3, 4 and 9).
 *
 * Everything here lives in Redis, never in a process, so any number of incoming-worker replicas share it:
 *
 * - The SWITCH. `v3Enabled` is the one rule (services/ai reply-engine/v3/flags.ts uses it too): v3 for EVERY tenant,
 *   unless ENGINE_V3_EXCLUDE lists it ("*" there = off for everyone). Off = the old path, untouched.
 * - One active turn per CONVERSATION: a lock (SET NX PX, renewed while the turn runs, released by its owner only).
 * - A cap of active turns per TENANT: a sorted set of turn ids scored by expiry, so a crashed process's slot
 *   frees itself. The rest wait in the queue.
 * - PENDING inbounds per conversation: every inbound a v3 turn must answer is pushed here; a turn drains the
 *   whole list when it starts, so messages that arrive close together are answered by one turn.
 * - The durable TURN RECORD (a hash per turn): stage, inbound ids, the side-effect flag and the cancel flag.
 *
 * ★ THE CANCEL PROTOCOL. A newer inbound may cancel the running turn only while that turn has produced no side
 *   effect (no tool write, no approval request, no send). Both sides are one Lua script each, so they cannot
 *   interleave: `requestCancel` sets `cancel` unless `sideEffect` is set; `markV3SideEffect` sets `sideEffect`
 *   unless `cancel` is set, and THROWS V3TurnCancelled when it is. The brain calls `markV3SideEffect` before
 *   every write and writes nothing when it throws. A cancelled turn puts its inbound ids back at the head of the
 *   pending list, and the next turn answers all of them.
 */
import { randomUUID } from "crypto";
import { Queue } from "bullmq";
import { getRedis } from "./redis";

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";

export const V3_TURN_QUEUE = "v3-turns";

const idList = (raw: string | undefined) => String(raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
/** On unless this list names the tenant; "*" in it is off for everyone. Unset or empty: on for every tenant. */
export function onUnlessExcluded(tenantId: string, exclude: string | undefined): boolean {
  const ex = idList(exclude);
  return !!tenantId && !ex.includes("*") && !ex.includes(tenantId);
}

/**
 * v3 is the engine of EVERY tenant (2026-11-29, Omer: "כל אחד חדש חייב להיות עם המנוע החדש"): a tenant created
 * tomorrow runs it with no env change. ENGINE_V3_EXCLUDE keeps a tenant on the old engine ("*" = everyone). The old
 * ENGINE_V3_TENANTS list is no longer read.
 */
export function v3Enabled(tenantId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return onUnlessExcluded(tenantId, env.ENGINE_V3_EXCLUDE);
}

/**
 * The v3 turn QUEUE (this pipeline) instead of the inline v3 call: every v3 tenant (2026-11-29, with v3 the
 * default), unless ENGINE_V3_QUEUE_EXCLUDE lists it ("*" = the inline path for everyone). The old
 * ENGINE_V3_QUEUE_TENANTS list is no longer read.
 */
export function v3QueueEnabled(tenantId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return v3Enabled(tenantId, env) && onUnlessExcluded(tenantId, env.ENGINE_V3_QUEUE_EXCLUDE);
}

function bounded(raw: string | undefined, min: number, max: number, fallback: number): number {
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

/** Turns one process runs at once (ENGINE_V3_CONCURRENCY, default 20, 1 to 200). */
export function v3TurnConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  return bounded(env.ENGINE_V3_CONCURRENCY, 1, 200, 20);
}
/** Active turns per tenant across all processes (ENGINE_V3_TENANT_CAP, default 5, 1 to 100). */
export function v3TenantCap(env: NodeJS.ProcessEnv = process.env): number {
  return bounded(env.ENGINE_V3_TENANT_CAP, 1, 100, 5);
}
/** How long an unfinished-looking inbound waits for a follow-up (ENGINE_V3_COALESCE_MS, default 1000, 0 to 3000). */
export function v3CoalesceMs(env: NodeJS.ProcessEnv = process.env): number {
  return bounded(env.ENGINE_V3_COALESCE_MS, 0, 3000, 1000);
}

export const V3_LOCK_TTL_MS = 30_000;
/** Renew well inside the TTL: a turn that stalls one renewal still holds its lock. */
export const V3_RENEW_EVERY_MS = 10_000;
export const V3_TURN_TTL_S = 24 * 3600;
export const V3_PENDING_TTL_MS = 3600_000;
/** How often a running turn reads its cancel flag. */
export const V3_CANCEL_POLL_MS = 200;

const UNFINISHED_MAX_CHARS = 40;

/**
 * An inbound that looks like more is coming: no question mark, short, and not closed by a full stop or "!".
 * An empty body (a photo, a voice note before its caption) is unfinished too. A burst (another inbound already
 * pending for this conversation) is decided by the caller from the pending list.
 */
export function looksUnfinished(body: string | null | undefined): boolean {
  const text = String(body ?? "").trim();
  if (text === "") return true;
  if (/[?？؟]/.test(text)) return false;
  if (/[.!。]$/.test(text)) return false;
  return text.length <= UNFINISHED_MAX_CHARS;
}

// ─── Keys ───────────────────────────────────────────────────

export const v3Keys = {
  lock: (conversationId: string) => `v3:lock:conv:${conversationId}`,
  tenant: (tenantId: string) => `v3:active:tenant:${tenantId}`,
  turn: (turnId: string) => `v3:turn:${turnId}`,
  pending: (conversationId: string) => `v3:pending:conv:${conversationId}`,
  active: (conversationId: string) => `v3:active:conv:${conversationId}`,
  label: (conversationId: string) => `v3:label:conv:${conversationId}`,
};

// ─── The Redis surface used here (ioredis; a fake implements the same in tests) ───

export interface V3Redis {
  set(key: string, value: string, px: "PX", ttl: number, nx: "NX"): Promise<"OK" | null>;
  set(key: string, value: string, px: "PX", ttl: number): Promise<"OK" | null>;
  get(key: string): Promise<string | null>;
  hset(key: string, ...fieldValues: string[]): Promise<number>;
  hgetall(key: string): Promise<Record<string, string>>;
  expire(key: string, seconds: number): Promise<number>;
  pexpire(key: string, ms: number): Promise<number>;
  rpush(key: string, ...values: string[]): Promise<number>;
  zrem(key: string, member: string): Promise<number>;
  zadd(key: string, score: number, member: string): Promise<number | string>;
  zcount(key: string, min: number | string, max: number | string): Promise<number>;
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

const redis = (): V3Redis => getRedis() as unknown as V3Redis;

/** Lua bodies. Exported so the in-memory fake in tests can recognise each one. */
export const V3_SCRIPTS = {
  // KEYS[1]=key ARGV[1]=token ARGV[2]=ttl
  renewIfOwner: `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`,
  // KEYS[1]=key ARGV[1]=token
  deleteIfOwner: `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`,
  // KEYS[1]=zset ARGV[1]=token ARGV[2]=cap ARGV[3]=now ARGV[4]=expiresAt
  tenantSlot: `redis.call("zremrangebyscore", KEYS[1], "-inf", ARGV[3])
if redis.call("zscore", KEYS[1], ARGV[1]) then redis.call("zadd", KEYS[1], ARGV[4], ARGV[1]) return 1 end
if redis.call("zcard", KEYS[1]) < tonumber(ARGV[2]) then redis.call("zadd", KEYS[1], ARGV[4], ARGV[1]) redis.call("pexpire", KEYS[1], 120000) return 1 end
return 0`,
  // KEYS[1]=zset ARGV[1]=token ARGV[2]=expiresAt
  tenantRenew: `if redis.call("zscore", KEYS[1], ARGV[1]) then redis.call("zadd", KEYS[1], ARGV[2], ARGV[1]) redis.call("pexpire", KEYS[1], 120000) return 1 end return 0`,
  // KEYS[1]=pending list
  drain: `local v = redis.call("lrange", KEYS[1], 0, -1) redis.call("del", KEYS[1]) return v`,
  // KEYS[1]=pending list ARGV=ids oldest first; ARGV[#ARGV]=ttl
  restore: `for i = #ARGV - 1, 1, -1 do redis.call("lpush", KEYS[1], ARGV[i]) end redis.call("pexpire", KEYS[1], ARGV[#ARGV]) return redis.call("llen", KEYS[1])`,
  // KEYS[1]=active pointer -> "none" | "committed" | "cancelled" ; ARGV[1]=turn key prefix
  requestCancel: `local id = redis.call("get", KEYS[1])
if not id then return "none" end
local t = ARGV[1] .. id
if redis.call("hget", t, "sideEffect") then return "committed" end
redis.call("hset", t, "cancel", "1")
return "cancelled"`,
  // KEYS[1]=turn hash ARGV[1]=kind ARGV[2]=at -> 1 marked, 0 the turn was cancelled first
  markSideEffect: `if redis.call("hget", KEYS[1], "cancel") == "1" then return 0 end
if not redis.call("hget", KEYS[1], "sideEffect") then redis.call("hset", KEYS[1], "sideEffect", ARGV[1], "sideEffectAt", ARGV[2]) end
return 1`,
} as const;

// ─── Conversation lock ──────────────────────────────────────

export async function acquireConversationLock(conversationId: string, token: string, r: V3Redis = redis(), ttlMs = V3_LOCK_TTL_MS): Promise<boolean> {
  return (await r.set(v3Keys.lock(conversationId), token, "PX", ttlMs, "NX")) === "OK";
}
export async function renewConversationLock(conversationId: string, token: string, r: V3Redis = redis(), ttlMs = V3_LOCK_TTL_MS): Promise<boolean> {
  return Number(await r.eval(V3_SCRIPTS.renewIfOwner, 1, v3Keys.lock(conversationId), token, ttlMs)) === 1;
}
export async function releaseConversationLock(conversationId: string, token: string, r: V3Redis = redis()): Promise<boolean> {
  return Number(await r.eval(V3_SCRIPTS.deleteIfOwner, 1, v3Keys.lock(conversationId), token)) === 1;
}

// ─── Tenant fairness ────────────────────────────────────────

export async function acquireTenantSlot(tenantId: string, token: string, cap = v3TenantCap(), r: V3Redis = redis(), now = Date.now(), ttlMs = V3_LOCK_TTL_MS): Promise<boolean> {
  return Number(await r.eval(V3_SCRIPTS.tenantSlot, 1, v3Keys.tenant(tenantId), token, cap, now, now + ttlMs)) === 1;
}
export async function renewTenantSlot(tenantId: string, token: string, r: V3Redis = redis(), now = Date.now(), ttlMs = V3_LOCK_TTL_MS): Promise<boolean> {
  return Number(await r.eval(V3_SCRIPTS.tenantRenew, 1, v3Keys.tenant(tenantId), token, now + ttlMs)) === 1;
}
export async function releaseTenantSlot(tenantId: string, token: string, r: V3Redis = redis()): Promise<void> {
  await r.zrem(v3Keys.tenant(tenantId), token);
}

// ─── Pending inbounds ───────────────────────────────────────

/** Adds one inbound for the conversation's next turn. Returns how many are now pending. */
export async function pushPendingInbound(conversationId: string, messageId: string, r: V3Redis = redis()): Promise<number> {
  const n = await r.rpush(v3Keys.pending(conversationId), messageId);
  await r.pexpire(v3Keys.pending(conversationId), V3_PENDING_TTL_MS);
  return n;
}
/** Takes every pending inbound, oldest first, in one step. */
export async function drainPendingInbounds(conversationId: string, r: V3Redis = redis()): Promise<string[]> {
  const v = await r.eval(V3_SCRIPTS.drain, 1, v3Keys.pending(conversationId));
  return Array.isArray(v) ? v.map(String) : [];
}
/** Puts a cancelled turn's inbounds back IN FRONT of anything that arrived since, order kept. */
export async function restorePendingInbounds(conversationId: string, ids: readonly string[], r: V3Redis = redis()): Promise<void> {
  if (ids.length === 0) return;
  await r.eval(V3_SCRIPTS.restore, 1, v3Keys.pending(conversationId), ...ids, V3_PENDING_TTL_MS);
}

// ─── Inbounds still on their way in ─────────────────────────

/**
 * An inbound is IN FLIGHT from the moment incoming-worker takes its job until it reaches the pending list
 * (or is dropped). The steps between can take seconds (relevance labelling took 1.9 s and 3.5 s on dev,
 * 2026-11-23), longer than any coalescing wait counted from the dispatch. A turn about to start waits while
 * another inbound of the same customer is in flight, up to v3InflightMaxMs from its own enqueue, so a burst
 * is answered once. Keyed by what the inbound job knows before a conversation exists: tenant, channel
 * account and the customer's id on the channel (conversation.customerExternalId).
 */
export const V3_INFLIGHT_TTL_MS = 15_000;
export const V3_INFLIGHT_RETRY_MS = 200;

export function v3InflightKey(tenantId: string, channelAccountId: string, customerExternalId: string): string {
  return `v3:inflight:${tenantId}:${channelAccountId}:${customerExternalId}`;
}
/** How long a turn waits for in-flight inbounds (ENGINE_V3_INFLIGHT_MAX_MS, default 6000, 0 to 15000). */
export function v3InflightMaxMs(env: NodeJS.ProcessEnv = process.env): number {
  return bounded(env.ENGINE_V3_INFLIGHT_MAX_MS, 0, 15_000, 6000);
}
export async function markInboundInflight(key: string, member: string, r: V3Redis = redis(), now = Date.now()): Promise<void> {
  await r.zadd(key, now + V3_INFLIGHT_TTL_MS, member);
  await r.pexpire(key, V3_INFLIGHT_TTL_MS * 2);
}
export async function clearInboundInflight(key: string, member: string, r: V3Redis = redis()): Promise<void> {
  await r.zrem(key, member);
}
/** Inbounds still in flight (an entry past its TTL, from a crashed job, no longer counts). */
export async function countInboundInflight(key: string, r: V3Redis = redis(), now = Date.now()): Promise<number> {
  return Number(await r.zcount(key, `(${now}`, "+inf"));
}

// ─── The turn record ────────────────────────────────────────

export type V3TurnStage = "queued" | "started" | "brain" | "outbox" | "handoff" | "done" | "cancelled" | "failed";
export type V3SideEffect = "tool_write" | "approval" | "send";

export interface V3TurnRecord {
  turnId: string;
  tenantId: string;
  conversationId: string;
  inboundIds: string[];
  stage: V3TurnStage;
  sideEffect: V3SideEffect | null;
  cancel: boolean;
  /** The conversation's relevance label came back hidden: the turn wrote nothing and says nothing. */
  hidden: boolean;
  createdAt: number;
}

export function newTurnId(): string {
  return randomUUID();
}

export async function createTurnRecord(rec: { turnId: string; tenantId: string; conversationId: string; inboundIds: readonly string[] }, r: V3Redis = redis(), now = Date.now()): Promise<void> {
  const key = v3Keys.turn(rec.turnId);
  await r.hset(key, "turnId", rec.turnId, "tenantId", rec.tenantId, "conversationId", rec.conversationId, "inboundIds", JSON.stringify(rec.inboundIds), "stage", "started", "createdAt", String(now));
  await r.expire(key, V3_TURN_TTL_S);
}

export async function setTurnStage(turnId: string, stage: V3TurnStage, r: V3Redis = redis(), now = Date.now()): Promise<void> {
  await r.hset(v3Keys.turn(turnId), "stage", stage, `at.${stage}`, String(now));
}

export async function readTurnRecord(turnId: string, r: V3Redis = redis()): Promise<V3TurnRecord | null> {
  const h = await r.hgetall(v3Keys.turn(turnId));
  if (!h || !h.turnId) return null;
  let inboundIds: string[] = [];
  try {
    const parsed = JSON.parse(h.inboundIds ?? "[]");
    if (Array.isArray(parsed)) inboundIds = parsed.map(String);
  } catch {
    inboundIds = [];
  }
  return {
    turnId: h.turnId,
    tenantId: h.tenantId ?? "",
    conversationId: h.conversationId ?? "",
    inboundIds,
    stage: (h.stage as V3TurnStage) ?? "started",
    sideEffect: (h.sideEffect as V3SideEffect) ?? null,
    cancel: h.cancel === "1",
    hidden: h.hidden === "1",
    createdAt: Number(h.createdAt) || 0,
  };
}

/** The conversation's running turn, for a newer inbound to find (set under the lock). */
export async function setActiveTurn(conversationId: string, turnId: string, r: V3Redis = redis(), ttlMs = V3_LOCK_TTL_MS * 4): Promise<void> {
  await r.set(v3Keys.active(conversationId), turnId, "PX", ttlMs);
}
export async function readActiveTurn(conversationId: string, r: V3Redis = redis()): Promise<string | null> {
  return r.get(v3Keys.active(conversationId));
}
export async function clearActiveTurn(conversationId: string, turnId: string, r: V3Redis = redis()): Promise<void> {
  await r.eval(V3_SCRIPTS.deleteIfOwner, 1, v3Keys.active(conversationId), turnId);
}

export class V3TurnCancelled extends Error {
  readonly code = "v3_turn_cancelled";
  constructor(readonly turnId: string) {
    super(`v3 turn ${turnId} was cancelled by a newer message; nothing may be written`);
    this.name = "V3TurnCancelled";
  }
}

/** The relevance label came back hidden (personal, notice, marketing...): write nothing, say nothing. */
export class V3TurnHidden extends V3TurnCancelled {
  constructor(turnId: string) {
    super(turnId);
    this.name = "V3TurnHidden";
    this.message = `v3 turn ${turnId}: the conversation is labelled hidden; nothing may be written`;
  }
}

// ─── The relevance label, when it is still being made ──────

/**
 * On the v3 queue path the inbound does not wait for its relevance label (it took 1.9 to 3.5 s on dev):
 * incoming-worker writes "pending" here and starts the turn, and writes "hidden" or "shown" when the label
 * lands. markV3SideEffect waits for a pending label before the first write, and refuses if it is hidden.
 * Absent = nothing pending (a stored label, or one decided before dispatch): no wait.
 */
export type V3LabelState = "pending" | "hidden" | "shown";
export const V3_LABEL_TTL_MS = 60_000;
/** The longest a write waits for a pending label (the classifier's own limit is 8 s on a new conversation). */
export const V3_LABEL_WAIT_MS = 9000;
export const V3_LABEL_POLL_MS = 100;

export async function setV3Label(conversationId: string, state: V3LabelState, r: V3Redis = redis()): Promise<void> {
  await r.set(v3Keys.label(conversationId), state, "PX", V3_LABEL_TTL_MS);
}
export async function readV3Label(conversationId: string, r: V3Redis = redis()): Promise<V3LabelState | null> {
  const v = await r.get(v3Keys.label(conversationId));
  return v === "pending" || v === "hidden" || v === "shown" ? v : null;
}
/** Waits while the label is pending. "pending" back means it was still not made in time: treated as shown, as today's timeout is. */
export async function awaitV3Label(
  conversationId: string,
  opts: { r?: V3Redis; maxMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<V3LabelState | null> {
  const r = opts.r ?? redis();
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
  const until = now() + (opts.maxMs ?? V3_LABEL_WAIT_MS);
  let state = await readV3Label(conversationId, r);
  while (state === "pending" && now() < until) {
    await sleep(opts.pollMs ?? V3_LABEL_POLL_MS);
    state = await readV3Label(conversationId, r);
  }
  return state;
}

/**
 * ★ The brain calls this, and awaits it, BEFORE every write: a tool that changes something, an approval request.
 * From then on the turn is committed: a newer inbound no longer cancels it, a follow-up turn answers it.
 * Throws V3TurnCancelled when a newer inbound cancelled the turn first: then write NOTHING and return.
 * Throws V3TurnHidden (a V3TurnCancelled) when the conversation's relevance label, waited for here while it
 * is pending, came back hidden: write nothing either.
 */
export async function markV3SideEffect(turnId: string, kind: V3SideEffect, r: V3Redis = redis(), now = Date.now(), labelWait: Parameters<typeof awaitV3Label>[1] = {}): Promise<void> {
  const conversationId = (await r.hgetall(v3Keys.turn(turnId)))?.conversationId;
  if (conversationId) {
    const label = await awaitV3Label(conversationId, { r, ...labelWait });
    if (label === "hidden") {
      await r.hset(v3Keys.turn(turnId), "hidden", "1");
      throw new V3TurnHidden(turnId);
    }
  }
  const ok = Number(await r.eval(V3_SCRIPTS.markSideEffect, 1, v3Keys.turn(turnId), kind, String(now)));
  if (ok !== 1) throw new V3TurnCancelled(turnId);
}

/** A newer inbound asks the running turn to stop: "cancelled", "committed" (it has a side effect), or "none". */
export async function requestCancel(conversationId: string, r: V3Redis = redis()): Promise<"cancelled" | "committed" | "none"> {
  const v = String(await r.eval(V3_SCRIPTS.requestCancel, 1, v3Keys.active(conversationId), "v3:turn:"));
  return v === "cancelled" || v === "committed" ? v : "none";
}

// ─── The queue ──────────────────────────────────────────────

export interface V3TurnJob {
  tenantId: string;
  conversationId: string;
  aiAgentId: string;
  /** The inbound that enqueued this job. The turn answers every pending inbound, this one included. */
  messageId: string;
  /** When the inbound was enqueued (ms), for stageMs.queue. */
  enqueuedAt: number;
  /** First time this job found the conversation locked (ms), for stageMs.lock. */
  lockWaitFrom?: number;
  /** v3InflightKey of this conversation's customer: the turn waits while another inbound is in flight. */
  inflightKey?: string;
  /** A turn the brain aborted without being asked is tried once more (then a person takes it). */
  retries?: number;
  /** Tries so far while the ai service was not reached (transport failure); a person takes it after the last. */
  unreachable?: number;
  /** Follow-ups left by cancelled turns in a row (incoming-worker v3-turn.worker). */
  followUps?: number;
  startSkillId?: string | null;
}

let queue: Queue<V3TurnJob> | null = null;
export function v3TurnQueue(): Queue<V3TurnJob> {
  if (!queue) queue = new Queue<V3TurnJob>(V3_TURN_QUEUE, { connection: { url: REDIS_URL } });
  return queue;
}

// ─── The outbox ─────────────────────────────────────────────

/**
 * A v3 reply is written FIRST as a PENDING outbound Message (the durable outbox record), then sent by
 * outgoing-worker under this job name. The job id is the dedupe key: one send per turn and part, so a turn
 * that enqueues twice (a retry after a crash) adds nothing, and the worker skips a row that already has a
 * provider id.
 */
export const V3_SEND_JOB = "v3-reply";
export const V3_SEND_ATTEMPTS = 5;
export const V3_SEND_BACKOFF_MS = 2000;

export function v3SendJobId(turnId: string, part = 0): string {
  return `v3-send-${turnId}-${part}`;
}

export function v3SendJobOptions(turnId: string, part = 0) {
  return {
    jobId: v3SendJobId(turnId, part),
    attempts: V3_SEND_ATTEMPTS,
    backoff: { type: "exponential" as const, delay: V3_SEND_BACKOFF_MS },
    removeOnComplete: 1000,
    removeOnFail: 1000,
  };
}
