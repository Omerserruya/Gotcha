import { z } from 'zod';

/**
 * Canned replies: text a team prepares once and adds to a chat by typing "/".
 *
 * The contract was proposed to Backend on 2026-12-09 and is not built yet;
 * the screens are built against it. Every top-level `data` is unwrapped by
 * the transport, so these schemas describe what is inside it.
 */

/** As the proposed route refuses past them (422). */
export const CANNED_TITLE_MAX = 60;
export const CANNED_BODY_MAX = 2000;

export const cannedReplySchema = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
});
export type CannedReply = z.infer<typeof cannedReplySchema>;

export const cannedReplyListSchema = z.object({
  items: z.array(cannedReplySchema),
  /**
   * ★ Absent reads as false: offering edit controls that 403 is worse than
   *   hiding them from a manager until the route says so.
   */
  canManage: z.boolean().optional().default(false),
});
export type CannedReplyList = z.infer<typeof cannedReplyListSchema>;

export const cannedReplyWriteSchema = z.object({ item: cannedReplySchema });

/** Nothing reads the delete's answer beyond it arriving. */
export const cannedReplyDeleteSchema = z.unknown();
