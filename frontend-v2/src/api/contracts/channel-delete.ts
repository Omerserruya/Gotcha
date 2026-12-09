import { z } from 'zod';

/**
 * Deleting a channel and its conversations (Backend fix/meta-deletion-1209, Omer 2026-12-09).
 * Read from services/conversation lib/channel-purge.ts and channel-purge.queue.ts, and
 * services/auth routes/agents.ts, not from a description.
 *
 * ★ Lenient on purpose: one count the dialog does not show must never reject the counts it does
 *   (contract-fails-on-a-field-nobody-uses). Only the figures drawn are required.
 */
const count = z.number().int().nonnegative();

/** GET /api/conversations/channel-purge/preview/:id, inside `data` (the client unwraps it). */
export const channelPurgePreviewSchema = z.object({
  /** The channel's conversations, imported ones too. */
  conversations: count,
  /** People with nothing left once the channel goes: removed. The dialog's {M}. */
  contactsErased: count,
});
export type ChannelPurgePreview = z.infer<typeof channelPurgePreviewSchema>;

/** DELETE /api/agents/settings/channels/:id. `purge` names the background job. */
export const channelDeletedSchema = z.object({
  purge: z
    .object({ jobId: z.string().min(1), conversations: count })
    .nullish()
    .catch(null),
});

/**
 * GET /api/conversations/channel-purge/jobs/:jobId, inside `data`. `state` is BullMQ's
 * (waiting, active, delayed, completed, failed, ...): a string, never an enum, so a state this
 * screen has not met still reads as "working". `progress` is the worker's last report.
 */
export const channelPurgeJobSchema = z.object({
  state: z.string(),
  progress: z.object({ phase: z.string(), done: count, total: count }).nullish().catch(null),
});
export type ChannelPurgeJob = z.infer<typeof channelPurgeJobSchema>;

/**
 * GET /api/webhook/meta/data-deletion/status/:code, inside `data`. Status per the Prisma comment:
 * received | completed | no_data | failed. Kept a string: an unknown one reads as "received".
 */
export const metaDeletionStatusSchema = z.object({
  status: z.string(),
  receivedAt: z.string().nullish().catch(null),
  completedAt: z.string().nullish().catch(null),
});
export type MetaDeletionStatus = z.infer<typeof metaDeletionStatusSchema>;
