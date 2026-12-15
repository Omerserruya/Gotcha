/*
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const discovery = vi.hoisted(() => vi.fn());
vi.mock('server-only', () => ({}));
vi.mock('openid-client', async (load) => ({
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports -- vitest importOriginal pattern
  ...(await load<typeof import('openid-client')>()),
  discovery,
}));
vi.mock('@/config/env.server', () => ({
  serverEnv: () => ({
    OIDC_ISSUER: 'https://auth.example.test/application/o/gotcha/',
    OIDC_CLIENT_ID: 'gotcha',
    OIDC_CLIENT_SECRET: undefined,
    APP_ORIGIN: 'https://app.example.test',
  }),
}));

const { productCallbackUrl } = await import('./oidc');

/**
 * ════════════════════════════════════════════════════════════════════════════
 * ⚠⚠ THE SAME EXPRESSION NAMED TWO DIFFERENT URLS ON TWO DEPLOYMENTS
 * ════════════════════════════════════════════════════════════════════════════
 * `redirectUri()` reads `APP_ORIGIN`. On the product container that is the
 * product; on the sign-in container it is the sign-in host. The finishing hop
 * ran on the second and compared the provider's completion against the wrong
 * one, so a correct `to` was refused - silently, because refusing is what that
 * guard is for.
 */
describe('⚠⚠ the product’s callback, from the only thing this container knows', () => {
  it('★★ is the sibling of the configured product login URL', () => {
    expect(productCallbackUrl('https://dev.gotcha.co.il/v2/api/auth/login')).toBe(
      'https://dev.gotcha.co.il/v2/api/auth/callback',
    );
  });

  it('⚠⚠ keeps the mount point, which is the whole reason it is derived', () => {
    /*
     * `/v2` is the base path. Composing this from an origin would drop it -
     * the absolute-path defect this repository has had four times - and the
     * result would be refused by exactly the guard we are trying to satisfy.
     */
    expect(productCallbackUrl('https://dev.gotcha.co.il/api/auth/login')).toBe(
      'https://dev.gotcha.co.il/api/auth/callback',
    );
    expect(productCallbackUrl('https://x.test/deep/mount/api/auth/login')).toBe(
      'https://x.test/deep/mount/api/auth/callback',
    );
  });

  it('⚠ drops any query or fragment, which belong to the login request', () => {
    expect(productCallbackUrl('https://dev.gotcha.co.il/v2/api/auth/login?handover=1#x')).toBe(
      'https://dev.gotcha.co.il/v2/api/auth/callback',
    );
  });

  it('⚠⚠ answers null rather than guessing when the shape is unfamiliar', () => {
    /*
     * A guess here produces an expectation the provider's completion can never
     * match, which reads as "the hop is broken" rather than "the configuration
     * is unexpected".
     */
    for (const bad of [
      undefined,
      '',
      'not a url',
      'https://dev.gotcha.co.il/v2/api/auth/signin',
      'https://dev.gotcha.co.il/v2/api/auth/login/extra',
      '/v2/api/auth/login',
    ]) {
      expect(productCallbackUrl(bad as string | undefined), String(bad)).toBeNull();
    }
  });
});

describe('★★ a failed discovery is not kept (dev 02.12: sign-in dead until a restart)', () => {
  // A fresh module each time: the cache is the module's own.
  const fresh = async () => {
    vi.resetModules();
    return (await import('./oidc')).oidcConfiguration;
  };
  beforeEach(() => {
    discovery.mockReset();
  });

  it('★★ the provider answered 502 once: the next sign-in asks again, and succeeds', async () => {
    const read = await fresh();
    const config = { issuer: 'ok' };
    discovery
      .mockRejectedValueOnce(Object.assign(new Error('502 Bad Gateway'), { status: 502 }))
      .mockResolvedValue(config);
    await expect(read()).rejects.toThrow('502');
    await expect(read()).resolves.toBe(config);
    expect(discovery).toHaveBeenCalledTimes(2);
  });

  it('★ a success is read once, and requests at the same moment share one discovery', async () => {
    const read = await fresh();
    const config = { issuer: 'ok' };
    discovery.mockResolvedValue(config);
    const [a, b] = await Promise.all([read(), read()]);
    expect(a).toBe(config);
    expect(b).toBe(config);
    await read();
    expect(discovery).toHaveBeenCalledTimes(1);
  });

  it('⚠ requests that shared the failed one all hear it, from one discovery; the next asks again', async () => {
    const read = await fresh();
    const config = { issuer: 'ok' };
    discovery
      .mockRejectedValueOnce(Object.assign(new Error('502 Bad Gateway'), { status: 502 }))
      .mockResolvedValue(config);
    const both = await Promise.allSettled([read(), read()]);
    expect(both.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(discovery).toHaveBeenCalledTimes(1);
    await expect(read()).resolves.toBe(config);
    expect(discovery).toHaveBeenCalledTimes(2);
  });
});
