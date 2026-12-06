import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import knowledge from '@/i18n/messages/en/knowledge.json';
import knowledgeHe from '@/i18n/messages/he/knowledge.json';

const s = vi.hoisted(() => ({
  saveVideoCard: vi.fn(),
  removeVideoCard: vi.fn(),
  searchVideoProducts: vi.fn(),
  readDriveVideos: vi.fn(),
  saveDriveVideosFolder: vi.fn(),
  refreshDriveVideos: vi.fn(),
  readDriveFiles: vi.fn(),
}));
vi.mock('./sources', async (original) => ({ ...(await original<object>()), ...s }));

import { DriveVideos } from './DriveVideos';
import { videosSchema, type VideoCard } from './sources';
import { durationText, sizeText, VideoCards } from './VideoCards';

const card = (over: Partial<VideoCard> = {}): VideoCard => ({
  fileId: 'f1',
  name: 'Stroller fold.mp4',
  mimeType: 'video/mp4',
  size: 12 * 1024 * 1024,
  durationMs: 84_000,
  hasThumbnail: true,
  description: '',
  whenToSend: '',
  link: null,
  product: null,
  suggestedProducts: [],
  status: 'needs_description',
  channels: { whatsapp: 'native', instagram: 'native', messenger: 'native' },
  ...over,
});

const show = (cards: readonly VideoCard[], locale: 'en' | 'he' = 'en') =>
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ knowledge: locale === 'he' ? knowledgeHe : knowledge }}
    >
      <VideoCards intId="int1" cards={cards} />
    </NextIntlClientProvider>,
  );

beforeEach(() => {
  s.saveVideoCard.mockReset();
  s.removeVideoCard.mockReset();
  s.searchVideoProducts.mockReset();
  s.searchVideoProducts.mockResolvedValue([]);
});

describe('★★ the contract (ai 6ab4785d4)', () => {
  const base = { folderId: 'fold', folderName: 'Videos', syncedAt: null, error: null, files: [] };

  it('★ a server before v2 sends no cards: null, so the v1 list is drawn', () => {
    expect(videosSchema.parse(base).cards).toBeNull();
  });

  it('★★ an unknown status is "not active yet", never ready; a card that does not parse is left out, not the list', () => {
    const read = videosSchema.parse({
      ...base,
      cards: [
        { ...card(), status: 'sending_soon' },
        { name: 'no id' },
        card({ fileId: 'f2', status: 'ready', description: 'How to fold' }),
      ],
    });
    expect(read.cards?.map((c) => [c.fileId, c.status])).toEqual([
      ['f1', 'needs_description'],
      ['f2', 'ready'],
    ]);
  });

  it('a suggestion that does not parse is dropped; an unknown channel delivery reads as a link', () => {
    const read = videosSchema.parse({
      ...base,
      cards: [
        {
          ...card(),
          suggestedProducts: [{ productId: 'p1', title: 'Stroller', score: 0.8 }, { title: 'x' }],
          channels: { whatsapp: 'native', instagram: 'stream', messenger: 'link' },
        },
      ],
    });
    expect(read.cards?.[0]?.suggestedProducts).toEqual([{ productId: 'p1', title: 'Stroller' }]);
    expect(read.cards?.[0]?.channels).toEqual({
      whatsapp: 'native',
      instagram: 'link',
      messenger: 'link',
    });
  });
});

describe('★★ each card says whether it is sent', () => {
  it('★★ ready: "Active", what it shows, and an Edit; not active yet: said, and Fill in', () => {
    show([
      card({ fileId: 'r', status: 'ready', description: 'How to fold the stroller' }),
      card({ fileId: 'n' }),
    ]);
    expect(screen.getByTestId('video-status-r')).toHaveTextContent('Active');
    expect(screen.getByTestId('video-summary-r')).toHaveTextContent('How to fold the stroller');
    expect(screen.getByTestId('video-edit-r')).toHaveTextContent('Edit');
    expect(screen.getByTestId('video-status-n')).toHaveTextContent(
      'Not active yet: say what the video shows, or choose a product',
    );
    expect(screen.getByTestId('video-edit-n')).toHaveTextContent('Fill in');
    expect(screen.getByTestId('video-cards-count')).toHaveTextContent('1 of 2 videos active');
  });

  it('★ ready by a product alone: the summary names the product', () => {
    show([card({ status: 'ready', product: { productId: 'p1', title: 'Stroller X' } })]);
    expect(screen.getByTestId('video-summary-f1')).toHaveTextContent('Sent for: Stroller X');
  });

  it('★★ too large and missing are said and never edited; a missing one is not counted in the folder', () => {
    show([
      card({ fileId: 'big', status: 'too_large' }),
      card({ fileId: 'gone', status: 'missing' }),
    ]);
    expect(screen.getByTestId('video-status-big')).toHaveTextContent(
      'Over 100MB, so it is never sent',
    );
    expect(screen.getByTestId('video-status-gone')).toHaveTextContent('No longer in the folder');
    expect(screen.queryByTestId('video-edit-big')).toBeNull();
    expect(screen.queryByTestId('video-edit-gone')).toBeNull();
    expect(screen.getByTestId('video-cards-count')).toHaveTextContent('0 of 1 videos active');
  });

  it('★★ a channel that gets a link instead is named; one that gets the video is not', () => {
    show([
      card({ channels: { whatsapp: 'link', instagram: 'native', messenger: 'link' } }),
      card({
        fileId: 'all',
        channels: { whatsapp: 'native', instagram: 'native', messenger: 'native' },
      }),
    ]);
    expect(screen.getByTestId('video-as-link-f1')).toHaveTextContent(
      'These channels get a link instead of the video: WhatsApp, Messenger',
    );
    expect(screen.queryByTestId('video-as-link-all')).toBeNull();
  });

  it('★ the thumbnail through the BFF, decorative; none, or one that fails, is the film mark', () => {
    show([card(), card({ fileId: 'none', hasThumbnail: false })]);
    const img = screen.getByTestId('video-thumb-f1');
    expect(img.getAttribute('src')).toBe(
      '/api/bff/api/knowledge/integrations/int1/drive/videos/f1/thumbnail',
    );
    expect(img.getAttribute('alt')).toBe('');
    expect(screen.queryByTestId('video-thumb-none')).toBeNull();
    fireEvent.error(img);
    expect(screen.queryByTestId('video-thumb-f1')).toBeNull();
  });

  it('length and size: "1:24", "12 MB", "4.5 MB"', () => {
    expect(durationText(84_000)).toBe('1:24');
    expect(durationText(5_000)).toBe('0:05');
    expect(durationText(null)).toBeNull();
    expect(sizeText(12 * 1024 * 1024, 'en')).toBe('12 MB');
    expect(sizeText(4.5 * 1024 * 1024, 'en')).toBe('4.5 MB');
  });
});

describe('★★ a card whose file left the folder can be removed (ai cefcacac2)', () => {
  it('★★ missing: Remove; too large: none; removed, the card leaves the list', async () => {
    s.removeVideoCard.mockResolvedValue(true);
    show([
      card({ fileId: 'gone', status: 'missing', name: 'old.mp4' }),
      card({ fileId: 'big', status: 'too_large' }),
    ]);
    expect(screen.queryByTestId('video-remove-big')).toBeNull();
    await userEvent.click(screen.getByTestId('video-remove-gone'));
    expect(s.removeVideoCard).toHaveBeenCalledWith('int1', 'gone');
    expect(screen.queryByTestId('video-card-gone')).toBeNull();
    expect(screen.getByTestId('video-card-big')).toBeInTheDocument();
  });

  it('★ a failed remove is said, and the card stays', async () => {
    s.removeVideoCard.mockResolvedValue(false);
    show([card({ fileId: 'gone', status: 'missing' })]);
    await userEvent.click(screen.getByTestId('video-remove-gone'));
    expect(screen.getByTestId('video-remove-failed-gone')).toHaveTextContent('Removing failed');
    expect(screen.getByTestId('video-card-gone')).toBeInTheDocument();
  });
});

describe('★★ filling a card', () => {
  const open = async (fileId = 'f1') => {
    await userEvent.click(screen.getByTestId(`video-edit-${fileId}`));
  };

  it('★★ Save sends every field as left (trimmed; an empty link is null), then the card is the server’s', async () => {
    s.saveVideoCard.mockResolvedValue({
      ok: true,
      card: card({ status: 'ready', description: 'How to fold' }),
    });
    show([card()]);
    await open();
    await userEvent.type(screen.getByTestId('video-description-f1'), '  How to fold ');
    await userEvent.type(screen.getByTestId('video-when-f1'), 'asked how to fold');
    await userEvent.click(screen.getByTestId('video-save-f1'));
    expect(s.saveVideoCard).toHaveBeenCalledWith('int1', 'f1', {
      description: 'How to fold',
      whenToSend: 'asked how to fold',
      link: null,
      productRef: null,
    });
    expect(screen.getByTestId('video-status-f1')).toHaveTextContent('Active');
    expect(screen.queryByTestId('video-form-f1')).toBeNull();
  });

  it('★★ a suggestion is a question: Yes puts it on the card and saves NOTHING; only Save sends it', async () => {
    s.saveVideoCard.mockResolvedValue({ ok: true, card: card({ status: 'ready' }) });
    show([card({ suggestedProducts: [{ productId: 'p1', title: 'Stroller X' }] })]);
    await open();
    expect(screen.getByTestId('video-suggestion-f1-p1')).toHaveTextContent('Is this Stroller X?');
    await userEvent.click(screen.getByTestId('video-suggestion-yes-p1'));
    expect(s.saveVideoCard).not.toHaveBeenCalled();
    expect(screen.getByTestId('video-product-f1')).toHaveTextContent('Stroller X');
    await userEvent.click(screen.getByTestId('video-save-f1'));
    expect(s.saveVideoCard.mock.calls[0]?.[2]).toMatchObject({ productRef: 'p1' });
  });

  it('★ No hides that suggestion; saving then sends no product', async () => {
    s.saveVideoCard.mockResolvedValue({ ok: true, card: card() });
    show([card({ suggestedProducts: [{ productId: 'p1', title: 'Stroller X' }] })]);
    await open();
    await userEvent.click(screen.getByTestId('video-suggestion-no-p1'));
    expect(screen.queryByTestId('video-suggestion-f1-p1')).toBeNull();
    await userEvent.click(screen.getByTestId('video-save-f1'));
    expect(s.saveVideoCard.mock.calls[0]?.[2]).toMatchObject({ productRef: null });
  });

  it('★ a confirmed product can be removed; Save then clears it', async () => {
    s.saveVideoCard.mockResolvedValue({ ok: true, card: card() });
    show([card({ status: 'ready', product: { productId: 'p9', title: 'Old' } })]);
    await open();
    await userEvent.click(screen.getByTestId('video-product-remove-f1'));
    await userEvent.click(screen.getByTestId('video-save-f1'));
    expect(s.saveVideoCard.mock.calls[0]?.[2]).toMatchObject({ productRef: null });
  });

  it('★★ each refusal is said in words, and the form stays with what was typed', async () => {
    show([card()]);
    await open();
    await userEvent.type(screen.getByTestId('video-link-f1'), 'shop/x');
    for (const [reason, words] of [
      ['link_invalid', "That doesn't look like a link"],
      ['product_not_found', 'That product is no longer in the store'],
      ['file_not_in_folder', 'This video is no longer in the folder'],
      ['failed', 'Saving failed, try again'],
    ] as const) {
      s.saveVideoCard.mockResolvedValueOnce({ ok: false, reason });
      await userEvent.click(screen.getByTestId('video-save-f1'));
      expect(screen.getByTestId('video-refused-f1')).toHaveTextContent(words);
    }
    expect(screen.getByTestId('video-link-f1')).toHaveValue('shop/x');
  });

  it('★ a save that rejects reads as failed, never hangs', async () => {
    s.saveVideoCard.mockRejectedValue(new Error('boom'));
    show([card()]);
    await open();
    await userEvent.click(screen.getByTestId('video-save-f1'));
    expect(screen.getByTestId('video-refused-f1')).toHaveTextContent('Saving failed');
  });

  it('★ search asks from the second character; a picked product goes on the card', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      s.searchVideoProducts.mockResolvedValue([{ productId: 'p2', title: 'Stroller Y' }]);
      show([card()]);
      await open();
      const field = screen.getByTestId('video-product-search-f1');
      await userEvent.type(field, 's');
      await act(async () => vi.advanceTimersByTime(400));
      expect(s.searchVideoProducts).not.toHaveBeenCalled();
      await userEvent.type(field, 't');
      await act(async () => vi.advanceTimersByTime(400));
      expect(s.searchVideoProducts).toHaveBeenCalledWith('int1', 'st');
      await userEvent.click(await screen.findByTestId('video-product-pick-p2'));
      expect(screen.getByTestId('video-product-f1')).toHaveTextContent('Stroller Y');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a search that fails says so; none found says so', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      s.searchVideoProducts.mockResolvedValueOnce(null).mockResolvedValueOnce([]);
      show([card()]);
      await open();
      const field = screen.getByTestId('video-product-search-f1');
      await userEvent.type(field, 'ab');
      await act(async () => vi.advanceTimersByTime(400));
      expect(await screen.findByTestId('video-products-unread-f1')).toBeInTheDocument();
      await userEvent.type(field, 'c');
      await act(async () => vi.advanceTimersByTime(400));
      expect(await screen.findByTestId('video-products-none-f1')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('★★ Hebrew', () => {
  it('the channels and the states in Hebrew, with the geresh', () => {
    show(
      [
        card({
          status: 'too_large',
          channels: { whatsapp: 'native', instagram: 'native', messenger: 'link' },
        }),
        card({ fileId: 'n' }),
      ],
      'he',
    );
    expect(screen.getByTestId('video-status-f1')).toHaveTextContent('לא יישלח');
    expect(screen.queryByTestId('video-as-link-f1')).toBeNull();
    expect(screen.getByTestId('video-edit-n')).toHaveTextContent('מילוי');
  });
});

describe('★★ DriveVideos draws the cards when the server sends them', () => {
  const view = {
    folderId: 'fold1',
    folderName: 'Videos',
    syncedAt: null,
    error: null,
    files: [
      {
        fileId: 'f1',
        name: 'x.mp4',
        size: 1,
        productId: null,
        productTitle: null,
        suggestion: null,
        why: 'none',
      },
    ],
  };

  it('★ cards: the cards and v2’s words, never v1’s "matched" count', async () => {
    s.readDriveVideos.mockResolvedValue({
      ...view,
      cards: [card({ status: 'ready', description: 'd' })],
    });
    render(
      <NextIntlClientProvider locale="en" messages={{ knowledge }}>
        <DriveVideos intId="int1" />
      </NextIntlClientProvider>,
    );
    const box = await screen.findByTestId('video-cards');
    expect(within(box).getByTestId('video-card-f1')).toBeInTheDocument();
    expect(screen.getByTestId('drive-videos-folder')).not.toHaveTextContent('match');
    expect(screen.queryByTestId('drive-videos-files')).toBeNull();
  });

  it('★ no cards (a server before v2): the v1 list, as it was', async () => {
    s.readDriveVideos.mockResolvedValue({ ...view, cards: null });
    render(
      <NextIntlClientProvider locale="en" messages={{ knowledge }}>
        <DriveVideos intId="int1" />
      </NextIntlClientProvider>,
    );
    expect(await screen.findByTestId('drive-videos-files')).toBeInTheDocument();
    expect(screen.queryByTestId('video-cards')).toBeNull();
  });
});
