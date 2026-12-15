import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { channelPostsSchema, postedAt } from '@/api/contracts/channel-posts';
import en from '@/i18n/messages/en/automations.json';
import he from '@/i18n/messages/he/automations.json';

/**
 * A1 (Omer, 01.12; Backend c83c36b3): the comment trigger's posts, picked by
 * thumbnail. ⚠ The read is mocked: no request leaves.
 */
const actions = vi.hoisted(() => ({ readPosts: vi.fn() }));
vi.mock('./post-actions', () => actions);

import { PostPicker } from './PostPicker';

const ACCOUNTS = [
  { id: 'ig1', channel: 'INSTAGRAM', name: '@shop' },
  { id: 'fb1', channel: 'MESSENGER', name: 'Shop page' },
];
const post = (id: string, over: Record<string, unknown> = {}) =>
  channelPostsSchema.parse({
    data: [
      {
        id,
        platform: 'INSTAGRAM',
        caption: `Caption ${id}`,
        mediaType: 'REEL',
        thumbnailUrl: `https://cdn.example/${id}.jpg`,
        timestamp: '2026-11-30T10:00:00+0000',
        ...over,
      },
    ],
  }).data[0]!;

const show = (postIds: string[] = [], onChange = vi.fn(), locale: 'en' | 'he' = 'en') => {
  const view = render(
    <NextIntlClientProvider
      locale={locale}
      timeZone="Asia/Jerusalem"
      messages={{ automations: locale === 'he' ? he : en }}
    >
      <PostPicker accounts={ACCOUNTS} postIds={postIds} onChange={onChange} />
    </NextIntlClientProvider>,
  );
  return { onChange, ...view };
};

beforeEach(() => {
  actions.readPosts
    .mockReset()
    .mockImplementation(async (id: string, ask: { ids?: string[]; cursor?: string } = {}) => {
      if (ask.ids)
        return {
          ok: true,
          posts: ask.ids.filter((x) => x.startsWith(id)).map((x) => post(x)),
          nextCursor: null,
        };
      if (ask.cursor) return { ok: true, posts: [post(`${id}-3`)], nextCursor: null };
      return { ok: true, posts: [post(`${id}-1`), post(`${id}-2`)], nextCursor: 'AFTER' };
    });
});

describe('★★ the contract', () => {
  it('★★ `data` beside `nextCursor`, both kept; one odd post never empties the page', () => {
    const read = channelPostsSchema.parse({
      data: [
        { id: 'a', caption: '', mediaType: 'IMAGE', thumbnailUrl: 'not a url' },
        { caption: 'no id' },
        { id: 'b', platform: 'TIKTOK', caption: ' Sale ' },
      ],
      nextCursor: 'X',
    });
    expect(read.nextCursor).toBe('X');
    expect(read.data.map((p) => [p.id, p.caption, p.thumbnailUrl, p.platform])).toEqual([
      ['a', null, null, null],
      ['b', 'Sale', null, null],
    ]);
  });

  it('★ Meta’s "+0000" reads as a date; none reads as none', () => {
    expect(postedAt(post('x'))?.toISOString()).toBe('2026-11-30T10:00:00.000Z');
    expect(
      postedAt(post('y', { timestamp: null, createdAt: '2026-11-29T08:00:00+0000' }))?.getUTCDate(),
    ).toBe(29);
    expect(postedAt(post('z', { timestamp: 'soon' }))).toBeNull();
  });
});

/** "Chosen posts" (when not already), then "Choose posts": the dialog, with the first account read. */
const openDialog = async () => {
  if (!(screen.getByTestId('post-picker-chosen') as HTMLInputElement).checked) {
    fireEvent.click(screen.getByTestId('post-picker-chosen'));
  }
  await act(async () => {
    fireEvent.click(screen.getByTestId('post-picker-open'));
  });
  return screen.getByTestId('post-picker-dialog');
};

describe('★★ the picker (Omer, 15.12: the posts are chosen in a dialog)', () => {
  it('★★ nothing saved: "Any post", and nothing is read until the dialog opens', () => {
    show();
    expect(screen.getByTestId('post-picker-any')).toBeChecked();
    expect(screen.queryByTestId('post-picker-open')).toBeNull();
    fireEvent.click(screen.getByTestId('post-picker-chosen'));
    // "Chosen posts" alone shows the button, never a grid in the panel, and reads nothing.
    expect(screen.getByTestId('post-picker-open')).toHaveTextContent(en.postPicker.choose);
    expect(screen.queryByTestId('post-picker-grid')).toBeNull();
    expect(screen.getByTestId('post-picker-none-yet')).toHaveTextContent(en.postPicker.noneYet);
    expect(actions.readPosts).not.toHaveBeenCalled();
  });

  it('★★ the dialog: the first account’s posts as checkbox tiles; ticks are kept until Confirm', async () => {
    const { onChange } = show();
    const dialog = await openDialog();
    expect(dialog).toHaveAccessibleName(en.postPicker.dialogTitle);
    expect(actions.readPosts).toHaveBeenCalledWith('ig1', {});
    const tile = screen.getByTestId('post-picker-post-ig1-1');
    expect(tile).toHaveAttribute('role', 'checkbox');
    expect(tile).toHaveTextContent('Caption ig1-1');
    expect(tile).toHaveTextContent('Reel · Nov 30, 2026');
    expect(tile.querySelector('img')).toHaveAttribute('src', 'https://cdn.example/ig1-1.jpg');
    expect(tile).toHaveAttribute('aria-checked', 'false');
    // Nothing ticked: Confirm cannot save "none" (that is "any post", the other radio).
    expect(screen.getByTestId('post-picker-confirm')).toBeDisabled();
    fireEvent.click(tile);
    fireEvent.click(screen.getByTestId('post-picker-post-ig1-2'));
    expect(tile).toHaveAttribute('aria-checked', 'true');
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('post-picker-confirm')).toHaveTextContent('Choose 2 posts');
    fireEvent.click(screen.getByTestId('post-picker-confirm'));
    expect(onChange).toHaveBeenLastCalledWith(['ig1-1', 'ig1-2']);
    expect(screen.queryByTestId('post-picker-dialog')).toBeNull();
  });

  it('★★ Cancel (and Esc) change nothing', async () => {
    const { onChange } = show(['ig1-2']);
    await openDialog();
    fireEvent.click(screen.getByTestId('post-picker-post-ig1-1'));
    fireEvent.click(screen.getByTestId('post-picker-cancel'));
    expect(screen.queryByTestId('post-picker-dialog')).toBeNull();
    await openDialog();
    // Opened again: the saved ones, not the cancelled tick.
    expect(screen.getByTestId('post-picker-post-ig1-1')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('post-picker-post-ig1-2')).toHaveAttribute('aria-checked', 'true');
    fireEvent.keyDown(screen.getByTestId('post-picker-dialog'), { key: 'Escape' });
    expect(screen.queryByTestId('post-picker-dialog')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('★★ the panel shows only the chosen ones, read again by id, each with its thumbnail; one can be taken off', async () => {
    const { onChange } = show(['ig1-2']);
    await waitFor(() =>
      expect(screen.getByTestId('post-picker-saved-ig1-2')).toHaveTextContent('Caption ig1-2'),
    );
    expect(screen.getByTestId('post-picker-chosen')).toBeChecked();
    expect(screen.getByTestId('post-picker-count')).toHaveTextContent('1 post chosen');
    expect(screen.getByTestId('post-picker-saved-ig1-2').querySelector('img')).toHaveAttribute(
      'src',
      'https://cdn.example/ig1-2.jpg',
    );
    expect(screen.queryByTestId('post-picker-grid')).toBeNull();
    expect(screen.getByTestId('post-picker-open')).toHaveTextContent(en.postPicker.change);
    expect(actions.readPosts).toHaveBeenCalledWith('ig1', { ids: ['ig1-2'] });
    fireEvent.click(screen.getByTestId('post-picker-takeoff-ig1-2'));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('★★ a saved post Meta no longer has is said, and can be taken off', async () => {
    actions.readPosts.mockImplementation(async (id: string, ask: { ids?: string[] } = {}) =>
      ask.ids
        ? { ok: true, posts: id === 'ig1' ? [post('ig1-2')] : [], nextCursor: null }
        : { ok: true, posts: [post('ig1-2')], nextCursor: null },
    );
    const { onChange } = show(['ig1-2', 'ig1-gone-for-good']);
    await waitFor(() =>
      expect(screen.getByTestId('post-picker-saved-ig1-gone-for-good')).toHaveTextContent(
        en.postPicker.gone,
      ),
    );
    fireEvent.click(screen.getByTestId('post-picker-takeoff-ig1-gone-for-good'));
    expect(onChange).toHaveBeenLastCalledWith(['ig1-2']);
  });

  it('★ a failed lookup is not "gone": the post is not called removed', async () => {
    actions.readPosts.mockImplementation(async (_id: string, ask: { ids?: string[] } = {}) =>
      ask.ids
        ? { ok: false, reason: 'failed', detail: null }
        : { ok: true, posts: [], nextCursor: null },
    );
    show(['ig1-9']);
    await waitFor(() => expect(screen.getByTestId('post-picker-saved-ig1-9')).toBeInTheDocument());
    expect(screen.getByTestId('post-picker-saved-ig1-9')).not.toHaveTextContent(en.postPicker.gone);
  });

  it('★★ more pages with Meta’s cursor, added under the first', async () => {
    show();
    await openDialog();
    await act(async () => {
      fireEvent.click(screen.getByTestId('post-picker-more'));
    });
    expect(actions.readPosts).toHaveBeenLastCalledWith('ig1', { cursor: 'AFTER' });
    expect(screen.getAllByTestId(/^post-picker-post-/).map((el) => el.dataset.testid)).toEqual([
      'post-picker-post-ig1-1',
      'post-picker-post-ig1-2',
      'post-picker-post-ig1-3',
    ]);
    expect(screen.queryByTestId('post-picker-more')).toBeNull();
  });

  it('★ another account: its own posts, and a tick on each account is kept', async () => {
    const { onChange } = show();
    await openDialog();
    fireEvent.click(screen.getByTestId('post-picker-post-ig1-1'));
    await act(async () => {
      fireEvent.change(screen.getByTestId('post-picker-account'), { target: { value: 'fb1' } });
    });
    fireEvent.click(screen.getByTestId('post-picker-post-fb1-1'));
    fireEvent.click(screen.getByTestId('post-picker-confirm'));
    expect(onChange).toHaveBeenLastCalledWith(['ig1-1', 'fb1-1']);
  });

  it('★★ an expired connection says so in the dialog, with Meta’s own words', async () => {
    actions.readPosts.mockResolvedValue({
      ok: false,
      reason: 'expired',
      detail: 'Error validating access token: The session has been invalidated',
    });
    show([], vi.fn(), 'he');
    await openDialog();
    const said = screen.getByTestId('post-picker-problem');
    expect(said).toHaveTextContent(he.postPicker.problem.expired);
    expect(said.querySelector('bdi')).toHaveTextContent('The session has been invalidated');
  });

  it('★★ back to "Any post": none saved, which is any post', async () => {
    const { onChange } = show(['ig1-2']);
    await waitFor(() => expect(screen.getByTestId('post-picker-chosen-list')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('post-picker-any'));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('★ Hebrew: the approved words', async () => {
    show(['ig1-2'], vi.fn(), 'he');
    expect(screen.getByTestId('post-picker-open')).toHaveTextContent('שינוי הבחירה');
    await openDialog();
    expect(screen.getByTestId('post-picker-dialog')).toHaveAccessibleName('בחירת פוסטים');
    expect(screen.getByTestId('post-picker-confirm')).toHaveTextContent('לבחור פוסט אחד');
    expect(screen.getByTestId('post-picker-cancel')).toHaveTextContent('ביטול');
  });
});
