/**
 * Ringing the mobile app for an incoming call.
 *
 * The app registers its push binding with Twilio itself, under the identity
 * mobile_<userId> (a token minted with the line's Push Credential). The
 * platform keeps only a VoiceAppDevice row per signed-in install, so it
 * knows whom it may dial.
 *
 * When an IN_PLATFORM call rings, the customer waits in the conference as
 * before and the browsers get the ringing event as before. Next to that,
 * every target user with a device gets one REST call to
 * client:mobile_<userId>; Twilio delivers it to the app by push. The call
 * carries custom parameters in the `To` query string (Twilio hands them to
 * the app as CallInvite.customParameters), because a killed app has to show
 * the ring before it can reach the network.
 *
 * Answering in the app makes Twilio fetch /api/voice/incoming/app-answer,
 * which claims the call for that user and joins the conference. Every
 * other leg of the same call is cancelled once someone answers (app or
 * browser) or the call ends, so the other phones stop ringing.
 *
 * Legs are tracked in Redis only: they live for a minute and a missed
 * cancel costs at most one ring that times out by itself.
 */
import { prisma, claimIncomingCall } from "@chatcenter/shared";
import type { Logger } from "./logger";
import type { MobilePlatform, VoiceProvider } from "../providers/voice-provider";

export const APP_IDENTITY_PREFIX = "mobile_";
/** Longest an app leg rings, in seconds. */
export const APP_RING_SECONDS = 60;
const LEGS_TTL_SECONDS = 600;
const LEG_LOOKUP_TTL_SECONDS = 3600;

export function appIdentity(userId: string): string {
  return `${APP_IDENTITY_PREFIX}${userId}`;
}

export function parseMobilePlatform(raw: unknown): MobilePlatform | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  return v === "ios" || v === "android" ? v : null;
}

const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{8,200}$/;
export function isValidDeviceId(raw: unknown): raw is string {
  return typeof raw === "string" && DEVICE_ID_RE.test(raw);
}

/** The few Redis calls this module makes; ioredis satisfies it. */
export interface LegStore {
  hset(key: string, field: string, value: string): Promise<unknown>;
  hgetall(key: string): Promise<Record<string, string>>;
  hdel(key: string, ...fields: string[]): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
  set(key: string, value: string, mode: "EX", seconds: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
}

const legsKey = (sessionId: string) => `voice:applegs:${sessionId}`;
const legKey = (callSid: string) => `voice:appleg:${callSid}`;

export interface AppLeg {
  sessionId: string;
  userId: string;
  tenantId: string;
}

export type RingScope =
  | { kind: "users"; userIds: string[] }
  | { kind: "department"; departmentId: string }
  | { kind: "tenant" };

/**
 * Users in scope who have a registered app device in this tenant, are
 * active, and are not already on a live call.
 */
export async function appRingTargets(tenantId: string, scope: RingScope): Promise<string[]> {
  let candidateIds: string[] | null = null;
  if (scope.kind === "users") {
    candidateIds = scope.userIds.filter(Boolean);
    if (candidateIds.length === 0) return [];
  } else if (scope.kind === "department") {
    const members = await prisma.departmentMember.findMany({
      where: { tenantId, departmentId: scope.departmentId },
      select: { userId: true },
    });
    candidateIds = members.map((m) => m.userId);
    if (candidateIds.length === 0) return [];
  }

  const devices = await prisma.voiceAppDevice.findMany({
    where: { tenantId, ...(candidateIds ? { userId: { in: candidateIds } } : {}) },
    select: { userId: true },
  });
  const withDevice = Array.from(new Set(devices.map((d) => d.userId)));
  if (withDevice.length === 0) return [];

  const active = await prisma.user.findMany({
    where: { id: { in: withDevice }, isActive: true },
    select: { id: true },
  });
  const activeIds = active.map((u) => u.id);
  if (activeIds.length === 0) return [];

  const busy = await prisma.voiceCallSession.findMany({
    where: { assignedAgentId: { in: activeIds }, state: { in: ["CONNECTING", "ACTIVE", "HOLD"] } },
    select: { assignedAgentId: true },
  });
  const busyIds = new Set(busy.map((b) => b.assignedAgentId));
  return activeIds.filter((id) => !busyIds.has(id));
}

/** The name the business already knows this number by, if any. */
export async function knownCustomerName(tenantId: string, customerNumber: string): Promise<string | null> {
  if (!customerNumber || customerNumber === "unknown") return null;
  const row = await prisma.conversation.findFirst({
    where: { tenantId, customerExternalId: customerNumber, customerName: { not: null } },
    orderBy: { lastMessageAt: "desc" },
    select: { customerName: true },
  }).catch(() => null);
  const name = row?.customerName?.trim();
  return name ? name.slice(0, 80) : null;
}

/** client:mobile_<userId>?sessionId=..., the params arrive as CallInvite.customParameters. */
export function appDialTarget(userId: string, params: Record<string, string | null | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v) qs.set(k, v);
  }
  const q = qs.toString();
  return `client:${appIdentity(userId)}${q ? `?${q}` : ""}`;
}

export interface RingAppsInput {
  redis: LegStore;
  provider: VoiceProvider;
  logger: Logger;
  publicBaseUrl: string;
  tenantId: string;
  sessionId: string;
  conversationId: string;
  customerNumber: string;
  lineName: string | null;
  scope: RingScope;
}

/**
 * Dial the app of every target user in scope who is not ringing yet for
 * this call. Never throws: a failed leg is logged and the rest still ring.
 * Returns the users dialed.
 */
export async function ringAppDevices(input: RingAppsInput): Promise<string[]> {
  const { redis, provider, logger, sessionId, tenantId } = input;
  let targets: string[];
  try {
    targets = await appRingTargets(tenantId, input.scope);
  } catch (err) {
    logger.warn({ err, sessionId }, "app-ring: target lookup failed");
    return [];
  }
  if (targets.length === 0) return [];

  const existing = await redis.hgetall(legsKey(sessionId)).catch(() => ({} as Record<string, string>));
  const alreadyRinging = new Set(Object.values(existing ?? {}));
  const fresh = targets.filter((u) => !alreadyRinging.has(u));
  if (fresh.length === 0) return [];

  const customerName = await knownCustomerName(tenantId, input.customerNumber);
  const twimlUrl = (userId: string) =>
    `${input.publicBaseUrl}/api/voice/incoming/app-answer?sessionId=${encodeURIComponent(sessionId)}&userId=${encodeURIComponent(userId)}`;
  const customerFrom = input.customerNumber.startsWith("+") ? input.customerNumber : "";
  const fallbackFrom = provider.callerId ?? "";

  const dialed: string[] = [];
  for (const userId of fresh) {
    const to = appDialTarget(userId, {
      sessionId,
      conversationId: input.conversationId,
      customerName,
      lineName: input.lineName,
    });
    const froms = Array.from(new Set([customerFrom, fallbackFrom].filter(Boolean)));
    if (froms.length === 0) {
      logger.warn({ sessionId }, "app-ring: no caller id to dial from");
      return dialed;
    }
    for (const from of froms) {
      try {
        const { callSid } = await provider.placeOutboundCall({
          to,
          from,
          twimlUrl: twimlUrl(userId),
          timeoutSeconds: APP_RING_SECONDS,
        });
        await redis.hset(legsKey(sessionId), callSid, userId);
        await redis.expire(legsKey(sessionId), LEGS_TTL_SECONDS);
        const leg: AppLeg = { sessionId, userId, tenantId };
        await redis.set(legKey(callSid), JSON.stringify(leg), "EX", LEG_LOOKUP_TTL_SECONDS);
        dialed.push(userId);
        break;
      } catch (err) {
        logger.warn({ err, sessionId, userId }, "app-ring: dial failed");
      }
    }
  }
  if (dialed.length) logger.info({ sessionId, users: dialed.length }, "app-ring: app legs dialed");
  return dialed;
}

/**
 * Stop every app leg of this call except `exceptCallSid` (the leg that
 * answered). Idempotent; never throws.
 */
export async function cancelAppLegs(input: {
  redis: LegStore;
  provider: VoiceProvider;
  logger: Logger;
  sessionId: string;
  exceptCallSid?: string;
}): Promise<number> {
  const { redis, provider, logger, sessionId } = input;
  let legs: Record<string, string>;
  try {
    legs = (await redis.hgetall(legsKey(sessionId))) ?? {};
  } catch (err) {
    logger.warn({ err, sessionId }, "app-ring: leg lookup failed");
    return 0;
  }
  const toCancel = Object.keys(legs).filter((sid) => sid !== input.exceptCallSid);
  if (toCancel.length === 0) return 0;
  await redis.hdel(legsKey(sessionId), ...toCancel).catch(() => undefined);
  let n = 0;
  for (const callSid of toCancel) {
    try {
      await provider.endCall({ callSid });
      n += 1;
    } catch (err) {
      logger.warn({ err, sessionId, callSid }, "app-ring: cancel failed");
    }
  }
  if (n) logger.info({ sessionId, cancelled: n }, "app-ring: app legs cancelled");
  return n;
}

export async function lookupAppLeg(redis: LegStore, callSid: string): Promise<AppLeg | null> {
  const raw = await redis.get(legKey(callSid)).catch(() => null);
  if (!raw) return null;
  try {
    const leg = JSON.parse(raw) as AppLeg;
    return leg && leg.sessionId && leg.userId ? leg : null;
  } catch {
    return null;
  }
}

export type AppClaimOutcome =
  | { ok: true }
  | { ok: false; reason: "wrong_leg" | "not_ringing" | "already_claimed" | "agent_busy" | "claim_failed" };

/**
 * The app leg was answered: claim the call for its user. The leg must be
 * the one dialed for this user (its To is client:mobile_<userId>, and when
 * Redis still knows the leg, it belongs to this call and user). On success
 * every other app leg of the call is cancelled.
 */
export async function claimForApp(input: {
  redis: LegStore;
  provider: VoiceProvider;
  logger: Logger;
  sessionId: string;
  userId: string;
  legCallSid: string;
  to: string;
}): Promise<AppClaimOutcome> {
  const { sessionId, userId } = input;
  const toIdentity = input.to.split("?")[0];
  if (toIdentity !== `client:${appIdentity(userId)}`) return { ok: false, reason: "wrong_leg" };
  if (input.legCallSid) {
    const leg = await lookupAppLeg(input.redis, input.legCallSid);
    if (leg && (leg.sessionId !== sessionId || leg.userId !== userId)) return { ok: false, reason: "wrong_leg" };
  }
  let result: Awaited<ReturnType<typeof claimIncomingCall>>;
  try {
    result = await claimIncomingCall(sessionId, userId);
  } catch (err) {
    input.logger.error({ err, sessionId }, "app-ring: claim threw");
    return { ok: false, reason: "claim_failed" };
  }
  if (!result.ok) {
    const reason = result.reason === "already_claimed" || result.reason === "agent_busy" ? result.reason : "not_ringing";
    return { ok: false, reason };
  }
  await cancelAppLegs({
    redis: input.redis,
    provider: input.provider,
    logger: input.logger,
    sessionId,
    exceptCallSid: input.legCallSid || undefined,
  });
  return { ok: true };
}
