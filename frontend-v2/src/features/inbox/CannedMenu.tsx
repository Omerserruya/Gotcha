'use client';

import { useTranslations } from 'next-intl';

import type { CannedReply } from '@/api/contracts/canned-replies';
import { UserText } from '@/design-system/primitives/text/UserText';
import { Link } from '@/i18n/navigation';

import styles from './Inbox.module.css';

export type CannedLoad =
  | { readonly state: 'loading' }
  | { readonly state: 'failed' }
  | {
      readonly state: 'ready';
      readonly items: readonly CannedReply[];
      /** The route's own word (write permission or admin); only then is "manage" offered. */
      readonly canManage: boolean;
    };

export const cannedOptionId = (listId: string, id: string) => `${listId}-${id}`;

/**
 * The list "/" opens above the composer's field.
 *
 * ★ The field keeps the focus the whole time: the arrows move the highlight
 *   (`aria-activedescendant`), and a press on an option is stopped before it
 *   takes the focus, so the keyboard on a phone stays up.
 * ★ Choosing only puts the text in the box. Nothing is sent from here.
 */
export function CannedMenu({
  listId,
  load,
  matches,
  active,
  onPick,
  onRetry,
}: {
  readonly listId: string;
  readonly load: CannedLoad;
  /** Already filtered; empty with a ready load is "no match" or "none yet". */
  readonly matches: readonly CannedReply[];
  readonly active: number;
  readonly onPick: (reply: CannedReply) => void;
  readonly onRetry: () => void;
}) {
  const t = useTranslations('inbox.composer.canned');
  return (
    <div className={styles.composerCanned} data-testid="canned-menu">
      {load.state === 'loading' ? (
        <p className={styles.composerCannedNote} data-testid="canned-loading" aria-busy="true">
          {t('label')}
        </p>
      ) : load.state === 'failed' ? (
        <p className={styles.composerCannedNote} data-testid="canned-failed">
          {t('failed')}{' '}
          <button
            type="button"
            className={styles.composerCannedRetry}
            data-testid="canned-retry"
            onMouseDown={(event) => event.preventDefault()}
            onClick={onRetry}
          >
            {t('retry')}
          </button>
        </p>
      ) : matches.length === 0 ? (
        <p className={styles.composerCannedNote} data-testid="canned-none">
          {load.items.length === 0 ? t('empty') : t('noMatch')}
        </p>
      ) : (
        <ul
          id={listId}
          role="listbox"
          aria-label={t('label')}
          className={styles.composerCannedList}
        >
          {matches.map((reply, i) => (
            <li
              key={reply.id}
              id={cannedOptionId(listId, reply.id)}
              role="option"
              aria-selected={i === active}
              className={styles.composerCannedOption}
              data-testid={`canned-option-${reply.id}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onPick(reply)}
            >
              <span className={styles.composerCannedTitle}>
                <UserText>{reply.title}</UserText>
              </span>
              <span className={styles.composerCannedBody}>
                <UserText>{reply.body}</UserText>
              </span>
            </li>
          ))}
        </ul>
      )}
      {/* An agent without the write permission would land on "not permitted" (Mobile, dev 10.12). */}
      {load.state === 'ready' && load.canManage ? (
        <Link
          prefetch={false}
          href="/studio/knowledge?section=canned"
          className={styles.composerCannedManage}
          data-testid="canned-manage"
          onMouseDown={(event) => event.preventDefault()}
        >
          {t('manage')}
        </Link>
      ) : null}
    </div>
  );
}
