import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

const post = vi.hoisted(() => vi.fn());
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath }));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ post }) }));

import { syncProducts } from './products-actions';

beforeEach(() => {
  post.mockReset();
  revalidatePath.mockReset();
});

describe('★★ "Update now" at the wire (Backend 2779a61dd)', () => {
  it('POST /api/products/index/sync, no body; started; the screen read again', async () => {
    post.mockResolvedValue({ started: true });
    expect(await syncProducts()).toStrictEqual({ ok: true });
    const call = post.mock.calls[0]![0] as { endpoint: { path: string }; body?: unknown };
    expect(call.endpoint.path).toBe('/api/products/index/sync');
    expect(call.body).toBeUndefined();
    expect(revalidatePath).toHaveBeenCalledWith('/[locale]/studio/products', 'page');
  });

  it.each([
    [409, undefined, 'no_store'],
    [429, 'running', 'running'],
    [429, 'too_soon', 'too_soon'],
    [429, undefined, 'too_soon'],
    [403, undefined, 'forbidden'],
    [500, undefined, 'failed'],
  ] as const)('%s %s: %s, nothing read again', async (status, reason, expected) => {
    post.mockRejectedValue(
      new ApiError({ kind: status === 500 ? 'server' : 'conflict', status, reason }),
    );
    expect(await syncProducts()).toStrictEqual({ ok: false, reason: expected });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('★ not an API error (the network): failed', async () => {
    post.mockRejectedValue(new Error('Failed to fetch'));
    expect(await syncProducts()).toStrictEqual({ ok: false, reason: 'failed' });
  });
});
