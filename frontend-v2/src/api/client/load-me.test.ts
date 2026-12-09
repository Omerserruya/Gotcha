import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './api-error';

/* Reads only - and mocked: nothing here reaches the platform. */
const get = vi.hoisted(() => vi.fn());
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ get }) }));

import { loadMe, ME_RETRY_DEFAULT_MS, ME_RETRY_MAX_MS } from './load-me';

const me = { user: { id: 'u1', tenantId: 't1', role: 'ADMIN' }, tenantStatus: 'ACTIVE' };
const throttled = (retryAfterSeconds?: number) =>
  new ApiError({ kind: 'rate_limited', status: 429, retryAfterSeconds });

beforeEach(() => {
  get.mockReset();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Runs `loadMe` and reports whether it settled before `ms` had passed. */
async function settledBy(ms: number) {
  let settled = false;
  const run = loadMe().then(
    (value) => ((settled = true), { value }),
    (error: unknown) => ((settled = true), { error }),
  );
  await vi.advanceTimersByTimeAsync(ms - 1);
  const early = settled;
  await vi.advanceTimersByTimeAsync(1);
  return { early, result: await run };
}

describe('loadMe', () => {
  it('reads /auth/me once when it answers', async () => {
    get.mockResolvedValueOnce(me);
    await expect(loadMe()).resolves.toBe(me);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['names no wait', undefined, ME_RETRY_DEFAULT_MS],
    ['names a short wait', 0.2, 200],
    ['names a long wait (capped)', 30, ME_RETRY_MAX_MS],
  ])('tries once more after a 429 that %s', async (_label, after, ms) => {
    get.mockRejectedValueOnce(throttled(after)).mockResolvedValueOnce(me);
    const { early, result } = await settledBy(ms);
    expect(early).toBe(false);
    expect(result).toEqual({ value: me });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('lets a second 429 stand - two reads, no third', async () => {
    get.mockRejectedValue(throttled());
    const { result } = await settledBy(ME_RETRY_DEFAULT_MS);
    expect((result as { error: ApiError }).error.status).toBe(429);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it.each([401, 500, 503])('does not retry a %s', async (status) => {
    get.mockRejectedValueOnce(
      new ApiError({ kind: status === 401 ? 'authentication' : 'server', status }),
    );
    await expect(loadMe()).rejects.toMatchObject({ status });
    expect(get).toHaveBeenCalledTimes(1);
  });
});

/*
 * ★ THE DEDUPE IS `cache`, AND vitest CANNOT SEE IT: outside a server render
 *   React's `cache` calls straight through. What a test can hold is that the
 *   readers on the inbox's render go through `loadMe` and not round it.
 */
describe('the inbox render reads /auth/me only through loadMe', () => {
  it.each([
    'src/shell/load-workspace-gate.ts',
    'src/shell/AppShell.tsx',
    'src/features/inbox/load-inbox.ts',
  ])('%s', (file) => {
    const source = readFileSync(join(process.cwd(), file), 'utf8');
    expect(source).not.toMatch(/authEndpoints\.me\(\)/);
    expect(source).toMatch(/\bloadMe\(\)/);
  });
});
