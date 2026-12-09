import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/** Night item 2: the two imported routes. Every call is a mock - nothing is sent. */
const post = vi.hoisted(() => vi.fn());
const get = vi.hoisted(() => vi.fn());
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ post, get }) }));

import { readImportedReach, replyFromImported } from './imported-reply-actions';

beforeEach(() => {
  post.mockReset();
  get.mockReset();
});

const option = {
  contactId: null,
  channel: 'WHATSAPP',
  address: '972521234567',
  channelAccountId: 'acc-wa',
  accountName: 'Store line',
  mode: 'free',
  window: null,
  refusal: null,
  templates: [],
  openConversationId: null,
};

describe('★★ imported-reach', () => {
  it('reads the option, keyed by the imported conversation', async () => {
    get.mockResolvedValueOnce(option);
    await expect(readImportedReach('imp1')).resolves.toMatchObject({
      ok: true,
      option: { channelAccountId: 'acc-wa' },
    });
    expect(get.mock.calls[0]![0].endpoint.path).toBe('/api/conversations/imp1/imported-reach');
  });

  it.each([
    [new ApiError({ kind: 'conflict', status: 409, code: 'CHANNEL_ACCOUNT_GONE' }), 'number_gone'],
    [new ApiError({ kind: 'authorization', status: 403, code: 'PERMISSION_DENIED' }), 'forbidden'],
    [new ApiError({ kind: 'server', status: 500 }), 'failed'],
    [new ApiError({ kind: 'conflict', status: 409, code: 'NOT_IMPORTED' }), 'failed'],
  ])('%o → %s', async (cause, reason) => {
    get.mockRejectedValueOnce(cause);
    await expect(readImportedReach('imp1')).resolves.toEqual({ ok: false, reason });
  });
});

describe('★★ imported-reply', () => {
  it('★★ text: trimmed, with its request id; never a number or a customer of ours', async () => {
    post.mockResolvedValueOnce({ data: { conversation: { id: 'live1' } } });
    await expect(
      replyFromImported('imp1', { kind: 'text', body: '  Hi  ', requestId: 'r1' }),
    ).resolves.toEqual({ ok: true, conversationId: 'live1' });
    const call = post.mock.calls[0]![0];
    expect(call.endpoint.path).toBe('/api/conversations/imp1/imported-reply');
    expect(call.body).toEqual({ messageType: 'text', body: 'Hi', requestId: 'r1' });
    expect(call.raw).toBe(true);
  });

  it('a template, its variables trimmed', async () => {
    post.mockResolvedValueOnce({ data: { conversation: { id: 'live2' } } });
    await replyFromImported('imp1', {
      kind: 'template',
      templateId: 't1',
      variables: { '1': ' Dana ' },
      requestId: 'r2',
    });
    expect(post.mock.calls[0]![0].body).toEqual({
      messageType: 'template',
      templateId: 't1',
      variables: { '1': 'Dana' },
      requestId: 'r2',
    });
  });

  it('★ nothing is asked for empty words or a blank variable', async () => {
    await expect(
      replyFromImported('imp1', { kind: 'text', body: '  ', requestId: 'r' }),
    ).resolves.toEqual({ ok: false, reason: 'text_required' });
    await expect(
      replyFromImported('imp1', {
        kind: 'template',
        templateId: 't1',
        variables: { '1': ' ' },
        requestId: 'r',
      }),
    ).resolves.toEqual({ ok: false, reason: 'blank' });
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    [409, 'TEMPLATE_REQUIRED', 'template_required'],
    [409, 'HUMAN_AGENT_WINDOW_CLOSED', 'human_agent_closed'],
    [409, 'OPTED_OUT', 'opted_out'],
    [409, 'CHANNEL_NOT_CONNECTED', 'not_connected'],
    [409, 'CHANNEL_ACCOUNT_GONE', 'number_gone'],
    [409, 'TEMPLATE_NOT_USABLE', 'template_not_usable'],
    [409, 'REQUEST_IN_PROGRESS', 'in_progress'],
    [403, 'PERMISSION_DENIED', 'forbidden'],
    [409, 'NOT_IMPORTED', 'failed'],
    [404, 'CONVERSATION_NOT_FOUND', 'failed'],
  ])('%i %s → %s', async (status, code, reason) => {
    post.mockRejectedValueOnce(
      new ApiError({
        kind: status === 403 ? 'authorization' : status === 404 ? 'not_found' : 'conflict',
        status,
        code,
      }),
    );
    await expect(
      replyFromImported('imp1', { kind: 'text', body: 'Hi', requestId: 'r' }),
    ).resolves.toEqual({ ok: false, reason });
  });
});
