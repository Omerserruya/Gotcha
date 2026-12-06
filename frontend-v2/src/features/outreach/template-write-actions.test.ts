import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

/** At the wire. `serverApi` is mocked: nothing is edited or deleted, at Meta or here. */
const patch = vi.hoisted(() => vi.fn());
const del = vi.hoisted(() => vi.fn());
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ patch, delete: del }) }));
vi.mock('@/api/client/signed-out', () => ({ signInIfSignedOut: vi.fn() }));
vi.mock('server-only', () => ({}));

import { deleteTemplate, updateTemplate } from './template-write-actions';

const META_WORDS =
  'Content in this template is not allowed: the body contains a URL shortener. (#192)';
const metaRefusal = () =>
  new ApiError({
    kind: 'validation',
    status: 422,
    developerMessage: 'meta_error',
    userMessage: META_WORDS,
  });

beforeEach(() => {
  patch.mockReset().mockResolvedValue({ data: {} });
  del.mockReset().mockResolvedValue(undefined);
});

describe('★★ I5: edit at the wire (PATCH /api/templates/:id)', () => {
  it('★★ the text and the footer, trimmed; no category unless one is given', async () => {
    expect(await updateTemplate('t1', { body: ' Hello {{1}} ', footer: ' GOTCHA ' })).toEqual({
      ok: true,
    });
    const call = patch.mock.calls[0]![0] as { endpoint: { path: string }; body: unknown };
    expect(call.endpoint.path).toBe('/api/templates/t1');
    expect(call.body).toStrictEqual({ body: 'Hello {{1}}', footer: 'GOTCHA' });
  });

  it('★ a cleared footer is sent as null, so it is cleared there too', async () => {
    await updateTemplate('t1', { body: 'Hi', footer: '  ', category: 'UTILITY' });
    expect((patch.mock.calls[0]![0] as { body: unknown }).body).toStrictEqual({
      body: 'Hi',
      footer: null,
      category: 'UTILITY',
    });
  });

  it('★ no text: nothing is sent', async () => {
    expect(await updateTemplate('t1', { body: '   ', footer: '' })).toEqual({
      ok: false,
      reason: 'missing',
    });
    expect(patch).not.toHaveBeenCalled();
  });

  it('★★ Meta refuses: Meta’s own words, exactly as they came', async () => {
    patch.mockRejectedValue(metaRefusal());
    expect(await updateTemplate('t1', { body: 'Hi', footer: '' })).toEqual({
      ok: false,
      reason: 'meta',
      message: META_WORDS,
    });
  });

  it('★ a 422 that is not Meta’s, or Meta’s with no words: our own sentence', async () => {
    patch.mockRejectedValue(new ApiError({ kind: 'validation', status: 422, userMessage: 'x' }));
    expect(await updateTemplate('t1', { body: 'Hi', footer: '' })).toEqual({
      ok: false,
      reason: 'failed',
    });
    patch.mockRejectedValue(
      new ApiError({ kind: 'validation', status: 422, developerMessage: 'meta_error' }),
    );
    expect(await updateTemplate('t1', { body: 'Hi', footer: '' })).toEqual({
      ok: false,
      reason: 'failed',
    });
  });

  it('★ 403 and 404 are said as themselves', async () => {
    patch.mockRejectedValue(new ApiError({ kind: 'authorization', status: 403 }));
    expect(await updateTemplate('t1', { body: 'Hi', footer: '' })).toMatchObject({
      reason: 'forbidden',
    });
    patch.mockRejectedValue(new ApiError({ kind: 'not_found', status: 404 }));
    expect(await updateTemplate('t1', { body: 'Hi', footer: '' })).toMatchObject({
      reason: 'not_found',
    });
  });
});

describe('★ Backend’s other refusals (01.12)', () => {
  it('★ in review, no number to reach Meta, Meta not answering: each said as itself', async () => {
    patch.mockRejectedValue(
      new ApiError({ kind: 'conflict', status: 409, developerMessage: 'template_in_review' }),
    );
    expect(await updateTemplate('t1', { body: 'Hi', footer: '' })).toMatchObject({
      reason: 'in_review',
    });
    del.mockRejectedValue(
      new ApiError({ kind: 'conflict', status: 409, developerMessage: 'no_whatsapp_channel' }),
    );
    expect(await deleteTemplate('t1')).toMatchObject({ reason: 'no_number' });
    patch.mockRejectedValue(
      new ApiError({ kind: 'server', status: 502, developerMessage: 'meta_unreachable' }),
    );
    expect(await updateTemplate('t1', { body: 'Hi', footer: '' })).toMatchObject({
      reason: 'unreachable',
    });
    patch.mockRejectedValue(new ApiError({ kind: 'conflict', status: 409 }));
    expect(await updateTemplate('t1', { body: 'Hi', footer: '' })).toMatchObject({
      reason: 'failed',
    });
  });
});

describe('★★ I6: delete at the wire (DELETE /api/templates/:id)', () => {
  it('★★ deleted', async () => {
    expect(await deleteTemplate('t1')).toEqual({ ok: true });
    expect((del.mock.calls[0]![0] as { endpoint: { path: string } }).endpoint.path).toBe(
      '/api/templates/t1',
    );
  });

  it('★★ Meta refuses: ours is kept, and Meta’s words are said', async () => {
    del.mockRejectedValue(metaRefusal());
    expect(await deleteTemplate('t1')).toEqual({ ok: false, reason: 'meta', message: META_WORDS });
  });

  it('★ anything else: our own sentence', async () => {
    del.mockRejectedValue(new Error('boom'));
    expect(await deleteTemplate('t1')).toEqual({ ok: false, reason: 'failed' });
  });
});
