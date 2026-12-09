import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { channelSchema, voiceChannelSchema } from '@/api/contracts/channels';
import channels from '@/i18n/messages/en/channels.json';
import common from '@/i18n/messages/en/common.json';
import heChannels from '@/i18n/messages/he/channels.json';

/**
 * The connected row's Delete, through the real list and the real dialog. The server actions are
 * mocked and throw unless a test says otherwise: no test here can delete anything.
 */

const never = (what: string) => async () => {
  throw new Error(`a test must never ${what} for real`);
};
const { previewChannelDelete, deleteChannel, readChannelPurge, refresh } = vi.hoisted(() => ({
  previewChannelDelete: vi.fn(async (_id: string): Promise<unknown> => undefined),
  deleteChannel: vi.fn(async (_id: string): Promise<unknown> => undefined),
  readChannelPurge: vi.fn(async (_jobId: string): Promise<unknown> => undefined),
  refresh: vi.fn(),
}));
vi.mock('./delete-actions', () => ({ previewChannelDelete, deleteChannel, readChannelPurge }));
vi.mock('./disconnect-actions', () => ({ disconnectChannel: vi.fn() }));
vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: 'channels') =>
    createTranslator({ locale: 'en', messages: { channels, common }, namespace }),
  getLocale: async () => 'en',
}));
vi.mock('@/i18n/navigation', () => ({
  Link: ({ children, ...rest }: { children: ReactNode; href: unknown }) => (
    <a {...rest} href="#">
      {children}
    </a>
  ),
  useRouter: () => ({ refresh }),
}));
vi.mock('./ConnectableRow', () => ({ ConnectableRow: () => null }));

import { ChannelList } from './ChannelList';
import { PURGE_POLL_MS, purgeProgress } from './DeleteChannel';

const account = (id: string, type: string, status = 'CONNECTED', displayName?: string) =>
  channelSchema.parse({ id, channel: type, connectionStatus: status, displayName });

async function list(rows: ReturnType<typeof account>[], voice = [] as unknown[]) {
  const ui = await ChannelList({
    channels: rows,
    voice: voice.map((v) => voiceChannelSchema.parse(v)),
    voiceOffered: true,
    windowDays: 30,
  });
  return render(
    <NextIntlClientProvider locale="en" messages={{ channels, common }}>
      {ui}
    </NextIntlClientProvider>,
  );
}

const counts = { ok: true, preview: { conversations: 12, contactsErased: 4 } };
const job = (state: string, progress: unknown = null) => ({ ok: true, job: { state, progress } });

beforeEach(() => {
  previewChannelDelete.mockReset();
  previewChannelDelete.mockImplementation(never('count a channel'));
  deleteChannel.mockReset();
  deleteChannel.mockImplementation(never('delete a channel'));
  readChannelPurge.mockReset();
  readChannelPurge.mockImplementation(never('read a purge'));
  refresh.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Opens ig1's dialog with the counts read, and returns it. */
async function openDialog(user = userEvent.setup()) {
  previewChannelDelete.mockResolvedValue(counts);
  await list([account('ig1', 'INSTAGRAM', 'CONNECTED', 'lumiere.shop')]);
  await user.click(screen.getByTestId('channel-delete-ig1'));
  const dialog = await screen.findByTestId('channel-delete-confirm-ig1');
  await within(dialog).findByText(/This deletes 12 conversations/);
  return { user, dialog };
}

/** Presses Delete with the purge queued as job-1, on fake timers. */
async function startPurge(total = 12) {
  // Before the press: the poll's first timer is set by the press.
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { user, dialog } = await openDialog(
    userEvent.setup({ advanceTimers: vi.advanceTimersByTime }),
  );
  deleteChannel.mockResolvedValue({ ok: true, jobId: 'job-1', conversations: total });
  await user.click(within(dialog).getByTestId('channel-delete-yes-ig1'));
  await within(dialog).findByTestId('channel-delete-status-ig1');
  return { dialog };
}
const tick = () => act(() => vi.advanceTimersByTimeAsync(PURGE_POLL_MS));

describe('★★ Delete is offered where a row can disconnect, in any state', () => {
  it.each(['INSTAGRAM', 'MESSENGER', 'GMAIL', 'OUTLOOK', 'SLACK', 'EMAIL'])('%s', async (type) => {
    await list([account('a1', type)]);
    expect(screen.getByTestId('channel-delete-a1')).toHaveTextContent('Delete');
  });

  it('a disconnected mailbox still holds conversations: it can be deleted', async () => {
    await list([account('e1', 'EMAIL', 'DISCONNECTED')]);
    expect(screen.getByTestId('channel-delete-e1')).toBeInTheDocument();
  });

  it.each(['WHATSAPP', 'WEBCHAT'])('not on %s', async (type) => {
    await list([account('x1', type)]);
    expect(screen.queryByTestId('channel-delete-x1')).toBeNull();
  });
});

describe('★★ the dialog says what goes, in counts read before anything is deleted', () => {
  it('reads the counts for this channel and shows the approved sentence with them', async () => {
    const { dialog } = await openDialog();
    expect(previewChannelDelete).toHaveBeenCalledWith('ig1');
    expect(dialog).toHaveTextContent(
      "This deletes 12 conversations from this channel and their messages. 4 customers who wrote only through this channel will be removed. Customers who also wrote through another channel stay, without this channel's conversations. This can't be undone.",
    );
    expect(within(dialog).getByText('Delete Instagram?')).toBeInTheDocument();
    expect(within(dialog).getByText('lumiere.shop')).toBeInTheDocument();
    expect(deleteChannel).not.toHaveBeenCalled();
  });

  it('Delete channel waits for the counts: a person confirms what they were told', async () => {
    let answer: (v: unknown) => void = () => {};
    previewChannelDelete.mockImplementation(() => new Promise((r) => (answer = r)));
    const user = userEvent.setup();
    await list([account('ig1', 'INSTAGRAM')]);
    await user.click(screen.getByTestId('channel-delete-ig1'));
    expect(screen.getByTestId('channel-delete-yes-ig1')).toBeDisabled();
    await act(async () => answer(counts));
    expect(screen.getByTestId('channel-delete-yes-ig1')).toBeEnabled();
  });

  it('counts that cannot be read: said, and nothing can be deleted', async () => {
    previewChannelDelete.mockResolvedValue({ ok: false, reason: 'failed' });
    const user = userEvent.setup();
    await list([account('ig1', 'INSTAGRAM')]);
    await user.click(screen.getByTestId('channel-delete-ig1'));
    expect(await screen.findByTestId('channel-delete-preview-failed-ig1')).toHaveTextContent(
      "We couldn't count this channel's conversations.",
    );
    expect(screen.getByTestId('channel-delete-yes-ig1')).toBeDisabled();
    expect(deleteChannel).not.toHaveBeenCalled();
  });

  it('a refused delete stays on the confirmation, in words, and refreshes nothing', async () => {
    const { user, dialog } = await openDialog();
    deleteChannel.mockResolvedValue({ ok: false, reason: 'unavailable' });
    await user.click(within(dialog).getByTestId('channel-delete-yes-ig1'));
    expect(await within(dialog).findByTestId('channel-delete-failed-ig1')).toHaveTextContent(
      "The channel wasn't deleted. Try again in a moment.",
    );
    expect(deleteChannel).toHaveBeenCalledTimes(1);
    expect(deleteChannel).toHaveBeenCalledWith('ig1');
    expect(within(dialog).queryByTestId('channel-delete-status-ig1')).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('★★ after Delete, the dialog follows the purge to the end', () => {
  it('counts the conversations up, then says the channel and its conversations were deleted', async () => {
    const { dialog } = await startPurge();
    const status = within(dialog).getByTestId('channel-delete-status-ig1');
    expect(status).toHaveTextContent('Deleting conversations: 0 of 12');
    readChannelPurge.mockResolvedValue(
      job('active', { phase: 'conversations', done: 5, total: 12 }),
    );
    await tick();
    expect(readChannelPurge).toHaveBeenCalledWith('job-1');
    expect(status).toHaveTextContent('Deleting conversations: 5 of 12');
    readChannelPurge.mockResolvedValue(job('completed', { phase: 'done', done: 12, total: 12 }));
    await tick();
    expect(status).toHaveTextContent('The channel and its conversations were deleted.');
    const calls = readChannelPurge.mock.calls.length;
    await tick();
    expect(readChannelPurge.mock.calls.length).toBe(calls);
  });

  it('the people phase is not counted as conversations', async () => {
    const { dialog } = await startPurge();
    readChannelPurge.mockResolvedValue(job('active', { phase: 'contacts', done: 1, total: 3 }));
    await tick();
    expect(within(dialog).getByTestId('channel-delete-status-ig1')).toHaveTextContent(
      'Deleting conversations: 12 of 12',
    );
  });

  it('a purge that finally failed says so', async () => {
    const { dialog } = await startPurge();
    readChannelPurge.mockResolvedValue(
      job('failed', { phase: 'conversations', done: 2, total: 12 }),
    );
    await tick();
    expect(within(dialog).getByTestId('channel-delete-status-ig1')).toHaveTextContent(
      'The channel was deleted, but not all of its conversations were.',
    );
  });

  it('a reading that failed is read again, not taken for the purge failing', async () => {
    const { dialog } = await startPurge();
    readChannelPurge.mockResolvedValueOnce({ ok: false, reason: 'failed' });
    await tick();
    readChannelPurge.mockResolvedValue(
      job('active', { phase: 'conversations', done: 7, total: 12 }),
    );
    await tick();
    expect(within(dialog).getByTestId('channel-delete-status-ig1')).toHaveTextContent('7 of 12');
  });

  it('the list is refreshed when the dialog closes, not while it is open, and reading stops', async () => {
    const { dialog } = await startPurge();
    readChannelPurge.mockResolvedValue(
      job('active', { phase: 'conversations', done: 1, total: 12 }),
    );
    await tick();
    expect(refresh).not.toHaveBeenCalled();
    act(() => within(dialog).getByTestId('channel-delete-close-ig1').click());
    expect(refresh).toHaveBeenCalledTimes(1);
    const calls = readChannelPurge.mock.calls.length;
    await tick();
    expect(readChannelPurge.mock.calls.length).toBe(calls);
  });

  it('Cancel before deleting refreshes nothing', async () => {
    const { user, dialog } = await openDialog();
    await user.click(within(dialog).getByText('Cancel'));
    await waitFor(() => expect(screen.queryByTestId('channel-delete-confirm-ig1')).toBeNull());
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('purgeProgress', () => {
  it('no report yet: none of the expected total', () => {
    expect(purgeProgress({ state: 'delayed', progress: null }, 9)).toEqual({ done: 0, total: 9 });
  });
  it('never more done than total', () => {
    expect(
      purgeProgress(
        { state: 'active', progress: { phase: 'conversations', done: 11, total: 10 } },
        10,
      ),
    ).toEqual({ done: 10, total: 10 });
  });
});

describe('the approved copy, in both languages', () => {
  it.each([
    ['he', heChannels.delete],
    ['en', channels.delete],
  ])('%s has every key, and the counts in the sentence', (_lang, block) => {
    expect(Object.keys(block).sort()).toEqual(Object.keys(channels.delete).sort());
    expect(block.what).toContain('{conversations}');
    expect(block.what).toContain('{customers}');
    expect(block.progress).toContain('{done}');
    expect(block.progress).toContain('{total}');
  });
  it('Hebrew reads as approved', () => {
    expect(heChannels.delete.title).toBe('למחוק את {channel}?');
    expect(heChannels.delete.yes).toBe('מחיקת הערוץ');
    expect(heChannels.delete.progress).toBe('מוחקים שיחות: {done} מתוך {total}');
    expect(heChannels.delete.done).toBe('הערוץ והשיחות שלו נמחקו.');
  });
});
