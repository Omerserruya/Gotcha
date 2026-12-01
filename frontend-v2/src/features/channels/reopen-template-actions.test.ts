import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/** At the wire. `serverApi` is mocked: nothing is saved. */
const patch = vi.hoisted(() => vi.fn());
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ patch }) }));
vi.mock('@/api/client/signed-out', () => ({ signInIfSignedOut: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('server-only', () => ({}));

import { setReopenTemplate } from './reopen-template-actions';

beforeEach(() => {
  patch.mockReset().mockResolvedValue({});
});

describe('★★ I4 at the wire: PATCH /api/channels/:id/reopen-template', () => {
  it('★★ a template: { templateId }', async () => {
    expect(await setReopenTemplate('wa1', 't1')).toEqual({ ok: true });
    const call = patch.mock.calls[0]![0] as { endpoint: { path: string }; body: unknown };
    expect(call.endpoint.path).toBe('/api/channels/wa1/reopen-template');
    expect(call.body).toStrictEqual({ templateId: 't1' });
  });

  it('★★ GOTCHA’s own: null, never an empty string', async () => {
    await setReopenTemplate('wa1', null);
    expect((patch.mock.calls[0]![0] as { body: unknown }).body).toStrictEqual({ templateId: null });
    expect(await setReopenTemplate('wa1', '')).toEqual({ ok: false, reason: 'failed' });
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it('★ the route’s refusal (not this number’s, not approved) and 403 are said as such', async () => {
    patch.mockRejectedValue(new ApiError({ kind: 'validation', status: 422 }));
    expect(await setReopenTemplate('wa1', 't9')).toEqual({ ok: false, reason: 'refused' });
    patch.mockRejectedValue(new ApiError({ kind: 'validation', status: 400 }));
    expect(await setReopenTemplate('wa1', 't9')).toEqual({ ok: false, reason: 'refused' });
    patch.mockRejectedValue(new ApiError({ kind: 'authorization', status: 403 }));
    expect(await setReopenTemplate('wa1', 't9')).toEqual({ ok: false, reason: 'forbidden' });
    patch.mockRejectedValue(new Error('boom'));
    expect(await setReopenTemplate('wa1', 't9')).toEqual({ ok: false, reason: 'failed' });
  });
});
