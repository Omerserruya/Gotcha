import { prisma as defaultPrisma } from "@chatcenter/shared";

/**
 * Is a WhatsApp Business app echo an AUTOMATIC message (the app's away or
 * greeting message), not the owner typing? (prod Alea 2026-11-23)
 *
 * Alea's app answers every message out of hours with a 210-char away message.
 * Meta echoes it like anything typed on the phone (smb_message_echoes carries
 * no automated/away/greeting marker: checked on 27 raw prod payloads), so the
 * echo took the conversation over: human, handed over, assigned to the owner,
 * no AI reply, no alert, and the customer waited until morning. Through the 24h
 * owner-recent rule it also made the NEXT conversation human-owned.
 *
 * The one signal that holds: an app answers within seconds of the customer's
 * message, a person does not. Automatic means BOTH:
 *   - it lands within AUTO_ECHO_WINDOW_MS of a customer inbound (before or
 *     after it: Meta can deliver the echo first);
 *   - nobody on the business side wrote in that conversation before (no app
 *     echo, no handover to a person, not human-owned now).
 * A repeated text is NOT a signal on its own: GOTCHA's and Smoovee's people
 * send the same templates and quick replies as first messages (prod Q1,
 * 2026-11-24), and those must still take over.
 *
 * 8 s, not 3: the inbound row's createdAt is our receive time, the echo's is
 * Meta's (whole seconds).
 */
export const AUTO_ECHO_WINDOW_MS = 8_000;
/**
 * How long an echo waits for the inbound it may be answering, past its own
 * timestamp. A new customer (no conversation yet): the whole window, since the
 * echo of the app's greeting can come before the first message is stored. An
 * existing conversation: 3 s only, because while the echo waits nothing has
 * stopped the AI, and a person's phone reply must take over quickly.
 */
export const AUTO_ECHO_WAIT_MS = AUTO_ECHO_WINDOW_MS;
export const AUTO_ECHO_WAIT_EXISTING_MS = 3_000;
const POLL_MS = 1_000;

export const AUTO_ECHO_SOURCE = "whatsapp_business_app_auto";

type Db = {
  message: { findFirst: (args: any) => Promise<any> };
  conversationHandover?: { findFirst: (args: any) => Promise<any> };
};

export interface EchoScope {
  tenantId: string;
  channel: string;
  customerExternalId: string;
  accountScope?: Record<string, unknown>;
}

/** The customer's inbound message within the window around the echo, or null. */
export async function inboundNear(scope: EchoScope, echoAt: Date, db: Db = defaultPrisma as any): Promise<{ id: string; conversationId: string } | null> {
  return db.message.findFirst({
    where: {
      tenantId: scope.tenantId,
      channel: scope.channel,
      direction: "INBOUND",
      messageType: { not: "system" },
      createdAt: { gte: new Date(echoAt.getTime() - AUTO_ECHO_WINDOW_MS), lte: new Date(echoAt.getTime() + AUTO_ECHO_WINDOW_MS) },
      conversation: { customerExternalId: scope.customerExternalId, ...(scope.accountScope ?? {}) },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, conversationId: true },
  });
}

/**
 * Wait (bounded) for the inbound an automatic echo would be answering, when the
 * echo came first. Returns the inbound or null once the window has passed.
 */
export async function awaitInboundNear(
  scope: EchoScope,
  echoAt: Date,
  opts: { db?: Db; now?: () => number; sleep?: (ms: number) => Promise<void>; maxWaitMs?: number } = {},
): Promise<{ id: string; conversationId: string } | null> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = echoAt.getTime() + (opts.maxWaitMs ?? AUTO_ECHO_WAIT_MS);
  for (;;) {
    const found = await inboundNear(scope, echoAt, opts.db);
    if (found || now() >= deadline) return found ?? null;
    await sleep(Math.min(POLL_MS, Math.max(0, deadline - now())));
  }
}

/** A business-side person already wrote in this conversation (an app echo before this one, or any move to a person). */
export async function personWroteBefore(
  conversation: { id: string; isHandedOver?: boolean | null; assignedAgentId?: string | null; handledBy?: string | null },
  echoAt: Date,
  db: Db = defaultPrisma as any,
): Promise<boolean> {
  if (conversation.isHandedOver || conversation.assignedAgentId || conversation.handledBy === "human") return true;
  const echo = await db.message.findFirst({
    where: {
      conversationId: conversation.id,
      direction: "OUTBOUND",
      createdAt: { lt: echoAt },
      metadata: { path: ["source"], equals: "whatsapp_business_app" },
    },
    select: { id: true },
  });
  if (echo) return true;
  const moved = await db.conversationHandover?.findFirst({ where: { conversationId: conversation.id, toHandler: "human" }, select: { id: true } });
  return !!moved;
}
