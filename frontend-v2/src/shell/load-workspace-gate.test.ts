import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/* Reads only - and mocked: nothing here reaches the platform. */
const get = vi.hoisted(() => vi.fn());
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ get }) }));

import { readWorkspaceGate } from './load-workspace-gate';

const me = { user: { id: 'u1', tenantId: 't1', role: 'ADMIN' }, tenantStatus: 'ACTIVE' };
const throttled = () => new ApiError({ kind: 'rate_limited', status: 429 });

beforeEach(() => {
  get.mockReset();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

async function gate() {
  const run = readWorkspaceGate();
  await vi.runAllTimersAsync();
  return run;
}

describe('readWorkspaceGate on a throttled /auth/me (prod 09.12)', () => {
  it('one 429 and then an answer opens the workspace, not "unavailable"', async () => {
    get.mockRejectedValueOnce(throttled()).mockResolvedValueOnce(me);
    await expect(gate()).resolves.toMatchObject({ route: 'product', tenantId: 't1' });
  });

  it('two 429s are "unavailable"', async () => {
    get.mockRejectedValue(throttled());
    await expect(gate()).resolves.toMatchObject({ route: 'unavailable', tenantId: null });
  });

  it('a 401 is still signed out, read once', async () => {
    get.mockRejectedValue(new ApiError({ kind: 'authentication', status: 401 }));
    await expect(gate()).resolves.toMatchObject({ route: 'signed_out' });
    expect(get).toHaveBeenCalledTimes(1);
  });
});
