import { z } from 'zod';

import { isApiError } from '@/api/client/api-error';
import { browserApi } from '@/api/client/browser-api';
import { knowledgeEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

/**
 * 08b after connecting (backend's knowledge integrations): what a connected
 * Drive or Confluence holds, and learning the parts chosen. 02 draws no
 * picker - "A Drive folder · new files learned automatically" - so this is a
 * list in the sheet's own shape, and nothing is learned before a press.
 */
export const FOLDER = 'application/vnd.google-apps.folder';

const integrationSchema = z.object({
  id: z.string().min(1),
  provider: z.string(),
  displayName: z.string().nullable().catch(null).default(null),
  isActive: z.boolean().catch(true).default(true),
});
export type KnowledgeIntegration = z.infer<typeof integrationSchema>;

const fileSchema = z.object({
  id: z.string().min(1),
  name: z.string().catch('-'),
  mimeType: z.string().catch('').default(''),
});
export type DriveFile = z.infer<typeof fileSchema>;

const sourceSchema = z.object({
  key: z.string(),
  kind: z.enum(['folder', 'file']).catch('file'),
  name: z.string(),
  paused: z.boolean().optional(),
  syncState: z.string().optional(),
  fileCount: z.number().optional(),
});
export type DriveSource = z.infer<typeof sourceSchema>;

const spaceSchema = z.object({ key: z.string().min(1), name: z.string() });
export type ConfluenceSpace = z.infer<typeof spaceSchema>;

const quiet =
  (what: string) =>
  (cause: unknown): null => {
    logger.warn(`knowledge.${what}_failed`, {
      status: isApiError(cause) ? cause.status : undefined,
    });
    return null;
  };

export function readIntegrations(kbId: string): Promise<readonly KnowledgeIntegration[] | null> {
  return browserApi
    .get({ endpoint: knowledgeEndpoints.integrations(kbId), payload: z.array(integrationSchema) })
    .catch(quiet('integrations'));
}

export function readDriveFiles(
  intId: string,
  folderId?: string,
): Promise<readonly DriveFile[] | null> {
  return browserApi
    .get({ endpoint: knowledgeEndpoints.driveFiles(intId, folderId), payload: z.array(fileSchema) })
    .catch(quiet('drive_files'));
}

export function readDriveSources(intId: string): Promise<readonly DriveSource[] | null> {
  return browserApi
    .get({ endpoint: knowledgeEndpoints.driveSources(intId), payload: z.array(sourceSchema) })
    .catch(quiet('drive_sources'));
}

export function readSpaces(intId: string): Promise<readonly ConfluenceSpace[] | null> {
  return browserApi
    .get({ endpoint: knowledgeEndpoints.confluenceSpaces(intId), payload: z.array(spaceSchema) })
    .catch(quiet('confluence_spaces'));
}

export type LearnResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: 'busy' | 'mixed' | 'failed' };

/** Learns the chosen Drive items - all folders, or all files: the route takes one kind a time. */
export async function learnDrive(
  intId: string,
  picked: readonly DriveFile[],
): Promise<LearnResult> {
  if (picked.length === 0) return { ok: false, reason: 'failed' };
  const folders = picked.filter((f) => f.mimeType === FOLDER).length;
  if (folders !== 0 && folders !== picked.length) return { ok: false, reason: 'mixed' };
  try {
    await browserApi.post({
      endpoint: knowledgeEndpoints.driveSync(intId),
      payload: z.unknown(),
      raw: true,
      body: {
        sources: picked.map((f) => ({
          id: f.id,
          kind: f.mimeType === FOLDER ? 'folder' : 'file',
          name: f.name,
          mimeType: f.mimeType,
        })),
      },
    });
    return { ok: true };
  } catch (cause) {
    logger.warn('knowledge.drive_sync_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    if (isApiError(cause) && cause.status === 409) return { ok: false, reason: 'busy' };
    return { ok: false, reason: 'failed' };
  }
}

export type DisconnectSourceResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: 'forbidden' | 'failed' };

/**
 * Disconnects a Drive or Confluence: `DELETE /api/knowledge/integrations/:id`
 * WITHOUT `removeData` - its sync stops, and what it already taught stays.
 * The router needs ai:knowledge:write (403), as starting the connect does
 * (ai c6c6309a; it was ADMIN only).
 */
export async function disconnectSource(intId: string): Promise<DisconnectSourceResult> {
  try {
    await browserApi.delete({
      endpoint: knowledgeEndpoints.removeIntegration(intId),
      payload: z.unknown(),
      raw: true,
    });
    return { ok: true };
  } catch (cause) {
    logger.warn('knowledge.disconnect_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    if (isApiError(cause) && cause.status === 403) return { ok: false, reason: 'forbidden' };
    return { ok: false, reason: 'failed' };
  }
}

/** Learns the chosen Confluence spaces' pages. */
export async function learnSpaces(intId: string, keys: readonly string[]): Promise<LearnResult> {
  if (keys.length === 0) return { ok: false, reason: 'failed' };
  try {
    await browserApi.post({
      endpoint: knowledgeEndpoints.confluenceSync(intId),
      payload: z.unknown(),
      raw: true,
      body: { spaceKeys: [...keys] },
    });
    return { ok: true };
  } catch (cause) {
    logger.warn('knowledge.confluence_sync_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    return { ok: false, reason: 'failed' };
  }
}

// ── Product videos (ai 63cfd734b, 2026-12-02): one Drive folder, each video named as its product ──

const videoFileSchema = z.object({
  fileId: z.string().min(1),
  name: z.string().catch('-'),
  size: z.number().nullable().catch(null).default(null),
  productId: z.string().nullable().catch(null).default(null),
  productTitle: z.string().nullable().catch(null).default(null),
  suggestion: z.string().nullable().catch(null).default(null),
  why: z.enum(['none', 'several']).nullable().catch(null).default(null),
});
export type DriveVideoFile = z.infer<typeof videoFileSchema>;
const videosSchema = z.object({
  folderId: z.string().nullable().catch(null).default(null),
  folderName: z.string().nullable().catch(null).default(null),
  syncedAt: z.string().nullable().catch(null).default(null),
  error: z.string().nullable().catch(null).default(null),
  files: z.array(videoFileSchema).catch([]).default([]),
});
export type DriveVideos = z.infer<typeof videosSchema>;

/**
 * The videos folder and what in it matched a product. `'absent'`: the server has no such route yet (404, a frontend
 * released before ai 63cfd734b) - not released is not unread, so nothing is offered. `null`: a real failure.
 */
export function readDriveVideos(intId: string): Promise<DriveVideos | 'absent' | null> {
  return browserApi
    .get({ endpoint: knowledgeEndpoints.driveVideos(intId), payload: videosSchema })
    .catch((cause: unknown) =>
      isApiError(cause) && cause.kind === 'not_found'
        ? ('absent' as const)
        : quiet('drive_videos')(cause),
    );
}

/** Sets (or, with null, removes) the videos folder; the answer is the folder listed and matched. */
export function saveDriveVideosFolder(
  intId: string,
  folder: { readonly id: string; readonly name: string } | null,
): Promise<DriveVideos | null> {
  return browserApi
    .put({
      endpoint: knowledgeEndpoints.driveVideos(intId),
      payload: videosSchema,
      body: { folderId: folder?.id ?? null, folderName: folder?.name ?? null },
    })
    .catch(quiet('drive_videos_save'));
}

/** Lists and matches the videos folder again. */
export function refreshDriveVideos(intId: string): Promise<DriveVideos | null> {
  return browserApi
    .post({ endpoint: knowledgeEndpoints.driveVideosSync(intId), payload: videosSchema })
    .catch(quiet('drive_videos_sync'));
}
