import 'server-only';

import { createHash } from 'node:crypto';

import { logger } from '@/observability/logger';

import { oidcConfiguration, refreshTokenGrant } from './oidc';
import { nowInSeconds, type Session } from './session';

/**
 * Spending a refresh token - the one place it happens.
 *
 * ★★ AUTHENTIK ROTATES: every refresh issues a new refresh token and the old
 * one dies (`refresh_token_threshold = 0`). Presenting a dead one again is a
 * replay to Authentik: "Refresh token is revoked", a `suspicious_request`
 * event, and the whole chain is revoked - the person is signed out. So a
 * refresh token must never be spent twice.
 *
 * ★★ AND THE BROWSER CAN HOLD A SPENT ONE FOR LONG (prod, 2026-12-02: six
 *   sign-outs in a week, lined up with deploys). The new token rides on the
 *   Set-Cookie of whichever response renewed it - often a prefetch. When that
 *   response never reaches the browser (cancelled by the client, cut by a
 *   gateway or service recreate), the cookie keeps the spent token. This file
 *   used to remember a refresh for 30 seconds; the next request after that
 *   spent the dead token, and Authentik ended the session.
 *
 *   So each SESSION's chain is remembered - its latest tokens and digests of
 *   the refresh tokens it has spent - until the session's absolute expiry. A
 *   request carrying an older token of the same session gets the latest
 *   tokens (and its response re-sets the cookie); it is never spent again.
 *
 * ★ Keyed by the session's own `sub` and `sid`, which live inside the sealed
 *   cookie: they cannot be chosen without SESSION_SECRET, and a token spent by
 *   one session is never answered with another's.
 * ★ One map per process, on `globalThis`: the proxy and the route handlers are
 *   separate bundles, and a module-level map was one map EACH.
 * ⚠ Memory only: a restart forgets the chains, and a token spent just before
 *   it can still be replayed after. A shared store (Redis) closes that.
 */

/** Chains kept at most; the least recently used goes first. */
export const MAX_CHAINS = 20_000;
/** Spent-token digests kept per chain: a cookie is never more than a few behind. */
export const MAX_SPENT_PER_CHAIN = 24;
/**
 * A remembered latest session is handed out as is only while it has this long
 * left; otherwise it is renewed first (the proxy renews 300s ahead).
 */
export const LATEST_USABLE_SECONDS = 300;

interface Chain {
  latest: Session;
  readonly spent: string[];
  /** Epoch ms; the session's absolute expiry. */
  readonly until: number;
}
interface Refreshes {
  readonly chains: Map<string, Chain>;
  readonly inFlight: Map<string, Promise<Session | null>>;
}
const REFRESHES = Symbol.for('gotcha.auth.refreshes.v2');
const refreshes: Refreshes = ((globalThis as Record<symbol, Refreshes | undefined>)[REFRESHES] ??= {
  chains: new Map(),
  inFlight: new Map(),
});

const digest = (token: string): string => createHash('sha256').update(token).digest('base64url');
const chainKey = (session: Session): string => `${session.sub}\u0000${session.sid}`;

function remember(key: string, spentToken: string | undefined, result: Session): void {
  const before = refreshes.chains.get(key);
  const spent = before ? [...before.spent] : [];
  if (spentToken) spent.push(digest(spentToken));
  while (spent.length > MAX_SPENT_PER_CHAIN) spent.shift();
  refreshes.chains.delete(key);
  refreshes.chains.set(key, { latest: result, spent, until: result.abs * 1000 });
  while (refreshes.chains.size > MAX_CHAINS) {
    const oldest = refreshes.chains.keys().next().value;
    if (oldest === undefined) break;
    refreshes.chains.delete(oldest);
  }
}

async function performRefresh(session: Session): Promise<Session | null> {
  if (!session.rt) {
    logger.warn('auth.refresh.no_refresh_token', { sessionId: session.sid });
    return null;
  }
  try {
    const tokens = await refreshTokenGrant(await oidcConfiguration(), session.rt);
    const expiresIn = tokens.expires_in ?? 300;
    return {
      ...session,
      at: tokens.access_token,
      // Rotation: the new one, always, when offered.
      rt: tokens.refresh_token ?? session.rt,
      exp: Math.floor(Date.now() / 1000) + expiresIn,
    };
  } catch (cause) {
    // Revoked, rotated out, or ended at the identity provider: signed out.
    logger.warn('auth.refresh.failed', { sessionId: session.sid, cause });
    return null;
  }
}

/** A session with a fresh access token, or `null` when the session is over. */
export function refreshSession(session: Session): Promise<Session | null> {
  const key = chainKey(session);
  let chain = refreshes.chains.get(key);
  if (chain && chain.until <= Date.now()) {
    refreshes.chains.delete(key);
    chain = undefined;
  }

  // A refresh of this session already under way: everyone waits for it, the
  // stale cookie too - the latest it would be handed is being spent right now.
  const inFlight = refreshes.inFlight.get(key);
  if (inFlight) return inFlight;

  let spend = session;
  if (
    chain &&
    session.rt &&
    session.rt !== chain.latest.rt &&
    chain.spent.includes(digest(session.rt))
  ) {
    // ★★ An older token of this very session: the browser never kept the
    // newer cookie. Hand it the latest - never spend the dead one.
    logger.info('auth.refresh.caught_up', { sessionId: session.sid });
    if (chain.latest.exp - LATEST_USABLE_SECONDS > nowInSeconds())
      return Promise.resolve(chain.latest);
    spend = chain.latest;
  }

  const promise = performRefresh(spend)
    .then((result) => {
      if (result) remember(key, spend.rt, result);
      else refreshes.chains.delete(key);
      return result;
    })
    .finally(() => {
      refreshes.inFlight.delete(key);
    });
  refreshes.inFlight.set(key, promise);
  return promise;
}
