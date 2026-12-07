import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/**
 * History from Glassix. `serverApi` is mocked: nothing reaches Glassix or any workspace. The logger
 * is watched: a secret in any log line fails the file.
 */
const post = vi.hoisted(() => vi.fn());
const get = vi.hoisted(() => vi.fn());
const logged = vi.hoisted(() => vi.fn());
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ post, get }) }));
vi.mock('@/observability/logger', () => ({
  logger: { warn: logged, info: logged, error: logged, debug: logged },
}));
vi.mock('server-only', () => ({}));
vi.mock('@/api/client/signed-out', () => ({ signInIfSignedOut: vi.fn() }));

import { checkGlassix, readGlassix, resumeGlassix, startGlassix } from './glassix-actions';

beforeEach(() => {
  post.mockReset();
  get.mockReset();
  logged.mockReset();
});

const KEY = {
  workspace: ' acme ',
  userName: ' owner@acme.test ',
  apiKey: ' key-SECRET-1 ',
  apiSecret: ' sec-SECRET-2 ',
};
const call = () =>
  post.mock.calls[0]![0] as { endpoint: { path: string }; body: unknown; raw?: boolean };
const noSecretLogged = () => {
  const all = JSON.stringify(logged.mock.calls);
  expect(all).not.toContain('SECRET');
};
const VIEW = { id: 'gx1', phase: 'copying', percent: 0 };

describe('★★ check', () => {
  it('★ posts the four fields trimmed, in the body, and reads `{ ok, users }` raw', async () => {
    post.mockResolvedValueOnce({ ok: true, users: 7 });
    await expect(checkGlassix(KEY)).resolves.toEqual({ ok: true, users: 7 });
    expect(call()).toMatchObject({
      endpoint: { path: '/api/historical-imports/glassix/check' },
      raw: true,
      body: {
        workspace: 'acme',
        userName: 'owner@acme.test',
        apiKey: 'key-SECRET-1',
        apiSecret: 'sec-SECRET-2',
      },
    });
    expect(call().endpoint.path).not.toContain('SECRET');
  });

  it('★ a missing field never reaches the route', async () => {
    await expect(checkGlassix({ ...KEY, apiSecret: '  ' })).resolves.toMatchObject({
      ok: false,
      reason: 'incomplete',
    });
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    [422, 'auth_failed', 'auth_failed'],
    [422, 'no_api', 'no_api'],
    [422, 'workspace_not_found', 'workspace_not_found'],
    [502, 'glassix_unavailable', 'glassix_unavailable'],
    [400, 'invalid_input', 'invalid_input'],
    [403, 'forbidden', 'forbidden'],
    [500, 'boom', 'failed'],
  ])('★ %i %s → %s, and no secret in the log', async (status, error, reason) => {
    post.mockRejectedValueOnce(
      new ApiError({
        kind: status === 403 ? 'authorization' : 'validation',
        status,
        developerMessage: error,
      }),
    );
    await expect(checkGlassix(KEY)).resolves.toMatchObject({ ok: false, reason });
    noSecretLogged();
  });

  it('429 rate_limited carries how long to wait', async () => {
    post.mockRejectedValueOnce(
      new ApiError({
        kind: 'rate_limited',
        status: 429,
        developerMessage: 'rate_limited',
        retryAfterSeconds: 120,
      }),
    );
    await expect(checkGlassix(KEY)).resolves.toEqual({
      ok: false,
      reason: 'rate_limited',
      retryAfterSeconds: 120,
    });
  });
});

describe('★★ start, read, continue', () => {
  it('★ start: the fields and how far back; answers the View, never the key', async () => {
    post.mockResolvedValueOnce(VIEW);
    const read = await startGlassix(KEY, 12);
    expect(call()).toMatchObject({
      endpoint: { path: '/api/historical-imports/glassix' },
      body: { workspace: 'acme', monthsBack: 12, apiSecret: 'sec-SECRET-2' },
    });
    expect(read).toEqual({ ok: true, view: VIEW });
    expect(JSON.stringify(read)).not.toContain('SECRET');
  });

  it('★ a running import (409) is said, and nothing else is guessed', async () => {
    post.mockRejectedValueOnce(
      new ApiError({ kind: 'conflict', status: 409, developerMessage: 'import_running' }),
    );
    await expect(startGlassix(KEY, 6)).resolves.toMatchObject({
      ok: false,
      reason: 'import_running',
    });
    noSecretLogged();
  });

  it('★ a running import (409) with its id in `data`: its progress, not the refusal', async () => {
    post.mockRejectedValueOnce(
      new ApiError({
        kind: 'conflict',
        status: 409,
        developerMessage: 'import_running',
        errorData: { importId: 'gx1' },
      }),
    );
    get.mockResolvedValueOnce(VIEW);
    await expect(startGlassix(KEY, 6)).resolves.toEqual({ ok: true, view: VIEW });
    expect(get.mock.calls[0]![0]).toMatchObject({
      endpoint: { path: '/api/historical-imports/glassix/gx1' },
    });
    noSecretLogged();
  });

  it('reads one import by its id', async () => {
    get.mockResolvedValueOnce(VIEW);
    await expect(readGlassix('gx1')).resolves.toEqual({ ok: true, view: VIEW });
    expect(get.mock.calls[0]![0]).toMatchObject({
      endpoint: { path: '/api/historical-imports/glassix/gx1' },
    });
  });

  it('★★ continue: an empty body, or the four fields for a replaced key', async () => {
    post.mockResolvedValue(VIEW);
    await resumeGlassix('gx1', null);
    expect(call()).toMatchObject({
      endpoint: { path: '/api/historical-imports/glassix/gx1/resume' },
      body: {},
    });
    post.mockClear();
    await resumeGlassix('gx1', KEY);
    expect(call().body).toEqual({
      workspace: 'acme',
      userName: 'owner@acme.test',
      apiKey: 'key-SECRET-1',
      apiSecret: 'sec-SECRET-2',
    });
    post.mockReset();
    post.mockRejectedValueOnce(
      new ApiError({ kind: 'conflict', status: 409, developerMessage: 'not_resumable' }),
    );
    await expect(resumeGlassix('gx1', null)).resolves.toMatchObject({ reason: 'not_resumable' });
  });
});
