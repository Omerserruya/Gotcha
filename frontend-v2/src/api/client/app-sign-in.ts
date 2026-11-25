'use client';

import { appPath } from '@/lib/base-path';
import { servedLocale, type SignInLocale } from '@/auth/locale-landing';

/**
 * The app's Google handoff, from the WebView: the code from gotcha://auth/done
 * and the verifier that only the app holds, traded for the session cookies
 * (`app/api/bff/app-sign-in/redeem`, `auth/app-handoff.ts`).
 *
 * ★ A client for this app's own route, outside `HttpClient`: the answer is
 *   the cookies it sets, not a body to parse. Same-origin, so the browser
 *   sends the Origin header the route checks.
 */
/** Clears an abandoned app trip's cookies in this browser (see the route). */
export async function cancelAppTrip(): Promise<void> {
  try {
    await fetch(appPath('/api/bff/app-sign-in/cancel'), {
      method: 'POST',
      credentials: 'same-origin',
    });
  } catch {
    /* Best effort: the cookie expires on its own within 5 minutes. */
  }
}

/**
 * `false` when the code was not taken; otherwise the person's language the
 * sign-in record named (or `null`), for the app to land in.
 */
export async function redeemAppSignIn(
  code: string,
  verifier: string,
): Promise<false | { readonly locale: SignInLocale | null }> {
  try {
    const response = await fetch(appPath('/api/bff/app-sign-in/redeem'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ code, verifier }),
    });
    if (!response.ok) return false;
    const body = (await response.json().catch(() => null)) as { locale?: unknown } | null;
    return { locale: servedLocale(body?.locale) };
  } catch {
    return false;
  }
}
