import { z } from 'zod';

/**
 * Monday order status (item A, Omer 10.12): which boards GOTCHA searches for
 * an order, by which column, and what each status label is told to the
 * customer. Proposed to Backend 10.12; the route answers `{ data }`, which the
 * client unwraps, so these are the inner shapes.
 */

/** find_items' three rules (Backend ad226d377). */
export const MONDAY_MATCHES = ['exact', 'phone', 'contains'] as const;
export type MondayMatch = (typeof MONDAY_MATCHES)[number];

export const mondayBoardSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  workspaceName: z.string().nullable().catch(null).default(null),
});
export type MondayBoard = z.infer<typeof mondayBoardSchema>;

export const mondayBoardsSchema = z.object({ boards: z.array(mondayBoardSchema) });

export const mondayLabelSchema = z.object({
  label: z.string(),
  color: z.string().nullable().catch(null).default(null),
});
export type MondayLabel = z.infer<typeof mondayLabelSchema>;

export const mondayColumnSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  /** Monday's own type: `status` and `dropdown` columns carry their labels. */
  type: z.string().catch(''),
  labels: z.array(mondayLabelSchema).catch([]).default([]),
});
export type MondayColumn = z.infer<typeof mondayColumnSchema>;

export const mondayColumnsSchema = z.object({ columns: z.array(mondayColumnSchema) });

export const mondayBoardSetupSchema = z.object({
  boardId: z.string().min(1),
  lookupColumnId: z.string().nullable().catch(null).default(null),
  match: z.enum(MONDAY_MATCHES).catch('exact'),
  statusColumnIds: z.array(z.string()).catch([]).default([]),
  /** Rows sharing this column's value are one order; null = the lookup column (Backend 10.12). */
  groupColumnId: z.string().nullable().catch(null).default(null),
  /**
   * The phone column that proves whose order a row is, on a board searched by
   * order number. Without it a found order opens only through verification.
   */
  ownerPhoneColumnId: z.string().nullable().catch(null).default(null),
});
export type MondayBoardSetup = z.infer<typeof mondayBoardSetupSchema>;

export const mondayStatusWordingSchema = z.object({
  boardId: z.string().min(1),
  columnId: z.string().min(1),
  label: z.string(),
  wording: z.string().catch(''),
  /**
   * Absent reads as hidden: an unmapped status is never told (Omer 10.12).
   * Shown with no words is stored hidden: there is nothing to say (Backend 10.12).
   */
  reveal: z.boolean().catch(false).default(false),
});
export type MondayStatusWording = z.infer<typeof mondayStatusWordingSchema>;

export const mondayOrderStatusConfigSchema = z.object({
  /** In search order. */
  boards: z.array(mondayBoardSetupSchema).catch([]).default([]),
  statuses: z.array(mondayStatusWordingSchema).catch([]).default([]),
});
export type MondayOrderStatusConfig = z.infer<typeof mondayOrderStatusConfigSchema>;

export const mondayOrderStatusReadSchema = z.object({
  config: mondayOrderStatusConfigSchema.nullable().catch(null).default(null),
  /** Absent reads as false: never offer a Save that 403s. */
  canManage: z.boolean().catch(false).default(false),
});
export type MondayOrderStatusRead = z.infer<typeof mondayOrderStatusReadSchema>;

export const mondayOrderStatusWriteSchema = z.object({ config: mondayOrderStatusConfigSchema });
