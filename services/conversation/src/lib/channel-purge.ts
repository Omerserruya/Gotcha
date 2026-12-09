/**
 * A deleted channel's conversations (2026-12-09, Meta deletion review item 2; Omer: deleting a Page deletes the
 * channel's conversations). Run as a background job (channel-purge.queue.ts) with progress; tenant-scoped throughout,
 * imported history included.
 *
 * What goes, per conversation: the conversation and what cascades from it (messages, state, read state, intelligence,
 * tags, hand-overs, voice sessions, call analyses), the import's historical_customers row (its FK is SetNull), and the
 * per-conversation rows that hold the customer's words or details but carry the id without a FK: pending and past
 * scheduled messages, customer notes, verifications, the knowledge candidates' evidence quotes (the learned candidate
 * itself stays), the commerce link token, intelligence facts and reviews. The stored files those rows name are removed
 * unless the workspace still names them.
 *
 * Then the people: a contact of the channel who still has a conversation (another number or page of the same kind)
 * is untouched. One with none left, whose person still has a conversation through another channel, loses only this
 * channel's contact row and its consents. One whose person has nothing left anywhere is erased (eraseContactFamily).
 *
 * Kept on purpose (counts and records, no message text): usage aggregates (billing), scores, stage transitions,
 * commerce events, policy decisions, tool execution records, agent loop runs, approvals. Their conversation id no
 * longer resolves.
 */
import { prisma, withHistoricalRecords } from "@chatcenter/shared";
import { uploadNameOf, removeUnnamedUploads } from "./erase-uploads";
import { eraseContactFamily } from "./erase-contact";

export const PURGE_BATCH = 50;

export interface ChannelPurgeProgress { phase: "conversations" | "contacts" | "done"; done: number; total: number }
export interface ChannelPurgeCounts {
  conversations: number; messages: number; contactsErased: number; contactsTrimmed: number; contactsKept: number;
  uploadsRemoved: number; uploadsLeftBehind: string[];
}

/** The channel's conversations (imported ones too), and its customers' external ids. */
export async function channelConversations(tenantId: string, channelAccountId: string): Promise<{ ids: string[]; externalIds: string[] }> {
  const rows = await withHistoricalRecords(() => prisma.conversation.findMany({ where: { tenantId, channelAccountId }, select: { id: true, customerExternalId: true } }));
  return { ids: rows.map((r) => r.id), externalIds: Array.from(new Set(rows.map((r) => r.customerExternalId).filter(Boolean))) };
}

type Fate = "erase" | "trim" | "keep";
/** What happens to each contact of the channel, given the conversations that go. */
export async function contactFates(tenantId: string, channel: string, externalIds: string[], goingIds: string[]): Promise<Array<{ contact: any; fate: Fate }>> {
  if (!externalIds.length) return [];
  const contacts = await prisma.contact.findMany({ where: { tenantId, channel: channel as any, externalId: { in: externalIds } } });
  const going = new Set(goingIds);
  const remaining = async (pairs: Array<{ channel: string; externalId: string }>) => {
    if (!pairs.length) return 0;
    const rows = await withHistoricalRecords(() => prisma.conversation.findMany({
      where: { tenantId, OR: pairs.map((p) => ({ channel: p.channel as any, customerExternalId: p.externalId })) },
      select: { id: true },
    }));
    return rows.filter((r) => !going.has(r.id)).length;
  };
  const out: Array<{ contact: any; fate: Fate }> = [];
  for (const c of contacts) {
    if (await remaining([{ channel: c.channel, externalId: c.externalId }])) { out.push({ contact: c, fate: "keep" }); continue; }
    const family = c.personId ? await prisma.contact.findMany({ where: { tenantId, personId: c.personId, id: { not: c.id } }, select: { channel: true, externalId: true } }) : [];
    out.push({ contact: c, fate: (await remaining(family)) ? "trim" : "erase" });
  }
  return out;
}

/** The counts for the confirm dialog, read before anything is deleted. */
export async function channelPurgePreview(tenantId: string, channelAccountId: string) {
  const account = await prisma.channelAccount.findFirst({ where: { id: channelAccountId, tenantId }, select: { channel: true } });
  if (!account) return null;
  const { ids, externalIds } = await channelConversations(tenantId, channelAccountId);
  const fates = await contactFates(tenantId, account.channel, externalIds, ids);
  return {
    conversations: ids.length,
    contacts: fates.filter((f) => f.fate !== "keep").length,
    contactsErased: fates.filter((f) => f.fate === "erase").length,
    contactsTrimmed: fates.filter((f) => f.fate === "trim").length,
    contactsKept: fates.filter((f) => f.fate === "keep").length,
  };
}

/** One batch of conversations and their per-conversation rows, in one transaction. Returns the messages deleted and the files they named. */
async function deleteConversationBatch(tenantId: string, ids: string[]): Promise<{ messages: number; files: string[] }> {
  return withHistoricalRecords(async () => {
    const [media, scheduled, convs] = await Promise.all([
      prisma.message.findMany({ where: { tenantId, conversationId: { in: ids }, mediaUrl: { not: null } }, select: { mediaUrl: true } }),
      prisma.scheduledMessage.findMany({ where: { tenantId, conversationId: { in: ids }, mediaUrl: { not: null } }, select: { mediaUrl: true } }),
      prisma.conversation.findMany({ where: { tenantId, id: { in: ids } }, select: { customerAvatarUrl: true } }),
    ]);
    const files = [...media.map((m) => uploadNameOf(m.mediaUrl)), ...scheduled.map((m) => uploadNameOf(m.mediaUrl)), ...convs.map((c) => uploadNameOf(c.customerAvatarUrl))].filter((n): n is string => !!n);
    const messages = await prisma.$transaction(async (tx) => {
      const scope = { tenantId, conversationId: { in: ids } };
      await tx.historicalCustomer.deleteMany({ where: scope });
      await tx.scheduledMessage.deleteMany({ where: scope });
      await tx.customerNote.deleteMany({ where: scope });
      await tx.customerVerification.deleteMany({ where: scope });
      await tx.knowledgeCandidateEvidence.deleteMany({ where: scope });
      await tx.commerceLinkToken.deleteMany({ where: scope });
      await tx.intelligenceFact.deleteMany({ where: scope });
      await tx.intelligenceReview.deleteMany({ where: scope });
      const m = await tx.message.deleteMany({ where: scope });
      await tx.conversation.deleteMany({ where: { tenantId, id: { in: ids } } });
      return m.count;
    }, { timeout: 120_000 });
    return { messages, files };
  });
}

/**
 * The purge. Conversations first, in batches (a failed batch throws, and the job's retry starts again from the ids
 * still present), then the contacts, then the files.
 */
export async function purgeChannel(
  job: { tenantId: string; channel: string; conversationIds: string[]; externalIds: string[] },
  onProgress: (p: ChannelPurgeProgress) => Promise<void> | void = () => {},
): Promise<ChannelPurgeCounts> {
  const { tenantId } = job;
  // The people's fates are judged before their conversations go (afterwards the channel's are gone from the count).
  const fates = await contactFates(tenantId, job.channel, job.externalIds, job.conversationIds);
  const present = new Set((await withHistoricalRecords(() => prisma.conversation.findMany({ where: { tenantId, id: { in: job.conversationIds } }, select: { id: true } }))).map((r) => r.id));
  const ids = job.conversationIds.filter((id) => present.has(id));
  const total = job.conversationIds.length;
  let done = total - ids.length;
  let messages = 0;
  const files: string[] = [];
  await onProgress({ phase: "conversations", done, total });
  for (let i = 0; i < ids.length; i += PURGE_BATCH) {
    const batch = ids.slice(i, i + PURGE_BATCH);
    const r = await deleteConversationBatch(tenantId, batch);
    messages += r.messages;
    files.push(...r.files);
    done += batch.length;
    await onProgress({ phase: "conversations", done, total });
  }
  let erased = 0, trimmed = 0, kept = 0, contactsDone = 0;
  const erasedPeople = new Set<string>();
  for (const { contact, fate } of fates) {
    if (fate === "keep") kept++;
    else if (fate === "trim") {
      if (contact.avatarUrl) { const n = uploadNameOf(contact.avatarUrl); if (n) files.push(n); }
      await prisma.$transaction([
        prisma.consentRecord.deleteMany({ where: { tenantId, subjectType: "contact", subjectId: contact.id } }),
        prisma.contact.deleteMany({ where: { tenantId, id: contact.id } }),
      ]);
      trimmed++;
    } else if (!(contact.personId && erasedPeople.has(contact.personId))) {
      const still = await prisma.contact.findFirst({ where: { tenantId, id: contact.id }, select: { id: true } });
      if (still) await eraseContactFamily(tenantId, contact);
      if (contact.personId) erasedPeople.add(contact.personId);
      erased++;
    } else erased++;
    await onProgress({ phase: "contacts", done: ++contactsDone, total: fates.length });
  }
  const up = await removeUnnamedUploads(tenantId, files);
  const counts = { conversations: total, messages, contactsErased: erased, contactsTrimmed: trimmed, contactsKept: kept, uploadsRemoved: up.removed, uploadsLeftBehind: up.left };
  await onProgress({ phase: "done", done: total, total });
  return counts;
}
