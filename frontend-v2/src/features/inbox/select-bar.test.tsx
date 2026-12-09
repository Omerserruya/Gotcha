import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import inbox from '@/i18n/messages/he/inbox.json';
import navigation from '@/i18n/messages/he/navigation.json';

/*
 * ⚠⚠ DELETE IS PERMANENT AND READ IS REAL. Every conversation and tag action is mocked; none is reachable
 *    from this file.
 */
const actions = vi.hoisted(() => ({
  claimConversation: vi.fn(),
  transferConversation: vi.fn(),
  releaseConversation: vi.fn(),
  closeConversation: vi.fn(),
  deleteConversation: vi.fn(),
  returnToAi: vi.fn(),
  stopAi: vi.fn(),
  markConversationRead: vi.fn(),
  markConversationUnread: vi.fn(),
}));
vi.mock('./conversation-actions', () => actions);
const tagActions = vi.hoisted(() => ({
  setConversationTag: vi.fn(),
  createTag: vi.fn(),
  updateTag: vi.fn(),
  tagConversations: vi.fn(),
}));
vi.mock('@/features/tags/tag-actions', () => tagActions);
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock('@/i18n/navigation', () => ({
  useRouter: () => router,
  Link: ({ children }: { children: React.ReactNode }) => <a href="#">{children}</a>,
}));

import { AddTagChip } from '@/features/tags/AddTagChip';

import { QueueMenu } from './QueueMenu';
import { QueueMore } from './QueueMore';
import {
  clearSelected,
  currentSelection,
  isSelecting,
  setSelecting,
  toggleSelected,
} from './queue-selection';

const VIP = { id: 'g1', name: 'VIP', color: '#1a7f5a', count: 3, archived: false };
const SHIP = { id: 'g2', name: 'משלוח', color: '#c2410c', count: 1, archived: false };
const rows = [
  { id: 'c1', status: 'OPEN', assignedAgentId: null, unread: true },
  { id: 'c2', status: 'CLOSED', assignedAgentId: 'me', unread: false },
];

const show = (role: string | null = 'ADMIN') =>
  render(
    <NextIntlClientProvider locale="he" messages={{ inbox, navigation }}>
      <QueueMore />
      <AddTagChip tags={[VIP, SHIP]} />
      <QueueMenu
        rows={rows}
        meId="me"
        role={role}
        colleagues={[]}
        greeting={null}
        tags={[VIP, SHIP]}
      >
        <ol />
      </QueueMenu>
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
});
afterEach(() => {
  act(() => setSelecting(false));
  act(() => clearSelected());
});

describe('★★ the dots: "בחירת שיחות", and a done check while selecting', () => {
  it('opens select mode from the menu, and the check ends it', async () => {
    show();
    expect(screen.queryByTestId('queue-selection')).toBeNull();
    fireEvent.keyDown(screen.getByTestId('queue-more'), { key: 'Enter' });
    await act(async () => {
      fireEvent.click(await screen.findByTestId('queue-select-start'));
    });
    expect(isSelecting()).toBe(true);
    expect(screen.getByTestId('queue-selection-count')).toHaveTextContent('0 נבחרו');
    expect(screen.queryByTestId('queue-more')).toBeNull();
    pick('c1');
    fireEvent.click(screen.getByTestId('queue-select-done'));
    expect(isSelecting()).toBe(false);
    expect(currentSelection()).toEqual([]);
    expect(screen.getByTestId('queue-more')).toBeInTheDocument();
  });
});

describe('★★ the selection bar: read, tag, delete - and nothing that explains', () => {
  it('says only the count: no "right-click" sentence, no hint', () => {
    show();
    act(() => setSelecting(true));
    pick('c1', 'c2');
    expect(screen.getByTestId('queue-selection').textContent).toBe('2 נבחרו');
  });

  it('mark as read: only what is unread, then select mode ends', async () => {
    show();
    act(() => setSelecting(true));
    pick('c1', 'c2');
    fireEvent.click(screen.getByTestId('queue-bulk-read'));
    await waitFor(() => expect(isSelecting()).toBe(false));
    expect(actions.markConversationRead).toHaveBeenCalledTimes(1);
    expect(actions.markConversationRead).toHaveBeenCalledWith('c1');
  });

  it('nothing unread picked: read is off', () => {
    show();
    act(() => setSelecting(true));
    pick('c2');
    expect(screen.getByTestId('queue-bulk-read')).toBeDisabled();
  });

  it('delete (ADMIN): asks, then deletes each - an open one forced - and select mode ends', async () => {
    show();
    act(() => setSelecting(true));
    pick('c1', 'c2');
    fireEvent.click(screen.getByTestId('queue-bulk-delete'));
    expect(actions.deleteConversation).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('queue-delete-confirm-button'));
    await waitFor(() => expect(isSelecting()).toBe(false));
    expect(actions.deleteConversation).toHaveBeenCalledWith('c1', true);
    expect(actions.deleteConversation).toHaveBeenCalledWith('c2', false);
  });

  it('an agent: no delete at all (the route refuses it)', () => {
    show('AGENT');
    act(() => setSelecting(true));
    pick('c1');
    expect(screen.queryByTestId('queue-bulk-delete')).toBeNull();
  });

  it('tag: one tag on every picked chat; the rows are the answer, no "added" sentence', async () => {
    tagActions.tagConversations.mockResolvedValue({ done: ['c1', 'c2'], failed: [] });
    show();
    act(() => setSelecting(true));
    pick('c1', 'c2');
    await userEvent.click(screen.getByTestId('queue-bulk-tag-open'));
    await userEvent.click(screen.getByTestId('queue-bulk-tag-row-g2'));
    await waitFor(() => expect(isSelecting()).toBe(false));
    expect(tagActions.tagConversations).toHaveBeenCalledWith(['c1', 'c2'], 'g2');
    expect(router.refresh).toHaveBeenCalled();
    expect(screen.queryByTestId('queue-menu-notice')).toBeNull();
  });

  it('tag: what failed stays picked and is counted, so the next try is exactly those', async () => {
    tagActions.tagConversations.mockResolvedValue({ done: ['c1'], failed: ['c2'] });
    show();
    act(() => setSelecting(true));
    pick('c1', 'c2');
    await userEvent.click(screen.getByTestId('queue-bulk-tag-open'));
    await userEvent.click(screen.getByTestId('queue-bulk-tag-row-g1'));
    expect(await screen.findByTestId('queue-menu-notice')).toHaveTextContent('1 מתוך 2');
    expect(currentSelection()).toEqual(['c2']);
    expect(isSelecting()).toBe(true);
  });
});

describe('★★ the "+" chip: a tag, then the chats, then Save', () => {
  it('a new name: chats are picked in select mode, and the tag is made only on Save', async () => {
    tagActions.createTag.mockResolvedValue({ ok: true, tag: { ...VIP, id: 'g9', name: 'חדש' } });
    tagActions.tagConversations.mockResolvedValue({ done: ['c1'], failed: [] });
    show();
    await userEvent.click(screen.getByTestId('queue-tag-add-open'));
    await userEvent.type(screen.getByTestId('queue-tag-add-new'), 'חדש{enter}');
    expect(isSelecting()).toBe(true);
    expect(screen.getByTestId('queue-pending-tag')).toHaveTextContent('חדש');
    expect(screen.getByTestId('queue-tag-save')).toBeDisabled();
    expect(tagActions.createTag).not.toHaveBeenCalled();
    pick('c1');
    fireEvent.click(screen.getByTestId('queue-tag-save'));
    await waitFor(() => expect(isSelecting()).toBe(false));
    expect(tagActions.createTag).toHaveBeenCalledWith('חדש');
    expect(tagActions.tagConversations).toHaveBeenCalledWith(['c1'], 'g9');
  });

  it('an existing tag: Save tags with it and makes nothing', async () => {
    tagActions.tagConversations.mockResolvedValue({ done: ['c2'], failed: [] });
    show();
    await userEvent.click(screen.getByTestId('queue-tag-add-open'));
    await userEvent.click(screen.getByTestId('queue-tag-add-row-g1'));
    pick('c2');
    fireEvent.click(screen.getByTestId('queue-tag-save'));
    await waitFor(() => expect(isSelecting()).toBe(false));
    expect(tagActions.createTag).not.toHaveBeenCalled();
    expect(tagActions.tagConversations).toHaveBeenCalledWith(['c2'], 'g1');
  });

  it('walking away (the done check) leaves no tag behind', async () => {
    show();
    await userEvent.click(screen.getByTestId('queue-tag-add-open'));
    await userEvent.type(screen.getByTestId('queue-tag-add-new'), 'זמני{enter}');
    pick('c1');
    fireEvent.click(screen.getByTestId('queue-select-done'));
    expect(screen.queryByTestId('queue-pending-tag')).toBeNull();
    expect(tagActions.createTag).not.toHaveBeenCalled();
    act(() => setSelecting(true));
    expect(screen.queryByTestId('queue-pending-tag')).toBeNull();
  });
});
