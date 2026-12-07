import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import mobile from '@/i18n/messages/he/mobile.json';

const a = vi.hoisted(() => ({ setConversationTag: vi.fn(), createTag: vi.fn() }));
vi.mock('@/features/tags/tag-actions', () => a);
vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
const listeners = vi.hoisted(() => new Map<string, ((event: unknown) => void)[]>());
vi.mock('@/realtime/realtime-provider', () => ({
  useRealtimeEvent: (type: string, listener: (event: unknown) => void) => {
    listeners.set(type, [...(listeners.get(type) ?? []).filter((l) => l !== listener), listener]);
  },
}));
const deliver = (type: string, event: Record<string, unknown>) =>
  act(() =>
    (listeners.get(type) ?? []).forEach((l) => l({ type, tenantId: 'x', at: 0, ...event })),
  );

import { MobileConversationTags } from './MobileConversationTags';

const VIP = { id: 't1', name: 'VIP', color: '#1a7f5a', count: null, archived: false };
const SHIP = { id: 't2', name: 'משלוח', color: '#c2410c', count: null, archived: false };
const show = (workspace: (typeof VIP)[] | null, initial: (typeof VIP)[] = []) =>
  render(
    <NextIntlClientProvider locale="he" messages={{ mobile }}>
      <MobileConversationTags conversationId="c1" initial={initial} workspace={workspace} />
    </NextIntlClientProvider>,
  );
beforeEach(() => {
  listeners.clear();
  a.setConversationTag.mockReset();
  a.createTag.mockReset();
});

describe('★★ a conversation’s tags from the phone (Backend contract 2026-12-06)', () => {
  it('no tags route (unread): nothing at all', () => {
    const { container } = show(null);
    expect(container).toBeEmptyDOMElement();
  });

  it('a tick is written and the server’s answer is what shows', async () => {
    a.setConversationTag.mockResolvedValue({ ok: true, tags: [VIP] });
    show([VIP, SHIP]);
    await userEvent.click(screen.getByTestId('mobile-tags-open'));
    await userEvent.click(screen.getByTestId('mobile-tags-row-t1'));
    expect(a.setConversationTag).toHaveBeenCalledWith('c1', 't1', true);
    expect(await screen.findByTestId('mobile-carried-t1')).toHaveTextContent('VIP');
  });

  it('a refused write puts it back and says so', async () => {
    a.setConversationTag.mockResolvedValue({ ok: false, code: 'FORBIDDEN' });
    show([VIP, SHIP], [SHIP]);
    await userEvent.click(screen.getByTestId('mobile-tags-open'));
    await userEvent.click(screen.getByTestId('mobile-tags-row-t2'));
    expect(await screen.findByTestId('mobile-tags-problem')).toBeInTheDocument();
    expect(screen.getByTestId('mobile-carried-t2')).toBeInTheDocument();
  });

  it('a new tag is made, then put on (the first tag of a workspace too)', async () => {
    a.createTag.mockResolvedValue({ ok: true, tag: VIP });
    a.setConversationTag.mockResolvedValue({ ok: true, tags: [VIP] });
    show([]);
    await userEvent.click(screen.getByTestId('mobile-tags-open'));
    await userEvent.type(screen.getByTestId('mobile-tags-new'), 'VIP');
    await userEvent.click(screen.getByTestId('mobile-tags-create'));
    expect(a.createTag).toHaveBeenCalledWith('VIP');
    await waitFor(() => expect(a.setConversationTag).toHaveBeenCalledWith('c1', 't1', true));
  });
});

describe('★ live: another agent’s change shows without a re-read', () => {
  it('conversation:tags for this conversation replaces the set; another conversation’s does not', () => {
    show([VIP, SHIP]);
    deliver('conversation.tags', { conversationId: 'c2', tags: [SHIP] });
    expect(screen.queryByTestId('mobile-carried-t2')).toBeNull();
    deliver('conversation.tags', { conversationId: 'c1', tags: [SHIP] });
    expect(screen.getByTestId('mobile-carried-t2')).toHaveTextContent('משלוח');
    deliver('conversation.tags', { conversationId: 'c1', tags: [] });
    expect(screen.queryByTestId('mobile-carried-t2')).toBeNull();
  });

  it('a frame during our own write is ignored: the write’s answer settles it', async () => {
    let answer!: (v: unknown) => void;
    a.setConversationTag.mockReturnValue(new Promise((r) => (answer = r)));
    show([VIP, SHIP]);
    await userEvent.click(screen.getByTestId('mobile-tags-open'));
    await userEvent.click(screen.getByTestId('mobile-tags-row-t1'));
    deliver('conversation.tags', { conversationId: 'c1', tags: [] });
    expect(screen.getByTestId('mobile-carried-t1')).toBeInTheDocument();
    await act(async () => answer({ ok: true, tags: [VIP] }));
    expect(screen.getByTestId('mobile-carried-t1')).toBeInTheDocument();
    deliver('conversation.tags', { conversationId: 'c1', tags: [SHIP] });
    expect(screen.queryByTestId('mobile-carried-t1')).toBeNull();
  });

  it('tag:updated restyles a carried tag (rename, archive)', () => {
    show([VIP, SHIP], [VIP]);
    deliver('tag.updated', { tag: { ...VIP, name: 'לקוח VIP', archived: true } });
    const chip = screen.getByTestId('mobile-carried-t1');
    expect(chip).toHaveTextContent('לקוח VIP');
    expect(chip).toHaveAttribute('data-archived');
  });
});
