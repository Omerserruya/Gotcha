import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/** The tours' seen state. `serverApi` is mocked: nothing is read or written on any workspace. */
const get = vi.hoisted(() => vi.fn());
const patch = vi.hoisted(() => vi.fn());
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ get, patch }) }));
vi.mock('server-only', () => ({}));

import { markTour, readTours, restartTours } from './tour-actions';
import { TOUR_KEYS } from './tour-registry';

beforeEach(() => {
  get.mockReset();
  patch.mockReset();
});

describe('★★ reading', () => {
  it('★ only the tours’ own keys come back; an unknown state reads as done', async () => {
    // The client parses with the route's schema, as `serverApi` does.
    get.mockImplementationOnce(
      async ({ payload }: { payload: { parse: (v: unknown) => unknown } }) =>
        payload.parse({
          guides: { 'tour:general:v1': 'done', 'tour:home:v1': 'weird', inbox: 'unseen' },
        }),
    );
    await expect(readTours()).resolves.toEqual({
      ok: true,
      guides: { 'tour:general:v1': 'done', 'tour:home:v1': 'done' },
    });
    expect(get.mock.calls[0]![0]).toMatchObject({ endpoint: { path: '/api/onboarding/guides' } });
  });

  it('★★ a failed read is no answer, never "unseen"', async () => {
    get.mockRejectedValueOnce(new ApiError({ kind: 'server', status: 500 }));
    await expect(readTours()).resolves.toEqual({ ok: false });
  });
});

describe('★★ writing', () => {
  it('★ one tour, with the route’s own body', async () => {
    patch.mockResolvedValueOnce({ guides: {} });
    await expect(markTour('tour:inbox:v1', 'snoozed')).resolves.toEqual({ ok: true });
    expect(patch.mock.calls[0]![0]).toMatchObject({
      endpoint: { path: '/api/onboarding/guides' },
      body: { feature: 'tour:inbox:v1', state: 'snoozed' },
    });
  });

  it('★ a key or a state that is not ours never reaches the route', async () => {
    await expect(markTour('inbox', 'done')).resolves.toEqual({ ok: false });
    await expect(markTour('tour:inbox:v1', 'gone' as 'done')).resolves.toEqual({ ok: false });
    expect(patch).not.toHaveBeenCalled();
  });

  it('a refused write is said', async () => {
    patch.mockRejectedValueOnce(new ApiError({ kind: 'server', status: 500 }));
    await expect(markTour('tour:home:v1', 'done')).resolves.toEqual({ ok: false });
  });

  it('★★ again: every tour back to unseen, ONE AFTER ANOTHER (the route merges the whole map)', async () => {
    const open: string[] = [];
    let overlap = false;
    patch.mockImplementation(async ({ body }: { body: { feature: string } }) => {
      if (open.length > 0) overlap = true;
      open.push(body.feature);
      await new Promise((resolve) => setTimeout(resolve, 5));
      open.pop();
      return { guides: {} };
    });
    await expect(restartTours()).resolves.toEqual({ ok: true });
    expect(overlap).toBe(false);
    expect(patch.mock.calls.map(([call]) => (call as { body: unknown }).body)).toEqual(
      TOUR_KEYS.map((feature) => ({ feature, state: 'unseen' })),
    );
  });
});
