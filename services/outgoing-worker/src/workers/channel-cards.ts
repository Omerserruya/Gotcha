/**
 * Product cards on Instagram, Messenger and WhatsApp (Instagram plan, cards, 2026-12-14; WhatsApp: cta_url, up to 3): the carousel a v3 reply's card row
 * carries (metadata.channelCards, built in services/ai from the store's live read) goes to the person on the channel.
 *
 * Called by v3-outbox right after it wrote the card row, so after the reply was delivered and passed the ownership
 * gate, inside the reply window the reply itself just used. One try, never retried (the reply is already out; a
 * second carousel would be worse than none): delivered, the row gets Meta's message id; not, the row is FAILED with
 * the reason. Never throws, never undoes the reply.
 */
import { prisma, getOutboundAdapter, decryptCredentials, lastInboundAtForRecipient, replyWindowFor, type ProductCardElement } from "@chatcenter/shared";

export const CHANNEL_CARD_CHANNELS: ReadonlySet<string> = new Set(["INSTAGRAM", "MESSENGER", "WHATSAPP"]);

export interface ChannelCardsJob { tenantId: string; channel: string; channelAccountId: string; recipientExternalId?: string | null; turnId?: string | null }

export interface ChannelCardsDeps {
  db?: any;
  adapterFor?: (channel: string) => any;
  /** The customer's last inbound message on this number (WhatsApp's 24-hour window). */
  lastInbound?: (job: ChannelCardsJob) => Promise<Date | null>;
  now?: () => Date;
}

/** The carousel on a card row, or null. */
export function channelCardsOf(metadata: unknown): ProductCardElement[] | null {
  const c = (metadata as Record<string, unknown> | null)?.channelCards;
  return Array.isArray(c) && c.length ? (c as ProductCardElement[]) : null;
}

export type ChannelCardsOutcome = "sent" | "not_sent" | "skipped";

export async function sendChannelCards(job: ChannelCardsJob, rowId: string, cards: ProductCardElement[], deps: ChannelCardsDeps = {}): Promise<ChannelCardsOutcome> {
  const db = deps.db ?? prisma;
  if (!CHANNEL_CARD_CHANNELS.has(String(job.channel)) || !cards?.length) return "skipped";
  const fail = async (why: string): Promise<ChannelCardsOutcome> => {
    console.warn(`[channel-cards] turn=${job.turnId ?? "-"} row=${rowId} ${job.channel}: product cards not sent (${why})`);
    await db.message.update({ where: { id: rowId }, data: { status: "FAILED", errorMessage: `Product cards not sent: ${why}` } }).catch(() => null);
    return "not_sent";
  };
  try {
    if (!job.recipientExternalId) return fail("no recipient");
    const account = await db.channelAccount.findFirst({ where: { id: job.channelAccountId, tenantId: job.tenantId }, select: { credentials: true, externalId: true, isActive: true } });
    if (!account || account.isActive === false) return fail("channel account missing or off");
    // WhatsApp (2026-12-14): cards are free-form, so only inside the 24-hour window. Past it WhatsApp takes only an
    // approved template, and a text with the links would be refused the same way, so nothing is sent. The reply
    // these cards follow was just delivered, so the window is normally open; this is the guard, read again here.
    if (job.channel === "WHATSAPP") {
      const last = await (deps.lastInbound
        ? deps.lastInbound(job)
        : lastInboundAtForRecipient({ tenantId: job.tenantId, channel: job.channel, channelAccountId: job.channelAccountId, customerExternalId: job.recipientExternalId }));
      if (!replyWindowFor("WHATSAPP", last, deps.now ? deps.now() : new Date()).open) return fail("the 24-hour WhatsApp window is closed");
    }
    const adapter = deps.adapterFor ? deps.adapterFor(job.channel) : getOutboundAdapter(job.channel as any);
    if (typeof adapter?.sendProductCards !== "function") return fail("the channel has no product cards");
    const raw = account.credentials;
    const credentials = typeof raw === "string" ? decryptCredentials(raw) : raw;
    const id = await adapter.sendProductCards(credentials, account.externalId, job.recipientExternalId, cards);
    if (!id) return fail("Meta refused or nothing to send");
    await db.message.update({ where: { id: rowId }, data: { externalMessageId: String(id) } }).catch(() => null);
    return "sent";
  } catch (err: any) {
    return fail(String(err?.message ?? err).slice(0, 120));
  }
}
