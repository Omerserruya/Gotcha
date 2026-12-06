import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/* `serverApi` is mocked; each GET answers by path, through the caller's own schema. */
const answers = vi.hoisted(() => new Map<string, unknown>());
const get = vi.hoisted(() =>
  vi.fn(
    async ({
      endpoint,
      payload,
    }: {
      endpoint: { path: string };
      payload: { parse: (raw: unknown) => unknown };
    }) => {
      const raw = answers.get(endpoint.path);
      if (raw instanceof Error) throw raw;
      if (raw === undefined) throw new Error(`unexpected ${endpoint.path}`);
      return payload.parse(raw);
    },
  ),
);
vi.mock('server-only', () => ({}));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ get }) }));
vi.mock('@/observability/logger', () => ({ logger: { warn: vi.fn() } }));

import { loadGlassix } from './load-glassix';

const OPTIONS = '/api/historical-imports/glassix/options';
const ME = '/api/auth/me';
const LIST = '/api/historical-imports';
const me = (role: string) => ({
  user: { id: 'u1', email: 'a@b.test', role },
  tenant: { id: 't1' },
});

beforeEach(() => {
  answers.clear();
  get.mockClear();
});

describe('★★ the Glassix panel’s reads', () => {
  it('★ the running import is the one shown, by its id', async () => {
    answers.set(OPTIONS, { defaultMonths: 6, maxMonths: 24, running: 'gx9' });
    answers.set(ME, me('ADMIN'));
    answers.set('/api/historical-imports/glassix/gx9', { id: 'gx9', phase: 'copying', percent: 3 });
    const read = await loadGlassix();
    expect(read).toMatchObject({
      kind: 'read',
      owner: true,
      view: { id: 'gx9', phase: 'copying' },
    });
    expect(get.mock.calls.map(([call]) => call.endpoint.path)).not.toContain(LIST);
  });

  it('★★ not ADMIN: reads only', async () => {
    answers.set(OPTIONS, { running: null });
    answers.set(ME, me('AGENT'));
    answers.set(LIST, { imports: [] });
    await expect(loadGlassix()).resolves.toMatchObject({ kind: 'read', owner: false, view: null });
  });

  it('a role that could not be read is not the owner', async () => {
    answers.set(OPTIONS, { running: null });
    answers.set(ME, new Error('down'));
    answers.set(LIST, { imports: [] });
    await expect(loadGlassix()).resolves.toMatchObject({ owner: false });
  });

  it('★ nothing running: the newest Glassix import of the list, never a WhatsApp one', async () => {
    answers.set(OPTIONS, { running: null });
    answers.set(ME, me('ADMIN'));
    answers.set(LIST, {
      imports: [
        { id: 'wa1', source: 'WHATSAPP' },
        { id: 'gx2', source: 'GLASSIX' },
        { id: 'gx1', source: 'GLASSIX' },
      ],
    });
    answers.set('/api/historical-imports/glassix/gx2', {
      id: 'gx2',
      phase: 'failed',
      failure: { code: 'auth_failed', resumable: true },
    });
    await expect(loadGlassix()).resolves.toMatchObject({ view: { id: 'gx2', phase: 'failed' } });
  });

  it('★ a running import that could not be read is a failed read - never the form over it', async () => {
    answers.set(OPTIONS, { running: 'gx9' });
    answers.set(ME, me('ADMIN'));
    answers.set('/api/historical-imports/glassix/gx9', new Error('down'));
    await expect(loadGlassix()).resolves.toEqual({ kind: 'failed' });
  });

  it('403 on the options is "the owner’s"; another failure is "could not read"', async () => {
    answers.set(ME, me('AGENT'));
    answers.set(OPTIONS, new ApiError({ kind: 'authorization', status: 403 }));
    await expect(loadGlassix()).resolves.toEqual({ kind: 'forbidden' });
    answers.set(OPTIONS, new ApiError({ kind: 'server', status: 500 }));
    await expect(loadGlassix()).resolves.toEqual({ kind: 'failed' });
  });
});
