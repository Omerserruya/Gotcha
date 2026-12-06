import 'server-only';

import { z } from 'zod';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import {
  glassixOptionsSchema,
  glassixViewSchema,
  type GlassixOptions,
  type GlassixView,
} from '@/api/contracts/glassix-import';
import { currentUserSchema } from '@/api/contracts/identity';
import {
  authEndpoints,
  glassixImportEndpoints,
  knowledgeEndpoints,
} from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';
import { isSystemAdminRole } from '@/permissions/permission-set';

export type GlassixPanelData =
  | { readonly kind: 'failed' }
  /** 403: this person may not read imports - said as the owner's, never as "couldn't read". */
  | { readonly kind: 'forbidden' }
  | {
      readonly kind: 'read';
      readonly options: GlassixOptions;
      /** Check, start and continue are the owner's (ADMIN); everyone else reads. */
      readonly owner: boolean;
      /** The running import, else the newest Glassix one (finished or stopped), else none. */
      readonly view: GlassixView | null;
    };

/** The generic list, read only for its Glassix rows: `{ imports: [{ id, source }] }`. */
const sourcesSchema = z.object({
  imports: z
    .array(z.unknown())
    .catch([])
    .transform((rows) =>
      rows.flatMap((row) => {
        const read = z.object({ id: z.string().min(1), source: z.string() }).safeParse(row);
        return read.success ? [read.data] : [];
      }),
    ),
});

/**
 * The Glassix panel's reads. Options and the role together; then the import to show: the running
 * one (`options.running`), else the newest Glassix row of the generic list - a stopped import is
 * where "Continue" lives, a finished one its summary.
 */
export async function loadGlassix(): Promise<GlassixPanelData> {
  const api = serverApi();
  const [options, role] = await Promise.all([
    api
      .get({ endpoint: glassixImportEndpoints.options(), payload: glassixOptionsSchema })
      .catch((cause: unknown) => {
        if (isApiError(cause) && cause.status === 403) return 'forbidden' as const;
        logger.warn('glassix.options_failed', { cause });
        return null;
      }),
    api
      .get({ endpoint: authEndpoints.me(), payload: currentUserSchema })
      .then((me) => me.user.role ?? null)
      .catch((cause: unknown) => {
        logger.warn('glassix.role_unread', { cause });
        return null;
      }),
  ]);
  if (options === null) return { kind: 'failed' };
  if (options === 'forbidden') return { kind: 'forbidden' };

  const id =
    options.running ??
    (await api
      .get({ endpoint: knowledgeEndpoints.imports(), payload: sourcesSchema })
      .then(
        (list) => list.imports.find((row) => row.source.toUpperCase() === 'GLASSIX')?.id ?? null,
      )
      .catch((cause: unknown) => {
        logger.warn('glassix.list_failed', { cause });
        return null;
      }));

  const view =
    id === null
      ? null
      : await api
          .get({ endpoint: glassixImportEndpoints.one(id), payload: glassixViewSchema })
          .catch((cause: unknown) => {
            logger.warn('glassix.view_failed', { cause });
            return null;
          });

  // A running import that could not be read is not "no import": no form over it.
  if (options.running !== null && view === null) return { kind: 'failed' };

  return {
    kind: 'read',
    options,
    owner: role === 'ADMIN' || isSystemAdminRole(role),
    view,
  };
}
