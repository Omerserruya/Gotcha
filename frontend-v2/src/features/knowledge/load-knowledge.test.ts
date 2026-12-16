import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/** `serverApi` is mocked: nothing is read from any workspace. */
const get = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());
vi.mock('server-only', () => ({}));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ get }) }));
vi.mock('@/observability/logger', () => ({ logger: { warn, info: vi.fn(), error: vi.fn() } }));

const denied = () =>
  new ApiError({ kind: 'authorization', status: 403, code: 'PERMISSION_DENIED' });
const broken = () => new ApiError({ kind: 'server', status: 500 });

beforeEach(() => {
  get.mockReset();
  warn.mockReset();
});

import { loadKnowledge } from './load-knowledge';

describe('★★ refused knowledge is "not for you", never "could not read" (dev 06.12, AGENT)', () => {
  it('★ both halves 403: forbidden', async () => {
    get.mockRejectedValue(denied());
    await expect(loadKnowledge()).resolves.toMatchObject({
      sources: null,
      unanswered: null,
      forbidden: true,
    });
    expect(warn).not.toHaveBeenCalledWith('knowledge.sources_failed', expect.anything());
  });

  it('one refused and one broken: a failed read, not forbidden', async () => {
    get.mockRejectedValueOnce(denied()).mockRejectedValue(broken());
    await expect(loadKnowledge()).resolves.toMatchObject({ forbidden: false });
  });
});
