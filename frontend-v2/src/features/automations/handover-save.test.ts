import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/**
 * A live automation's save refused for ONE step (Backend 39ebfd7f):
 * `422 { error, field: 'nodes', code, nodeId, reason? }`, with no list of
 * issues. It must arrive as that step's issue, not as "couldn't save".
 * ⚠ The platform is mocked: nothing here saves anything.
 */
const { put } = vi.hoisted(() => ({ put: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next-intl/server', () => ({ getLocale: async () => 'he' }));
vi.mock('@/i18n/navigation', () => ({ redirect: vi.fn() }));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ put }) }));
vi.mock('@/api/client/signed-out', () => ({ signInIfSignedOut: vi.fn() }));
vi.mock('@/observability/logger', () => ({ logger: { warn: vi.fn() } }));

const { publishAutomation } = await import('./automation-actions');

const BODY = {
  name: 'x',
  trigger: { type: 'conversation_started', config: {} },
  nodes: [],
  edges: [],
  expectedUpdatedAt: '2026-11-29T10:00:00Z',
};

beforeEach(() => {
  put.mockReset();
});

describe('★★ the hand-over section’s refusal is the step’s issue', () => {
  it('★★ code, step and cause come through', async () => {
    put.mockRejectedValue(
      new ApiError({
        kind: 'validation',
        status: 422,
        developerMessage: 'handover user is not an active member',
        code: 'handover_invalid',
        field: 'nodes',
        nodeId: 'ai',
        reason: 'inactive_user',
      }),
    );
    expect(await publishAutomation('a1', BODY)).toEqual({
      ok: false,
      reason: 'invalid',
      errors: [
        {
          severity: 'error',
          code: 'handover_invalid',
          nodeId: 'ai',
          message: 'handover user is not an active member',
          reason: 'inactive_user',
        },
      ],
    });
  });

  it('★ text_too_long, with no reason', async () => {
    put.mockRejectedValue(
      new ApiError({ kind: 'validation', status: 422, code: 'text_too_long', nodeId: 'ai' }),
    );
    const result = await publishAutomation('a1', BODY);
    expect(result).toMatchObject({
      ok: false,
      reason: 'invalid',
      errors: [{ code: 'text_too_long', nodeId: 'ai' }],
    });
    expect((result as unknown as { errors: object[] }).errors[0]).not.toHaveProperty('reason');
  });

  it('★ a 422 with its own list keeps the list; one with neither stays a bare refusal', async () => {
    put.mockRejectedValueOnce(
      new ApiError({
        kind: 'validation',
        status: 422,
        code: 'handover_invalid',
        nodeId: 'ai',
        issues: { errors: [{ code: 'no_steps', nodeId: null, message: '' }], warnings: [] },
      }),
    );
    expect(await publishAutomation('a1', BODY)).toMatchObject({
      errors: [{ code: 'no_steps' }],
    });
    put.mockRejectedValueOnce(new ApiError({ kind: 'validation', status: 422, code: 'x' }));
    expect(await publishAutomation('a1', BODY)).toEqual({
      ok: false,
      reason: 'invalid',
      errors: [],
    });
  });
});
