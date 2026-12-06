import { NextResponse, type NextRequest } from 'next/server';

import { markerOf, ACCOUNT_GOOGLE_MARKERS } from '@/api/contracts/google-sign-in';
import { recordSignIn } from '@/api/client/sign-in-record';
import {
  CONNECT_COOKIE,
  CONNECT_COOKIE_PATH,
  TERMS_PENDING_COOKIE,
  termsPendingCookieOptions,
  unsealConnectIntent,
} from '@/auth/google-sign-in';
import {
  APP_HANDOFF_COOKIE,
  APP_HANDOFF_COOKIE_PATH,
  APP_TRIP_COOKIE,
  APP_HANDOFF_RETURN,
  sealHandoffCode,
  unsealHandoffStart,
} from '@/auth/app-handoff';
import { LOGIN_STATE_COOKIE, LOGIN_STATE_COOKIE_PATH, unsealLoginState } from '@/auth/login-state';
import { authorizationCodeGrant, oidcConfiguration } from '@/auth/oidc';
import {
  idTokenCookieOptions,
  sealIdToken,
  sealSession,
  sessionCookieOptions,
  type Session,
} from '@/auth/session';
import { serverEnv } from '@/config/env.server';
import { logger } from '@/observability/logger';
import { appUrl } from '@/lib/base-path';
import { refuseOnCredentialSurface } from '@/api/client/credential-surface';
import { inLocale, LOCALE_COOKIE, localeCookieOptions } from '@/auth/locale-landing';

/**
 * Completes sign-in.
 *
 * `authorizationCodeGrant` verifies the `state` and the PKCE challenge for us;
 * a mismatch throws rather than producing a session, which is what closes the
 * CSRF and code-injection holes on this endpoint.
 */
/**
 * Every answer this endpoint gives is about one single-use code.
 *
 * ★★ NONE OF THEM MAY BE STORED. The success path carries a `Set-Cookie`
 * holding a sealed session; the failure paths carry a reason for one specific
 * attempt. A replayed copy of either is a stale answer to a question the
 * browser thinks it just asked - somebody who has signed out being sent onward
 * by a redirect recorded while they were signed in, or a stale
 * `?error=expired` shown after a sign-in that actually worked.
 *
 * ★ Not a claim that a shared cache would hold these. They are `Set-Cookie`
 *   responses on a 307, which a shared cache must not store anyway, and 307 is
 *   not on RFC 9111’s heuristic list. It is the browser’s own back/forward and
 *   in-memory caches this speaks to, which obey `no-store` and do not consult
 *   that rule.
 */
/**
 * Every answer this route gives goes through here - which is why the Google
 * connect intent is deleted here too: on every outcome, success or failure,
 * so a connect nobody finished never meets a later sign-in.
 */
function uncached(response: NextResponse): NextResponse {
  response.headers.set('cache-control', 'no-store');
  response.cookies.delete({ name: CONNECT_COOKIE, path: CONNECT_COOKIE_PATH });
  return response;
}

/** Where a sign-in that finished a Google connect lands: the card it started from. */
const CONNECT_LANDING = '/settings/security';

export async function GET(request: NextRequest): Promise<NextResponse> {
  /*
   * ★★ NOT REACHABLE ON THE SIGN-IN ORIGIN. The middleware's refusal cannot
   * see this file - its matcher excludes `/api` - so this route was covered
   * there by the gateway allowlist and by nothing else, while every page route
   * had two independent refusals.
   */
  const notHere = refuseOnCredentialSurface(request);
  if (notHere) return notHere;

  const env = serverEnv();
  // See `redirectUri`: an absolute path would discard the mount point.
  const signInUrl = new URL(appUrl('/sign-in', env.APP_ORIGIN));

  const loginState = await unsealLoginState(request.cookies.get(LOGIN_STATE_COOKIE)?.value);
  if (!loginState) {
    // Expired, replayed, or never started here.
    signInUrl.searchParams.set('error', 'expired');
    return uncached(NextResponse.redirect(signInUrl.toString()));
  }

  if (request.nextUrl.searchParams.has('error')) {
    logger.warn('auth.callback.provider_error', {
      error: request.nextUrl.searchParams.get('error'),
    });
    signInUrl.searchParams.set('error', 'denied');
    return uncached(NextResponse.redirect(signInUrl.toString()));
  }

  let tokens;
  try {
    /*
     * `request.nextUrl` is a NextURL, not a URL, and openid-client rejects it
     * with `instanceof`. Rebuilding on APP_ORIGIN also pins the origin to the
     * one that produced the registered redirect_uri, rather than trusting
     * whatever host header reached us.
     */
    const currentUrl = new URL(
      `${request.nextUrl.pathname}${request.nextUrl.search}`,
      env.APP_ORIGIN,
    );
    tokens = await authorizationCodeGrant(await oidcConfiguration(), currentUrl, {
      pkceCodeVerifier: loginState.v,
      expectedState: loginState.s,
      /*
       * ⚠ PASSED ONLY WHEN THE SEALED STATE HAS ONE, AND THAT IS NOT LAZINESS.
       *   `openid-client` is symmetric: `expectedNonce: undefined` means "the
       *   ID Token must NOT carry a nonce". So a cookie from a build that did
       *   not send one still completes, and a cookie that did send one is
       *   checked. Passing an empty string, or always passing, would break one
       *   of those two.
       *
       * ⚠ The rollback direction is the asymmetric one: an authorize from
       *   THIS build landing on an older callback would be refused, because
       *   the token carries a nonce that callback does not expect. It fails
       *   closed - back to sign-in with `exchange_failed` - rather than
       *   issuing a session, which is the correct direction to fail in.
       */
      ...(loginState.n ? { expectedNonce: loginState.n } : {}),
    });
  } catch (cause) {
    logger.error('auth.callback.exchange_failed', { cause });
    signInUrl.searchParams.set('error', 'exchange_failed');
    return uncached(NextResponse.redirect(signInUrl.toString()));
  }

  const claims = tokens.claims();
  if (!claims?.sub) {
    signInUrl.searchParams.set('error', 'exchange_failed');
    return uncached(NextResponse.redirect(signInUrl.toString()));
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const session: Session = {
    sub: claims.sub,
    sid: globalThis.crypto.randomUUID(),
    at: tokens.access_token,
    rt: tokens.refresh_token,
    exp: nowSeconds + (tokens.expires_in ?? 300),
    abs: nowSeconds + env.SESSION_MAX_AGE_SECONDS,
  };

  logger.info('auth.callback.success', { sessionId: session.sid });

  /*
   * ══════════════════════════════════════════════════════════════════════
   * ★★ THE ID TOKEN, FOR SIGNING OUT WITHOUT THE PROVIDER ASKING PERMISSION
   * ══════════════════════════════════════════════════════════════════════
   * Kept in its own cookie, scoped to the logout path, because the 4 KB limit
   * is PER COOKIE and the session already uses 2.6 KB of one.
   *
   * ⚠ ITS FAILURE IS NOT THE SIGN-IN'S FAILURE. If it will not fit, or there
   *   is no id token in the grant, the person still gets a session - they
   *   simply see the provider's confirmation screen when they later sign out.
   *   Failing the sign-in over a logout convenience would be absurd.
   */
  let sealedIdToken: string | null = null;
  if (tokens.id_token) {
    try {
      sealedIdToken = await sealIdToken(tokens.id_token);
    } catch (cause) {
      logger.warn('auth.callback.id_token_too_large', { cause });
    }
  }

  let sealed;
  try {
    sealed = await sealSession(session);
  } catch (cause) {
    // Setting it anyway would produce a cookie the browser discards, i.e. an
    // endless sign-in loop. One legible failure is better.
    logger.error('auth.callback.session_too_large', { cause });
    signInUrl.searchParams.set('error', 'session_too_large');
    return uncached(NextResponse.redirect(signInUrl.toString()));
  }

  /*
   * ★★ AND THIS ONE IS WHERE THE USER ACTUALLY LANDS AFTER SIGNING IN.
   *
   * `NextResponse.redirect` builds a raw `Response` and **does not apply the
   * base path** - unlike `redirect()` from `next/navigation`. `loginState.r`
   * is an unprefixed in-app path (`safeReturnPath` guarantees a leading slash
   * or `/`), so under a mount point this sent people to the root after a
   * successful sign-in: the legacy product, with a valid session for this one.
   *
   * The most invisible failure of the whole set, because it only happens after
   * a login that worked.
   */
  /*
   * ══════════════════════════════════════════════════════════════════════
   * ★★ GOOGLE SIGN-IN: THE RECORD, THE CONNECT ANSWER, THE TERMS (2026-11-22)
   * ══════════════════════════════════════════════════════════════════════
   * One best-effort call with the NEW token (`recordSignIn`): Backend writes
   * the sign-in audit line and retires the invitation links, and answers
   * whether this finished a Google connect and whether the Terms are owed.
   * Its failure is `null`, and `null` means no marker of any kind.
   */
  const connectSubject = await unsealConnectIntent(request.cookies.get(CONNECT_COOKIE)?.value);
  const record = await recordSignIn(tokens.access_token, connectSubject, request.headers);
  const connectMarker = markerOf(record?.google, ACCOUNT_GOOGLE_MARKERS);
  /*
   * Back to the connected-accounts card when this sign-in answered a connect:
   * with Backend's marker, or with none when it was Google and the answer was
   * null (the card's own read then shows the state). A password sign-in after
   * an abandoned connect goes where it was going.
   */
  const landing: string = connectMarker
    ? `${CONNECT_LANDING}?google=${connectMarker}`
    : connectSubject !== null && record?.method === 'google'
      ? CONNECT_LANDING
      : loginState.r;
  /* The person's language, not the browser's that started the sign-in. */
  const locale = record?.locale ?? null;
  const localised = inLocale(landing, locale);

  /*
   * ══════════════════════════════════════════════════════════════════════
   * ★★ THE APP'S SIGN-IN: THE COOKIES GO TO THE APP, NOT TO THIS BROWSER
   * ══════════════════════════════════════════════════════════════════════
   * Started by /api/bff/app-sign-in/start in the phone's auth browser. The
   * session, the ID token and the Terms marker go into a 60-second code
   * bound to the app's verifier, handed back on the app's scheme; the app
   * redeems it inside its WebView (`auth/app-handoff.ts`). Nothing is set
   * here: this browser is not where the person works.
   */
  const appChallenge = await unsealHandoffStart(request.cookies.get(APP_HANDOFF_COOKIE)?.value);
  if (appChallenge) {
    const code = await sealHandoffCode(appChallenge, {
      s: sealed,
      i: sealedIdToken,
      t: record?.termsRequired === true,
      l: record?.locale ?? null,
    });
    const back = new URL(APP_HANDOFF_RETURN);
    back.searchParams.set('code', code);
    // The trip's own challenge (already public: it was in the start URL), so
    // the app takes only ITS return - never a stale or foreign one (29.11).
    back.searchParams.set('c', appChallenge);
    const toTheApp = NextResponse.redirect(back.toString());
    toTheApp.cookies.delete({ name: APP_HANDOFF_COOKIE, path: APP_HANDOFF_COOKIE_PATH });
    toTheApp.cookies.delete({ name: APP_TRIP_COOKIE, path: '/' });
    toTheApp.cookies.delete({ name: LOGIN_STATE_COOKIE, path: LOGIN_STATE_COOKIE_PATH });
    logger.info('auth.callback.app_handoff', { sessionId: session.sid });
    return uncached(toTheApp);
  }

  const response = NextResponse.redirect(appUrl(localised as `/${string}`, env.APP_ORIGIN));
  const cookieOptions = sessionCookieOptions();
  response.cookies.set(cookieOptions.name, sealed, cookieOptions);
  if (locale) response.cookies.set(LOCALE_COOKIE, locale, localeCookieOptions);

  // Owed only when the record says so; anything else clears an old marker.
  if (record?.termsRequired) {
    const termsOptions = termsPendingCookieOptions();
    response.cookies.set(termsOptions.name, '1', termsOptions);
  } else {
    response.cookies.delete({ name: TERMS_PENDING_COOKIE, path: termsPendingCookieOptions().path });
  }

  /*
   * ★ Beside the session, not inside it. Scoped to the logout path, so it
   *   costs nothing on every other request this product makes.
   */
  if (sealedIdToken) {
    const idTokenOptions = idTokenCookieOptions();
    response.cookies.set(idTokenOptions.name, sealedIdToken, idTokenOptions);
  }
  // Same constant as the setter: a delete whose path does not match is a
  // no-op, and a stale sealed state can be picked up by the next attempt.
  response.cookies.delete({ name: LOGIN_STATE_COOKIE, path: LOGIN_STATE_COOKIE_PATH });
  return uncached(response);
}
