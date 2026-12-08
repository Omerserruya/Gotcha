'use server';

import { revalidatePath } from 'next/cache';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import { learningRemovedSchema, learningSettingsSchema } from '@/api/contracts/learning';
import { learningEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

export type LearningProblem = 'forbidden' | 'gone' | 'failed';
export type LearningResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: LearningProblem };

const refused = (cause: unknown): LearningResult => {
  const status = isApiError(cause) ? cause.status : undefined;
  if (status === 403) return { ok: false, reason: 'forbidden' };
  if (status === 404) return { ok: false, reason: 'gone' };
  return { ok: false, reason: 'failed' };
};

const revalidate = () => {
  revalidatePath('/[locale]/studio/learning', 'page');
  // Its switch is on Knowledge too (08.12).
  revalidatePath('/[locale]/studio/knowledge', 'page');
};

/** Daily learning on or off (`PUT /api/learning/settings`, ADMIN only). */
export async function setLearningEnabled(enabled: boolean): Promise<LearningResult> {
  if (typeof enabled !== 'boolean') return { ok: false, reason: 'failed' };
  try {
    await serverApi().put({
      endpoint: learningEndpoints.settings(),
      payload: learningSettingsSchema,
      body: { enabled },
      raw: true,
    });
    revalidate();
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('learning.settings_write_failed', { cause });
    return refused(cause);
  }
}

/** Undo one learned item, or everything one run learned. */
export async function undoLearned(
  target: { readonly item: string } | { readonly run: string },
): Promise<LearningResult> {
  const id = 'item' in target ? target.item : target.run;
  if (typeof id !== 'string' || id.length === 0) return { ok: false, reason: 'failed' };
  try {
    await serverApi().delete({
      endpoint: 'item' in target ? learningEndpoints.item(id) : learningEndpoints.run(id),
      payload: learningRemovedSchema,
      raw: true,
    });
    revalidate();
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('learning.undo_failed', { cause });
    return refused(cause);
  }
}
