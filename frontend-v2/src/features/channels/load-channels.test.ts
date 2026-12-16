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

import { loadChannels } from './load-channels';

describe('★★ a refused list is "not for you", never "could not load" (dev 06.12, AGENT)', () => {
  it('★ 403 on the list: forbidden, nothing logged as a fault', async () => {
    get.mockRejectedValue(denied());
    const read = await loadChannels();
    expect(read).toMatchObject({ channels: null, forbidden: true });
    expect(warn).not.toHaveBeenCalledWith('channels.list_failed', expect.anything());
  });

  it('a 500 is a failed read: not forbidden, and logged', async () => {
    get.mockRejectedValue(broken());
    const read = await loadChannels();
    expect(read).toMatchObject({ channels: null, forbidden: false });
    expect(warn).toHaveBeenCalledWith('channels.list_failed', expect.anything());
  });
});
