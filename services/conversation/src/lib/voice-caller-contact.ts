/**
 * A caller lands on a customer card (2026-12-14, Omer's timeline). A call is a VOICE conversation keyed by the
 * caller's number, and nothing ever made a contact for it: on prod none of the calls had one, so a caller who only
 * ever phoned had no card at all.
 *
 * At the end of every call (the ai post-call worker calls this through /internal/voice/caller-contact):
 *   1. the person we already know by that phone wins: a contact whose phone column, or whose WhatsApp / VOICE id, is
 *      that number in any stored form ("+9725...", "9725...", "05..."). No duplicate is made;
 *   2. otherwise a VOICE contact keyed by the E.164 number (the conversation's own id, so the card's scope finds the
 *      call directly), its phone set, and a personId shared with any same-phone sibling (unifyContact);
 *   3. the call's sessions are linked to it (voice_call_sessions.customer_id, the column the call screens read).
 * A withheld or non-phone number makes nothing. Never throws: a failure costs the card, never the call.
 */
import { prisma, unifyContact } from "@chatcenter/shared";
import { callNumberForms } from "./person-calls";

const PHONE_ID_CHANNELS = ["WHATSAPP", "VOICE"];

export interface VoiceCallerOutcome {
  contactId: string;
  created: boolean;
  linkedSessions: number;
}

export async function ensureVoiceCallerContact(
  tenantId: string,
  conversationId: string,
  db: any = prisma,
  unify: (tenantId: string, contact: any) => Promise<any> = unifyContact as any,
): Promise<VoiceCallerOutcome | null> {
  try {
    const conv = await db.conversation.findFirst({
      where: { id: conversationId, tenantId, channel: "VOICE" },
      select: { id: true, customerExternalId: true, customerName: true },
    });
    if (!conv) return null;
    const forms = callNumberForms(conv.customerExternalId);
    if (!forms.length) return null;
    const e164 = forms[0];

    // A phone column can hold any stored form ("05...", "+972 50-...", "9725..."): candidates by the number's last
    // 7 digits, each confirmed by normalising its own phone; channel ids are matched exactly.
    const tail = e164.replace(/\D/g, "").slice(-7);
    const candidates: any[] = await db.contact.findMany({
      where: {
        tenantId,
        mergedIntoId: null,
        OR: [{ phone: { endsWith: tail } }, { channel: { in: PHONE_ID_CHANNELS }, externalId: { in: forms } }],
      },
      orderBy: { createdAt: "asc" },
      select: { id: true, channel: true, externalId: true, phone: true },
      take: 20,
    });
    let contact: { id: string } | null = candidates.find((c) =>
      (PHONE_ID_CHANNELS.includes(String(c.channel)) && forms.includes(String(c.externalId)))
      || callNumberForms(c.phone).includes(e164)) ?? null;
    let created = false;
    if (!contact) {
      // A name only when the call has a real one, never the number itself.
      const name = String(conv.customerName ?? "").trim();
      const displayName = name && !/^[+\d\s()-]+$/.test(name) ? name : null;
      const row = await db.contact.upsert({
        where: { tenantId_channel_externalId: { tenantId, channel: "VOICE", externalId: e164 } },
        create: { tenantId, channel: "VOICE", externalId: e164, phone: e164, displayName, source: "inbound:voice", lastInteractionAt: new Date() },
        update: {},
      });
      await unify(tenantId, row).catch(() => null);
      contact = { id: row.id };
      created = true;
    } else {
      await db.contact.update({ where: { id: contact.id }, data: { lastInteractionAt: new Date() } }).catch(() => null);
    }

    const linked = await db.voiceCallSession.updateMany({
      where: { tenantId, conversationId, customerId: null },
      data: { customerId: contact.id },
    });
    return { contactId: contact.id, created, linkedSessions: linked?.count ?? 0 };
  } catch (err: any) {
    console.warn(`[voice-caller-contact] tenant=${tenantId} conv=${conversationId}: not linked (${String(err?.message ?? err).slice(0, 120)})`);
    return null;
  }
}
