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

import { setChannelHandover } from './handover-actions';

beforeEach(() => {
  patch.mockReset();
  patch.mockImplementation(async () => {
    throw new Error('a test must never change a channel for real');
  });
  revalidatePath.mockClear();
});

const saved = { mode: 'none', message: null, whatsappAvailable: false };

describe('★★ what happens at a hand-over: PATCH /api/channels/accounts/:id/handover (Backend, 30.11)', () => {
  it.each([
    ['inbox', undefined, { mode: 'inbox' }],
    ['none', undefined, { mode: 'none' }],
    ['whatsapp', undefined, { mode: 'whatsapp' }],
    // "message" with the saved text: the mode alone.
    ['message', undefined, { mode: 'message' }],
    // "message" with new text: sent trimmed.
    [
      'message',
      '  We’ll be right with you  ',
      { mode: 'message', message: 'We’ll be right with you' },
    ],
    // Another mode never sends text, so the saved one is kept.
    ['inbox', 'ignored', { mode: 'inbox' }],
  ] as const)('%s with %j sends %j', async (mode, message, body) => {
    patch.mockResolvedValueOnce(saved);
    expect(await setChannelHandover('ca1', mode, message)).toEqual({ ok: true, handover: saved });
    const call = patch.mock.calls[0]![0] as { endpoint: { path: string }; body: unknown };
    expect(call.endpoint.path).toBe('/api/channels/accounts/ca1/handover');
    expect(call.body).toEqual(body);
    expect(revalidatePath).toHaveBeenCalledWith('/[locale]/settings/channels', 'page');
  });

  it.each([
    [403, 'PERMISSION_DENIED', undefined, 'forbidden'],
    [422, 'handover_invalid', 'mode_invalid', 'mode_invalid'],
    [422, 'handover_invalid', 'message_empty', 'message_empty'],
    [422, 'handover_invalid', 'message_too_long', 'message_too_long'],
    [422, 'handover_invalid', 'whatsapp_unavailable', 'whatsapp_unavailable'],
    [422, 'handover_invalid', 'mode_unavailable', 'mode_unavailable'],
    [422, 'handover_invalid', 'something_new', 'mode_invalid'],
    [404, 'account_not_found', undefined, 'failed'],
    [500, 'X', undefined, 'failed'],
  ] as const)('%i %s %s is "%s"', async (status, code, reason, said) => {
    patch.mockRejectedValueOnce(new ApiError({ kind: 'server', status, code, reason }));
    expect(await setChannelHandover('ca1', 'none')).toEqual({ ok: false, reason: said });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it.each([
    ['   ', 'message_empty'],
    ['x'.repeat(501), 'message_too_long'],
  ] as const)('★ a message the server would refuse is not sent: %j', async (message, reason) => {
    expect(await setChannelHandover('ca1', 'message', message)).toEqual({ ok: false, reason });
    expect(patch).not.toHaveBeenCalled();
  });

  it('★ 500 characters after trimming is allowed', async () => {
    patch.mockResolvedValueOnce(saved);
    expect((await setChannelHandover('ca1', 'message', ` ${'x'.repeat(500)} `)).ok).toBe(true);
  });

  it('★ an unknown mode or no account sends nothing', async () => {
    expect(await setChannelHandover('ca1', 'later' as never)).toEqual({
      ok: false,
      reason: 'mode_invalid',
    });
    expect(await setChannelHandover('', 'inbox')).toEqual({ ok: false, reason: 'mode_invalid' });
    expect(patch).not.toHaveBeenCalled();
  });
});
