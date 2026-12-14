import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The loader against the payload the dev route builds (services/conversation
 * lib/conversation-actions projectAction + summaryState, dev/1211). `get`
 * models http-client's envelope rule and runs the real schema, so a shape
 * the route really sends cannot pass here by being pre-parsed.
 */
const calls = vi.hoisted(() => [] as { path: string; query?: Record<string, unknown> }[]);
let answer: () => unknown = () => {
  throw new Error('no stub');
};

vi.mock('server-only', () => ({}));
vi.mock('@/observability/logger', () => ({ logger: { warn: vi.fn() } }));
vi.mock('@/api/client/server-api', () => ({
  serverApi: () => ({
    get: async (req: {
      endpoint: { path: string };
      query?: Record<string, unknown>;
      payload: { parse: (input: unknown) => unknown };
      raw?: boolean;
    }) => {
      calls.push({ path: req.endpoint.path, query: req.query });
      const body = answer();
      if (body instanceof Error) throw body;
      const unwrapped =
        !req.raw && typeof body === 'object' && body !== null && 'data' in body
          ? (body as { data: unknown }).data
          : body;
      return req.payload.parse(unwrapped);
    },
  }),
}));

import { loadConversationActions } from './load-conversation-actions';

beforeEach(() => {
  calls.length = 0;
});

describe('★★ what happened during and after a conversation - one read for the page', () => {
  it('★★ asks for lookups too - a Monday order lookup was missing under its card (dev 14.12)', async () => {
    answer = () => ({ data: {} });
    await loadConversationActions('k1', ['c1', 'c2', 'c1']);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe('/api/identity/k1/conversation-actions');
    expect(calls[0]!.query).toEqual({ conversationIds: 'c1,c2', lookups: '1' });
  });

  it('★★ the route’s own payload parses: a done summary and a live order lookup', async () => {
    answer = () => ({
      data: {
        c1: {
          summary: {
            status: 'done',
            text: 'The customer asked for the status of order 1002.',
            at: '2026-12-14T10:06:00.000Z',
          },
          actions: [
            {
              id: 'r1',
              phase: 'live',
              kind: 'lookup',
              status: 'done',
              integration: 'monday',
              labelKey: 'looking_up_order',
              tool: 'monday.order_status',
              detail: {},
              at: '2026-12-14T10:05:30.000Z',
            },
          ],
        },
      },
    });
    const read = await loadConversationActions('k1', ['c1']);
    expect(read.kind).toBe('ok');
    if (read.kind !== 'ok') return;
    expect(read.byId.c1!.summary?.status).toBe('done');
    expect(read.byId.c1!.actions).toHaveLength(1);
    expect(read.byId.c1!.actions[0]).toMatchObject({
      phase: 'live',
      kind: 'lookup',
      status: 'done',
      integration: 'monday',
      labelKey: 'looking_up_order',
    });
  });

  it('no cards: no read', async () => {
    const read = await loadConversationActions('k1', []);
    expect(read).toEqual({ kind: 'ok', byId: {} });
    expect(calls).toHaveLength(0);
  });
});
