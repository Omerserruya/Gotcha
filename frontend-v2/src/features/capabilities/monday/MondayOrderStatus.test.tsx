import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { MondayOrderStatusConfig } from '@/api/contracts/monday-order-status';
import capabilities from '@/i18n/messages/en/capabilities.json';
import common from '@/i18n/messages/en/common.json';

import type {
  MondayBoardsResult,
  MondayColumnsResult,
  MondaySaveResult,
  MondaySetupResult,
} from './monday-status-actions';
import { MondayOrderStatus } from './MondayOrderStatus';

/**
 * Item A: Monday order status on Monday's Capabilities page. Every state that
 * stops the setup has its fix in place; Save sends exactly what is shown.
 */

const a = vi.hoisted(() => ({
  setup: vi.fn<() => Promise<MondaySetupResult>>(),
  boards: vi.fn<() => Promise<MondayBoardsResult>>(),
  columns: vi.fn<(id: string) => Promise<MondayColumnsResult>>(),
  save: vi.fn<(c: MondayOrderStatusConfig) => Promise<MondaySaveResult>>(),
}));
vi.mock('./monday-status-actions', () => ({
  readMondaySetup: a.setup,
  readMondayBoards: a.boards,
  readMondayColumns: a.columns,
  saveMondaySetup: a.save,
}));

const t = capabilities.mondayStatus;

const show = (connected = true) =>
  render(
    <NextIntlClientProvider locale="en" messages={{ capabilities, common }}>
      <MondayOrderStatus connected={connected} />
    </NextIntlClientProvider>,
  );

const COLUMNS = [
  { id: 'phone', title: 'Phone', type: 'phone', labels: [] },
  { id: 'order', title: 'Order no', type: 'text', labels: [] },
  {
    id: 'stage',
    title: 'Stage',
    type: 'status',
    labels: [
      { label: 'At the printer', color: '#fdab3d' },
      { label: 'Shipped', color: '#00c875' },
    ],
  },
];

const BOARDS = [
  { id: 'b1', name: 'In progress', workspaceName: null },
  { id: 'b2', name: 'Closed', workspaceName: 'Main' },
];

beforeEach(() => {
  a.setup.mockReset();
  a.setup.mockResolvedValue({ ok: true, read: { config: null, canManage: true } });
  a.boards.mockReset();
  a.boards.mockResolvedValue({ ok: true, boards: BOARDS });
  a.columns.mockReset();
  a.columns.mockResolvedValue({ ok: true, columns: COLUMNS });
  a.save.mockReset();
  a.save.mockImplementation(async (config) => ({ ok: true, config }));
});

describe('★★ what stops the setup, and its fix in place', () => {
  it('★ not connected: says setup opens after connecting, and asks the API nothing', () => {
    show(false);
    expect(screen.getByTestId('monday-status-not-connected')).toHaveTextContent(t.notConnected);
    expect(a.setup).not.toHaveBeenCalled();
    expect(a.boards).not.toHaveBeenCalled();
  });

  it('★ a refused token draws nothing: the Reconnect card above is the fix', async () => {
    a.setup.mockResolvedValue({ ok: false, reason: 'needs_reconnect' });
    const { container } = show();
    await waitFor(() => expect(screen.queryByTestId('monday-status')).toBeNull());
    expect(container).toBeEmptyDOMElement();
  });

  it('★ a failed read says so and reads again on a press', async () => {
    a.setup.mockResolvedValueOnce({ ok: false, reason: 'failed' });
    show();
    const failed = await screen.findByTestId('monday-status-failed');
    expect(failed).toHaveTextContent(t.failed);
    await userEvent.click(within(failed).getByRole('button', { name: 'Try again' }));
    await screen.findByTestId('monday-status-not-set-up');
    expect(a.setup).toHaveBeenCalledTimes(2);
  });

  it('★★ no boards: says so, with Check again', async () => {
    a.boards.mockResolvedValueOnce({ ok: true, boards: [] });
    show();
    const none = await screen.findByTestId('monday-status-no-boards');
    expect(none).toHaveTextContent(t.noBoards);
    await userEvent.click(within(none).getByRole('button', { name: t.checkAgain }));
    await waitFor(() => expect(a.boards).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('monday-status-no-boards')).toBeNull();
  });

  it('★ a board with no status column says so on its card, with Check again', async () => {
    a.columns.mockResolvedValueOnce({ ok: true, columns: COLUMNS.slice(0, 2) });
    show();
    await userEvent.selectOptions(await screen.findByTestId('monday-status-add-board'), 'b1');
    const note = await screen.findByTestId('monday-board-b1-no-status');
    expect(note).toHaveTextContent(t.noStatusColumn);
    await userEvent.click(within(note).getByRole('button', { name: t.checkAgain }));
    await screen.findByTestId('monday-board-b1-status-stage');
  });

  it('not set up yet says what that means for the customer', async () => {
    show();
    expect(await screen.findByTestId('monday-status-not-set-up')).toHaveTextContent(t.notSetUp);
  });

  it('★★ without the permission: read only, and no Save', async () => {
    a.setup.mockResolvedValue({ ok: true, read: { config: null, canManage: false } });
    show();
    expect(await screen.findByTestId('monday-status-read-only')).toHaveTextContent(t.readOnly);
    expect(screen.getByTestId('monday-status-add-board')).toBeDisabled();
    expect(screen.queryByTestId('monday-status-save')).toBeNull();
  });
});

describe('★★ setting it up', () => {
  it('★★ a board, its lookup, match and status column, the wording: Save sends exactly that', async () => {
    const user = userEvent.setup();
    show();
    expect(await screen.findByTestId('monday-status-save')).toBeDisabled();
    await user.selectOptions(screen.getByTestId('monday-status-add-board'), 'b1');
    await user.selectOptions(await screen.findByTestId('monday-board-b1-lookup'), 'phone');
    await user.selectOptions(screen.getByTestId('monday-board-b1-match'), 'phone');
    await user.click(screen.getByTestId('monday-board-b1-status-stage'));
    await user.selectOptions(screen.getByTestId('monday-board-b1-owner-phone'), 'phone');

    const printer = await screen.findByTestId('monday-row-stage-At the printer-hide');
    // Unmapped: hidden, and the switch waits for words.
    expect(printer).toBeChecked();
    expect(printer).toBeDisabled();
    await user.type(screen.getByTestId('monday-row-stage-Shipped-wording'), 'On its way');
    expect(screen.getByTestId('monday-row-stage-Shipped-hide')).not.toBeChecked();

    await user.click(screen.getByTestId('monday-status-save'));
    await screen.findByTestId('monday-status-saved');
    expect(a.save).toHaveBeenCalledWith({
      boards: [
        {
          boardId: 'b1',
          lookupColumnId: 'phone',
          match: 'phone',
          statusColumnIds: ['stage'],
          groupColumnId: null,
          ownerPhoneColumnId: 'phone',
        },
      ],
      statuses: [
        { boardId: 'b1', columnId: 'stage', label: 'At the printer', wording: '', reveal: false },
        { boardId: 'b1', columnId: 'stage', label: 'Shipped', wording: 'On its way', reveal: true },
      ],
    });
    expect(screen.getByTestId('monday-status-save')).toBeDisabled();
  });

  it('★ the owner-phone picker offers only phone columns', async () => {
    show();
    await userEvent.selectOptions(await screen.findByTestId('monday-status-add-board'), 'b1');
    const owner = await screen.findByTestId('monday-board-b1-owner-phone');
    expect(
      within(owner)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual([t.board.ownerPhoneNone, 'Phone']);
  });

  it('★ a failed save keeps everything typed and says nothing was changed', async () => {
    a.save.mockResolvedValueOnce({ ok: false, reason: 'failed' });
    const user = userEvent.setup();
    show();
    await user.selectOptions(await screen.findByTestId('monday-status-add-board'), 'b1');
    await user.selectOptions(await screen.findByTestId('monday-board-b1-lookup'), 'order');
    await user.click(screen.getByTestId('monday-board-b1-status-stage'));
    await user.type(await screen.findByTestId('monday-row-stage-Shipped-wording'), 'Soon');
    await user.click(screen.getByTestId('monday-status-save'));
    expect(await screen.findByTestId('monday-status-saveFailed')).toHaveTextContent(t.saveFailed);
    expect(screen.getByTestId('monday-row-stage-Shipped-wording')).toHaveValue('Soon');
    expect(screen.getByTestId('monday-status-save')).toBeEnabled();
  });

  it('★ a saved label Monday no longer has: marked, and removable', async () => {
    a.setup.mockResolvedValue({
      ok: true,
      read: {
        canManage: true,
        config: {
          boards: [
            {
              boardId: 'b1',
              lookupColumnId: 'order',
              match: 'exact',
              statusColumnIds: ['stage'],
              groupColumnId: null,
              ownerPhoneColumnId: null,
            },
          ],
          statuses: [
            { boardId: 'b1', columnId: 'stage', label: 'Old', wording: 'x', reveal: true },
          ],
        },
      },
    });
    const user = userEvent.setup();
    show();
    expect(await screen.findByTestId('monday-row-stage-Old-gone')).toHaveTextContent(t.table.gone);
    await user.click(screen.getByTestId('monday-row-stage-Old-remove'));
    expect(screen.queryByTestId('monday-row-stage-Old')).toBeNull();
    await user.click(screen.getByTestId('monday-status-save'));
    await waitFor(() => expect(a.save).toHaveBeenCalled());
    expect(a.save.mock.calls[0]![0].statuses.map((s) => s.label)).toEqual([
      'At the printer',
      'Shipped',
    ]);
  });

  it('★★ Save waits until every board has a lookup column and a status column (Backend 422s otherwise)', async () => {
    const user = userEvent.setup();
    show();
    await user.selectOptions(await screen.findByTestId('monday-status-add-board'), 'b1');
    await screen.findByTestId('monday-board-b1-lookup');
    expect(screen.getByTestId('monday-status-save')).toBeDisabled();
    await user.selectOptions(screen.getByTestId('monday-board-b1-lookup'), 'order');
    expect(screen.getByTestId('monday-status-save')).toBeDisabled();
    await user.click(screen.getByTestId('monday-board-b1-status-stage'));
    expect(screen.getByTestId('monday-status-save')).toBeEnabled();
  });

  it('★ at most three status columns a board; the wording stops at 300', async () => {
    const many = [
      ...COLUMNS,
      ...['s2', 's3', 's4'].map((id) => ({ id, title: id, type: 'status', labels: [] })),
    ];
    a.columns.mockResolvedValue({ ok: true, columns: many });
    const user = userEvent.setup();
    show();
    await user.selectOptions(await screen.findByTestId('monday-status-add-board'), 'b1');
    for (const id of ['stage', 's2', 's3']) {
      await user.click(await screen.findByTestId(`monday-board-b1-status-${id}`));
    }
    expect(screen.getByTestId('monday-board-b1-status-s4')).toBeDisabled();
    expect(screen.getByTestId('monday-board-b1-status-s3')).toBeEnabled();
    expect(screen.getByTestId('monday-row-stage-Shipped-wording')).toHaveAttribute(
      'maxlength',
      '300',
    );
  });

  it('★ at five boards, Add gives way to the limit (Backend refuses a sixth)', async () => {
    const six = Array.from({ length: 6 }, (_, i) => ({
      id: `b${i + 1}`,
      name: `Board ${i + 1}`,
      workspaceName: null,
    }));
    a.boards.mockResolvedValue({ ok: true, boards: six });
    const user = userEvent.setup();
    show();
    for (let i = 1; i <= 4; i += 1) {
      await user.selectOptions(await screen.findByTestId('monday-status-add-board'), `b${i}`);
    }
    expect(screen.queryByTestId('monday-status-max-boards')).toBeNull();
    await user.selectOptions(screen.getByTestId('monday-status-add-board'), 'b5');
    expect(await screen.findByTestId('monday-status-max-boards')).toHaveTextContent(t.boards.max);
    expect(screen.queryByTestId('monday-status-add-board')).toBeNull();
  });

  it('★★ while Save waits for a board, it says what is missing', async () => {
    const user = userEvent.setup();
    show();
    await user.selectOptions(await screen.findByTestId('monday-status-add-board'), 'b1');
    expect(await screen.findByTestId('monday-status-needs-setup')).toHaveTextContent(t.needsSetup);
    await user.selectOptions(await screen.findByTestId('monday-board-b1-lookup'), 'order');
    await user.click(screen.getByTestId('monday-board-b1-status-stage'));
    expect(screen.queryByTestId('monday-status-needs-setup')).toBeNull();
  });

  it('Cancel puts back what was saved', async () => {
    const user = userEvent.setup();
    show();
    await user.selectOptions(await screen.findByTestId('monday-status-add-board'), 'b2');
    await screen.findByTestId('monday-board-b2');
    await user.click(screen.getByTestId('monday-status-cancel'));
    expect(screen.queryByTestId('monday-board-b2')).toBeNull();
    expect(a.save).not.toHaveBeenCalled();
  });
});
