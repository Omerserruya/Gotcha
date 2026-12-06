import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/**
 * Writing to one customer (Backend 8a8adeefc).
 *
 * ⚠⚠ INITIATE IS A REAL MESSAGE TO A REAL PERSON. `serverApi` is mocked for the whole file; `post`
 *    and `get` record what would have gone.
 */

const post = vi.hoisted(() => vi.fn());
const get = vi.hoisted(() => vi.fn());
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ post, get }) }));
vi.mock('server-only', () => ({}));

import { readReach, searchCustomers, startConversation } from './outbound-actions';

beforeEach(() => {
  post.mockReset();
  get.mockReset();
});

const call = (mock: typeof get) =>
  mock.mock.calls[0]![0] as {
    endpoint: { path: string };
    query?: Record<string, string>;
    body?: unknown;
    raw?: boolean;
  };

describe('★★ search', () => {
  it('asks nothing under two characters', async () => {
    await expect(searchCustomers(' d ')).resolves.toEqual({ ok: true, people: [], more: false });
    expect(get).not.toHaveBeenCalled();
  });

  it('★ reads `data` beside `nextCursor` raw, and says when more follow', async () => {
    get.mockResolvedValueOnce({
      data: [
        {
          id: 'p1',
          displayName: 'Dana',
          phone: '+972521234567',
          email: null,
          avatarUrl: null,
          channels: [{ contactId: 'c1', channel: 'WHATSAPP', address: '972521234567' }],
        },
      ],
      nextCursor: 'abc',
    });
    const read = await searchCustomers(' dana ');
    expect(call(get)).toMatchObject({
      endpoint: { path: '/api/contacts/search' },
      query: { q: 'dana', limit: '20' },
      raw: true,
    });
    expect(read).toMatchObject({ ok: true, more: true, people: [{ id: 'p1' }] });
  });

  it('a failed search is said, never an empty list', async () => {
    get.mockRejectedValueOnce(new ApiError({ kind: 'server', status: 500 }));
    await expect(searchCustomers('dana')).resolves.toEqual({ ok: false });
  });
});

describe('★★ reach', () => {
  it('reads the contact’s own path; 403 and 404 are their own answers', async () => {
    get.mockResolvedValueOnce([]);
    await expect(readReach('c1')).resolves.toEqual({ ok: true, options: [] });
    expect(call(get).endpoint.path).toBe('/api/contacts/c1/reach');
    get.mockRejectedValueOnce(new ApiError({ kind: 'authorization', status: 403 }));
    await expect(readReach('c1')).resolves.toEqual({ ok: false, reason: 'forbidden' });
    get.mockRejectedValueOnce(
      new ApiError({ kind: 'not_found', status: 404, code: 'CONTACT_NOT_FOUND' }),
    );
    await expect(readReach('c1')).resolves.toEqual({ ok: false, reason: 'not_found' });
    get.mockRejectedValueOnce(new ApiError({ kind: 'server', status: 500 }));
    await expect(readReach('c1')).resolves.toEqual({ ok: false, reason: 'failed' });
  });
});

const sent = { data: { conversation: { id: 'conv9' }, message: { id: 'm1' } } };
const text = {
  contactId: 'c1',
  channelAccountId: 'acc1',
  requestId: 'req-12345678',
  kind: 'text' as const,
  body: '  Hi Dana  ',
  subject: null,
};

describe('★★ the exact send', () => {
  it('★★ text: trimmed, with its request id, raw; opens the conversation it names', async () => {
    post.mockResolvedValueOnce(sent);
    await expect(startConversation(text)).resolves.toEqual({
      ok: true,
      conversationId: 'conv9',
    });
    expect(call(post)).toMatchObject({
      endpoint: { path: '/api/contacts/initiate-conversation' },
      raw: true,
      body: {
        contactId: 'c1',
        channelAccountId: 'acc1',
        requestId: 'req-12345678',
        messageType: 'text',
        body: 'Hi Dana',
      },
    });
    expect(call(post).body).not.toHaveProperty('subject');
  });

  it('★ a replayed send (200, `replayed`) opens the same conversation', async () => {
    post.mockResolvedValueOnce({ ...sent, replayed: true });
    await expect(startConversation(text)).resolves.toEqual({ ok: true, conversationId: 'conv9' });
  });

  it('an email subject goes trimmed', async () => {
    post.mockResolvedValueOnce(sent);
    await startConversation({ ...text, subject: ' Your order ' });
    expect(call(post).body).toMatchObject({ subject: 'Your order' });
  });

  it('★★ template: id and variables trimmed, no body', async () => {
    post.mockResolvedValueOnce(sent);
    await startConversation({
      contactId: 'c1',
      channelAccountId: 'acc1',
      requestId: 'req-12345678',
      kind: 'template',
      templateId: 't1',
      variables: { '1': ' Dana ' },
    });
    expect(call(post).body).toEqual({
      contactId: 'c1',
      channelAccountId: 'acc1',
      requestId: 'req-12345678',
      messageType: 'template',
      templateId: 't1',
      variables: { '1': 'Dana' },
    });
  });

  it.each([
    ['an empty message', { ...text, body: '   ' }, 'text_required'],
    ['a message over 4096', { ...text, body: 'a'.repeat(4097) }, 'text_too_long'],
    ['a subject over 200', { ...text, subject: 'a'.repeat(201) }, 'subject_too_long'],
    [
      'a blank variable',
      {
        contactId: 'c1',
        channelAccountId: 'acc1',
        requestId: 'req-12345678',
        kind: 'template' as const,
        templateId: 't1',
        variables: { '1': ' ' },
      },
      'blank',
    ],
  ])('★ %s never reaches the route', async (_name, draft, reason) => {
    await expect(startConversation(draft)).resolves.toEqual({ ok: false, reason });
    expect(post).not.toHaveBeenCalled();
  });
});

describe('★★ its refusals, by the code the route sends (either case)', () => {
  it.each([
    [409, 'TEMPLATE_REQUIRED', 'template_required'],
    [409, 'REPLY_WINDOW_CLOSED', 'window_closed'],
    [409, 'HUMAN_AGENT_WINDOW_CLOSED', 'human_agent_closed'],
    [400, 'SUBJECT_REQUIRED', 'subject_required'],
    [400, 'text_required', 'text_required'],
    [409, 'OPTED_OUT', 'opted_out'],
    [409, 'BROWSER_ONLY', 'browser_only'],
    [409, 'CHANNEL_NOT_CONNECTED', 'not_connected'],
    [404, 'CHANNEL_ACCOUNT_NOT_FOUND', 'not_connected'],
    [400, 'CHANNEL_MISMATCH', 'not_connected'],
    [409, 'TEMPLATE_NOT_USABLE', 'template_not_usable'],
    [409, 'REQUEST_IN_PROGRESS', 'in_progress'],
    [404, 'CONTACT_NOT_FOUND', 'not_found'],
    [403, 'FORBIDDEN', 'forbidden'],
    [500, 'OUTBOUND_FAILED', 'failed'],
  ])('%i %s → %s', async (status, code, reason) => {
    post.mockRejectedValueOnce(
      new ApiError({
        kind: status === 409 ? 'conflict' : status === 500 ? 'server' : 'validation',
        status,
        code,
      }),
    );
    await expect(startConversation(text)).resolves.toEqual({ ok: false, reason });
  });
});
