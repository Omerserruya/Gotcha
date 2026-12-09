/*
 * @vitest-environment node
 */
import type * as OpenIdClient from 'openid-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const discovery = vi.hoisted(() => vi.fn());
const env = vi.hoisted(() => ({
  OIDC_ISSUER: 'https://auth.example.test/application/o/gotcha/',
  OIDC_CLIENT_ID: 'gotcha',
  OIDC_CLIENT_SECRET: undefined as string | undefined,
  OIDC_INTERNAL_URL: undefined as string | undefined,
  APP_ORIGIN: 'https://app.example.test',
}));
vi.mock('server-only', () => ({}));
vi.mock('openid-client', async (load) => ({
  ...(await load<typeof OpenIdClient>()),
  discovery,
}));
vi.mock('@/config/env.server', () => ({ serverEnv: () => env }));

const oidc = await import('openid-client');
const { oidcConfiguration, providerFetch } = await import('./oidc');

const ISSUER = new URL(env.OIDC_ISSUER);
const INTERNAL = new URL('http://authentik-server:9000');

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * ★★ A GATEWAY RESTART SIGNED PEOPLE OUT (prod, 09.12). The refresh crossed our
 * own gateway; its answer, carrying the rotated token, was cut, and the next
 * refresh was a replay that revoked the chain. The server's calls now go to the
 * provider on the internal network, and say which public name they mean.
 */
describe('★★ the server reaches the provider without crossing the gateway', () => {
  it('a token call goes to the internal origin, same path and query, public host and scheme forwarded', async () => {
    const send = providerFetch(ISSUER, INTERNAL);
    await send('https://auth.example.test/application/o/token/?x=1', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=refresh_token',
      redirect: 'manual',
    } as never);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://authentik-server:9000/application/o/token/?x=1');
    const headers = new Headers(init.headers);
    expect(headers.get('x-forwarded-host')).toBe('auth.example.test');
    expect(headers.get('x-forwarded-proto')).toBe('https');
    // What the client set survives, and so does everything else it asked for.
    expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(init.method).toBe('POST');
    expect(init.body).toBe('grant_type=refresh_token');
    expect(init.redirect).toBe('manual');
  });

  it('a URL on any other origin goes where it was going, untouched', async () => {
    const send = providerFetch(ISSUER, INTERNAL);
    const init = { method: 'GET', headers: {} } as never;
    await send('https://elsewhere.example.test/jwks', init);
    expect(fetchMock).toHaveBeenCalledWith('https://elsewhere.example.test/jwks', init);
  });

  it('set, discovery is handed the rerouting fetch; the issuer it checks stays public', async () => {
    discovery.mockResolvedValueOnce({});
    env.OIDC_INTERNAL_URL = 'http://authentik-server:9000';
    try {
      await oidcConfiguration();
    } finally {
      env.OIDC_INTERNAL_URL = undefined;
    }
    const [server, , , , options] = discovery.mock.calls.at(-1)!;
    expect(String(server)).toBe(env.OIDC_ISSUER);
    const custom = (options as Record<symbol, unknown> | undefined)?.[oidc.customFetch];
    expect(typeof custom).toBe('function');
    await (custom as (u: string, o: object) => Promise<Response>)(
      'https://auth.example.test/application/o/gotcha/.well-known/openid-configuration',
      { headers: {} },
    );
    expect(fetchMock.mock.calls[0]![0]).toBe(
      'http://authentik-server:9000/application/o/gotcha/.well-known/openid-configuration',
    );
  });

  it('unset, discovery is handed nothing: the calls go to the issuer as before', async () => {
    vi.resetModules();
    const fresh = await import('./oidc');
    discovery.mockResolvedValueOnce({});
    await fresh.oidcConfiguration();
    const options = discovery.mock.calls.at(-1)![4];
    expect(options).toBeUndefined();
  });
});
