import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import knowledge from '@/i18n/messages/en/knowledge.json';

import type { CannedListResult, CannedWriteResult } from './actions';
import { CannedReplies } from './CannedReplies';

/** Knowledge · Prepared replies. Every write is mocked; none reaches a route. */

const create = vi.hoisted(() => vi.fn<(t: string, b: string) => Promise<CannedWriteResult>>());
const update = vi.hoisted(() =>
  vi.fn<(id: string, t: string, b: string) => Promise<CannedWriteResult>>(),
);
const remove = vi.hoisted(() =>
  vi.fn<(id: string) => Promise<{ ok: true } | { ok: false; reason: 'forbidden' | 'failed' }>>(),
);
vi.mock('./actions', () => ({
  createCannedReply: create,
  updateCannedReply: update,
  deleteCannedReply: remove,
}));
const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const ITEMS = [
  { id: 'r1', title: 'Returns', body: 'Free within 14 days.' },
  { id: 'r2', title: 'Shipping', body: 'Three working days.' },
];
const ok = (canManage: boolean, items = ITEMS): CannedListResult => ({
  ok: true,
  list: { items, canManage },
});

const show = (read: CannedListResult) =>
  render(
    <NextIntlClientProvider locale="en" messages={{ knowledge }}>
      <CannedReplies read={read} />
    </NextIntlClientProvider>,
  );

beforeEach(() => {
  create.mockReset().mockResolvedValue({ ok: true });
  update.mockReset().mockResolvedValue({ ok: true });
  remove.mockReset().mockResolvedValue({ ok: true });
  refresh.mockReset();
});

describe('Knowledge · Prepared replies', () => {
  it('lists every reply with its text', () => {
    show(ok(true));
    expect(screen.getByTestId('canned-row-r1')).toHaveTextContent('Returns');
    expect(screen.getByTestId('canned-row-r1')).toHaveTextContent('Free within 14 days.');
    expect(screen.getByTestId('canned-row-r2')).toBeInTheDocument();
  });

  it('★★ not a manager: no controls, and the reason why', () => {
    show(ok(false));
    expect(screen.getByTestId('canned-read-only')).toHaveTextContent(
      'Only managers can change prepared replies.',
    );
    expect(screen.queryByTestId('canned-add')).toBeNull();
    expect(screen.queryByTestId('canned-edit-r1')).toBeNull();
    expect(screen.queryByTestId('canned-delete-r1')).toBeNull();
  });

  it('★ a manager has no read-only line', () => {
    show(ok(true));
    expect(screen.queryByTestId('canned-read-only')).toBeNull();
  });

  it('★ none yet is said, and a failed read is not "none yet"', async () => {
    const { unmount } = show(ok(true, []));
    expect(screen.getByTestId('canned-empty')).toBeInTheDocument();
    unmount();
    show({ ok: false });
    expect(screen.queryByTestId('canned-empty')).toBeNull();
    expect(screen.getByTestId('canned-unavailable')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(refresh).toHaveBeenCalled();
  });

  it('★★ add: the name and the text go to create, then the page re-reads', async () => {
    const user = userEvent.setup();
    show(ok(true));
    await user.click(screen.getByTestId('canned-add'));
    await user.type(screen.getByLabelText('Short name'), 'Hours');
    await user.type(screen.getByLabelText('The text'), 'Sunday to Thursday, 9 to 17.');
    await user.click(screen.getByTestId('canned-save'));
    expect(create).toHaveBeenCalledWith('Hours', 'Sunday to Thursday, 9 to 17.');
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(screen.queryByTestId('canned-form')).toBeNull();
  });

  it.each([
    ['duplicate', 'A reply with this name already exists.'],
    ['title_required', 'A short name is missing.'],
    ['body_required', 'The text is missing.'],
    ['too_long', 'The text is too long.'],
    ['forbidden', 'Only managers can change prepared replies.'],
    ['failed', 'Not saved. Try again.'],
  ] as const)('★ a refused save (%s) says why and keeps the form', async (reason, words) => {
    create.mockResolvedValueOnce({ ok: false, reason });
    const user = userEvent.setup();
    show(ok(true));
    await user.click(screen.getByTestId('canned-add'));
    await user.type(screen.getByLabelText('Short name'), 'Returns');
    await user.click(screen.getByTestId('canned-save'));
    expect(await screen.findByTestId('canned-refusal')).toHaveTextContent(words);
    expect(screen.getByLabelText('Short name')).toHaveValue('Returns');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('★ edit opens on the reply as it is and saves to that id', async () => {
    const user = userEvent.setup();
    show(ok(true));
    await user.click(screen.getByTestId('canned-edit-r2'));
    expect(screen.getByLabelText('Short name')).toHaveValue('Shipping');
    expect(screen.getByLabelText('The text')).toHaveValue('Three working days.');
    await user.clear(screen.getByLabelText('The text'));
    await user.type(screen.getByLabelText('The text'), 'Two working days.');
    await user.click(screen.getByTestId('canned-save'));
    expect(update).toHaveBeenCalledWith('r2', 'Shipping', 'Two working days.');
    expect(create).not.toHaveBeenCalled();
  });

  it('★★ delete asks first, names the reply, and only the confirm deletes', async () => {
    const user = userEvent.setup();
    show(ok(true));
    await user.click(screen.getByTestId('canned-delete-r1'));
    expect(remove).not.toHaveBeenCalled();
    expect(screen.getByTestId('canned-confirm-r1')).toHaveTextContent('Delete the reply Returns?');
    await user.click(screen.getByTestId('canned-delete-yes-r1'));
    expect(remove).toHaveBeenCalledWith('r1');
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it('★ a failed delete says so and keeps the row', async () => {
    remove.mockResolvedValueOnce({ ok: false, reason: 'failed' });
    const user = userEvent.setup();
    show(ok(true));
    await user.click(screen.getByTestId('canned-delete-r1'));
    await user.click(screen.getByTestId('canned-delete-yes-r1'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not deleted. Try again.');
    expect(screen.getByTestId('canned-row-r1')).toBeInTheDocument();
    expect(refresh).not.toHaveBeenCalled();
  });
});
