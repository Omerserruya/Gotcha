import { NextResponse, type NextRequest } from 'next/server';

import { isApiError } from '@/api/client/api-error';
import { assertSameOrigin } from '@/api/client/csrf';
import { realtimeTicketSchema } from '@/api/contracts/presence';
import { realtimeEndpoints } from '@/api/endpoints/registry';
import { serverApi } from '@/api/client/server-api';
import { activeSession } from '@/auth/session-store';
import { logger } from '@/observability/logger';
import { refuseOnCredentialSurface } from '@/api/client/credential-surface';
import { isSupportEnded } from '@/support/support-codes';
import { SUPPORT_COOKIE } from '@/support/support-cookie';

/**
 * Mints a socket handshake ticket for the browser.
 *
 * This exists rather than the page calling the platform through the BFF
 * because a ticket is a credential: it is minted, handed over once, and spent
 * immediately. Routing it through its own endpoint keeps that lifecycle
 * visible and keeps the ticket out of any cached response.
 *
 * ★ `/api/session/ticket`, NOT the platform's `/api/realtime/ticket` (2026-10-21,
 * the app moved to the root). The gateway sends `/api/realtime` to the auth
 * service, and this handler calls that same path through `API_BASE_URL` -
 * the same gateway. Named like the platform's, giving it to this app would
 * have it call itself. `api-routes-at-root.test.ts` keeps every route here on
 * a path the gateway gives this app.
 *
 * `no-store` is not decoration. A ticket is single-use and lives 60 seconds; a
 * cached one is either already spent or about to expire, and either way the
 * socket fails in a way that looks like a network fault.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  /*
   * ★★ NOT REACHABLE ON THE SIGN-IN ORIGIN. The middleware's refusal cannot
   * see this file - its matcher excludes `/api` - so this route was covered
   * there by the gateway allowlist and by nothing else, while every page route
   * had two independent refusals.
   */
  const notHere = refuseOnCredentialSurface(request);
  if (notHere) return notHere;

  const originError = assertSameOrigin(request);
  if (originError) return originError;

  /*
   * ★★ SIGNED OUT IS NOT "UNAVAILABLE" (prod, 09.12). A tab whose session had
   *   ended asked for a ticket every 30 seconds for good: the renewal here
   *   failed, the platform was called with no token, refused it, and this
   *   answered 502 - which the socket reads as a blip and retries. Renewed
   *   first (`activeSession` refreshes where the cookie can be kept, as a
   *   page request does); no session, a 401 the socket stops on, and the
   *   platform is not called.
   */
  const session = await activeSession();
  if (!session) {
    logger.info('realtime.ticket_signed_out', { platform: false });
    return signedOut();
  }

  try {
    /*
     * ★★ ENVELOPED: the platform answers `{ data: { ticket, expiresInSeconds } }`
     * (auth routes/realtime.ts), and the client unwraps a top-level `data`.
     * Read `raw`, the schema looked for `ticket` beside `data` and refused
     * every ticket the platform minted (2026-10-11).
     */
    const ticket = await serverApi().post({
      endpoint: realtimeEndpoints.ticket(),
      payload: realtimeTicketSchema,
    });

    return NextResponse.json(ticket, {
      headers: { 'cache-control': 'no-store, private' },
    });
  } catch (cause) {
    /*
     * ★★ SUPPORT MODE ENDED, found by the socket's next ticket: a socket
     *   outlives the session it was opened in, and its reconnect is where the
     *   platform says so. Its code, passed on (the provider sends the admin
     *   to the console), and the support cookie cleared - as the BFF does.
     */
    if (isApiError(cause) && cause.status === 401 && isSupportEnded(cause.code)) {
      const response = NextResponse.json(
        { error: 'support_ended', code: cause.code },
        { status: 401, headers: { 'cache-control': 'no-store, private' } },
      );
      response.cookies.delete({ name: SUPPORT_COOKIE, path: '/' });
      return response;
    }
    // The platform refusing the token we just renewed: over, as above.
    if (isApiError(cause) && cause.status === 401) {
      logger.info('realtime.ticket_signed_out', { platform: true });
      return signedOut();
    }
    logger.warn('realtime.ticket_failed', { cause });
    return NextResponse.json({ error: 'ticket_unavailable' }, { status: 502 });
  }
}

/** The socket's cue to stop asking: the page, renewed or sent to sign in, decides what next. */
function signedOut(): NextResponse {
  return NextResponse.json(
    { error: 'signed_out' },
    { status: 401, headers: { 'cache-control': 'no-store, private' } },
  );
}
