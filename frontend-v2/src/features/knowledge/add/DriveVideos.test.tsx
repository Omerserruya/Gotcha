import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import knowledge from '@/i18n/messages/en/knowledge.json';

const s = vi.hoisted(() => ({
  readDriveVideos: vi.fn(),
  saveDriveVideosFolder: vi.fn(),
  refreshDriveVideos: vi.fn(),
  readDriveFiles: vi.fn(),
}));
vi.mock('./sources', async (original) => ({ ...(await original<object>()), ...s }));

import { DriveVideos } from './DriveVideos';
import { FOLDER } from './sources';

const show = () =>
  render(
    <NextIntlClientProvider locale="en" messages={{ knowledge }}>
      <DriveVideos intId="int1" />
    </NextIntlClientProvider>,
  );
const empty = { folderId: null, folderName: null, syncedAt: null, error: null, files: [] };
const set = {
  folderId: 'fold1',
  folderName: 'Animal videos',
  syncedAt: '2026-12-02T12:00:00Z',
  error: null,
  files: [
    {
      fileId: 'v1',
      name: 'Bearded Dragon.mp4',
      size: 5_000_000,
      productId: '1',
      productTitle: 'חרדון מזוקן Bearded Dragon',
      suggestion: null,
      why: null,
    },
    {
      fileId: 'v2',
      name: 'Dragon.mp4',
      size: 30_000_000,
      productId: null,
      productTitle: null,
      suggestion: 'חרדון מזוקן Bearded Dragon',
      why: 'none',
    },
    {
      fileId: 'v3',
      name: 'Gecko.mp4',
      size: 1,
      productId: null,
      productTitle: null,
      suggestion: null,
      why: 'several',
    },
  ],
};
beforeEach(() => {
  for (const fn of Object.values(s)) fn.mockReset();
});

describe('★★ product videos: one Drive folder, each video matched to its product by name, never a guess', () => {
  it('no folder yet: choosing browses folders only, and the folder in view is saved', async () => {
    s.readDriveVideos.mockResolvedValue(empty);
    s.readDriveFiles.mockImplementation(async (_i: string, folderId?: string) =>
      folderId
        ? []
        : [
            { id: 'fold1', name: 'Animal videos', mimeType: FOLDER },
            { id: 'doc1', name: 'Policy.pdf', mimeType: 'application/pdf' },
          ],
    );
    s.saveDriveVideosFolder.mockResolvedValue(set);
    show();
    await userEvent.click(await screen.findByTestId('drive-videos-choose'));
    expect(await screen.findByTestId('drive-videos-open-fold1')).toBeInTheDocument();
    expect(screen.queryByText('Policy.pdf')).toBeNull();
    expect(screen.getByTestId('drive-videos-use')).toBeDisabled();
    await userEvent.click(screen.getByTestId('drive-videos-open-fold1'));
    await userEvent.click(screen.getByTestId('drive-videos-use'));
    expect(s.saveDriveVideosFolder).toHaveBeenCalledWith('int1', {
      id: 'fold1',
      name: 'Animal videos',
    });
    expect(await screen.findByTestId('drive-videos-files')).toBeInTheDocument();
  });

  it('each video: the product it is sent for, or none (with the closest name), or several', async () => {
    s.readDriveVideos.mockResolvedValue(set);
    show();
    expect(await screen.findByTestId('drive-videos-folder')).toHaveTextContent('Animal videos');
    expect(screen.getByTestId('drive-videos-folder')).toHaveTextContent(
      '1 of 3 videos match a product',
    );
    expect(screen.getByTestId('drive-video-v1')).toHaveTextContent(
      'Sent when a customer asks about: חרדון מזוקן Bearded Dragon',
    );
    expect(screen.getByTestId('drive-video-v2')).toHaveTextContent(
      'No product has this name. Closest name on the site: חרדון מזוקן Bearded Dragon',
    );
    expect(screen.getByTestId('drive-video-v3')).toHaveTextContent(
      'More than one product has this name',
    );
  });

  it('remove clears the folder; a failed save says so', async () => {
    s.readDriveVideos.mockResolvedValue(set);
    s.saveDriveVideosFolder.mockResolvedValueOnce(null).mockResolvedValueOnce(empty);
    show();
    await userEvent.click(await screen.findByTestId('drive-videos-remove'));
    expect(await screen.findByTestId('drive-videos-problem')).toHaveTextContent('Saving failed');
    await userEvent.click(screen.getByTestId('drive-videos-remove'));
    expect(s.saveDriveVideosFolder).toHaveBeenLastCalledWith('int1', null);
    expect(await screen.findByTestId('drive-videos-choose')).toHaveTextContent('Choose folder');
  });

  it('a server without the videos route (404) offers nothing; a real failure says it could not read', async () => {
    s.readDriveVideos.mockResolvedValue('absent');
    const { container, unmount } = show();
    await new Promise((r) => setTimeout(r, 0));
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByTestId('drive-videos-choose')).toBeNull();
    unmount();
    s.readDriveVideos.mockResolvedValue(null);
    show();
    expect(await screen.findByTestId('drive-videos-unread')).toHaveTextContent(
      "couldn't read the videos folder",
    );
    expect(screen.queryByTestId('drive-videos-choose')).toBeNull();
  });
});
