import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

const api = vi.hoisted(() => ({ post: vi.fn(), delete: vi.fn(), patch: vi.fn() }));
vi.mock('@/api/client/browser-api', () => ({ browserApi: api }));

import { paletteOf } from './tag';
import { tagConversations, updateTag } from './tag-actions';

beforeEach(() => {
  api.post.mockReset();
  api.patch.mockReset();
});

describe('★ tag writes (web)', () => {
  it('one tag on many: one POST each, the failed ones named', async () => {
    api.post.mockImplementation(async ({ endpoint }: { endpoint: { path?: string } }) => {
      if (JSON.stringify(endpoint).includes('c2')) throw new Error('boom');
      return { tags: [] };
    });
    const result = await tagConversations(['c1', 'c2', 'c3', 'c4', 'c5'], 'g1');
    expect(api.post).toHaveBeenCalledTimes(5);
    expect([...result.done].sort()).toEqual(['c1', 'c3', 'c4', 'c5']);
    expect(result.failed).toEqual(['c2']);
  });

  it('a 403 with no code is FORBIDDEN', async () => {
    api.patch.mockRejectedValue(
      new ApiError({
        kind: 'authorization',
        status: 403,
        developerMessage: 'Insufficient permissions',
      }),
    );
    expect(await updateTag('g1', { archived: true })).toEqual({ ok: false, code: 'FORBIDDEN' });
  });

  it('the answer is the tag as it now is', async () => {
    api.patch.mockResolvedValue({ id: 'g1', name: 'VIP', color: '#1A7F5A', archived: true });
    expect(await updateTag('g1', { archived: true })).toMatchObject({
      ok: true,
      tag: { id: 'g1', archived: true, color: '#1a7f5a' },
    });
  });
});

describe('★ meta.palette', () => {
  it('the server’s colours in its order; anything else dropped', () => {
    expect(paletteOf({ meta: { palette: ['#1A7F5A', 'red', '#c2410c', 7] } })).toEqual([
      '#1a7f5a',
      '#c2410c',
    ]);
    expect(paletteOf({ data: [] })).toEqual([]);
  });
});
