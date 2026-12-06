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
const productSchema = z.object({ productId: z.string().min(1), title: z.string().catch('') });
export type VideoProduct = z.infer<typeof productSchema>;

/** How a channel gets the video: as itself, or as a link line (too big for it, or a type it does not take). */
const delivery = z.enum(['native', 'link']).catch('link');
export const VIDEO_STATUSES = ['ready', 'needs_description', 'too_large', 'missing'] as const;
export type VideoStatus = (typeof VIDEO_STATUSES)[number];

/**
 * One video as a card (video v2, ai 6ab4785d4, 2026-12-06): what the business wrote on it, and whether it is sent.
 * ★ Sent only while `ready` (a description, or a product the business confirmed). `suggestedProducts` are only
 *   suggestions: nothing is saved until a person confirms one.
 * ★ An unknown status reads as `needs_description` - "not active yet" - never as ready.
 */
const videoCardSchema = z.object({
  fileId: z.string().min(1),
  name: z.string().catch(''),
  mimeType: z.string().nullable().catch(null).default(null),
  size: z.number().nullable().catch(null).default(null),
  durationMs: z.number().nullable().catch(null).default(null),
  hasThumbnail: z.boolean().catch(false).default(false),
  description: z.string().catch('').default(''),
  whenToSend: z.string().catch('').default(''),
  link: z.string().nullable().catch(null).default(null),
  product: z
    .object({ productId: z.string(), title: z.string().nullable().catch(null).default(null) })
    .nullable()
    .catch(null)
    .default(null),
  suggestedProducts: z
    .array(z.unknown())
    .catch([])
    .default([])
    .transform((rows) =>
      rows.flatMap((row) => {
        const read = productSchema.safeParse(row);
        return read.success ? [read.data] : [];
      }),
    ),
  status: z.enum(VIDEO_STATUSES).catch('needs_description'),
  channels: z
    .object({ whatsapp: delivery, instagram: delivery, messenger: delivery })
    .nullable()
    .catch(null)
    .default(null),
});
export type VideoCard = z.infer<typeof videoCardSchema>;

export const videosSchema = z.object({
  folderId: z.string().nullable().catch(null).default(null),
  folderName: z.string().nullable().catch(null).default(null),
  syncedAt: z.string().nullable().catch(null).default(null),
  error: z.string().nullable().catch(null).default(null),
  files: z.array(videoFileSchema).catch([]).default([]),
  /**
   * The cards (v2). `null`: a server before v2 sent none - the v1 list is drawn instead (not released is not
   * unread). A card that does not parse is left out, never the list.
   */
  cards: z
    .array(z.unknown())
    .nullable()
    .catch(null)
    .default(null)
    .transform((rows) =>
      rows === null
        ? null
        : rows.flatMap((row) => {
            const read = videoCardSchema.safeParse(row);
            return read.success ? [read.data] : [];
          }),
    ),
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

/** What a card's save sends: every field as the person left it (empty all, and no product, removes the card). */
export interface VideoCardEdit {
  readonly description: string;
  readonly whenToSend: string;
  readonly link: string | null;
  readonly productRef: string | null;
}

export const VIDEO_REFUSALS = [
  'file_invalid',
  'file_not_in_folder',
  'product_not_found',
  'link_invalid',
  'description_too_long',
  'when_too_long',
  'integration_not_found',
] as const;
export type VideoRefusal = (typeof VIDEO_REFUSALS)[number];

export type VideoCardSave =
  | { readonly ok: true; readonly card: VideoCard }
  | { readonly ok: false; readonly reason: VideoRefusal | 'failed' };

/** Saves one video's card; the answer is the card again, as the server now has it. */
export function saveVideoCard(
  intId: string,
  fileId: string,
  edit: VideoCardEdit,
): Promise<VideoCardSave> {
  return browserApi
    .put({
      endpoint: knowledgeEndpoints.driveVideo(intId, fileId),
      payload: z.object({ data: videoCardSchema }),
      body: edit,
      raw: true,
    })
    .then((read): VideoCardSave => ({ ok: true, card: read.data }))
    .catch((cause: unknown): VideoCardSave => {
      const code = isApiError(cause) ? cause.code?.toLowerCase() : undefined;
      if (code && (VIDEO_REFUSALS as readonly string[]).includes(code)) {
        return { ok: false, reason: code as VideoRefusal };
      }
      quiet('drive_video_save')(cause);
      return { ok: false, reason: 'failed' };
    });
}

/** The store's products for a card's picker; `null`: unread. Under two characters asks nothing. */
export function searchVideoProducts(
  intId: string,
  q: string,
): Promise<readonly VideoProduct[] | null> {
  const words = q.trim();
  if (words.length < 2) return Promise.resolve([]);
  return browserApi
    .get({
      endpoint: knowledgeEndpoints.driveVideoProducts(intId),
      payload: z.array(z.unknown()).transform((rows) =>
        rows.flatMap((row) => {
          const read = productSchema.safeParse(row);
          return read.success ? [read.data] : [];
        }),
      ),
      query: { q: words },
    })
    .catch(quiet('drive_video_products'));
}

/**
 * Removes a card whose file left the folder (ai cefcacac2): its entry, document and vectors - never the Drive
 * file. 404 entry_not_found: already gone, which is what was asked.
 */
export async function removeVideoCard(intId: string, fileId: string): Promise<boolean> {
  try {
    await browserApi.delete({
      endpoint: knowledgeEndpoints.driveVideo(intId, fileId),
      payload: z.unknown(),
      raw: true,
    });
    return true;
  } catch (cause) {
    if (isApiError(cause) && cause.status === 404) return true;
    quiet('drive_video_remove')(cause);
    return false;
  }
}
