import { NextResponse, type NextRequest } from 'next/server';

import { assertSameOrigin } from '@/api/client/csrf';
import { refuseOnCredentialSurface } from '@/api/client/credential-surface';
import { APP_HANDOFF_COOKIE, APP_HANDOFF_COOKIE_PATH, APP_TRIP_COOKIE } from '@/auth/app-handoff';

/**
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ AN ABANDONED APP TRIP DOES NOT CATCH THE NEXT WEBSITE SIGN-IN
 * ════════════════════════════════════════════════════════════════════════════
 * On Android the app's Google trip runs in Custom Tabs, which is Chrome's own
 * cookie jar. Closed halfway, it leaves the handoff cookie in Chrome; a
 * website sign-in in Chrome within its lifetime would then reach the callback
 * with it and be sent to gotcha:// instead of the website.
 *
 * The app cannot clear Chrome's cookies from its WebView - a different jar -
 * so the website does: our sign-in page, opened fresh (no Google return, no
 * flow to resume, no last hop) while the trip's marker is there, calls this
 * from that same browser. It clears both of the trip's cookies and nothing
 * else. Same origin only; nothing to read in the answer.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const notHere = refuseOnCredentialSurface(request);
  if (notHere) return notHere;
  const crossOrigin = assertSameOrigin(request);
  if (crossOrigin) return crossOrigin;

  const response = new NextResponse(null, { status: 204 });
  response.headers.set('cache-control', 'no-store');
  response.cookies.delete({ name: APP_HANDOFF_COOKIE, path: APP_HANDOFF_COOKIE_PATH });
  response.cookies.delete({ name: APP_TRIP_COOKIE, path: '/' });
  return response;
}
