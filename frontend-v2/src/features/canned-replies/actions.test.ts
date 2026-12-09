import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/** Canned replies' server actions against a mocked platform (Backend 8a12f5042). */
const { get, post, patch, del } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
}));
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/api/client/server-api', () => ({
  serverApi: () => ({ get, post, patch, delete: del }),
}));
vi.mock('@/api/client/signed-out', () => ({ signInIfSignedOut: vi.fn() }));

const { createCannedReply, deleteCannedReply, listCannedReplies, updateCannedReply } =
  await import('./actions');

beforeEach(() => {
  for (const m of [get, post, patch, del]) m.mockReset().mockResolvedValue({});
});

const refusal = (init: ConstructorParameters<typeof ApiError>[0]) => new ApiError(init);

describe('canned replies: the calls', () => {
  it('list: the route and its answer', async () => {
    get.mockResolvedValue({ items: [], canManage: true });
    expect(await listCannedReplies()).toEqual({ ok: true, list: { items: [], canManage: true } });
    expect(get.mock.calls[0]![0].endpoint.path).toBe('/api/canned-replies');
  });

  it('a failed list is not an empty one', async () => {
    get.mockRejectedValue(refusal({ kind: 'server', status: 503 }));
    expect(await listCannedReplies()).toEqual({ ok: false });
  });

  it('★ create and update send the trimmed name and text, to the right path', async () => {
    expect(await createCannedReply(' Hours ', ' 9 to 5 ')).toEqual({ ok: true });
    expect(post.mock.calls[0]![0].endpoint.path).toBe('/api/canned-replies');
    expect(post.mock.calls[0]![0].body).toEqual({ title: 'Hours', body: '9 to 5' });
    expect(await updateCannedReply('cr1', 'Hours', 'Later')).toEqual({ ok: true });
    expect(patch.mock.calls[0]![0].endpoint.path).toBe('/api/canned-replies/cr1');
  });

  it('★ empty or too long is refused before any request', async () => {
    expect(await createCannedReply(' ', 'x')).toEqual({ ok: false, reason: 'title_required' });
    expect(await createCannedReply('x', ' ')).toEqual({ ok: false, reason: 'body_required' });
    expect(await createCannedReply('x'.repeat(61), 'x')).toEqual({ ok: false, reason: 'too_long' });
    expect(await createCannedReply('x', 'x'.repeat(2001))).toEqual({
      ok: false,
      reason: 'too_long',
    });
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'authorization', status: 403, code: 'PERMISSION_DENIED' }, 'forbidden'],
    [{ kind: 'conflict', status: 409, code: 'DUPLICATE_TITLE' }, 'duplicate'],
    [{ kind: 'validation', status: 422, code: 'TITLE_REQUIRED' }, 'title_required'],
    [{ kind: 'validation', status: 422, code: 'BODY_REQUIRED' }, 'body_required'],
    [{ kind: 'validation', status: 422, code: 'TITLE_TOO_LONG' }, 'too_long'],
    [{ kind: 'validation', status: 422, code: 'BODY_TOO_LONG' }, 'too_long'],
    [{ kind: 'validation', status: 422, code: 'NOTHING_TO_CHANGE' }, 'failed'],
    [{ kind: 'server', status: 500 }, 'failed'],
  ] as const)('★ the route’s refusal %j reads as %s', async (init, reason) => {
    post.mockRejectedValue(refusal(init));
    expect(await createCannedReply('Hours', '9 to 5')).toEqual({ ok: false, reason });
  });

  it('★ delete: already gone is done; a refusal is not', async () => {
    del.mockRejectedValueOnce(refusal({ kind: 'not_found', status: 404 }));
    expect(await deleteCannedReply('cr1')).toEqual({ ok: true });
    del.mockRejectedValueOnce(refusal({ kind: 'authorization', status: 403 }));
    expect(await deleteCannedReply('cr1')).toEqual({ ok: false, reason: 'forbidden' });
    expect(del.mock.calls[0]![0].endpoint.path).toBe('/api/canned-replies/cr1');
  });
});
