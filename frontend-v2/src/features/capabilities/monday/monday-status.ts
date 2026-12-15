import type {
  MondayColumn,
  MondayMatch,
  MondayOrderStatusConfig,
} from '@/api/contracts/monday-order-status';

/**
 * The setup as the screen edits it, pure. A status row is keyed by board,
 * column and label; the labels come from Monday, the words from the setup.
 */

export interface BoardDraft {
  readonly boardId: string;
  readonly lookupColumnId: string | null;
  readonly match: MondayMatch;
  readonly statusColumnIds: readonly string[];
  readonly groupColumnId: string | null;
  readonly ownerPhoneColumnId: string | null;
}

export interface WordingDraft {
  readonly wording: string;
  readonly reveal: boolean;
}

export interface SetupDraft {
  readonly boards: readonly BoardDraft[];
  /** By `rowKey`. A label with no entry is hidden with no words. */
  readonly words: Readonly<Record<string, WordingDraft>>;
  /** Saved labels Monday no longer has, removed by the owner. */
  readonly dropped: readonly string[];
}

export const rowKey = (boardId: string, columnId: string, label: string) =>
  JSON.stringify([boardId, columnId, label]);

export function draftOf(config: MondayOrderStatusConfig | null): SetupDraft {
  const words: Record<string, WordingDraft> = {};
  for (const s of config?.statuses ?? []) {
    words[rowKey(s.boardId, s.columnId, s.label)] = { wording: s.wording, reveal: s.reveal };
  }
  return {
    boards: (config?.boards ?? []).map((b) => ({ ...b })),
    words,
    dropped: [],
  };
}

export interface StatusRow {
  readonly key: string;
  readonly boardId: string;
  readonly columnId: string;
  readonly label: string;
  readonly color: string | null;
  readonly wording: string;
  readonly reveal: boolean;
  /** Saved, and Monday no longer has it. */
  readonly gone: boolean;
}

/**
 * Every label of every chosen status column, in Monday's order, then the
 * saved ones Monday no longer has. A board whose columns are not read yet
 * has no rows (and no "gone" ones: unread is not absent).
 */
export function statusRows(
  draft: SetupDraft,
  config: MondayOrderStatusConfig | null,
  columnsOf: (boardId: string) => readonly MondayColumn[] | null,
): StatusRow[] {
  const rows: StatusRow[] = [];
  for (const board of draft.boards) {
    const columns = columnsOf(board.boardId);
    if (columns === null) continue;
    const seen = new Set<string>();
    for (const columnId of board.statusColumnIds) {
      const column = columns.find((c) => c.id === columnId);
      for (const l of column?.labels ?? []) {
        const key = rowKey(board.boardId, columnId, l.label);
        seen.add(key);
        const w = draft.words[key];
        rows.push({
          key,
          boardId: board.boardId,
          columnId,
          label: l.label,
          color: l.color,
          wording: w?.wording ?? '',
          reveal: w?.reveal ?? false,
          gone: false,
        });
      }
    }
    for (const s of config?.statuses ?? []) {
      const key = rowKey(s.boardId, s.columnId, s.label);
      if (s.boardId !== board.boardId || seen.has(key) || draft.dropped.includes(key)) continue;
      if (!board.statusColumnIds.includes(s.columnId)) continue;
      const w = draft.words[key];
      rows.push({
        key,
        boardId: s.boardId,
        columnId: s.columnId,
        label: s.label,
        color: null,
        wording: w?.wording ?? s.wording,
        reveal: w?.reveal ?? s.reveal,
        gone: true,
      });
    }
  }
  return rows;
}

/**
 * Typing the first words on a hidden status shows it: the owner wrote what
 * to tell. Clearing them hides it again; the switch can hide worded ones.
 */
export function withWording(draft: SetupDraft, row: StatusRow, wording: string): SetupDraft {
  const before = draft.words[row.key] ?? { wording: row.wording, reveal: row.reveal };
  const empty = wording.trim() === '';
  // No words is hidden (it reads back so); first words show it; the switch can hide it again.
  const reveal = empty ? false : before.wording.trim() === '' ? true : before.reveal;
  return { ...draft, words: { ...draft.words, [row.key]: { wording, reveal } } };
}

export function withReveal(draft: SetupDraft, row: StatusRow, reveal: boolean): SetupDraft {
  const before = draft.words[row.key] ?? { wording: row.wording, reveal: row.reveal };
  // Nothing to say is never "shown": the switch stays on until there are words.
  if (reveal && before.wording.trim() === '') return draft;
  return { ...draft, words: { ...draft.words, [row.key]: { ...before, reveal } } };
}

export function withBoard(draft: SetupDraft, boardId: string): SetupDraft {
  if (draft.boards.some((b) => b.boardId === boardId)) return draft;
  return {
    ...draft,
    boards: [
      ...draft.boards,
      {
        boardId,
        lookupColumnId: null,
        match: 'exact',
        statusColumnIds: [],
        groupColumnId: null,
        ownerPhoneColumnId: null,
      },
    ],
  };
}

export function withoutBoard(draft: SetupDraft, boardId: string): SetupDraft {
  return { ...draft, boards: draft.boards.filter((b) => b.boardId !== boardId) };
}

export function moved(draft: SetupDraft, boardId: string, by: -1 | 1): SetupDraft {
  const i = draft.boards.findIndex((b) => b.boardId === boardId);
  const j = i + by;
  if (i < 0 || j < 0 || j >= draft.boards.length) return draft;
  const boards = [...draft.boards];
  [boards[i], boards[j]] = [boards[j]!, boards[i]!];
  return { ...draft, boards };
}

export function withBoardEdit(
  draft: SetupDraft,
  boardId: string,
  edit: Partial<Omit<BoardDraft, 'boardId'>>,
): SetupDraft {
  return {
    ...draft,
    boards: draft.boards.map((b) => (b.boardId === boardId ? { ...b, ...edit } : b)),
  };
}

export function withoutRow(draft: SetupDraft, key: string): SetupDraft {
  return draft.dropped.includes(key) ? draft : { ...draft, dropped: [...draft.dropped, key] };
}

/** What Save sends: every board in order, and every row the screen shows. */
export function configOf(draft: SetupDraft, rows: readonly StatusRow[]): MondayOrderStatusConfig {
  return {
    boards: draft.boards.map((b) => ({ ...b, statusColumnIds: [...b.statusColumnIds] })),
    statuses: rows.map((r) => ({
      boardId: r.boardId,
      columnId: r.columnId,
      label: r.label,
      wording: r.wording.trim(),
      // Shown with no words is stored hidden (Backend 10.12): send what reads back.
      reveal: r.reveal && r.wording.trim() !== '',
    })),
  };
}

/** Columns whose labels can be worded: Monday's `status` and `dropdown` (Backend 10.12). */
export const statusColumnsOf = (columns: readonly MondayColumn[]) =>
  columns.filter((c) => c.type === 'status' || c.type === 'dropdown');

/** Phone columns, for "whose order is it". */
export const phoneColumnsOf = (columns: readonly MondayColumn[]) =>
  columns.filter((c) => c.type === 'phone');
