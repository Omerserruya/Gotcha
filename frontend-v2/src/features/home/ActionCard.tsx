'use client';

import { useEffect, useEffectEvent, useId, useState, useTransition } from 'react';
import { useLocale } from 'next-intl';

import type { ActionBlock, ActionField, ActionState } from '@/api/contracts/assistant-threads';
import { Loader } from '@/design-system/primitives/loader/Loader';
import { Link } from '@/i18n/navigation';

import {
  decideAction,
  MAX_REPLY_TEXT,
  readAction,
  type ActionDecisionBody,
} from './action-decision';
import styles from './HomeConversation.module.css';
import { useTurnLang, useTurnTranslations } from './turn-words';

/** How often a running action is read again, and how many times (learning can take minutes). */
export const RUNNING_POLL_MS = 5000;
export const RUNNING_POLL_LIMIT = 120;

type Said = 'forbidden' | 'decided' | 'expired' | 'mismatch' | 'unsendable' | 'requestFailed';

/** Where a finished action's result opens, by what it made. */
export function resultHref(action: ActionBlock): string | null {
  const result = action.result;
  if (!result || !('targetType' in result)) return null;
  if (result.linkPath) return result.linkPath;
  switch (result.targetType) {
    case 'rule':
      return '/studio/employees';
    case 'knowledge_document':
      return '/studio/knowledge';
    case 'business_hours':
      return '/settings/workspace';
    case 'learning_run':
      return '/studio/learning';
    default:
      return null;
  }
}

/** `YYYY-MM-DD` as a date in the turn's language: the day itself, never shifted by a zone. */
function dayOf(value: string, locale: string): string {
  const at = Date.parse(`${value.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(at)) return value;
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(at);
}

/** Before and after, one row per field, in the order the server gave `after`. */
export function changeRows(
  before: readonly ActionField[],
  after: readonly ActionField[],
): readonly { key: string; label: string; before: string | null; after: string | null }[] {
  const was = new Map(before.map((f) => [f.key, f]));
  const rows = after.map((f) => ({
    key: f.key,
    label: f.label || was.get(f.key)?.label || f.key,
    before: was.get(f.key)?.value ?? null,
    after: f.value,
  }));
  const gone = before
    .filter((f) => !after.some((a) => a.key === f.key))
    .map((f) => ({ key: f.key, label: f.label || f.key, before: f.value, after: null }));
  return [...rows, ...gone];
}

/**
 * ★★ The Command Center's action card (Omer, 29.11; the first card approved as
 * mocked, the family built in its style for his look on dev).
 *
 * When the assistant proposes an action, its answer ends with this card,
 * inside the conversation. Nothing goes to Approvals: "לאשר" runs it through
 * Backend's own route, whose compare on the block's state means it never runs
 * twice. A second press, or a decision in another tab, comes back as the
 * block's current state, and the card shows that.
 *
 * One card, four faces, chosen by the server's `presentation`:
 *   write        what will change: before and after, or the new item's fields
 *   reply        the exact message, to whom, the conversation; editable first
 *   connect      "לחבר עכשיו" goes to the app's own connect screen; no
 *                decision is posted, and the card reads itself again on return
 *   destructive  the word typed exactly before "לאשר" can be pressed
 * ★ Declined stays in the conversation, greyed, "בוטל." (Omer).
 * ★ A long action (learning from replies) reads itself again until it is done:
 *   its final block can arrive after the run's stream has closed.
 */
export function ActionCard({
  action,
  threadId,
  messageId,
}: {
  readonly action: ActionBlock;
  readonly threadId: string | null;
  readonly messageId: string | null;
}) {
  const t = useTurnTranslations('home.conversation.action');
  const headId = useId();
  /*
   * What this card learned since the thread was read. It holds only while the
   * thread still says what it said then: a newer block (an `action` event, a
   * re-read) wins.
   */
  const [learned, setLearned] = useState<{
    readonly over: ActionState;
    readonly block: ActionBlock;
  } | null>(null);
  const block = learned && learned.over === action.state ? learned.block : action;
  const learn = (next: ActionBlock) => setLearned({ over: action.state, block: next });
  // A read that lands later learns against the thread as it is then.
  const onRead = useEffectEvent((next: ActionBlock) => learn(next));
  const [said, setSaid] = useState<Said | null>(null);
  const [typed, setTyped] = useState('');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(block.details.text ?? '');
  const [isPending, startTransition] = useTransition();
  const state = block.state;
  const actionId = block.actionId;

  // Running: read again until it is not, within a bound.
  useEffect(() => {
    if (state !== 'running' || !threadId || !messageId) return;
    let reads = 0;
    const timer = window.setInterval(() => {
      reads += 1;
      if (reads > RUNNING_POLL_LIMIT) {
        window.clearInterval(timer);
        return;
      }
      void readAction(threadId, messageId, actionId).then((next) => {
        if (next && next.state !== 'running') onRead(next);
      });
    }, RUNNING_POLL_MS);
    return () => window.clearInterval(timer);
  }, [state, threadId, messageId, actionId]);

  // Proposed: back in this tab (a connect screen, another tab's decision), read again.
  useEffect(() => {
    if (state !== 'proposed' || !threadId || !messageId) return;
    const reread = () => {
      if (document.visibilityState !== 'visible') return;
      void readAction(threadId, messageId, actionId).then((next) => {
        if (next && next.state !== 'proposed') onRead(next);
      });
    };
    window.addEventListener('focus', reread);
    document.addEventListener('visibilitychange', reread);
    return () => {
      window.removeEventListener('focus', reread);
      document.removeEventListener('visibilitychange', reread);
    };
  }, [state, threadId, messageId, actionId]);

  const presentation = block.presentation;
  const word = block.confirmWord ?? '';
  const original = block.details.text ?? '';
  const draftProblem = presentation === 'reply' && editing && draft.trim() === '';

  const decide = (body: ActionDecisionBody) => {
    if (!threadId || !messageId) return;
    setSaid(null);
    startTransition(async () => {
      const result = await decideAction(threadId, messageId, actionId, body);
      if (result.block) learn(result.block);
      if (result.ok) return;
      setSaid(result.reason === 'failed' ? 'requestFailed' : result.reason);
    });
  };
  const confirm = () =>
    decide(
      presentation === 'destructive'
        ? { decision: 'confirm', confirmText: typed }
        : presentation === 'reply' && editing && draft !== original
          ? { decision: 'confirm', text: draft }
          : { decision: 'confirm' },
    );

  const offer =
    state === 'proposed' && said !== 'forbidden' && threadId !== null && messageId !== null;
  // A destructive action with no word from the server cannot be confirmed here.
  const canConfirm =
    !isPending &&
    !draftProblem &&
    (presentation !== 'destructive' || (word !== '' && typed === word));

  return (
    <section
      className={styles.action}
      data-state={state}
      data-presentation={presentation}
      aria-labelledby={headId}
      data-testid={`action-${actionId}`}
    >
      <h3 className={styles.blockTitle} id={headId} data-testid="action-title">
        <bdi dir="auto">{block.summary || t('title')}</bdi>
      </h3>

      <ActionBody block={block} editing={offer && editing} draft={draft} onDraft={setDraft} />

      {offer && presentation === 'destructive' && word ? (
        <label className={styles.actionType}>
          <span>{t('destructive.ask', { word })}</span>
          <input
            type="text"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            dir="auto"
            data-testid="action-typed"
          />
        </label>
      ) : null}

      {offer ? (
        <p className={styles.proposalActions}>
          {presentation === 'connect' ? (
            block.details.connectPath ? (
              <Link
                href={block.details.connectPath}
                className={styles.proposalGo}
                data-testid="action-connect"
              >
                {t('connect.go')}
              </Link>
            ) : null
          ) : (
            <button
              type="button"
              className={presentation === 'destructive' ? styles.actionDanger : styles.proposalGo}
              disabled={!canConfirm}
              data-testid="action-confirm"
              onClick={confirm}
            >
              {t('confirm')}
            </button>
          )}
          {presentation === 'reply' && !editing ? (
            <button
              type="button"
              className={styles.proposalQuiet}
              disabled={isPending}
              data-testid="action-edit"
              onClick={() => setEditing(true)}
            >
              {t('reply.edit')}
            </button>
          ) : null}
          <button
            type="button"
            className={styles.proposalQuiet}
            disabled={isPending}
            data-testid="action-decline"
            onClick={() => decide({ decision: 'decline' })}
          >
            {t('decline')}
          </button>
        </p>
      ) : null}

      <ActionStatus block={block} />

      {said ? (
        <p className={styles.problem} role="alert" data-testid="action-said" data-said={said}>
          {t(`said.${said}`)}
        </p>
      ) : null}
    </section>
  );
}

function ActionBody({
  block,
  editing,
  draft,
  onDraft,
}: {
  readonly block: ActionBlock;
  readonly editing: boolean;
  readonly draft: string;
  readonly onDraft: (text: string) => void;
}) {
  const t = useTurnTranslations('home.conversation.action');
  const pageLocale = useLocale();
  const locale = useTurnLang() ?? pageLocale;
  const d = block.details;
  return (
    <>
      {d.dateFrom && d.dateTo ? (
        <p className={styles.blockMeta} data-testid="action-range">
          {t('range', { from: dayOf(d.dateFrom, locale), to: dayOf(d.dateTo, locale) })}
        </p>
      ) : null}

      {block.presentation === 'write' || block.presentation === 'destructive' ? (
        d.before === null ? (
          d.after.length > 0 ? (
            <dl className={styles.fields} data-testid="action-new">
              {d.after.map((field) => (
                <div key={field.key} className={styles.field}>
                  <dt>{field.label}</dt>
                  <dd>
                    <bdi dir="auto" className={styles.actionValue}>
                      {field.value}
                    </bdi>
                  </dd>
                </div>
              ))}
            </dl>
          ) : null
        ) : (
          <table className={styles.actionChanges} data-testid="action-changes">
            <thead>
              <tr>
                <td />
                <th scope="col">{t('write.before')}</th>
                <th scope="col">{t('write.after')}</th>
              </tr>
            </thead>
            <tbody>
              {changeRows(d.before, d.after).map((row) => (
                <tr key={row.key} data-changed={row.before !== row.after ? '' : undefined}>
                  <th scope="row">
                    <bdi dir="auto">{row.label}</bdi>
                  </th>
                  <td>
                    <bdi dir="auto">{row.before ?? t('write.unset')}</bdi>
                  </td>
                  <td>
                    <bdi dir="auto">{row.after ?? t('write.unset')}</bdi>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )
      ) : null}

      {block.presentation === 'reply' ? (
        <div className={styles.actionReply} data-testid="action-reply">
          <p className={styles.blockMeta}>
            {d.customerName && d.channel
              ? t('reply.toOn', { name: d.customerName, channel: d.channel })
              : d.customerName
                ? t('reply.to', { name: d.customerName })
                : t('reply.lead')}
          </p>
          {editing ? (
            <textarea
              className={styles.actionDraft}
              value={draft}
              rows={4}
              maxLength={MAX_REPLY_TEXT}
              dir="auto"
              aria-label={t('reply.edit')}
              onChange={(event) => onDraft(event.target.value)}
              data-testid="action-reply-draft"
            />
          ) : (
            <p className={styles.actionBubble} dir="auto" data-testid="action-reply-text">
              {d.text}
            </p>
          )}
          {d.conversationPath || d.conversationId ? (
            <Link
              href={
                d.conversationPath ?? { pathname: '/inbox', query: { c: d.conversationId ?? '' } }
              }
              className={styles.stepLink}
              data-testid="action-reply-open"
            >
              {t('reply.open')}
            </Link>
          ) : null}
        </div>
      ) : null}

      {block.presentation === 'connect' && d.target?.label ? (
        <p className={styles.blockMeta} data-testid="action-connect-what">
          <bdi dir="auto">{d.target.label}</bdi>
        </p>
      ) : null}

      {block.presentation === 'destructive' && block.state === 'proposed' ? (
        <p className={styles.problem} data-testid="action-destructive-note">
          {t('destructive.note')}
        </p>
      ) : null}
    </>
  );
}

/** The line under the card: working, done (and where it is), failed, declined, expired. */
function ActionStatus({ block }: { readonly block: ActionBlock }) {
  const t = useTurnTranslations('home.conversation.action');
  const result = block.result;
  const learning = block.kind === 'learn_from_replies';
  const reply = block.presentation === 'reply';
  const href = block.state === 'done' ? resultHref(block) : null;
  switch (block.state) {
    case 'running':
      return (
        <p className={styles.actionWorking} role="status" data-testid="action-status">
          <Loader size={14} label={t('working.generic')} />
          {learning ? t('working.learn') : reply ? t('working.reply') : t('working.generic')}
        </p>
      );
    case 'done':
      return (
        <p className={styles.note} role="status" data-testid="action-status">
          {learning
            ? t('done.learn')
            : reply
              ? t('done.reply')
              : block.presentation === 'connect'
                ? t('done.connect')
                : block.details.before === null
                  ? t('done.add')
                  : t('done.update')}
          {href ? (
            <>
              {' '}
              <Link href={href} className={styles.stepLink} data-testid="action-result">
                {result && 'targetType' in result && result.label
                  ? t('open.named', { label: result.label })
                  : t('open.generic')}
              </Link>
            </>
          ) : null}
        </p>
      );
    case 'failed':
      return (
        <p className={styles.problem} role="alert" data-testid="action-status">
          {t('failed')}
          {result && 'reason' in result && result.reason ? (
            <>
              {' '}
              <span data-testid="action-reason">
                {t.has(`reason.${result.reason}`) ? (
                  t(`reason.${result.reason}`)
                ) : (
                  <bdi dir="auto">{result.reason}</bdi>
                )}
              </span>
            </>
          ) : null}
        </p>
      );
    case 'declined':
      return (
        <p className={styles.note} data-testid="action-status">
          {t('declined')}
        </p>
      );
    case 'expired':
      return (
        <p className={styles.note} data-testid="action-status">
          {t('expired')}
        </p>
      );
    default:
      return null;
  }
}
