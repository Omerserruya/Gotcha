/**
 * The Glassix import's writes, against the database (2026-12-06). Thin on purpose: every rule is in import.ts, which
 * the tests run against an in-memory store. Runs inside withHistoricalRecords (the stage runner opts in), so the
 * Conversation and Message reads here see imported rows.
 *
 * Shapes follow the WhatsApp history ingest (services/incoming-worker historical-import.service.ts): one CLOSED,
 * unassigned historical conversation per customer per import, messages DELIVERED with their original time, the
 * partial unique indexes doing the dedupe.
 */
import { prisma, normalizePhone } from "@chatcenter/shared";
import type { GlassixStore, GlassixState } from "./import";

const p = prisma as any;
const isUnique = (err: any) => err?.code === "P2002";

export const prismaGlassixStore: GlassixStore = {
  async loadState(tenantId, importId) {
    const row = await p.historicalImport.findFirst({ where: { id: importId, tenantId, source: "GLASSIX" }, select: { status: true, sourceMetadata: true } });
    const state = row?.sourceMetadata?.glassix as GlassixState | undefined;
    return row && state ? { status: row.status, state } : null;
  },

  async saveState(importId, state, patch) {
    await p.historicalImport.update({
      where: { id: importId },
      data: {
        sourceMetadata: { glassix: state },
        ...(patch?.sourceProgress != null ? { sourceProgress: patch.sourceProgress } : {}),
        ...(patch?.addMessages ? { importedMessages: { increment: patch.addMessages } } : {}),
      },
    });
  },

  async tenantUsers(tenantId) {
    return p.user.findMany({ where: { tenantId }, select: { id: true, email: true } });
  },

  async ensureTag(tenantId, name, color) {
    const nameKey = name.trim().toLowerCase();
    const found = await p.tag.findUnique({ where: { tenantId_nameKey: { tenantId, nameKey } }, select: { id: true } });
    if (found) return { id: found.id, created: false };
    try {
      const tag = await p.tag.create({ data: { tenantId, name: name.trim(), nameKey, color, kind: "BOTH", createdBy: "glassix_import" }, select: { id: true } });
      return { id: tag.id, created: true };
    } catch (err) {
      if (!isUnique(err)) throw err;
      const again = await p.tag.findUnique({ where: { tenantId_nameKey: { tenantId, nameKey } }, select: { id: true } });
      if (!again) throw err;
      return { id: again.id, created: false };
    }
  },

  async resolveContact(tenantId, customer) {
    const where = { tenantId, channel: customer.channel, externalId: customer.key };
    const found = await p.contact.findFirst({ where, select: { id: true } });
    if (found) return { id: found.id, created: false };
    try {
      const created = await p.contact.create({
        data: {
          ...where,
          displayName: customer.name,
          ...(customer.phone ? { phone: customer.phone } : {}),
          ...(customer.email ? { email: customer.email } : {}),
          source: "glassix_import",
        },
        select: { id: true },
      });
      return { id: created.id, created: true };
    } catch (err) {
      if (!isUnique(err)) throw err;
      const again = await p.contact.findFirst({ where, select: { id: true } });
      if (!again) throw err;
      return { id: again.id, created: false };
    }
  },

  async resolveConversation(tenantId, importId, customer) {
    const existing = await p.conversation.findFirst({ where: { historicalImportId: importId, customerExternalId: customer.key }, select: { id: true } });
    if (existing) return { id: existing.id, created: false };
    try {
      const created = await p.conversation.create({
        data: {
          tenantId,
          channel: customer.channel,
          channelAccountId: null,
          customerExternalId: customer.key,
          customerName: customer.name,
          origin: "HISTORICAL_IMPORT",
          historicalImportId: importId,
          // A record of something that already ended: never in a queue, never anyone's workload.
          status: "CLOSED",
          isHandedOver: false,
          handledBy: null,
          closedAt: new Date(),
        },
        select: { id: true },
      });
      return { id: created.id, created: true };
    } catch (err) {
      if (!isUnique(err)) throw err;
      const winner = await p.conversation.findFirst({ where: { historicalImportId: importId, customerExternalId: customer.key }, select: { id: true } });
      if (!winner) throw err;
      return { id: winner.id, created: false };
    }
  },

  async messageExists(tenantId, externalMessageId) {
    const row = await p.message.findFirst({ where: { tenantId, externalMessageId, origin: "HISTORICAL_IMPORT" }, select: { id: true } });
    return !!row;
  },

  async createMessage(m) {
    try {
      await p.message.create({
        data: {
          tenantId: m.tenantId,
          conversationId: m.conversationId,
          channel: m.channel,
          externalMessageId: m.externalMessageId,
          direction: m.direction,
          origin: "HISTORICAL_IMPORT",
          historicalImportId: m.importId,
          body: m.body,
          messageType: m.messageType,
          status: "DELIVERED",
          createdAt: m.createdAt,
          senderName: m.senderName,
          mediaUrl: m.mediaUrl,
          fileName: m.fileName,
          metadata: m.metadata,
        },
      });
      return true;
    } catch (err) {
      if (isUnique(err)) return false;
      throw err;
    }
  },

  async noteExists(tenantId, externalNoteId) {
    const row = await p.customerNote.findFirst({ where: { tenantId, externalSystem: "glassix", externalNoteId }, select: { id: true } });
    return !!row;
  },

  async createNote(n) {
    await p.customerNote.create({
      data: {
        tenantId: n.tenantId,
        contactId: n.contactId,
        conversationId: n.conversationId,
        body: n.body,
        // Team-only and never in a prompt: a note from another system was written for colleagues, not the bot.
        visibility: "TEAM",
        aiUsable: false,
        authorUserId: n.authorUserId,
        authorName: n.authorName,
        externalSystem: "glassix",
        externalNoteId: n.externalNoteId,
        createdAt: n.createdAt,
      },
    });
  },

  async tagConversation(tenantId, conversationId, tagId) {
    await p.conversationTag.createMany({ data: [{ tenantId, conversationId, tagId, addedBy: "glassix_import" }], skipDuplicates: true });
  },

  async upsertHistoricalCustomer({ tenantId, importId, customer, conversationId, contactId }) {
    const [total, inbound, bounds] = await Promise.all([
      p.message.count({ where: { conversationId } }),
      p.message.count({ where: { conversationId, direction: "INBOUND" } }),
      p.message.aggregate({ where: { conversationId }, _min: { createdAt: true }, _max: { createdAt: true } }),
    ]);
    const counts = { messageCount: total, inboundCount: inbound, firstMessageAt: bounds._min.createdAt, lastMessageAt: bounds._max.createdAt };
    await p.historicalCustomer.upsert({
      where: { importId_externalId: { importId, externalId: customer.key } },
      create: {
        importId,
        tenantId,
        externalId: customer.key,
        normalizedPhone: customer.phone ? normalizePhone(customer.key) : null,
        displayName: customer.name,
        contactId,
        conversationId,
        ...counts,
      },
      // New messages since the last learning pass: learn again on the whole history.
      update: { conversationId, contactId, ...counts, learningStatus: "PENDING" },
    });
  },

  async completeSource(importId, state) {
    const customers = await p.historicalCustomer.count({ where: { importId } });
    await p.historicalImport.updateMany({
      where: { id: importId, status: { in: ["SOURCE_SYNCING", "PENDING"] } },
      data: {
        status: "SOURCE_COMPLETE",
        sourceProgress: 100,
        sourceCompletedAt: new Date(),
        intelligenceStartedAt: new Date(),
        importedCustomers: customers,
        sourceMetadata: { glassix: state },
      },
    });
  },
};
