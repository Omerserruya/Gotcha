import 'server-only';

import { cache } from 'react';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { currentUserSchema, type CurrentUser } from '@/api/contracts/identity';
import { authEndpoints } from '@/api/endpoints/registry';

/** The longest a throttled `/auth/me` waits before its one second try. */
export const ME_RETRY_MAX_MS = 1_000;
/** The wait when the 429 names none (the gateway's own refusal does not). */
export const ME_RETRY_DEFAULT_MS = 500;

/**
 * `/api/auth/me`, once per request.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ ONE READ FOR THE GATE, THE SHELL AND THE INBOX
 * ════════════════════════════════════════════════════════════════════════════
 * The layout's gate, the rail's foot (AppShell) and `loadInbox` each read
 * `/auth/me` on their own, so an inbox render sent it two or three times, at
 * the same instant, keyed on the same IP. Prod 09.12: a live refresh of the
 * inbox fired about 20 reads at once, the gateway's burst was 20, and `/me`
 * drew the 429 - the gate then drew "unavailable" over a working workspace.
 * `cache` is per request (React's server cache), never across requests: a
 * role change, a sign-out or a new tenant is read fresh on the next render.
 *
 * ── A 429 IS TRIED ONCE MORE ──
 * A burst refusal clears within a second. One more try after the route's own
 * wait (capped at `ME_RETRY_MAX_MS`), and then the failure stands: every
 * caller keeps its own meaning for it (the gate's "unavailable", the shell's
 * unnamed person). Nothing else is retried - a 401 is signed out, and a 5xx
 * is not a burst.
 */
async function readMe(): Promise<CurrentUser> {
  const read = () => serverApi().get({ endpoint: authEndpoints.me(), payload: currentUserSchema });
  try {
    return await read();
  } catch (cause) {
    if (!isApiError(cause) || cause.status !== 429) throw cause;
    const asked = cause.retryAfterSeconds;
    const wait =
      typeof asked === 'number' && Number.isFinite(asked) && asked >= 0
        ? Math.min(asked * 1_000, ME_RETRY_MAX_MS)
        : ME_RETRY_DEFAULT_MS;
    await new Promise((resolve) => setTimeout(resolve, wait));
    return read();
  }
}

export const loadMe = cache(readMe);
