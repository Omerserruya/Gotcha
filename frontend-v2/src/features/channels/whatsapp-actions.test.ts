import { beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.hoisted(() => vi.fn());
const get = vi.hoisted(() => vi.fn());
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ post, get }) }));

import { ApiError } from '@/api/client/api-error';

import { connectNumber, inspectNumbers, resumeInspection, resumeNumber } from './whatsapp-actions';

beforeEach(() => {
  post.mockReset();
  post.mockResolvedValue({ sessionId: 's', candidates: [] });
});

describe('★★ inspect at the wire - the popup’s assets ride along, and only those that exist', () => {
  const body = () => (post.mock.calls.at(-1)![0] as { body: unknown }).body;

  it('code, business and WABA ids', async () => {
    await inspectNumbers('abc', { businessPortfolioId: 'b1', wabaIds: ['w1'] }, 'business-app');
    expect(body()).toStrictEqual({
      code: 'abc',
      path: 'business-app',
      businessPortfolioId: 'b1',
      wabaIds: ['w1'],
    });
  });

  it('none told: the code alone', async () => {
    await inspectNumbers('abc', { wabaIds: [] });
    expect(body()).toStrictEqual({ code: 'abc', path: 'new' });
  });
});

describe('★★ inspect parses what the route answers', () => {
  /** The client's own rule: unwrap `{ data }` unless the call is `raw`. */
  const asTheClientDoes = (envelope: { data: unknown }) =>
    post.mockImplementation(
      ({ payload, raw }: { payload: { parse: (v: unknown) => unknown }; raw?: boolean }) =>
        Promise.resolve(payload.parse(raw ? envelope : envelope.data)),
    );

  it('★ `{ data: { sessionId, candidates } }` with Blocker objects reads as the numbers', async () => {
    // whatsapp-numbers.ts /inspect, field for field.
    asTheClientDoes({
      data: {
        sessionId: 's1',
        path: 'new',
        outcome: null,
        candidates: [
          {
            phoneNumberId: 'p1',
            phoneNumber: '+972 52 611 0290',
            name: 'Aviv Studio',
            usesBusinessApp: false,
            alreadyConnectedHere: false,
            scenario: 'BLOCKED',
            message: 'This number is already connected to a different GOTCHA workspace.',
            customerAction: null,
            blockers: [
              {
                code: 'CONNECTED_ELSEWHERE',
                message: 'This number is already connected to a different GOTCHA workspace.',
                customerActionable: true,
              },
            ],
          },
        ],
        degraded: false,
        degradedReasons: [],
        missingPermissions: [],
        portfolios: [],
        inspectedAt: '2026-10-09T10:00:00Z',
      },
    });
    const result = await inspectNumbers('abc');
    expect(result?.sessionId).toBe('s1');
    expect(result?.candidates[0]!.blockers).toStrictEqual([{ code: 'CONNECTED_ELSEWHERE' }]);
    expect(result?.candidates[0]).not.toHaveProperty('message');
  });
});

describe('★★ connect and resume at the wire', () => {
  const body = () => (post.mock.calls.at(-1)![0] as { body: unknown }).body;

  it('connect: the session and ONE number; the PIN only when given', async () => {
    post.mockResolvedValue({ pendingAction: null, message: null });
    await connectNumber('s1', 'p1');
    expect(body()).toStrictEqual({ sessionId: 's1', phoneNumberId: 'p1' });
    await connectNumber('s1', 'p1', '123456');
    expect(body()).toStrictEqual({ sessionId: 's1', phoneNumberId: 'p1', twoStepPin: '123456' });
  });

  it('connect carries the pending code and not the route’s English', async () => {
    post.mockResolvedValue({ pendingAction: 'TWO_STEP_PIN', message: 'Enter your PIN.' });
    expect(await connectNumber('s1', 'p1')).toStrictEqual({
      ok: true,
      pendingAction: 'TWO_STEP_PIN',
    });
  });

  it('a PIN that is not six digits never leaves', async () => {
    post.mockClear();
    expect(await connectNumber('s1', 'p1', '12345')).toEqual({ ok: false, message: 'pin' });
    expect(post).not.toHaveBeenCalled();
  });

  it('★ resume sends `twoStepPin` - the field the route reads (`pin` was stripped)', async () => {
    post.mockResolvedValue({});
    await resumeNumber('n1', '123456');
    expect(body()).toStrictEqual({ twoStepPin: '123456' });
  });
});

describe('★★ resuming where the person left off (Backend 81971e404)', () => {
  beforeEach(() => {
    get.mockReset();
  });

  it('★ reads GET /inspect/current - no body, no code spent - as the numbers', async () => {
    get.mockResolvedValue({ sessionId: 's-kept', candidates: [] });
    expect(await resumeInspection()).toStrictEqual({ sessionId: 's-kept', candidates: [] });
    const call = get.mock.calls[0]![0] as { endpoint: { path: string }; body?: unknown };
    expect(JSON.stringify(call.endpoint)).toContain('/api/channels/whatsapp/inspect/current');
    expect(call.body).toBeUndefined();
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    [404, 'not_found'],
    [502, 'integration'],
    [500, 'server'],
  ] as const)('%s: nothing to resume (the normal start)', async (status, kind) => {
    get.mockRejectedValue(new ApiError({ kind, status }));
    expect(await resumeInspection()).toBeNull();
  });

  it("★★ connect answered 410 SESSION_EXPIRED reads as expired, never the route's English", async () => {
    post.mockRejectedValue(
      new ApiError({ kind: 'conflict', status: 410, developerMessage: 'Session expired' }),
    );
    expect(await connectNumber('s', 'p1')).toStrictEqual({ ok: false, message: 'expired' });
  });
});
