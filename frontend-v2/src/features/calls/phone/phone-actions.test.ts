import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/** The browser phone's token at the wire. `serverApi` is mocked: nothing is minted. */
const post = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ post }) }));
vi.mock('@/api/client/signed-out', () => ({ signInIfSignedOut: vi.fn() }));
vi.mock('@/observability/logger', () => ({ logger: { warn } }));
vi.mock('server-only', () => ({}));

import { phoneToken } from './phone-actions';

beforeEach(() => {
  post.mockReset();
  warn.mockReset();
});

describe('★ the browser phone token', () => {
  it('posts to voice-copilot, bare, and hands back the token and identity', async () => {
    post.mockResolvedValue({ token: 'eyJ.secret.sig', identity: 'agent_u1', expiresIn: 3600 });
    expect(await phoneToken()).toEqual({ ok: true, token: 'eyJ.secret.sig', identity: 'agent_u1' });
    const request = post.mock.calls[0]![0];
    expect(request.endpoint.path).toBe('/api/voice-copilot/token');
    expect(request.raw).toBe(true);
  });

  it.each([
    ['no_active_voice_channel', 503],
    ['twilio_not_configured', 503],
  ])('%s is named', async (code, status) => {
    post.mockRejectedValue(new ApiError({ kind: 'server', status, developerMessage: code }));
    expect(await phoneToken()).toEqual({ ok: false, reason: code });
  });

  it('403 is forbidden; anything else failed, and the log carries a status, never a token', async () => {
    post.mockRejectedValue(new ApiError({ kind: 'authorization', status: 403 }));
    expect(await phoneToken()).toEqual({ ok: false, reason: 'forbidden' });
    post.mockRejectedValue(new Error('boom'));
    expect(await phoneToken()).toEqual({ ok: false, reason: 'failed' });
    for (const [, fields] of warn.mock.calls) {
      expect(Object.keys(fields as object)).toEqual(['status']);
    }
  });
});
