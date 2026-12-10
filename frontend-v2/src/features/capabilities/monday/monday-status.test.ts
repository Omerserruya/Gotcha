import { describe, expect, it } from 'vitest';

import type { MondayColumn, MondayOrderStatusConfig } from '@/api/contracts/monday-order-status';

import {
  configOf,
  draftOf,
  moved,
  rowKey,
  statusColumnsOf,
  statusRows,
  withBoard,
  withReveal,
  withWording,
  withoutRow,
} from './monday-status';

const COLUMNS: readonly MondayColumn[] = [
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
  { id: 'kind', title: 'Kind', type: 'dropdown', labels: [{ label: 'Gift', color: null }] },
];

const CONFIG: MondayOrderStatusConfig = {
  boards: [
    {
      boardId: 'b1',
      lookupColumnId: 'phone',
      match: 'phone',
      statusColumnIds: ['stage'],
      groupColumnId: 'order',
      ownerPhoneColumnId: null,
    },
  ],
  statuses: [
    { boardId: 'b1', columnId: 'stage', label: 'Shipped', wording: 'On its way', reveal: true },
    { boardId: 'b1', columnId: 'stage', label: 'Old label', wording: 'x', reveal: true },
  ],
};

const read = (id: string) => (id === 'b1' ? COLUMNS : null);

describe('★★ the status rows', () => {
  it('★ every label of the chosen columns in Monday order, then saved ones Monday no longer has', () => {
    const rows = statusRows(draftOf(CONFIG), CONFIG, read);
    expect(rows.map((r) => [r.label, r.wording, r.reveal, r.gone])).toEqual([
      ['At the printer', '', false, false],
      ['Shipped', 'On its way', true, false],
      ['Old label', 'x', true, true],
    ]);
  });

  it('★★ an unmapped label is hidden (Omer 10.12)', () => {
    const rows = statusRows(draftOf(CONFIG), CONFIG, read);
    expect(rows[0]).toMatchObject({ label: 'At the printer', reveal: false });
  });

  it('a board whose columns are not read yet has no rows, and no "gone" ones', () => {
    expect(statusRows(draftOf(CONFIG), CONFIG, () => null)).toEqual([]);
  });

  it('a removed "gone" row leaves the table and the save', () => {
    const d = withoutRow(draftOf(CONFIG), rowKey('b1', 'stage', 'Old label'));
    const rows = statusRows(d, CONFIG, read);
    expect(rows.map((r) => r.label)).toEqual(['At the printer', 'Shipped']);
    expect(configOf(d, rows).statuses.map((s) => s.label)).toEqual(['At the printer', 'Shipped']);
  });

  it('status and dropdown columns can be worded (Backend 10.12)', () => {
    expect(statusColumnsOf(COLUMNS).map((c) => c.id)).toEqual(['stage', 'kind']);
  });
});

describe('★★ hidden and shown', () => {
  const rowsOf = (d: ReturnType<typeof draftOf>) => statusRows(d, CONFIG, read);

  it('★ the first words show a hidden status; clearing them hides it again', () => {
    let d = draftOf(CONFIG);
    d = withWording(d, rowsOf(d)[0]!, 'Being printed');
    expect(rowsOf(d)[0]).toMatchObject({ wording: 'Being printed', reveal: true });
    d = withWording(d, rowsOf(d)[0]!, '');
    expect(rowsOf(d)[0]).toMatchObject({ wording: '', reveal: false });
  });

  it('★ worded and hidden by the owner stays hidden while the words change', () => {
    let d = draftOf(CONFIG);
    d = withReveal(d, rowsOf(d)[1]!, false);
    d = withWording(d, rowsOf(d)[1]!, 'On its way to you');
    expect(rowsOf(d)[1]).toMatchObject({ reveal: false });
  });

  it('★★ nothing to say is never shown: the switch waits for words', () => {
    const d = draftOf(CONFIG);
    expect(withReveal(d, rowsOf(d)[0]!, true)).toBe(d);
  });

  it('★★ Save sends reveal false for a row without words, so it reads back the same', () => {
    const d = draftOf({
      ...CONFIG,
      statuses: [
        { boardId: 'b1', columnId: 'stage', label: 'Shipped', wording: '  ', reveal: true },
      ],
    });
    const sent = configOf(d, rowsOf(d));
    expect(sent.statuses.find((s) => s.label === 'Shipped')).toEqual({
      boardId: 'b1',
      columnId: 'stage',
      label: 'Shipped',
      wording: '',
      reveal: false,
    });
  });
});

describe('★ boards', () => {
  it('a new board is added last with nothing chosen; adding it twice does nothing', () => {
    const d = withBoard(draftOf(CONFIG), 'b2');
    expect(d.boards.map((b) => b.boardId)).toEqual(['b1', 'b2']);
    expect(d.boards[1]).toEqual({
      boardId: 'b2',
      lookupColumnId: null,
      match: 'exact',
      statusColumnIds: [],
      groupColumnId: null,
      ownerPhoneColumnId: null,
    });
    expect(withBoard(d, 'b2')).toBe(d);
  });

  it('★ the search order moves, and Save keeps it; the ends do not move', () => {
    const d = withBoard(withBoard(draftOf(CONFIG), 'b2'), 'b3');
    const up = moved(d, 'b3', -1);
    expect(configOf(up, []).boards.map((b) => b.boardId)).toEqual(['b1', 'b3', 'b2']);
    expect(moved(d, 'b1', -1)).toBe(d);
    expect(moved(d, 'b3', 1)).toBe(d);
  });

  it('a board keeps its group and owner-phone columns through Save', () => {
    expect(configOf(draftOf(CONFIG), []).boards[0]).toMatchObject({
      groupColumnId: 'order',
      ownerPhoneColumnId: null,
    });
  });
});
