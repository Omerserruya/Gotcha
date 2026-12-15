import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

const post = vi.hoisted(() => vi.fn());
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath }));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ post }) }));

import { decideMatch } from './instagram-actions';

const PAGE = '/[locale]/studio/products/instagram';

beforeEach(() => {
  post.mockReset();
  revalidatePath.mockReset();
});

describe('★★ deciding a match, at the wire (Instagram-Team 11aac2b43)', () => {
  it.each(['confirm', 'reject'] as const)(
    '%s: POST …/:id/matches/:productId { action }, and the page is read again',
    async (action) => {
      post.mockResolvedValue({ id: 'c1', matches: [] });
      expect(await decideMatch('c1', 'gid://shopify/Product/7', action)).toStrictEqual({
        ok: true,
      });
      const call = post.mock.calls[0]![0] as { endpoint: { path: string }; body: unknown };
      // The product id is a path segment: encoded, so a Shopify gid cannot change the route.
      expect(call.endpoint.path).toBe(
        '/api/products/instagram-content/c1/matches/gid%3A%2F%2Fshopify%2FProduct%2F7',
      );
      expect(call.body).toStrictEqual({ action });
      expect(revalidatePath).toHaveBeenCalledWith(PAGE, 'page');
    },
  );

  it('★ 409: someone already decided - said, and the page read again to show their choice', async () => {
    post.mockRejectedValue(new ApiError({ kind: 'conflict', status: 409 }));
    expect(await decideMatch('c1', 'p1', 'confirm')).toStrictEqual({
      ok: false,
      reason: 'decided',
    });
    expect(revalidatePath).toHaveBeenCalledWith(PAGE, 'page');
  });

  it.each([
    [404, 'not_found', 'gone'],
    [403, 'authorization', 'forbidden'],
    [500, 'server', 'failed'],
  ] as const)('%s: %s, nothing read again', async (status, kind, expected) => {
    post.mockRejectedValue(new ApiError({ kind, status }));
    expect(await decideMatch('c1', 'p1', 'reject')).toStrictEqual({ ok: false, reason: expected });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('a failure that is not the API: failed', async () => {
    post.mockRejectedValue(new TypeError('fetch failed'));
    expect(await decideMatch('c1', 'p1', 'reject')).toStrictEqual({ ok: false, reason: 'failed' });
  });
});
