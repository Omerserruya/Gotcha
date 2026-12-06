/*
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from './session';

/**
 * A fake identity provider that rotates the way Authentik is configured to
 * (`refresh_token_threshold = 0`): every refresh issues a new refresh token
 * and the one just spent dies. ★★ And it treats a spent token presented again
 * the way Authentik does: a replay - "Refresh token is revoked" - and the
 * whole chain is revoked, so even the newest token stops working.
 */
const idp = vi.hoisted(() => {
  const live = new Set<string>(['rt-1']);
  const spent = new Set<string>();
  let issued = 1;
  let replays = 0;
  const grant = vi.fn(async (_config: unknown, rt: string) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (spent.has(rt)) {
      replays += 1;
      live.clear();
      throw new Error('invalid_grant: Refresh token is revoked');
    }
    if (!live.has(rt)) throw new Error('invalid_grant: unknown refresh token');
    live.delete(rt);
    spent.add(rt);
    issued += 1;
    live.add(`rt-${issued}`);
    return { access_token: `at-${issued}`, refresh_token: `rt-${issued}`, expires_in: 1800 };
  });
  return {
    grant,
    replays: () => replays,
    isLive: (rt: string) => live.has(rt),
    issue: (rt: string) => live.add(rt),
    revokeAll: () => live.clear(),
    reset: () => {
      live.clear();
      spent.clear();
      live.add('rt-1');
      issued = 1;
      replays = 0;
    },
  };
});
vi.mock('server-only', () => ({}));
vi.mock('./oidc', () => ({
  oidcConfiguration: async () => ({}),
  refreshTokenGrant: idp.grant,
}));

const { refreshSession, MAX_CHAINS, LATEST_USABLE_SECONDS } = await import('./refresh');

const session = (rt: string, over: Partial<Session> = {}): Session => ({
  sub: 's',
  sid: 'sid',
  at: 'at-old',
  rt,
  exp: 1,
  abs: 2_000_000_000,
  ...over,
});

const store = () =>
  (
    globalThis as Record<
      symbol,
      { chains: Map<unknown, unknown>; inFlight: Map<unknown, unknown> } | undefined
    >
  )[Symbol.for('gotcha.auth.refreshes.v2')];

beforeEach(() => {
  idp.reset();
  idp.grant.mockClear();
  vi.useRealTimers();
  store()?.chains.clear();
  store()?.inFlight.clear();
});

describe('★★ rotation - the session lives past the first refresh', () => {
  it('two refreshes in a row: each spends the token the last one issued, and both succeed', async () => {
    const first = await refreshSession(session('rt-1'));
    expect(first?.rt).toBe('rt-2');
    expect(first?.at).toBe('at-2');
    const second = await refreshSession(first!);
    expect(second?.rt).toBe('rt-3');
    expect(second?.exp).toBeGreaterThan(Date.now() / 1000 + 1700);
  });

  it('six reads at once spend the token once', async () => {
    const all = await Promise.all(Array.from({ length: 6 }, () => refreshSession(session('rt-1'))));
    expect(idp.grant).toHaveBeenCalledTimes(1);
    expect(new Set(all.map((s) => s?.rt))).toEqual(new Set(['rt-2']));
  });

  it('a request that arrives with the old cookie just after: the same new session', async () => {
    const first = await refreshSession(session('rt-1'));
    const late = await refreshSession(session('rt-1'));
    expect(idp.grant).toHaveBeenCalledTimes(1);
    expect(late).toEqual(first);
  });
});

describe('★★ the sign-out (prod, 02.12): a renewal the browser never kept, found long after', () => {
  it('★★ the old cookie 20 minutes later gets the latest session; the dead token is NEVER spent again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const renewed = await refreshSession(session('rt-1'));
    // The response carrying rt-2 was cut (a cancelled prefetch, a recreate).
    // 20 minutes on, the browser still sends rt-1.
    vi.setSystemTime(Date.now() + 20 * 60_000);
    const caughtUp = await refreshSession(session('rt-1'));
    expect(caughtUp).toEqual(renewed);
    expect(idp.grant).toHaveBeenCalledTimes(1);
    expect(idp.replays()).toBe(0);
    expect(idp.isLive('rt-2')).toBe(true);
  });

  it('★★ hours later, past the latest token too: renewed from the LATEST token, not the dead one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await refreshSession(session('rt-1'));
    vi.setSystemTime(Date.now() + 3 * 3600_000);
    const later = await refreshSession(session('rt-1'));
    expect(later?.rt).toBe('rt-3');
    expect(idp.grant).toHaveBeenLastCalledWith(expect.anything(), 'rt-2');
    expect(idp.replays()).toBe(0);
  });

  it('★ two rotations behind: still the latest', async () => {
    const first = await refreshSession(session('rt-1'));
    const second = await refreshSession({ ...first!, exp: 1 });
    const stale = await refreshSession(session('rt-1'));
    expect(stale?.rt).toBe(second?.rt);
    expect(idp.replays()).toBe(0);
  });

  it(`★ the latest is handed out only with ${LATEST_USABLE_SECONDS}s left; otherwise renewed first`, async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const first = await refreshSession(session('rt-1'));
    vi.setSystemTime((first!.exp - LATEST_USABLE_SECONDS + 1) * 1000);
    const next = await refreshSession(session('rt-1'));
    expect(next?.rt).toBe('rt-3');
  });

  it('★★ the old cookies of two tabs and the current one, all at once: one spend', async () => {
    const first = await refreshSession(session('rt-1'));
    // The current cookie starts the renewal; the old cookies arriving while it
    // runs wait for it rather than being handed rt-2, which is being spent.
    const all = await Promise.all([
      refreshSession({ ...first!, exp: 1 }),
      refreshSession(session('rt-1')),
      refreshSession(session('rt-1')),
    ]);
    expect(idp.grant).toHaveBeenCalledTimes(2);
    expect(new Set(all.map((s) => s?.rt))).toEqual(new Set(['rt-3']));
    expect(idp.replays()).toBe(0);
  });
});

describe('★★ a chain answers only its own session', () => {
  it("★★ another session presenting this session's spent token is not given its tokens", async () => {
    await refreshSession(session('rt-1'));
    const other = await refreshSession(session('rt-1', { sid: 'other-sid' }));
    // Not caught up from sid's chain: it goes to the identity provider, which
    // refuses (and, being a replay, revokes) - as it would have before.
    expect(other).toBeNull();
    expect(idp.grant).toHaveBeenCalledTimes(2);
  });

  it('★ the same sid under another subject is another session', async () => {
    await refreshSession(session('rt-1'));
    expect(await refreshSession(session('rt-1', { sub: 'someone-else' }))).toBeNull();
  });

  it('★ a token this chain never issued is spent normally (after a restart, nothing is remembered)', async () => {
    store()?.chains.clear();
    const fresh = await refreshSession(session('rt-1'));
    expect(fresh?.rt).toBe('rt-2');
  });

  it('★ past the session’s absolute expiry the chain is forgotten', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Math.floor(Date.now() / 1000);
    await refreshSession(session('rt-1', { abs: now + 60 }));
    vi.setSystemTime((now + 61) * 1000);
    expect(await refreshSession(session('rt-1', { abs: now + 60 }))).toBeNull();
  });

  it('★★ a token of this session it never spent (issued elsewhere) is spent at the provider, not swapped', async () => {
    await refreshSession(session('rt-1'));
    idp.issue('rt-elsewhere');
    const other = await refreshSession(session('rt-elsewhere'));
    expect(idp.grant).toHaveBeenLastCalledWith(expect.anything(), 'rt-elsewhere');
    expect(other?.rt).toBe('rt-3');
  });

  it('★★ once the provider refuses, an old cookie is not handed the dead session', async () => {
    const first = await refreshSession(session('rt-1'));
    idp.revokeAll(); // ended at the provider (signed out elsewhere)
    expect(await refreshSession({ ...first!, exp: 1 })).toBeNull();
    expect(await refreshSession(session('rt-1'))).toBeNull();
  });

  it('a refusal ends the chain and is not remembered as a session', async () => {
    const refused = await refreshSession(session('rt-dead'));
    expect(refused).toBeNull();
    expect(await refreshSession(session('rt-dead'))).toBeNull();
    expect(idp.grant).toHaveBeenCalledTimes(2);
  });

  it(`★ at most ${MAX_CHAINS} chains: the least recently used goes`, async () => {
    const chains = store()!.chains;
    for (let i = 0; i < MAX_CHAINS; i++)
      chains.set(`x${i}`, { latest: session('z'), spent: [], until: Date.now() + 1e9 });
    await refreshSession(session('rt-1'));
    expect(chains.size).toBe(MAX_CHAINS);
    expect(chains.has('x0')).toBe(false);
  });

  it('★ one map for the process: a second copy of the module shares it', async () => {
    const first = await refreshSession(session('rt-1'));
    vi.resetModules();
    const other = await import('./refresh');
    expect(await other.refreshSession(session('rt-1'))).toEqual(first);
    expect(idp.grant).toHaveBeenCalledTimes(1);
  });
});
