import { unstable_isUnrecognizedActionError } from 'next/navigation';

/**
 * ★★ A PAGE FROM THE LAST BUILD CALLS AN ACTION THIS BUILD DOES NOT HAVE.
 *
 * Dev 14.12, right after a deploy: Omer's open /he/settings/channels tab
 * posted six server actions by the ids of the build before, the server
 * answered 404 ("Server action not found"), and the route's error boundary
 * drew "try again, or contact support". Every merchant with a tab open across
 * a deploy meets it. The page is simply older than the server; loading it
 * again is the whole repair.
 *
 * Next marks it on the client (`UnrecognizedActionError`, the
 * `x-nextjs-action-not-found` header); the message is the fallback for an
 * error that crossed a boundary as a plain Error.
 */
const STALE_MESSAGE = /Server Action ".*" was not found on the server|Failed to find Server Action/;

export function isStaleActionError(error: unknown): boolean {
  if (unstable_isUnrecognizedActionError(error)) return true;
  return error instanceof Error && STALE_MESSAGE.test(error.message);
}

/**
 * Once per half a minute, whatever page: a cookie, because it outlives the
 * reload (history state is rewritten by the router as it starts) and asks
 * for no storage. A page that fails the same way after its reload is not
 * stale - it is broken, and gets the error screen.
 */
export const STALE_RELOAD_MARK = 'gotcha_stale_reload';
const STALE_RELOAD_WINDOW_S = 30;

/** Would `reloadForStaleAction` reload? A pure read, for a render. */
export function willReloadForStaleAction(error: unknown): boolean {
  if (typeof document === 'undefined' || !isStaleActionError(error)) return false;
  return !document.cookie
    .split(';')
    .some((part) => part.trim().startsWith(`${STALE_RELOAD_MARK}=`));
}

/** Reload, if this is a stale action and no reload for one just happened. `true` when reloading. */
export function reloadForStaleAction(error: unknown): boolean {
  if (!willReloadForStaleAction(error)) return false;
  const secure = window.location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${STALE_RELOAD_MARK}=1; Max-Age=${STALE_RELOAD_WINDOW_S}; Path=/; SameSite=Lax${secure}`;
  window.location.reload();
  return true;
}
