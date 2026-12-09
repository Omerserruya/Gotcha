import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import consoleWords from '@/i18n/messages/he/console.json';
import inbox from '@/i18n/messages/he/inbox.json';
import mobile from '@/i18n/messages/he/mobile.json';

/*
 * ⚠⚠ DELETE IS PERMANENT AND READ IS REAL. Every conversation and tag action is mocked; none is reachable
 *    from this file.
 */
const actions = vi.hoisted(() => ({
  deleteConversation: vi.fn(),
  markConversationRead: vi.fn(),
  markConversationUnread: vi.fn(),
}));
vi.mock('@/features/inbox/conversation-actions', () => actions);
const tagActions = vi.hoisted(() => ({
  setConversationTag: vi.fn(),
  createTag: vi.fn(),
  updateTag: vi.fn(),
  tagConversations: vi.fn(),
}));
vi.mock('@/features/tags/tag-actions', () => tagActions);
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
const navigated = vi.hoisted(() => vi.fn());
vi.mock('@/i18n/navigation', () => ({
  useRouter: () => router,
  Link: ({ children, ...rest }: { children: React.ReactNode }) => (
    <a
      href="#"
      {...rest}
      onClick={(event) => {
        if (!event.defaultPrevented) navigated();
      }}
    >
      {children}
    </a>
  ),
}));

import {
  clearSelected,
  currentSelection,
  isSelecting,
  setSelecting,
  toggleSelected,
} from '@/features/inbox/queue-selection';
import { RowDelete } from '@/features/inbox/RowDelete';
import type { MobileTag } from '@/features/tags/tag';
import { Link } from '@/i18n/navigation';

import { MobileAddTag } from '../tags/MobileAddTag';
import { Menu, MenuContent, MenuTrigger } from '@/design-system/primitives/overlay/Menu';

import { MobileSelectDone, MobileSelectStart } from './MobileQueueMore';
import { MobileRowPick } from './MobileRowPick';
import { MobileSelectBar, type PickRow } from './MobileSelectBar';

/**
 * ★★ TAGS AND SELECT MODE ON THE PHONE (Omer, 2026-12-09, matching the web): the three dots, then
 * "בחירת שיחות", then a tap picks a row instead of opening it; a bar with read, tag and delete (ADMIN); and the
 * "+" chip - a tag first, then the chats, then Save.
 */
const VIP = { id: 'g1', name: 'VIP', color: '#1a7f5a', count: 3, archived: false };
const OLD = { id: 'g9', name: 'ישן', color: null, count: null, archived: true };
const ROWS: PickRow[] = [
  { id: 'c1', status: 'OPEN', assignedAgentId: null, unread: true, continued: false },
  { id: 'c2', status: 'CLOSED', assignedAgentId: 'me', unread: false, continued: false },
  { id: 'c3', status: 'OPEN', assignedAgentId: null, unread: false, continued: true },
];

const show = (role: string | null = 'ADMIN', tags: readonly MobileTag[] | null = [VIP, OLD]) =>
  render(
    <NextIntlClientProvider locale="he" messages={{ inbox, mobile, console: consoleWords }}>
      {/* The bar's one set of dots (the account menu) with the inbox's first item, and the done check. */}
      <Menu>
        <MenuTrigger asChild>
          <button type="button" data-testid="mobile-account">
            dots
          </button>
        </MenuTrigger>
        <MenuContent>
          <MobileSelectStart />
        </MenuContent>
      </Menu>
      <MobileSelectDone />
      {tags ? <MobileAddTag tags={tags} /> : null}
      <MobileSelectBar rows={ROWS} meId="me" role={role} tags={tags} />
      <ul>
        {ROWS.map((row) => (
          <li key={row.id}>
            <MobileRowPick id={row.id} label={`person ${row.id}`}>
              <RowDelete id={row.id} open enabled read={{ unread: false }}>
                <Link href="/m/inbox" data-testid={`row-${row.id}`}>
                  {row.id}
                </Link>
              </RowDelete>
            </MobileRowPick>
          </li>
        ))}
      </ul>
    </NextIntlClientProvider>,
  );
const pick = (...ids: string[]) =>
  act(() => {
    for (const id of ids) toggleSelected(id);
  });

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset().mockResolvedValue({ ok: true });
  for (const fn of Object.values(tagActions)) fn.mockReset();
  router.refresh.mockReset();
  navigated.mockReset();
});
afterEach(() => {
  act(() => setSelecting(false));
  act(() => clearSelected());
});

describe('★★ the dots: "בחירת שיחות", and a done check while selecting', () => {
  it('opens select mode from the menu; the check ends it and lets the selection go', async () => {
    show();
    expect(screen.queryByTestId('mobile-selection')).toBeNull();
    fireEvent.keyDown(screen.getByTestId('mobile-account'), { key: 'Enter' });
    await act(async () => {
      fireEvent.click(await screen.findByTestId('mobile-select-start'));
    });
    expect(isSelecting()).toBe(true);
    expect(screen.getByTestId('mobile-selection-count')).toHaveTextContent('0 נבחרו');
    expect(screen.getByTestId('mobile-select-done')).toBeInTheDocument();
    pick('c1');
    fireEvent.click(screen.getByTestId('mobile-select-done'));
    expect(isSelecting()).toBe(false);
    expect(currentSelection()).toEqual([]);
    expect(screen.queryByTestId('mobile-select-done')).toBeNull();
  });
});

describe('★★ a row in select mode', () => {
  it('out of select mode, a tap opens the conversation, and there is no pick box', () => {
    show();
    fireEvent.click(screen.getByTestId('row-c1'));
    expect(navigated).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('a tap picks it and opens nothing; a second tap lets it go', () => {
    show();
    act(() => setSelecting(true));
    fireEvent.click(screen.getByTestId('row-c1'));
    expect(navigated).not.toHaveBeenCalled();
    expect(currentSelection()).toEqual(['c1']);
    expect(screen.getByRole('checkbox', { name: 'person c1' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    fireEvent.click(screen.getByTestId('row-c1'));
    expect(currentSelection()).toEqual([]);
  });

  it('the swipe is put away while selecting (one finger, one meaning)', () => {
    const view = show();
    expect(view.container.querySelectorAll('[data-testid^="row-delete-"]').length).toBeGreaterThan(
      0,
    );
    act(() => setSelecting(true));
    expect(view.container.querySelectorAll('[data-testid^="row-delete-"]')).toHaveLength(0);
  });
});

describe('★★ the bar: read, tag, delete - and nothing that explains', () => {
  it('says only the count', () => {
    show();
    act(() => setSelecting(true));
    pick('c1', 'c2');
    expect(screen.getByTestId('mobile-selection').textContent).toBe('2 נבחרו');
  });

  it('read: only what is unread, then select mode ends and the list is read again', async () => {
    show();
    act(() => setSelecting(true));
    pick('c1', 'c2');
    fireEvent.click(screen.getByTestId('mobile-bulk-read'));
    await waitFor(() => expect(isSelecting()).toBe(false));
    expect(actions.markConversationRead).toHaveBeenCalledTimes(1);
    expect(actions.markConversationRead).toHaveBeenCalledWith('c1');
    expect(router.refresh).toHaveBeenCalled();
  });

  it('nothing unread chosen: read is off', () => {
    show();
    act(() => setSelecting(true));
    pick('c2');
    expect(screen.getByTestId('mobile-bulk-read')).toBeDisabled();
  });

  it('delete (ADMIN): asks, then deletes each - the open one forced - never one continued from the website', async () => {
    show();
    act(() => setSelecting(true));
    pick('c1', 'c2', 'c3');
    fireEvent.click(screen.getByTestId('mobile-bulk-delete'));
    expect(actions.deleteConversation).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('mobile-delete-confirm-button'));
    await waitFor(() => expect(isSelecting()).toBe(false));
    expect(actions.deleteConversation.mock.calls).toEqual([
      ['c1', true],
      ['c2', false],
    ]);
  });

  it('only a continued chat chosen: delete is drawn but off', () => {
    show();
    act(() => setSelecting(true));
    pick('c3');
    expect(screen.getByTestId('mobile-bulk-delete')).toBeDisabled();
  });

  it('an agent: no delete at all', () => {
    show('AGENT');
    act(() => setSelecting(true));
    pick('c1');
    expect(screen.queryByTestId('mobile-bulk-delete')).toBeNull();
  });

  it('a delete that fails for one: the count said, select mode kept', async () => {
    actions.deleteConversation.mockResolvedValueOnce({ ok: false, reason: 'failed' });
    show();
    act(() => setSelecting(true));
    pick('c1', 'c2');
    fireEvent.click(screen.getByTestId('mobile-bulk-delete'));
    fireEvent.click(await screen.findByTestId('mobile-delete-confirm-button'));
    expect(await screen.findByTestId('mobile-selection-notice')).toHaveTextContent('1 מתוך 2');
    expect(isSelecting()).toBe(true);
  });

  it('tag: a tag picked goes on every chosen chat at once; archived ones are not offered', async () => {
    tagActions.tagConversations.mockResolvedValue({ done: ['c1', 'c2'], failed: [] });
    show();
    act(() => setSelecting(true));
    pick('c1', 'c2');
    fireEvent.click(screen.getByTestId('mobile-bulk-tag'));
    expect(await screen.findByTestId('mobile-bulk-tag-sheet')).toBeInTheDocument();
    expect(screen.queryByTestId('mobile-bulk-tag-sheet-g9')).toBeNull();
    fireEvent.click(screen.getByTestId('mobile-bulk-tag-sheet-g1'));
    await waitFor(() => expect(isSelecting()).toBe(false));
    expect(tagActions.tagConversations).toHaveBeenCalledWith(['c1', 'c2'], 'g1');
  });

  it('tag, some failed: those stay chosen, with the count said', async () => {
    tagActions.tagConversations.mockResolvedValue({ done: ['c1'], failed: ['c2'] });
    show();
    act(() => setSelecting(true));
    pick('c1', 'c2');
    fireEvent.click(screen.getByTestId('mobile-bulk-tag'));
    fireEvent.click(await screen.findByTestId('mobile-bulk-tag-sheet-g1'));
    expect(await screen.findByTestId('mobile-selection-notice')).toHaveTextContent('1 מתוך 2');
    expect(currentSelection()).toEqual(['c2']);
    expect(isSelecting()).toBe(true);
  });

  it('tags not read: no tag button', () => {
    show('ADMIN', null);
    act(() => setSelecting(true));
    expect(screen.queryByTestId('mobile-bulk-tag')).toBeNull();
  });

  it('leaving the list ends select mode', () => {
    const view = show();
    act(() => setSelecting(true));
    pick('c1');
    view.unmount();
    expect(isSelecting()).toBe(false);
    expect(currentSelection()).toEqual([]);
  });
});

describe('★★ the "+" chip: a tag, then the chats, then Save', () => {
  it('a new name: select mode with the tag waiting; nothing made until Save', async () => {
    tagActions.createTag.mockResolvedValue({ ok: true, tag: { ...VIP, id: 'g5', name: 'חדש' } });
    tagActions.tagConversations.mockResolvedValue({ done: ['c1'], failed: [] });
    show();
    fireEvent.click(screen.getByTestId('mobile-tag-add'));
    fireEvent.change(await screen.findByTestId('mobile-tag-add-sheet-new'), {
      target: { value: '  חדש  ' },
    });
    fireEvent.click(screen.getByTestId('mobile-tag-add-sheet-create'));
    expect(isSelecting()).toBe(true);
    expect(screen.getByTestId('mobile-pending-tag')).toHaveTextContent('חדש');
    expect(screen.getByTestId('mobile-tag-save')).toBeDisabled();
    expect(screen.queryByTestId('mobile-bulk-read')).toBeNull();
    expect(tagActions.createTag).not.toHaveBeenCalled();
    pick('c1');
    fireEvent.click(screen.getByTestId('mobile-tag-save'));
    await waitFor(() => expect(isSelecting()).toBe(false));
    expect(tagActions.createTag).toHaveBeenCalledWith('חדש');
    expect(tagActions.tagConversations).toHaveBeenCalledWith(['c1'], 'g5');
  });

  it('a name that is already a tag is that tag: none made', async () => {
    tagActions.tagConversations.mockResolvedValue({ done: ['c1'], failed: [] });
    show();
    fireEvent.click(screen.getByTestId('mobile-tag-add'));
    fireEvent.change(await screen.findByTestId('mobile-tag-add-sheet-new'), {
      target: { value: 'vip' },
    });
    fireEvent.click(screen.getByTestId('mobile-tag-add-sheet-create'));
    pick('c1');
    fireEvent.click(screen.getByTestId('mobile-tag-save'));
    await waitFor(() => expect(isSelecting()).toBe(false));
    expect(tagActions.createTag).not.toHaveBeenCalled();
    expect(tagActions.tagConversations).toHaveBeenCalledWith(['c1'], 'g1');
  });

  it('walking away (done) leaves no tag behind', async () => {
    show();
    fireEvent.click(screen.getByTestId('mobile-tag-add'));
    fireEvent.click(await screen.findByTestId('mobile-tag-add-sheet-g1'));
    expect(screen.getByTestId('mobile-pending-tag')).toHaveTextContent('VIP');
    fireEvent.click(screen.getByTestId('mobile-select-done'));
    expect(screen.queryByTestId('mobile-pending-tag')).toBeNull();
    expect(tagActions.tagConversations).not.toHaveBeenCalled();
  });
});
