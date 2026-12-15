'use server';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import {
  mondayBoardsSchema,
  mondayColumnsSchema,
  mondayOrderStatusReadSchema,
  mondayOrderStatusWriteSchema,
  type MondayBoard,
  type MondayColumn,
  type MondayOrderStatusConfig,
  type MondayOrderStatusRead,
} from '@/api/contracts/monday-order-status';
import { mondayOrderStatusEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

/**
 * Monday order status: reads of the account (boards, columns) and the setup.
 * Nothing here writes to Monday; the one write is GOTCHA's own setup.
 */

/** Why a read of Monday gave nothing: each has its own fix on the screen. */
export type MondayReadRefusal = 'not_connected' | 'needs_reconnect' | 'board_gone' | 'failed';

function readRefusal(cause: unknown): MondayReadRefusal {
  if (!isApiError(cause)) return 'failed';
  const code = (cause.code ?? '').toLowerCase();
  if (code === 'not_connected') return 'not_connected';
  if (code === 'needs_reconnect') return 'needs_reconnect';
  if (cause.kind === 'not_found' || code === 'board_gone') return 'board_gone';
  return 'failed';
}

export type MondayBoardsResult =
  | { readonly ok: true; readonly boards: readonly MondayBoard[] }
  | { readonly ok: false; readonly reason: MondayReadRefusal };

export async function readMondayBoards(): Promise<MondayBoardsResult> {
  try {
    const read = await serverApi().get({
      endpoint: mondayOrderStatusEndpoints.boards(),
      payload: mondayBoardsSchema,
    });
    return { ok: true, boards: read.boards };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('monday_status.boards_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    return { ok: false, reason: readRefusal(cause) };
  }
}

export type MondayColumnsResult =
  | { readonly ok: true; readonly columns: readonly MondayColumn[] }
  | { readonly ok: false; readonly reason: MondayReadRefusal };

export async function readMondayColumns(boardId: string): Promise<MondayColumnsResult> {
  try {
    const read = await serverApi().get({
      endpoint: mondayOrderStatusEndpoints.columns(boardId),
      payload: mondayColumnsSchema,
    });
    return { ok: true, columns: read.columns };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('monday_status.columns_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    return { ok: false, reason: readRefusal(cause) };
  }
}

export type MondaySetupResult =
  | { readonly ok: true; readonly read: MondayOrderStatusRead }
  | { readonly ok: false; readonly reason: MondayReadRefusal };

export async function readMondaySetup(): Promise<MondaySetupResult> {
  try {
    const read = await serverApi().get({
      endpoint: mondayOrderStatusEndpoints.config(),
      payload: mondayOrderStatusReadSchema,
    });
    return { ok: true, read };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('monday_status.setup_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    return { ok: false, reason: readRefusal(cause) };
  }
}

export type MondaySaveRefusal = 'forbidden' | 'board_gone' | 'column_gone' | 'failed';

export type MondaySaveResult =
  | { readonly ok: true; readonly config: MondayOrderStatusConfig }
  | { readonly ok: false; readonly reason: MondaySaveRefusal };

export async function saveMondaySetup(config: MondayOrderStatusConfig): Promise<MondaySaveResult> {
  try {
    const saved = await serverApi().put({
      endpoint: mondayOrderStatusEndpoints.config(),
      body: config,
      payload: mondayOrderStatusWriteSchema,
    });
    return { ok: true, config: saved.config };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('monday_status.save_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    if (!isApiError(cause)) return { ok: false, reason: 'failed' };
    if (cause.kind === 'authorization') return { ok: false, reason: 'forbidden' };
    const code = (cause.code ?? '').toLowerCase();
    if (code === 'board_gone') return { ok: false, reason: 'board_gone' };
    if (code === 'column_gone') return { ok: false, reason: 'column_gone' };
    return { ok: false, reason: 'failed' };
  }
}
