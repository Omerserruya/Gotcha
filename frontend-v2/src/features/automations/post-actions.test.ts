import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/** At the wire. `serverApi` is mocked: no request leaves. */
const get = vi.hoisted(() => vi.fn());
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ get }) }));
vi.mock('@/api/client/signed-out', () => ({ signInIfSignedOut: vi.fn() }));
vi.mock('server-only', () => ({}));

import { readPosts } from './post-actions';

const call = () =>
  get.mock.calls[0]![0] as { endpoint: { path: string }; raw?: boolean; query: unknown };

beforeEach(() => {
  get.mockReset().mockResolvedValue({ data: [], nextCursor: 'NEXT' });
});

describe('★★ A1 at the wire: GET /api/channels/:id/posts', () => {
  it('★★ raw (data beside nextCursor), and the cursor comes back', async () => {
    expect(await readPosts('ig1')).toEqual({ ok: true, posts: [], nextCursor: 'NEXT' });
    expect(call().endpoint.path).toBe('/api/channels/ig1/posts');
    expect(call().raw).toBe(true);
    expect(call().query).toEqual({});
  });

  it('★ the next page with Meta’s cursor; chosen ones by id, comma-joined, never paged', async () => {
    await readPosts('ig1', { cursor: 'AFTER' });
    expect(call().query).toEqual({ cursor: 'AFTER' });
    get.mockClear();
    expect(await readPosts('ig1', { ids: ['a', ' ', 'b'] })).toMatchObject({ nextCursor: null });
    expect(call().query).toEqual({ ids: 'a,b' });
  });

  it('★ no ids asked for: nothing read', async () => {
    expect(await readPosts('ig1', { ids: [] })).toEqual({ ok: true, posts: [], nextCursor: null });
    expect(get).not.toHaveBeenCalled();
  });

  it('★★ 409, 403, 502: why, with Meta’s words from `detail`', async () => {
    get.mockRejectedValue(
      new ApiError({ kind: 'conflict', status: 409, detailText: 'session has been invalidated' }),
    );
    expect(await readPosts('ig1')).toEqual({
      ok: false,
      reason: 'expired',
      detail: 'session has been invalidated',
    });
    get.mockRejectedValue(new ApiError({ kind: 'authorization', status: 403 }));
    expect(await readPosts('ig1')).toEqual({ ok: false, reason: 'permission', detail: null });
    get.mockRejectedValue(new ApiError({ kind: 'server', status: 502, detailText: 'x' }));
    expect(await readPosts('ig1')).toEqual({ ok: false, reason: 'failed', detail: 'x' });
  });
});
