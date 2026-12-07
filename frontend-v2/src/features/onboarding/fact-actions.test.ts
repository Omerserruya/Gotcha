import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/* Step 4's questions at the wire. ⚠ Mocked: nothing is answered on any workspace. */
const { api, warn } = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn() }, warn: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => api }));
vi.mock('@/api/client/signed-out', () => ({ signInIfSignedOut: vi.fn(async () => {}) }));
vi.mock('@/observability/logger', () => ({ logger: { warn } }));

import { factCardsSchema } from '@/api/contracts/onboarding-v2';

import { answerFactCard, readFactCards } from './fact-actions';

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
  warn.mockClear();
});

describe('★★ reading the questions', () => {
  it('GET /fact-cards, read by the contract', async () => {
    const facts = factCardsSchema.parse({ status: 'ready', cards: [] });
    api.get.mockResolvedValue(facts);
    expect(await readFactCards()).toEqual({ ok: true, facts });
    expect(api.get.mock.calls[0]![0].endpoint.path).toBe('/api/onboarding/fact-cards');
    expect(api.get.mock.calls[0]![0].payload).toBe(factCardsSchema);
  });

  it('★★ 404 is a server without them (absent: the old review); anything else is unread, and logged', async () => {
    api.get.mockRejectedValueOnce(new ApiError({ kind: 'not_found', status: 404 }));
    expect(await readFactCards()).toEqual({ ok: false, reason: 'absent' });
    expect(warn).not.toHaveBeenCalled();
    api.get.mockRejectedValueOnce(new ApiError({ kind: 'server', status: 500 }));
    expect(await readFactCards()).toEqual({ ok: false, reason: 'unread' });
    expect(warn).toHaveBeenCalledWith('onboarding.fact_cards_read_failed', expect.anything());
  });
});

describe('★★ answering one', () => {
  it('★★ a correction sends its text trimmed; Right and Wrong send no text at all', async () => {
    api.post.mockResolvedValue({ card: {}, effect: {} });
    await answerFactCard('c1', 'corrected', '  Free over 300  ');
    await answerFactCard('c1', 'confirmed', 'leftover');
    await answerFactCard('c1', 'rejected');
    const calls = api.post.mock.calls.map((call) => call[0]);
    expect(calls[0].endpoint.path).toBe('/api/onboarding/fact-cards/c1/answer');
    expect(calls.map((call) => call.body)).toEqual([
      { verdict: 'corrected', text: 'Free over 300' },
      { verdict: 'confirmed' },
      { verdict: 'rejected' },
    ]);
  });

  it.each([
    ['TEXT_REQUIRED', 400, 'text_required'],
    ['text_too_long', 400, 'text_too_long'],
    ['CARD_NOT_FOUND', 404, 'card_not_found'],
    ['ONBOARDING_DONE', 409, 'onboarding_done'],
    ['SOMETHING_NEW', 400, 'failed'],
  ])('★ %s (either case) reads as %s', async (code, status, reason) => {
    api.post.mockRejectedValue(new ApiError({ kind: 'validation', status, code }));
    expect(await answerFactCard('c1', 'corrected', 'x')).toEqual({ ok: false, reason });
  });

  it('a network failure is failed, and logged', async () => {
    api.post.mockRejectedValue(new ApiError({ kind: 'network' }));
    expect(await answerFactCard('c1', 'confirmed')).toEqual({ ok: false, reason: 'failed' });
    expect(warn).toHaveBeenCalledWith('onboarding.fact_answer_failed', expect.anything());
  });
});
