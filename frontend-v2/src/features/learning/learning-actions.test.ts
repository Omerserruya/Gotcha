import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

const api = vi.hoisted(() => ({
  put: vi.fn(async (_r: unknown): Promise<unknown> => {
    throw new Error('a test must never change learning for real');
  }),
  delete: vi.fn(async (_r: unknown): Promise<unknown> => {
    throw new Error('a test must never undo for real');
  }),
}));
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath }));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => api }));
vi.mock('@/api/client/signed-out', () => ({ signInIfSignedOut: async () => {} }));

import { setLearningEnabled, undoLearned } from './learning-actions';

const path = (fn: typeof api.put) =>
  (fn.mock.calls[0]![0] as { endpoint: { path: string } }).endpoint.path;

beforeEach(() => {
  api.put.mockReset();
  api.delete.mockReset();
  revalidatePath.mockClear();
});

describe('★★ daily learning writes (Backend, 29.11)', () => {
  it('the switch: PUT /api/learning/settings { enabled }', async () => {
    api.put.mockResolvedValueOnce({ enabled: true });
    expect(await setLearningEnabled(true)).toEqual({ ok: true });
    expect(path(api.put)).toBe('/api/learning/settings');
    expect((api.put.mock.calls[0]![0] as { body: unknown }).body).toEqual({ enabled: true });
    expect(revalidatePath).toHaveBeenCalledWith('/[locale]/studio/learning', 'page');
    expect(revalidatePath).toHaveBeenCalledWith('/[locale]/studio/knowledge', 'page');
  });

  it('undo one item, or a run, each by its own route', async () => {
    api.delete.mockResolvedValue({ removed: 1 });
    expect(await undoLearned({ item: 'i 1' })).toEqual({ ok: true });
    expect(path(api.delete)).toBe('/api/learning/items/i%201');
    api.delete.mockClear();
    expect(await undoLearned({ run: 'r1' })).toEqual({ ok: true });
    expect(path(api.delete)).toBe('/api/learning/runs/r1');
  });

  it.each([
    [403, 'forbidden'],
    [404, 'gone'],
    [500, 'failed'],
  ] as const)('%i is "%s"', async (status, reason) => {
    api.delete.mockRejectedValueOnce(new ApiError({ kind: 'server', status }));
    expect(await undoLearned({ item: 'i1' })).toEqual({ ok: false, reason });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('nothing sent with no id', async () => {
    expect(await undoLearned({ item: '' })).toEqual({ ok: false, reason: 'failed' });
    expect(api.delete).not.toHaveBeenCalled();
  });
});
