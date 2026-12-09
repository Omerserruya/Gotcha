import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/**
 * Night item 3b's two calls against a mocked platform (Backend 697676fd1):
 * close with `sendSurvey`, and whether the survey is offered at all.
 */
const post = vi.hoisted(() => vi.fn());
const get = vi.hoisted(() => vi.fn());
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ post, get }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/api/client/signed-out', () => ({ signInIfSignedOut: vi.fn() }));

const { closeConversationWithSurvey, readCloseSurvey } = await import('./conversation-actions');

beforeEach(() => {
  post.mockReset();
  get.mockReset();
});

/* What `raw: true` hands back: the whole body, the conversation plus the survey's two fields. */
const answer = (data: Record<string, unknown>) => ({
  data: { id: 'c1', status: 'CLOSED', ...data },
});

describe('★★ closing with the survey', () => {
  it('★★ asks for the survey in the body, on the close route', async () => {
    post.mockResolvedValue(answer({ surveySent: true }));
    expect(await closeConversationWithSurvey('c1')).toEqual({ ok: true, survey: 'queued' });
    expect(post.mock.calls[0]![0].endpoint.path).toBe('/api/conversations/c1/close');
    expect(post.mock.calls[0]![0].body).toEqual({ sendSurvey: true });
  });

  it.each(['window_closed', 'not_configured', 'no_channel'] as const)(
    '★ skipped: %s, as the route says',
    async (reason) => {
      post.mockResolvedValue(answer({ surveySent: false, surveySkipped: reason }));
      expect(await closeConversationWithSurvey('c1')).toEqual({ ok: true, survey: reason });
    },
  );

  it('★★ not sent with no reason, or a reason we do not know, is never "queued"', async () => {
    post.mockResolvedValue(answer({ surveySent: false }));
    expect(await closeConversationWithSurvey('c1')).toEqual({ ok: true, survey: 'not_configured' });
    post.mockResolvedValue(answer({ surveySent: false, surveySkipped: 'quota' }));
    expect(await closeConversationWithSurvey('c1')).toEqual({ ok: true, survey: 'not_configured' });
    post.mockResolvedValue({ data: {} });
    expect(await closeConversationWithSurvey('c1')).toEqual({ ok: true, survey: 'not_configured' });
  });

  it('404 and anything else', async () => {
    post.mockRejectedValueOnce(new ApiError({ kind: 'not_found', status: 404 }));
    expect(await closeConversationWithSurvey('c1')).toEqual({ ok: false, reason: 'not_found' });
    post.mockRejectedValueOnce(new ApiError({ kind: 'server', status: 500 }));
    expect(await closeConversationWithSurvey('c1')).toEqual({ ok: false, reason: 'failed' });
  });
});

describe('★ whether it is offered', () => {
  it('reads the agents’ route', async () => {
    get.mockResolvedValue({ enabled: true });
    expect(await readCloseSurvey()).toBe(true);
    expect(get.mock.calls[0]![0].endpoint.path).toBe('/api/agents/settings/close-survey');
  });

  it('★ unread is "not offered"', async () => {
    get.mockRejectedValue(new ApiError({ kind: 'server', status: 500 }));
    expect(await readCloseSurvey()).toBe(false);
  });
});
