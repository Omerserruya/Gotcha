import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import mobile from '@/i18n/messages/he/mobile.json';

const a = vi.hoisted(() => ({ setConversationTag: vi.fn(), createTag: vi.fn() }));
vi.mock('./tag-actions', () => a);
vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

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
