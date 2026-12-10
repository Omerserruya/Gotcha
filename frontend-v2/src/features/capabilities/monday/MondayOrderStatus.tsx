'use client';

import { ArrowDown, ArrowUp } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  MONDAY_MATCHES,
  type MondayBoard,
  type MondayColumn,
  type MondayOrderStatusConfig,
} from '@/api/contracts/monday-order-status';
import { Button } from '@/design-system/primitives/button/Button';
import { typedDir } from '@/lib/typed-dir';

import {
  readMondayBoards,
  readMondayColumns,
  readMondaySetup,
  saveMondaySetup,
  type MondayReadRefusal,
} from './monday-status-actions';
import {
  configOf,
  draftOf,
  moved,
  phoneColumnsOf,
  statusColumnsOf,
  statusRows,
  withBoard,
  withBoardEdit,
  withoutBoard,
  withoutRow,
  withReveal,
  withWording,
  type BoardDraft,
  type SetupDraft,
  type StatusRow,
} from './monday-status';
import styles from './MondayOrderStatus.module.css';

/**
 * Monday order status, on Monday's page in Capabilities (item A, Omer 10.12).
 * No frame: Supervisor accepted the spec of 10.12, in 14b's vocabulary (a
 * section card, labelled rows, Save and Cancel at the foot).
 *
 * ★ Every state that stops the setup says what fixes it, in place: not
 *   connected (the page's Connect card is above), no boards, a board with no
 *   status column, a failed read. A refused token is the Reconnect card's.
 */

type ColumnsLoad = 'loading' | 'failed' | readonly MondayColumn[];

type Load =
  | { readonly state: 'loading' }
  | { readonly state: 'refused'; readonly reason: MondayReadRefusal }
  | {
      readonly state: 'ready';
      readonly config: MondayOrderStatusConfig | null;
      readonly canManage: boolean;
      readonly boards: readonly MondayBoard[] | 'failed';
    };

/** Backend's limits (b5d00980f): more is a 422, so the screen stops first. */
export const MAX_BOARDS = 5;
export const MAX_STATUS_COLUMNS = 3;
export const WORDING_MAX = 300;

/** Monday's colours are hex; anything else is not drawn. */
const COLOUR = /^#[0-9a-f]{3,8}$/i;

export function MondayOrderStatus({ connected }: { readonly connected: boolean }) {
  if (!connected) return <NotConnected />;
  return <Setup />;
}

/** Not connected: the page's Connect card above is the fix; nothing is asked of the API. */
function NotConnected() {
  const t = useTranslations('capabilities.mondayStatus');
  return (
    <section className={styles.card} data-testid="monday-status">
      <Head />
      <p className={styles.note} data-testid="monday-status-not-connected">
        {t('notConnected')}
      </p>
    </section>
  );
}

function Setup() {
  const t = useTranslations('capabilities.mondayStatus');
  const tc = useTranslations('common.actions');
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [columns, setColumns] = useState<Readonly<Record<string, ColumnsLoad>>>({});
  const [draft, setDraft] = useState<SetupDraft>(draftOf(null));
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [said, setSaid] = useState<'saved' | 'saveFailed' | 'readOnly' | null>(null);

  const readColumns = useCallback((boardId: string) => {
    setColumns((now) => ({ ...now, [boardId]: 'loading' }));
    void readMondayColumns(boardId).then((answer) =>
      setColumns((now) => ({ ...now, [boardId]: answer.ok ? answer.columns : 'failed' })),
    );
  }, []);

  /** The reads; every state change is in their answer, never in the call (an effect calls it). */
  const fetchAll = useCallback(() => {
    void Promise.all([readMondaySetup(), readMondayBoards()]).then(([setup, boards]) => {
      if (!setup.ok) {
        setLoad({ state: 'refused', reason: setup.reason });
        return;
      }
      if (!boards.ok && boards.reason !== 'failed') {
        setLoad({ state: 'refused', reason: boards.reason });
        return;
      }
      setLoad({
        state: 'ready',
        config: setup.read.config,
        canManage: setup.read.canManage,
        boards: boards.ok ? boards.boards : 'failed',
      });
      setDraft(draftOf(setup.read.config));
      setTouched(false);
      for (const b of setup.read.config?.boards ?? []) readColumns(b.boardId);
    });
  }, [readColumns]);

  const readAll = () => {
    setLoad({ state: 'loading' });
    fetchAll();
  };

  useEffect(() => {
    fetchAll();
  }, [fetchAll]);

  const config = load.state === 'ready' ? load.config : null;
  const columnsOf = useCallback(
    (boardId: string) => {
      const c = columns[boardId];
      return Array.isArray(c) ? (c as readonly MondayColumn[]) : null;
    },
    [columns],
  );
  const rows = useMemo(() => statusRows(draft, config, columnsOf), [draft, config, columnsOf]);

  if (load.state === 'loading') {
    return (
      <section className={styles.card} aria-busy="true" data-testid="monday-status">
        <Head />
      </section>
    );
  }

  if (load.state === 'refused') {
    // A refused token: the Reconnect card above is the fix, and says so.
    if (load.reason === 'needs_reconnect') return null;
    return (
      <section className={styles.card} data-testid="monday-status">
        <Head />
        {load.reason === 'not_connected' ? (
          <p className={styles.note} data-testid="monday-status-not-connected">
            {t('notConnected')}
          </p>
        ) : (
          <p className={styles.note} data-testid="monday-status-failed">
            {t('failed')}{' '}
            <button type="button" className={styles.link} onClick={readAll}>
              {tc('retry')}
            </button>
          </p>
        )}
      </section>
    );
  }

  const { canManage } = load;
  const boards = load.boards;
  const nameOf = (id: string) =>
    (boards === 'failed' ? undefined : boards.find((b) => b.id === id))?.name ?? id;
  const edit = (next: SetupDraft) => {
    setDraft(next);
    setTouched(true);
    setSaid(null);
  };
  const addable =
    boards === 'failed' ? [] : boards.filter((b) => !draft.boards.some((d) => d.boardId === b.id));

  // Backend refuses a board without a lookup column or a status column.
  const incomplete = draft.boards.some(
    (b) => b.lookupColumnId === null || b.statusColumnIds.length === 0,
  );

  const save = async () => {
    setSaving(true);
    const answer = await saveMondaySetup(configOf(draft, rows));
    setSaving(false);
    if (answer.ok) {
      setLoad({ ...load, config: answer.config });
      setDraft(draftOf(answer.config));
      setTouched(false);
      setSaid('saved');
      return;
    }
    setSaid(answer.reason === 'forbidden' ? 'readOnly' : 'saveFailed');
  };

  return (
    <section className={styles.card} data-testid="monday-status">
      <Head />
      {config === null && !touched ? (
        <p className={styles.note} data-testid="monday-status-not-set-up">
          {t('notSetUp')}
        </p>
      ) : null}
      {!canManage ? (
        <p className={styles.note} data-testid="monday-status-read-only">
          {t('readOnly')}
        </p>
      ) : null}

      <fieldset className={styles.part} disabled={!canManage}>
        <legend className={styles.partTitle}>{t('boards.title')}</legend>
        <p className={styles.help}>{t('boards.help')}</p>

        {boards === 'failed' ? (
          <p className={styles.note} data-testid="monday-status-boards-failed">
            {t('failed')}{' '}
            <button type="button" className={styles.link} onClick={readAll}>
              {tc('retry')}
            </button>
          </p>
        ) : boards.length === 0 ? (
          <p className={styles.note} data-testid="monday-status-no-boards">
            {t('noBoards')}{' '}
            <button type="button" className={styles.link} onClick={readAll}>
              {t('checkAgain')}
            </button>
          </p>
        ) : null}

        <ol className={styles.boards}>
          {draft.boards.map((board, index) => (
            <BoardCard
              key={board.boardId}
              board={board}
              name={nameOf(board.boardId)}
              first={index === 0}
              last={index === draft.boards.length - 1}
              columns={columns[board.boardId] ?? 'loading'}
              onRead={() => readColumns(board.boardId)}
              onEdit={(change) => edit(withBoardEdit(draft, board.boardId, change))}
              onMove={(by) => edit(moved(draft, board.boardId, by))}
              onRemove={() => edit(withoutBoard(draft, board.boardId))}
            />
          ))}
        </ol>

        {draft.boards.length >= MAX_BOARDS ? (
          <p className={styles.help} data-testid="monday-status-max-boards">
            {t('boards.max')}
          </p>
        ) : addable.length > 0 ? (
          <label className={styles.add}>
            <span className={styles.visuallyHidden}>{t('boards.add')}</span>
            <select
              className={styles.select}
              value=""
              data-testid="monday-status-add-board"
              onChange={(event) => {
                const id = event.target.value;
                if (!id) return;
                edit(withBoard(draft, id));
                readColumns(id);
              }}
            >
              <option value="">{t('boards.add')}</option>
              {addable.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.workspaceName ? `${b.name} · ${b.workspaceName}` : b.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </fieldset>

      {rows.length > 0 ? (
        <fieldset className={styles.part} disabled={!canManage}>
          <legend className={styles.partTitle}>{t('table.title')}</legend>
          <p className={styles.help}>{t('table.hideHelp')}</p>
          {draft.boards.map((board) => {
            const mine = rows.filter((r) => r.boardId === board.boardId);
            if (mine.length === 0) return null;
            return (
              <div key={board.boardId} className={styles.group}>
                <h4 className={styles.groupTitle}>{nameOf(board.boardId)}</h4>
                <div className={styles.table} role="table" aria-label={t('table.title')}>
                  <div className={styles.tableHead} role="row">
                    <span role="columnheader">{t('table.label')}</span>
                    <span role="columnheader">{t('table.wording')}</span>
                    <span role="columnheader">{t('table.hide')}</span>
                  </div>
                  {mine.map((row) => (
                    <WordingRow
                      key={row.key}
                      row={row}
                      onWording={(text) => edit(withWording(draft, row, text))}
                      onHide={(hide) => edit(withReveal(draft, row, !hide))}
                      onRemove={() => edit(withoutRow(draft, row.key))}
                    />
                  ))}
                </div>
              </div>
            );
          })}
        </fieldset>
      ) : null}

      {canManage ? (
        <div className={styles.foot}>
          <Button
            variant="primary"
            disabled={!touched || saving || incomplete}
            data-testid="monday-status-save"
            onClick={() => void save()}
          >
            {tc('save')}
          </Button>
          <Button
            variant="ghost"
            disabled={!touched || saving}
            data-testid="monday-status-cancel"
            onClick={() => {
              setDraft(draftOf(config));
              setTouched(false);
              setSaid(null);
            }}
          >
            {tc('cancel')}
          </Button>
          {touched && incomplete ? (
            <span className={styles.help} data-testid="monday-status-needs-setup">
              {t('needsSetup')}
            </span>
          ) : null}
          {said ? (
            <span
              className={said === 'saved' ? styles.said : styles.saidBad}
              role="status"
              data-testid={`monday-status-${said}`}
            >
              {t(said)}
            </span>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function Head() {
  const t = useTranslations('capabilities.mondayStatus');
  return (
    <header className={styles.head}>
      <h3 className={styles.title}>{t('title')}</h3>
      <p className={styles.intro}>{t('intro')}</p>
    </header>
  );
}

function BoardCard({
  board,
  name,
  first,
  last,
  columns,
  onRead,
  onEdit,
  onMove,
  onRemove,
}: {
  readonly board: BoardDraft;
  readonly name: string;
  readonly first: boolean;
  readonly last: boolean;
  readonly columns: ColumnsLoad;
  readonly onRead: () => void;
  readonly onEdit: (change: Partial<Omit<BoardDraft, 'boardId'>>) => void;
  readonly onMove: (by: -1 | 1) => void;
  readonly onRemove: () => void;
}) {
  const t = useTranslations('capabilities.mondayStatus');
  const tc = useTranslations('common.actions');
  const id = `monday-board-${board.boardId}`;
  const statusColumns = Array.isArray(columns) ? statusColumnsOf(columns) : [];
  const phones = Array.isArray(columns) ? phoneColumnsOf(columns) : [];

  return (
    <li className={styles.board} data-testid={id}>
      <div className={styles.boardHead}>
        <span className={styles.boardName}>{name}</span>
        <span className={styles.boardTools}>
          <button
            type="button"
            className={styles.icon}
            aria-label={t('boards.up')}
            disabled={first}
            onClick={() => onMove(-1)}
          >
            <ArrowUp size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={styles.icon}
            aria-label={t('boards.down')}
            disabled={last}
            onClick={() => onMove(1)}
          >
            <ArrowDown size={15} aria-hidden="true" />
          </button>
          <button type="button" className={styles.link} onClick={onRemove}>
            {t('boards.remove')}
          </button>
        </span>
      </div>

      {columns === 'loading' ? null : columns === 'failed' ? (
        <p className={styles.note} data-testid={`${id}-failed`}>
          {t('failed')}{' '}
          <button type="button" className={styles.link} onClick={onRead}>
            {tc('retry')}
          </button>
        </p>
      ) : (
        <div className={styles.fields}>
          <label className={styles.field}>
            <span className={styles.label}>{t('lookup')}</span>
            <select
              className={styles.select}
              value={board.lookupColumnId ?? ''}
              data-testid={`${id}-lookup`}
              onChange={(e) => onEdit({ lookupColumnId: e.target.value || null })}
            >
              <option value="" disabled>
                {' '}
              </option>
              {columns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.field}>
            <span className={styles.label}>{t('match')}</span>
            <select
              className={styles.select}
              value={board.match}
              data-testid={`${id}-match`}
              onChange={(e) =>
                onEdit({ match: MONDAY_MATCHES.find((m) => m === e.target.value) ?? 'exact' })
              }
            >
              {MONDAY_MATCHES.map((m) => (
                <option key={m} value={m}>
                  {t(`matchOption.${m}`)}
                </option>
              ))}
            </select>
          </label>

          <div className={styles.field} role="group" aria-labelledby={`${id}-status-label`}>
            <span className={styles.label} id={`${id}-status-label`}>
              {t('statusColumns')}
            </span>
            {statusColumns.length === 0 ? (
              <p className={styles.note} data-testid={`${id}-no-status`}>
                {t('noStatusColumn')}{' '}
                <button type="button" className={styles.link} onClick={onRead}>
                  {t('checkAgain')}
                </button>
              </p>
            ) : (
              statusColumns.map((c) => (
                <label key={c.id} className={styles.choice}>
                  <input
                    type="checkbox"
                    checked={board.statusColumnIds.includes(c.id)}
                    disabled={
                      !board.statusColumnIds.includes(c.id) &&
                      board.statusColumnIds.length >= MAX_STATUS_COLUMNS
                    }
                    data-testid={`${id}-status-${c.id}`}
                    onChange={(e) =>
                      onEdit({
                        statusColumnIds: e.target.checked
                          ? [...board.statusColumnIds, c.id]
                          : board.statusColumnIds.filter((s) => s !== c.id),
                      })
                    }
                  />
                  {c.title}
                </label>
              ))
            )}
          </div>

          <label className={styles.field}>
            <span className={styles.label}>{t('board.group')}</span>
            <select
              className={styles.select}
              value={board.groupColumnId ?? ''}
              data-testid={`${id}-group`}
              onChange={(e) => onEdit({ groupColumnId: e.target.value || null })}
            >
              <option value="">{t('board.groupDefault')}</option>
              {columns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title}
                </option>
              ))}
            </select>
            <span className={styles.help}>{t('board.groupHelp')}</span>
          </label>

          <label className={styles.field}>
            <span className={styles.label}>{t('board.ownerPhone')}</span>
            <select
              className={styles.select}
              value={board.ownerPhoneColumnId ?? ''}
              data-testid={`${id}-owner-phone`}
              onChange={(e) => onEdit({ ownerPhoneColumnId: e.target.value || null })}
            >
              <option value="">{t('board.ownerPhoneNone')}</option>
              {phones.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title}
                </option>
              ))}
            </select>
            <span className={styles.help}>{t('board.ownerPhoneHelp')}</span>
          </label>
        </div>
      )}
    </li>
  );
}

function WordingRow({
  row,
  onWording,
  onHide,
  onRemove,
}: {
  readonly row: StatusRow;
  readonly onWording: (text: string) => void;
  readonly onHide: (hide: boolean) => void;
  readonly onRemove: () => void;
}) {
  const t = useTranslations('capabilities.mondayStatus');
  const empty = row.wording.trim() === '';
  const testid = `monday-row-${row.columnId}-${row.label}`;
  return (
    <div className={styles.row} role="row" data-testid={testid} data-gone={row.gone || undefined}>
      <span className={styles.labelCell} role="cell">
        <span
          className={styles.dot}
          style={row.color && COLOUR.test(row.color) ? { backgroundColor: row.color } : undefined}
          aria-hidden="true"
        />
        <bdi>{row.label}</bdi>
        {row.gone ? (
          <span className={styles.gone} data-testid={`${testid}-gone`}>
            {t('table.gone')}
          </span>
        ) : null}
      </span>
      <span role="cell" className={styles.wordingCell}>
        <input
          className={styles.input}
          value={row.wording}
          dir={typedDir(row.wording)}
          maxLength={WORDING_MAX}
          placeholder={t('table.placeholder')}
          aria-label={`${t('table.wording')}: ${row.label}`}
          data-testid={`${testid}-wording`}
          onChange={(e) => onWording(e.target.value)}
        />
      </span>
      <span role="cell" className={styles.hideCell}>
        <label className={styles.switchLabel}>
          <span className={styles.phoneOnly}>{t('table.hide')}</span>
          <input
            type="checkbox"
            role="switch"
            className={styles.switch}
            checked={!row.reveal}
            // No words: always hidden (it reads back so); the switch waits for words.
            disabled={empty}
            aria-label={`${t('table.hide')}: ${row.label}`}
            aria-describedby={empty ? `${testid}-needs` : undefined}
            data-testid={`${testid}-hide`}
            onChange={(e) => onHide(e.target.checked)}
          />
        </label>
        {empty ? (
          <span className={styles.help} id={`${testid}-needs`}>
            {t('table.needsWords')}
          </span>
        ) : null}
        {row.gone ? (
          <button
            type="button"
            className={styles.link}
            onClick={onRemove}
            data-testid={`${testid}-remove`}
          >
            {t('boards.remove')}
          </button>
        ) : null}
      </span>
    </div>
  );
}
