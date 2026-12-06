import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

const patch = vi.hoisted(() =>
  vi.fn(async (_request: unknown): Promise<unknown> => {
    throw new Error('a test must never change a channel for real');
  }),
);
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath }));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ patch }) }));
vi.mock('@/api/client/signed-out', () => ({ signInIfSignedOut: async () => {} }));

import { setChannelHandler } from './handler-actions';

beforeEach(() => {
  patch.mockReset();
  patch.mockImplementation(async () => {
    throw new Error('a test must never change a channel for real');
  });
  revalidatePath.mockClear();
});

describe('★★ who handles an account: PATCH /api/channels/accounts/:id/handler (Backend item 7)', () => {
  it.each([
    [{ kind: 'team' } as const, { handler: { kind: 'team' } }],
    [{ kind: 'user', userId: 'u1' } as const, { handler: { kind: 'user', userId: 'u1' } }],
  ])('sends %j as %j', async (choice, body) => {
    patch.mockResolvedValueOnce({});
    expect(await setChannelHandler('ca1', choice)).toEqual({ ok: true });
    const call = patch.mock.calls[0]![0] as { endpoint: { path: string }; body: unknown };
    expect(call.endpoint.path).toBe('/api/channels/accounts/ca1/handler');
    expect(call.body).toEqual(body);
    expect(revalidatePath).toHaveBeenCalledWith('/[locale]/settings/channels', 'page');
  });

  it.each([
    [403, 'PERMISSION_DENIED', undefined, 'forbidden'],
    [422, 'handler_invalid', 'inactive_user', 'inactive_user'],
    [422, 'handler_invalid', 'unreadable', 'unreadable'],
    [422, 'handler_invalid', 'something', 'unreadable'],
    [500, 'X', undefined, 'failed'],
  ] as const)('%i %s %s is "%s"', async (status, code, reason, said) => {
    patch.mockRejectedValueOnce(new ApiError({ kind: 'server', status, code, reason }));
    expect(await setChannelHandler('ca1', { kind: 'team' })).toEqual({ ok: false, reason: said });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('★ nothing sent for a person with no id', async () => {
    expect(await setChannelHandler('ca1', { kind: 'user', userId: '' })).toEqual({
      ok: false,
      reason: 'unreadable',
    });
    expect(patch).not.toHaveBeenCalled();
  });
});
