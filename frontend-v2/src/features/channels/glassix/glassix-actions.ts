'use server';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import {
  glassixCheckSchema,
  glassixViewSchema,
  type GlassixView,
} from '@/api/contracts/glassix-import';
import { glassixImportEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

/**
 * History from Glassix: check a key, start, read, continue.
 *
 * ⚠⚠ THE BODY CARRIES THE CUSTOMER'S GLASSIX KEY AND SECRET. They go in the POST body only: never a
 *    URL, never a log line (only the status and the code are logged), never an answer - nothing
 *    returned here contains them, so nothing can put them back into the form. Every test mocks
 *    `serverApi`; walks answer from a local mock.
 */

export interface GlassixKey {
  readonly workspace: string;
  readonly userName: string;
  readonly apiKey: string;
  readonly apiSecret: string;
}

export type GlassixRefusal =
  | 'incomplete'
  | 'invalid_input'
  | 'invalid_months'
  | 'auth_failed'
  | 'no_api'
  | 'workspace_not_found'
  | 'rate_limited'
  | 'glassix_unavailable'
  | 'import_running'
  | 'not_resumable'
  | 'not_found'
  | 'forbidden'
  | 'failed';

const KNOWN: readonly GlassixRefusal[] = [
  'invalid_input',
  'invalid_months',
  'auth_failed',
  'no_api',
  'workspace_not_found',
  'rate_limited',
  'glassix_unavailable',
  'import_running',
  'not_resumable',
  'not_found',
];

/** The route's code (`{ error }`, either case) in our words' keys; anything else is "failed". */
function refusalOf(cause: unknown): GlassixRefusal {
  if (!isApiError(cause)) return 'failed';
  const code = (cause.code ?? cause.developerMessage ?? '').toLowerCase();
  const known = KNOWN.find((each) => each === code);
  if (known) return known;
  if (cause.status === 403) return 'forbidden';
  if (cause.status === 404) return 'not_found';
  if (cause.status === 429) return 'rate_limited';
  return 'failed';
}

/** After `signInIfSignedOut` (the repo guard wants it first in each catch). */
function refused(cause: unknown, event: string): GlassixRefused {
  // The status and the code only: the request held a secret.
  logger.warn(event, {
    status: isApiError(cause) ? cause.status : undefined,
    code: isApiError(cause) ? (cause.code ?? cause.developerMessage) : undefined,
  });
  return {
    ok: false as const,
    reason: refusalOf(cause),
    retryAfterSeconds: isApiError(cause) ? (cause.retryAfterSeconds ?? null) : null,
  };
}

/** The four fields trimmed, or null when one is missing - nothing incomplete is sent. */
function keyOf(key: GlassixKey): GlassixKey | null {
  const read = {
    workspace: key.workspace.trim(),
    userName: key.userName.trim(),
    apiKey: key.apiKey.trim(),
    apiSecret: key.apiSecret.trim(),
  };
  return Object.values(read).every((value) => value !== '') ? read : null;
}

export type GlassixRefused = {
  readonly ok: false;
  readonly reason: GlassixRefusal;
  readonly retryAfterSeconds: number | null;
};
const incomplete: GlassixRefused = { ok: false, reason: 'incomplete', retryAfterSeconds: null };

/** "Check the key": stores nothing on the server. */
export async function checkGlassix(
  key: GlassixKey,
): Promise<{ readonly ok: true; readonly users: number | null } | GlassixRefused> {
  const body = keyOf(key);
  if (!body) return incomplete;
  try {
    const read = await serverApi().post({
      endpoint: glassixImportEndpoints.check(),
      payload: glassixCheckSchema,
      body,
      raw: true,
    });
    return { ok: true, users: read.users };
  } catch (cause) {
    await signInIfSignedOut(cause);
    return refused(cause, 'glassix.check_failed');
  }
}

export type ViewResult = { readonly ok: true; readonly view: GlassixView } | GlassixRefused;

/** Start: the route probes the key first, then stores it encrypted. */
export async function startGlassix(key: GlassixKey, monthsBack: number): Promise<ViewResult> {
  const body = keyOf(key);
  if (!body) return incomplete;
  try {
    const view = await serverApi().post({
      endpoint: glassixImportEndpoints.start(),
      payload: glassixViewSchema,
      body: { ...body, monthsBack },
    });
    return { ok: true, view };
  } catch (cause) {
    await signInIfSignedOut(cause);
    const refusal = refused(cause, 'glassix.start_failed');
    // ★ One is already running (409, its id in `data`, Backend 2159a3eec): show it, not a form.
    const running = isApiError(cause) ? cause.errorData?.importId : undefined;
    if (refusal.reason === 'import_running' && typeof running === 'string' && running !== '') {
      const read = await readGlassix(running);
      if (read.ok) return read;
    }
    return refusal;
  }
}

export async function readGlassix(id: string): Promise<ViewResult> {
  try {
    const view = await serverApi().get({
      endpoint: glassixImportEndpoints.one(id),
      payload: glassixViewSchema,
    });
    return { ok: true, view };
  } catch (cause) {
    await signInIfSignedOut(cause);
    return refused(cause, 'glassix.read_failed');
  }
}

/** Continue a stopped import; with a key, the new one replaces a changed or revoked key. */
export async function resumeGlassix(id: string, key: GlassixKey | null): Promise<ViewResult> {
  const body = key === null ? {} : keyOf(key);
  if (!body) return incomplete;
  try {
    const view = await serverApi().post({
      endpoint: glassixImportEndpoints.resume(id),
      payload: glassixViewSchema,
      body,
    });
    return { ok: true, view };
  } catch (cause) {
    await signInIfSignedOut(cause);
    return refused(cause, 'glassix.resume_failed');
  }
}
