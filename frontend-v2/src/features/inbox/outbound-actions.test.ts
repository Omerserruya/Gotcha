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

import { reachForAddress, readReach, searchCustomers, startConversation } from './outbound-actions';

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

  it('★★ a new email thread: newThread with its subject; without a subject it never goes', async () => {
    post.mockResolvedValueOnce(sent);
    await startConversation({ ...text, subject: ' A new order ', newThread: true });
    expect(call(post).body).toMatchObject({ subject: 'A new order', newThread: true });
    post.mockReset();
    await expect(startConversation({ ...text, subject: '  ', newThread: true })).resolves.toEqual({
      ok: false,
      reason: 'subject_required',
    });
    expect(post).not.toHaveBeenCalled();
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
    [409, 'NUMBER_BLOCKED', 'number_blocked'],
    [409, 'PAYMENT_ISSUE', 'payment_issue'],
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

describe('★★ a typed number or address (Backend 007850e27)', () => {
  const states = [
    { id: 'wa1', channel: 'WHATSAPP', connectionStatus: 'CONNECTED', isActive: true },
    { id: 'wa2', channel: 'WHATSAPP', connectionStatus: 'ERROR', isActive: true },
    { id: 'wa3', channel: 'WHATSAPP', connectionStatus: 'CONNECTED', isActive: false },
    { id: 'gm1', channel: 'GMAIL', connectionStatus: 'CONNECTED', isActive: true },
    { id: 'ig1', channel: 'INSTAGRAM', connectionStatus: 'CONNECTED', isActive: true },
  ];
  const option = (channelAccountId: string, channel: string) => ({
    contactId: null,
    channel,
    address: '972501234567',
    channelAccountId,
    accountName: 'Store line',
    mode: 'template_only',
    window: null,
    refusal: null,
    templates: [],
    openConversationId: null,
  });

  it('★★ a phone: each CONNECTED, active WhatsApp account is asked, as typed', async () => {
    get.mockResolvedValueOnce(states).mockResolvedValueOnce(option('wa1', 'WHATSAPP'));
    const read = await reachForAddress(' +972 50-123-4567 ');
    expect(get).toHaveBeenCalledTimes(2);
    expect(call(get).endpoint.path).toBe('/api/channels/state');
    const ask = get.mock.calls[1]![0] as { endpoint: { path: string }; query: unknown };
    expect(ask.endpoint.path).toBe('/api/contacts/reach-for-address');
    expect(ask.query).toEqual({ channelAccountId: 'wa1', address: '+972 50-123-4567' });
    expect(read).toMatchObject({
      ok: true,
      options: [{ contactId: null, channelAccountId: 'wa1' }],
    });
  });

  it('★ an email: the mailboxes, never WhatsApp or Instagram', async () => {
    get.mockResolvedValueOnce(states).mockResolvedValueOnce(option('gm1', 'GMAIL'));
    await reachForAddress('Dana@Example.test');
    expect(get).toHaveBeenCalledTimes(2);
    expect((get.mock.calls[1]![0] as { query: { channelAccountId: string } }).query).toMatchObject({
      channelAccountId: 'gm1',
    });
  });

  it('a name is no address: nothing is asked', async () => {
    await expect(reachForAddress('dana')).resolves.toEqual({ ok: false, reason: 'invalid' });
    expect(get).not.toHaveBeenCalled();
  });

  it('no connected account for it: said', async () => {
    get.mockResolvedValueOnce(states.filter((row) => row.channel !== 'GMAIL'));
    await expect(reachForAddress('dana@example.test')).resolves.toEqual({
      ok: false,
      reason: 'no_account',
    });
  });

  it('★★ an account that failed or refused is listed with its name and why, never dropped', async () => {
    const named = [
      { ...states[0], displayName: 'Store line' },
      {
        id: 'wa4',
        channel: 'WHATSAPP',
        connectionStatus: 'CONNECTED',
        isActive: true,
        displayName: 'Branch',
      },
      { id: 'wa5', channel: 'WHATSAPP', connectionStatus: 'CONNECTED', isActive: true },
    ];
    get
      .mockResolvedValueOnce(named)
      .mockResolvedValueOnce(option('wa1', 'WHATSAPP'))
      .mockRejectedValueOnce(new ApiError({ kind: 'server', status: 500 }))
      .mockRejectedValueOnce(new ApiError({ kind: 'authorization', status: 403 }));
    await expect(reachForAddress('+972501234567')).resolves.toMatchObject({
      ok: true,
      options: [{ channelAccountId: 'wa1' }],
      unread: [
        { channelAccountId: 'wa4', channel: 'WHATSAPP', accountName: 'Branch', reason: 'failed' },
        { channelAccountId: 'wa5', channel: 'WHATSAPP', accountName: null, reason: 'forbidden' },
      ],
    });
  });

  it('★ every read failed: still the rows, not one "failed" for all', async () => {
    get
      .mockResolvedValueOnce([states[0]])
      .mockRejectedValueOnce(new ApiError({ kind: 'server', status: 500 }));
    await expect(reachForAddress('+972501234567')).resolves.toEqual({
      ok: true,
      options: [],
      unread: [
        { channelAccountId: 'wa1', channel: 'WHATSAPP', accountName: null, reason: 'failed' },
      ],
    });
  });

  it('every read fine: no unread rows', async () => {
    get.mockResolvedValueOnce([states[0]]).mockResolvedValueOnce(option('wa1', 'WHATSAPP'));
    await expect(reachForAddress('+972501234567')).resolves.toMatchObject({ unread: [] });
  });

  it('★ ADDRESS_INVALID from the route (a local number) is "invalid"', async () => {
    get
      .mockResolvedValueOnce(states)
      .mockRejectedValueOnce(
        new ApiError({ kind: 'validation', status: 400, code: 'ADDRESS_INVALID' }),
      );
    await expect(reachForAddress('050-123-4567')).resolves.toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('★★ the send goes by address, never a contact id, trimmed', async () => {
    post.mockResolvedValueOnce(sent);
    await startConversation({
      address: ' +972501234567 ',
      channelAccountId: 'wa1',
      requestId: 'req-12345678',
      kind: 'template',
      templateId: 't1',
      variables: { '1': 'Dana' },
    });
    expect(call(post).body).toEqual({
      address: '+972501234567',
      channelAccountId: 'wa1',
      requestId: 'req-12345678',
      messageType: 'template',
      templateId: 't1',
      variables: { '1': 'Dana' },
    });
  });

  it('ADDRESS_INVALID and ADDRESS_CHANNEL_UNSUPPORTED on send → address_invalid', async () => {
    for (const code of ['ADDRESS_INVALID', 'ADDRESS_CHANNEL_UNSUPPORTED']) {
      post.mockRejectedValueOnce(new ApiError({ kind: 'validation', status: 400, code }));
      await expect(startConversation(text)).resolves.toEqual({
        ok: false,
        reason: 'address_invalid',
      });
    }
  });
});
