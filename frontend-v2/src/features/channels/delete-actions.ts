'use server';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import {
  channelDeletedSchema,
  channelPurgeJobSchema,
  channelPurgePreviewSchema,
  type ChannelPurgeJob,
  type ChannelPurgePreview,
} from '@/api/contracts/channel-delete';
import { channelEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

export type DeleteRefusal = 'not_found' | 'forbidden' | 'unavailable' | 'failed';

export type PurgePreviewResult =
  | { readonly ok: true; readonly preview: ChannelPurgePreview }
  | { readonly ok: false; readonly reason: DeleteRefusal };

export type DeleteChannelResult =
  | { readonly ok: true; readonly jobId: string | null; readonly conversations: number | null }
  | { readonly ok: false; readonly reason: DeleteRefusal };

export type PurgeJobResult =
  | { readonly ok: true; readonly job: ChannelPurgeJob }
  | { readonly ok: false; readonly reason: DeleteRefusal };

function refusalOf(cause: unknown): DeleteRefusal {
  const status = isApiError(cause) ? cause.status : undefined;
  if (status === 404) return 'not_found';
  if (status === 403) return 'forbidden';
  if (status === 503) return 'unavailable';
  return 'failed';
}

/** The dialog's counts, before anything is deleted. */
export async function previewChannelDelete(id: string): Promise<PurgePreviewResult> {
  try {
    const preview = await serverApi().get({
      endpoint: channelEndpoints.purgePreview(id),
      payload: channelPurgePreviewSchema,
    });
    return { ok: true, preview };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('channels.delete_preview_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    return { ok: false, reason: refusalOf(cause) };
  }
}

/**
 * Delete the channel. The account goes now; its conversations follow in a background job whose id
 * comes back. ★ No revalidate here: the dialog stays open on the job's progress, and the list is
 * refreshed when the person closes it (revalidate-rerenders-the-old-url).
 * 503 = the job could not be queued, and the route then deleted nothing.
 */
export async function deleteChannel(id: string): Promise<DeleteChannelResult> {
  try {
    const read = await serverApi().delete({
      endpoint: channelEndpoints.remove(id),
      payload: channelDeletedSchema,
    });
    return {
      ok: true,
      jobId: read.purge?.jobId ?? null,
      conversations: read.purge?.conversations ?? null,
    };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('channels.delete_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    return { ok: false, reason: refusalOf(cause) };
  }
}

/** One reading of the purge's progress. */
export async function readChannelPurge(jobId: string): Promise<PurgeJobResult> {
  try {
    const job = await serverApi().get({
      endpoint: channelEndpoints.purgeJob(jobId),
      payload: channelPurgeJobSchema,
    });
    return { ok: true, job };
  } catch (cause) {
    await signInIfSignedOut(cause);
    return { ok: false, reason: refusalOf(cause) };
  }
}
