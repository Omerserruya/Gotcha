import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';

const post = vi.hoisted(() => vi.fn());
const get = vi.hoisted(() => vi.fn());
const del = vi.hoisted(() => vi.fn());
const put = vi.hoisted(() => vi.fn());
vi.mock('@/api/client/browser-api', () => ({ browserApi: { post, get, put, delete: del } }));

import {
  disconnectSource,
  FOLDER,
  learnDrive,
  learnSpaces,
  readDriveVideos,
  removeVideoCard,
  saveVideoCard,
  searchVideoProducts,
} from './sources';

beforeEach(() => {
  post.mockReset();
});

describe('★★ learning at the wire', () => {
  it('Drive: the picks as sources of one kind', async () => {
    post.mockResolvedValue({});
    await learnDrive('int1', [{ id: 'f2', name: 'Returns', mimeType: FOLDER }]);
    const call = post.mock.calls[0]![0] as { endpoint: { path: string }; body: unknown };
    expect(call.endpoint.path).toBe('/api/knowledge/integrations/int1/drive/sync');
    expect(call.body).toStrictEqual({
      sources: [{ id: 'f2', kind: 'folder', name: 'Returns', mimeType: FOLDER }],
    });
  });

  it('mixed kinds never leave; 409 is a sync already running', async () => {
    expect(
      await learnDrive('int1', [
        { id: 'f', name: 'F', mimeType: FOLDER },
        { id: 'd', name: 'D', mimeType: 'application/pdf' },
      ]),
    ).toEqual({ ok: false, reason: 'mixed' });
    expect(post).not.toHaveBeenCalled();
    post.mockImplementation(async () => {
      throw new ApiError({ kind: 'conflict', status: 409 });
    });
    expect(await learnDrive('int1', [{ id: 'd', name: 'D', mimeType: 'text/plain' }])).toEqual({
      ok: false,
      reason: 'busy',
    });
  });

  it('Confluence: the space keys', async () => {
    post.mockResolvedValue({});
    await learnSpaces('c1', ['OPS']);
    expect((post.mock.calls[0]![0] as { body: unknown }).body).toStrictEqual({
      spaceKeys: ['OPS'],
    });
  });
});

describe('★★ disconnecting a knowledge source at the wire', () => {
  beforeEach(() => {
    del.mockReset();
  });

  it('DELETEs the connection - and never asks for its documents to go too', async () => {
    del.mockResolvedValue({ data: { deleted: true, removed: 0 } });
    expect(await disconnectSource('int1')).toEqual({ ok: true });
    const call = del.mock.calls[0]![0] as { endpoint: { path: string } };
    expect(call.endpoint.path).toBe('/api/knowledge/integrations/int1');
    expect(call.endpoint.path).not.toMatch(/removeData/);
  });

  it('403 is an admin’s to do; anything else failed', async () => {
    del.mockRejectedValueOnce(new ApiError({ kind: 'authorization', status: 403 }));
    expect(await disconnectSource('int1')).toEqual({ ok: false, reason: 'forbidden' });
    del.mockRejectedValueOnce(new ApiError({ kind: 'server', status: 500 }));
    expect(await disconnectSource('int1')).toEqual({ ok: false, reason: 'failed' });
  });
});

describe('★ the videos folder on a server that has not shipped it (11-19: not released is not unread)', () => {
  it('404 is absent, any other failure is unread', async () => {
    get.mockRejectedValueOnce(new ApiError({ kind: 'not_found', status: 404 }));
    expect(await readDriveVideos('int1')).toBe('absent');
    get.mockRejectedValueOnce(new ApiError({ kind: 'server', status: 502 }));
    expect(await readDriveVideos('int1')).toBeNull();
    get.mockResolvedValueOnce({
      folderId: null,
      folderName: null,
      syncedAt: null,
      error: null,
      files: [],
    });
    expect(await readDriveVideos('int1')).toMatchObject({ folderId: null });
    expect((get.mock.calls[0]![0] as { endpoint: { path: string } }).endpoint.path).toBe(
      '/api/knowledge/integrations/int1/drive/videos',
    );
  });
});

describe('★★ a video card at the wire (video v2, ai 6ab4785d4)', () => {
  const edit = { description: 'd', whenToSend: '', link: null, productRef: null };

  it('PUTs the card to its own path; the answer is the server’s card', async () => {
    put.mockReset();
    put.mockResolvedValueOnce({ data: { fileId: 'f1', name: 'a.mp4', status: 'ready' } });
    const read = await saveVideoCard('int1', 'f1', edit);
    const call = put.mock.calls[0]![0] as { endpoint: { path: string }; body: unknown };
    expect(call.endpoint.path).toBe('/api/knowledge/integrations/int1/drive/videos/f1');
    expect(call.body).toEqual(edit);
    expect(read).toMatchObject({ ok: true, card: { fileId: 'f1', status: 'ready' } });
  });

  it('★ a refusal is its code (either case); an unknown code or a 500 is "failed"', async () => {
    put.mockReset();
    put
      .mockRejectedValueOnce(
        new ApiError({ kind: 'validation', status: 400, code: 'link_invalid' }),
      )
      .mockRejectedValueOnce(
        new ApiError({ kind: 'validation', status: 400, code: 'PRODUCT_NOT_FOUND' }),
      )
      .mockRejectedValueOnce(
        new ApiError({ kind: 'validation', status: 400, code: 'something_new' }),
      )
      .mockRejectedValueOnce(new ApiError({ kind: 'server', status: 500 }));
    expect(await saveVideoCard('int1', 'f1', edit)).toEqual({ ok: false, reason: 'link_invalid' });
    expect(await saveVideoCard('int1', 'f1', edit)).toEqual({
      ok: false,
      reason: 'product_not_found',
    });
    expect(await saveVideoCard('int1', 'f1', edit)).toEqual({ ok: false, reason: 'failed' });
    expect(await saveVideoCard('int1', 'f1', edit)).toEqual({ ok: false, reason: 'failed' });
  });

  it('★ product search asks nothing under two characters; a failure is null (unread), not "none"', async () => {
    get.mockReset();
    expect(await searchVideoProducts('int1', ' a ')).toEqual([]);
    expect(get).not.toHaveBeenCalled();
    get.mockResolvedValueOnce([{ productId: 'p1', title: 'Stroller' }]);
    expect(await searchVideoProducts('int1', ' st ')).toEqual([
      { productId: 'p1', title: 'Stroller' },
    ]);
    expect((get.mock.calls[0]![0] as { query: unknown }).query).toEqual({ q: 'st' });
    get.mockRejectedValueOnce(new ApiError({ kind: 'server', status: 502 }));
    expect(await searchVideoProducts('int1', 'st')).toBeNull();
  });
});

describe('★ removing a card whose file left the folder', () => {
  it('DELETEs its own path; 404 (already gone) is done; a 500 is not', async () => {
    del.mockReset();
    del.mockResolvedValueOnce({ data: { fileId: 'f1', deleted: true } });
    expect(await removeVideoCard('int1', 'f1')).toBe(true);
    expect((del.mock.calls[0]![0] as { endpoint: { path: string } }).endpoint.path).toBe(
      '/api/knowledge/integrations/int1/drive/videos/f1',
    );
    del.mockRejectedValueOnce(
      new ApiError({ kind: 'not_found', status: 404, code: 'entry_not_found' }),
    );
    expect(await removeVideoCard('int1', 'f1')).toBe(true);
    del.mockRejectedValueOnce(new ApiError({ kind: 'server', status: 500 }));
    expect(await removeVideoCard('int1', 'f1')).toBe(false);
  });
});
