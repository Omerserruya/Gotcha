import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';
import { voiceRoutingSchema } from '@/api/contracts/voice-routing';

/** A phone line's routing and a member's mobile, at the wire. `serverApi` is mocked. */
const put = vi.hoisted(() => vi.fn());
const patch = vi.hoisted(() => vi.fn());
const me = vi.hoisted(() => vi.fn());
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ put, patch }) }));
vi.mock('@/api/client/load-me', () => ({ loadMe: me }));
vi.mock('@/api/client/signed-out', () => ({ signInIfSignedOut: vi.fn() }));
vi.mock('@/observability/logger', () => ({ logger: { warn: vi.fn() } }));
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { saveLineRouting, saveMemberPhone } from './line-actions';

const routing = voiceRoutingSchema.parse({
  defaultAgentId: 'u2',
  outboundMode: 'AGENT_FIRST',
  autoHangupSeconds: 50,
  extraFromServer: 'kept out',
});

beforeEach(() => {
  put.mockReset();
  patch.mockReset();
  me.mockReset();
  me.mockResolvedValue({ user: { id: 'u1' } });
});

describe('★ saving a line', () => {
  it('PUTs the eight fields the route takes, and nothing it did not send', async () => {
    put.mockImplementation(async ({ body }) => voiceRoutingSchema.parse(body));
    const answer = await saveLineRouting('vc1', routing);
    expect(answer.ok).toBe(true);
    const request = put.mock.calls[0]![0];
    expect(request.endpoint.path).toBe('/api/voice-channels/vc1/routing');
    expect(request.body).toEqual({
      defaultAgentId: 'u2',
      fallbackDepartmentId: null,
      ringTimeoutSeconds: 20,
      autoHangupSeconds: 50,
      inboundMode: 'IN_PLATFORM',
      outboundMode: 'AGENT_FIRST',
      agentFirstAgentId: null,
      openWorkspaceOnAgentFirst: true,
    });
  });

  it("the route's refusal is kept as its code", async () => {
    put.mockRejectedValue(
      new ApiError({ kind: 'validation', status: 400, developerMessage: 'invalid_default_agent' }),
    );
    expect(await saveLineRouting('vc1', routing)).toEqual({
      ok: false,
      reason: 'invalid_default_agent',
    });
    put.mockRejectedValue(new ApiError({ kind: 'not_found', status: 404 }));
    expect(await saveLineRouting('vc1', routing)).toEqual({ ok: false, reason: 'gone' });
  });
});

describe('★★ a member’s mobile', () => {
  it('yours goes through your account, in E.164', async () => {
    patch.mockResolvedValue({});
    expect(await saveMemberPhone('u1', ' +972 50-123-4567 ')).toEqual({
      ok: true,
      phone: '+972501234567',
    });
    expect(patch.mock.calls[0]![0].endpoint.path).toBe('/api/account');
    expect(patch.mock.calls[0]![0].body).toEqual({ phoneNumber: '+972501234567' });
  });

  it("an agent's through the member route", async () => {
    patch.mockResolvedValue({});
    await saveMemberPhone('u2', '972501234567');
    expect(patch.mock.calls[0]![0].endpoint.path).toBe('/api/agents/u2');
    expect(patch.mock.calls[0]![0].body).toEqual({ phoneNumber: '+972501234567' });
  });

  it('an Owner who is not you: the route finds no agent, and that is said', async () => {
    patch.mockRejectedValue(new ApiError({ kind: 'not_found', status: 404 }));
    expect(await saveMemberPhone('u4', '+972501234567')).toEqual({ ok: false, reason: 'notHere' });
  });

  it('a number not in international form is not sent', async () => {
    expect(await saveMemberPhone('u2', '050-1234567')).toEqual({ ok: false, reason: 'invalid' });
    expect(patch).not.toHaveBeenCalled();
  });

  it('empty clears it', async () => {
    patch.mockResolvedValue({});
    expect(await saveMemberPhone('u2', '  ')).toEqual({ ok: true, phone: null });
    expect(patch.mock.calls[0]![0].body).toEqual({ phoneNumber: null });
  });
});
