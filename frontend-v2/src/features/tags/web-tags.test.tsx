import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import inbox from '@/i18n/messages/he/inbox.json';
import { clearSelected, setSelecting } from '@/features/inbox/queue-selection';

const a = vi.hoisted(() => ({
  setConversationTag: vi.fn(),
  createTag: vi.fn(),
  updateTag: vi.fn(),
  tagConversations: vi.fn(),
}));
vi.mock('./tag-actions', () => a);
const refresh = vi.hoisted(() => vi.fn());
vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('@/realtime/realtime-provider', () => ({ useRealtimeEvent: () => undefined }));

import { TagPicker } from './TagPicker';
import { TagsAdmin } from './TagsAdmin';
import { WallTags } from './WallTags';

const VIP = { id: 'g1', name: 'VIP', color: '#1a7f5a', count: 3, archived: false };
const SHIP = { id: 'g2', name: 'משלוח', color: '#c2410c', count: 1, archived: false };
const OLD = { id: 'g3', name: 'ישן', color: '#555555', count: 0, archived: true };
const PALETTE = ['#1a7f5a', '#c2410c', '#2563eb'];
const he = (ui: ReactNode) =>
  render(
    <NextIntlClientProvider locale="he" messages={{ inbox }}>
      {ui}
    </NextIntlClientProvider>,
  );

beforeEach(() => {
  for (const f of Object.values(a)) f.mockReset();
  refresh.mockReset();
  setSelecting(false);
  clearSelected();
});

describe('★ the web picker', () => {
  it('ticks what is applied; an archived tag shows only where it is on, and cannot be put on', async () => {
    const onPick = vi.fn();
    he(
      <TagPicker
        tags={[VIP, SHIP, OLD]}
        applied={new Set(['g1'])}
        onPick={onPick}
        onCreate={vi.fn()}
        trigger="תגית"
        title="תגיות"
        testid="p"
      />,
    );
    await userEvent.click(screen.getByTestId('p-open'));
    expect(screen.getByTestId('p-row-g1')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('p-row-g2')).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByTestId('p-row-g3')).toBeNull();
    await userEvent.click(screen.getByTestId('p-row-g2'));
    expect(onPick).toHaveBeenCalledWith(SHIP, true);
  });

  it('a new name that exists (any case) cannot be made', async () => {
    const onCreate = vi.fn();
    he(
      <TagPicker
        tags={[VIP]}
        applied={new Set()}
        onPick={vi.fn()}
        onCreate={onCreate}
        trigger="תגית"
        title="תגיות"
        testid="p"
      />,
    );
    await userEvent.click(screen.getByTestId('p-open'));
    await userEvent.type(screen.getByTestId('p-new'), 'vip');
    expect(screen.getByTestId('p-create')).toBeDisabled();
    await userEvent.clear(screen.getByTestId('p-new'));
    await userEvent.type(screen.getByTestId('p-new'), '  חדש   מאוד ');
    await userEvent.click(screen.getByTestId('p-create'));
    expect(onCreate).toHaveBeenCalledWith('חדש מאוד');
  });
});

describe('★ the wall: the open conversation’s tags', () => {
  it('no tags route: nothing', () => {
    const { container } = he(<WallTags conversationId="c1" initial={[]} workspace={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('a tick shows at once and the server’s answer settles it; a refusal puts it back', async () => {
    let answer!: (v: unknown) => void;
    a.setConversationTag.mockReturnValue(new Promise((r) => (answer = r)));
    he(<WallTags conversationId="c1" initial={[]} workspace={[VIP, SHIP]} />);
    await userEvent.click(screen.getByTestId('wall-tags-open'));
    await userEvent.click(screen.getByTestId('wall-tags-row-g1'));
    expect(screen.getByTestId('wall-tag-g1')).toBeInTheDocument();
    await act(async () => answer({ ok: false, code: 'FAILED' }));
    expect(screen.queryByTestId('wall-tag-g1')).toBeNull();
    expect(screen.getByTestId('wall-tags-problem')).toBeInTheDocument();
  });
});

describe('★★ settings: managing tags (ADMIN)', () => {
  const read = { tags: [OLD, SHIP, VIP], palette: PALETTE };

  it('unread: said', () => {
    he(<TagsAdmin read={null} admin />);
    expect(screen.getByTestId('tags-admin-unread')).toBeInTheDocument();
  });

  it('not an admin: the list, no controls, and who can change it', () => {
    he(<TagsAdmin read={read} admin={false} />);
    expect(screen.getByTestId('tags-admin-only')).toBeInTheDocument();
    expect(screen.queryByTestId('tags-admin-rename-g1')).toBeNull();
    expect(screen.queryByTestId('tags-admin-archive-g1')).toBeNull();
  });

  it('live tags first, archived after; an archived one can only be restored', () => {
    he(<TagsAdmin read={read} admin />);
    const ids = screen.getAllByTestId(/^tags-admin-g\d$/).map((el) => el.dataset.testid);
    expect(ids).toEqual(['tags-admin-g1', 'tags-admin-g2', 'tags-admin-g3']);
    expect(screen.queryByTestId('tags-admin-rename-g3')).toBeNull();
    expect(screen.getByTestId('tags-admin-archive-g3')).toHaveTextContent('החזרה מהארכיון');
  });

  it('rename: a taken name cannot be saved; a new one is written and shown', async () => {
    a.updateTag.mockResolvedValue({ ok: true, tag: { ...VIP, name: 'לקוח VIP' } });
    he(<TagsAdmin read={read} admin />);
    await userEvent.click(screen.getByTestId('tags-admin-rename-g1'));
    const field = screen.getByTestId('tags-admin-name-g1');
    await userEvent.clear(field);
    await userEvent.type(field, 'משלוח');
    expect(screen.getByTestId('tags-admin-save-g1')).toBeDisabled();
    await userEvent.clear(field);
    await userEvent.type(field, 'לקוח VIP');
    await userEvent.click(screen.getByTestId('tags-admin-save-g1'));
    expect(a.updateTag).toHaveBeenCalledWith('g1', { name: 'לקוח VIP' });
    expect(await screen.findByTestId('tags-admin-g1')).toHaveTextContent('לקוח VIP');
  });

  it('recolour: only the server’s palette', async () => {
    a.updateTag.mockResolvedValue({ ok: true, tag: { ...VIP, color: '#2563eb' } });
    he(<TagsAdmin read={read} admin />);
    await userEvent.click(screen.getByTestId('tags-admin-color-g1'));
    expect(screen.getByTestId('tags-admin-palette-g1').children).toHaveLength(3);
    fireEvent.click(screen.getByTestId('tags-admin-swatch-g1-2563eb'));
    expect(a.updateTag).toHaveBeenCalledWith('g1', { color: '#2563eb' });
  });

  it('archive; a 403 says who may', async () => {
    a.updateTag.mockResolvedValue({ ok: false, code: 'FORBIDDEN' });
    he(<TagsAdmin read={read} admin />);
    await userEvent.click(screen.getByTestId('tags-admin-archive-g1'));
    expect(a.updateTag).toHaveBeenCalledWith('g1', { archived: true });
    expect(await screen.findByTestId('tags-admin-problem-g1')).toHaveTextContent('רק מנהלים');
  });
});
