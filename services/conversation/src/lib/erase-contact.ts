/**
 * A person's erasure (GDPR Art. 17), in one place: the route (routes/gdpr-contacts.ts) and the Meta data-deletion
 * callback both call it. Tenant-scoped throughout; imported history included.
 *
 * What goes: the person's conversations (matched on the externalIds of every contact of the person) and their
 * messages, the contacts (and rows soft-merged into them), their consents, the "not the same person" marks naming them,
 * the import's memory about them, the import's historical_customers rows about them (their FK to the conversation is
 * SetNull, so the conversation's delete alone left the name behind), and the profiles and briefs the AI keeps about the
 * person (customer_profiles, customer_briefs: name, phone, email, facts). The stored files these rows name are unlinked
 * after the commit, unless the workspace still names them (erase-uploads.ts).
 */
import { prisma, withHistoricalRecords } from "@chatcenter/shared";
import { marksNaming } from "./not-same";
import { uploadNameOf, removeUnnamedUploads } from "./erase-uploads";

/** Every contact row of the same person (sharing its personId), or the contact alone. */
export async function resolveContactFamily<T extends { id: string; personId: string | null }>(tenantId: string, contact: T): Promise<T[]> {
  if (!contact.personId) return [contact];
  const family = await prisma.contact.findMany({ where: { tenantId, personId: contact.personId } });
  return family.length > 0 ? (family as unknown as T[]) : [contact];
}

export interface EraseCounts {
  messages: number; conversations: number; consents: number; contacts: number; historicalMemory: number;
  historicalCustomers: number; profiles: number; briefs: number;
  uploadsRemoved: number; uploadsKeptShared: number; uploadsLeftBehind: string[];
}

/** The profile and brief rows about these contacts or this person (by column and by identity key). */
export function aboutPerson(tenantId: string, contactIds: string[], personIds: string[]) {
  const or: any[] = [];
  if (contactIds.length) or.push({ contactId: { in: contactIds } }, { identityKey: { in: contactIds.map((id) => `contact:${id}`) } });
  if (personIds.length) or.push({ personId: { in: personIds } }, { identityKey: { in: personIds.map((id) => `person:${id}`) } });
  return or.length ? { tenantId, OR: or } : null;
}

export async function eraseContactFamily(tenantId: string, contact: { id: string; personId: string | null; externalId: string; avatarUrl?: string | null; phone?: string | null }): Promise<EraseCounts> {
  const family = await resolveContactFamily(tenantId, contact as any) as any[];
  const familyIds = family.map((c) => c.id);
  const externalIds = Array.from(new Set(family.map((c) => c.externalId)));
  // Rows soft-merged INTO one of these contacts, so no orphan ghost rows remain.
  const mergedInRows = await prisma.contact.findMany({ where: { tenantId, mergedIntoId: { in: familyIds } } });
  const allContactIds = Array.from(new Set([...familyIds, ...mergedInRows.map((c) => c.id)]));
  const personIds = Array.from(new Set([contact, ...family, ...mergedInRows].map((c: any) => c?.personId).filter((x): x is string => !!x)));
  const phones = Array.from(new Set([contact, ...family, ...mergedInRows].map((c: any) => String(c?.phone ?? "").replace(/\D/g, "")).filter((x) => x.length >= 7)));

  // Erasure must reach imported history as well: an erasure that removed the live conversations and left the
  // imported ones behind would report success while the person's data was still there.
  return withHistoricalRecords(async () => {
    const conversations = await prisma.conversation.findMany({ where: { tenantId, customerExternalId: { in: externalIds } } });
    const conversationIds = conversations.map((c) => c.id);

    // The stored files these rows name, read before they go (removed after the commit).
    const [mediaRows, scheduledRows] = conversationIds.length
      ? await Promise.all([
          prisma.message.findMany({ where: { tenantId, conversationId: { in: conversationIds }, mediaUrl: { not: null } }, select: { mediaUrl: true } }),
          prisma.scheduledMessage.findMany({ where: { tenantId, conversationId: { in: conversationIds }, mediaUrl: { not: null } }, select: { mediaUrl: true } }),
        ])
      : [[], []];
    const contactRows = [contact, ...mergedInRows, ...family];
    const fileNames = [...new Set([
      ...mediaRows.map((m) => uploadNameOf(m.mediaUrl)),
      ...scheduledRows.map((m) => uploadNameOf(m.mediaUrl)),
      ...contactRows.map((c: any) => uploadNameOf(c?.avatarUrl)),
      ...conversations.map((c: any) => uploadNameOf(c?.customerAvatarUrl)),
    ].filter((n): n is string => !!n))];

    const about = aboutPerson(tenantId, allContactIds, personIds);
    const deleted = await prisma.$transaction(async (tx) => {
      // The import's rows about the person BEFORE the conversations go (their FK is SetNull: the name would stay).
      const histOr: any[] = [{ externalId: { in: externalIds } }];
      if (conversationIds.length) histOr.push({ conversationId: { in: conversationIds } });
      if (allContactIds.length) histOr.push({ contactId: { in: allContactIds } });
      if (phones.length) histOr.push({ normalizedPhone: { in: phones } });
      const deletedHistorical = await tx.historicalCustomer.deleteMany({ where: { tenantId, OR: histOr } });

      const deletedMessages = conversationIds.length
        ? await tx.message.deleteMany({ where: { tenantId, conversationId: { in: conversationIds } } })
        : { count: 0 };
      const deletedConversations = conversationIds.length
        ? await tx.conversation.deleteMany({ where: { tenantId, id: { in: conversationIds } } })
        : { count: 0 };
      const deletedConsents = await tx.consentRecord.deleteMany({ where: { tenantId, subjectType: "contact", subjectId: { in: allContactIds } } });
      const deletedProfiles = about ? await tx.customerProfile.deleteMany({ where: about }) : { count: 0 };
      const deletedBriefs = about ? await tx.customerBrief.deleteMany({ where: about }) : { count: 0 };
      const deletedContacts = await tx.contact.deleteMany({ where: { tenantId, id: { in: allContactIds } } });
      // "Not the same person" marks naming an erased customer (identity routes).
      if (allContactIds.length) await tx.tenantSetting.deleteMany({ where: marksNaming(tenantId, allContactIds) });
      // Everything the import learned ABOUT this person, outside the message tables.
      const deletedMemory = await tx.customerHistoricalMemory.deleteMany({ where: { tenantId, customerExternalId: { in: externalIds } } });
      return {
        messages: deletedMessages.count,
        conversations: deletedConversations.count,
        consents: deletedConsents.count,
        contacts: deletedContacts.count,
        historicalMemory: deletedMemory.count,
        historicalCustomers: deletedHistorical.count,
        profiles: deletedProfiles.count,
        briefs: deletedBriefs.count,
      };
    });
    // After the commit: a failed unlink must never undo the erasure.
    const files = await removeUnnamedUploads(tenantId, fileNames);
    return { ...deleted, uploadsRemoved: files.removed, uploadsKeptShared: files.kept.length, uploadsLeftBehind: files.left };
  });
}
