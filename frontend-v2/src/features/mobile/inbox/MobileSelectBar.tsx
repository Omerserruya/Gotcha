'use client';

import { MailOpen, Tag as TagIcon, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useState, useTransition } from 'react';

import { Dialog, DialogClose, DialogContent } from '@/design-system/primitives/overlay/Dialog';
import {
  deleteConversation,
  markConversationRead,
  type VerbResult,
} from '@/features/inbox/conversation-actions';
import { isAdmin, menuPlan, type MenuRow } from '@/features/inbox/queue-menu-rules';
import dialog from '@/features/inbox/Inbox.module.css';
import {
  clearSelected,
  currentSelection,
  setSelecting,
  toggleSelected,
  usePendingTag,
  useSelecting,
  useSelection,
} from '@/features/inbox/queue-selection';
import { createTag, tagConversations } from '@/features/tags/tag-actions';
import type { MobileTag } from '@/features/tags/tag';
import { useRouter } from '@/i18n/navigation';
import { useSupport } from '@/support/support-context';

import tagStyles from '../tags/tags.module.css';
import { MobileTagPick } from '../tags/MobileTagPick';
import styles from './mobile-inbox.module.css';

/** A row as the bar needs it: the menu's facts, and whether it continued from the website. */
export interface PickRow extends MenuRow {
  /** Continued from the website (Backend W1): never deleted from the phone, as its swipe. */
  readonly continued: boolean;
}

/**
 * ★★ THE PHONE'S SELECTION BAR (Omer, 2026-12-09, matching the web's `QueueMenu` bar): while selecting, the
 *   count and what can be done to the chosen chats - read, a tag, delete (ADMIN) - and nothing that explains.
 *   With the "+" chip's tag waiting, the tag and Save instead. Same rules as the web's: read only where
 *   something is unread, delete only where the route allows it, and never a thread that continued from the
 *   website (the phone's swipe rule).
 *
 * ⚠⚠ DELETE IS PERMANENT: it asks first, every time; an open conversation is deleted with `force`.
 */
export function MobileSelectBar({
  rows,
  meId,
  role,
  tags,
}: {
  readonly rows: readonly PickRow[];
  readonly meId: string | null;
  readonly role: string | null;
  /** The workspace's tags; `null` when unread - no tagging then. */
  readonly tags: readonly MobileTag[] | null;
}) {
  const t = useTranslations('inbox.queue.menu');
  const select = useTranslations('inbox.queue.select');
  const tagWords = useTranslations('inbox.tags');
  const supportWords = useTranslations('console.support');
  const deleteRefused = useSupport().refuses('delete');
  const router = useRouter();
  const selecting = useSelecting();
  const selection = useSelection();
  const pendingTag = usePendingTag();
  const [busy, setBusy] = useState(false);
  const [tagging, startTagging] = useTransition();
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  // Leaving the list ends select mode: the next visit starts with nothing chosen.
  useEffect(() => () => setSelecting(false), []);

  if (!selecting) return null;

  const chosen = rows.filter((row) => selection.includes(row.id));
  const plan = menuPlan(chosen, { meId, role, hasColleagues: false });
  const removable = chosen.filter((row) => plan.remove.includes(row.id) && !row.continued);
  const stillOpen = removable.filter((row) => row.status !== 'CLOSED').length;

  const run = async (ids: readonly string[], action: (id: string) => Promise<VerbResult>) => {
    setBusy(true);
    setNotice(null);
    let done = 0;
    for (const id of ids) {
      try {
        if ((await action(id)).ok) done += 1;
      } catch {
        // Counted as not done.
      }
    }
    setBusy(false);
    router.refresh();
    if (done === ids.length) {
      setSelecting(false);
      return;
    }
    clearSelected();
    setNotice(done === 0 ? t('failed') : t('partial', { done, total: ids.length }));
  };

  /*
   * One tag on every chosen chat (no bulk route: `tagConversations`). What failed stays chosen, with the count
   * said, so the next try is exactly those; all done ends select mode and the rows show the tag.
   */
  const tagChosen = async (tagId: string) => {
    const ids = [...currentSelection()];
    const { failed } = await tagConversations(ids, tagId);
    router.refresh();
    if (failed.length === 0) {
      setSelecting(false);
      return;
    }
    setNotice(tagWords('bulk.partial', { failed: failed.length, count: ids.length }));
    clearSelected();
    for (const id of failed) toggleSelected(id);
  };
  const applyTag = (tagId: string) =>
    startTagging(async () => {
      setNotice(null);
      await tagChosen(tagId);
    });
  // A new name becomes a tag only now - the "+" chip's Cancel leaves none behind.
  const applyNewTag = (name: string) =>
    startTagging(async () => {
      setNotice(null);
      const made = await createTag(name);
      if (!made.ok) {
        setNotice(tagWords('failed'));
        return;
      }
      await tagChosen(made.tag.id);
    });

  return (
    <>
      <div
        className={styles.selectBar}
        role="toolbar"
        aria-label={t('label')}
        data-testid="mobile-selection"
      >
        {pendingTag ? (
          <span className={styles.selectTag} data-testid="mobile-pending-tag">
            <span
              className={tagStyles.dot}
              aria-hidden="true"
              style={
                pendingTag.color
                  ? ({ '--tag-color': pendingTag.color } as React.CSSProperties)
                  : undefined
              }
            />
            <bdi>{pendingTag.name}</bdi>
          </span>
        ) : null}
        <span className={styles.selectCount} data-testid="mobile-selection-count">
          {select('count', { count: selection.length })}
        </span>
        {pendingTag ? (
          <button
            type="button"
            className={styles.selectSave}
            data-testid="mobile-tag-save"
            disabled={selection.length === 0 || tagging}
            onClick={() =>
              pendingTag.id !== null ? applyTag(pendingTag.id) : applyNewTag(pendingTag.name)
            }
          >
            {select('save')}
          </button>
        ) : (
          <>
            <button
              type="button"
              className={styles.selectAction}
              data-testid="mobile-bulk-read"
              aria-label={t('markRead')}
              title={t('markRead')}
              disabled={busy || plan.markRead.length === 0}
              onClick={() => void run(plan.markRead, markConversationRead)}
            >
              <MailOpen aria-hidden size={20} />
            </button>
            {tags ? (
              <MobileTagPick
                tags={tags}
                title={tagWords('bulk.title', { count: selection.length })}
                testid="mobile-bulk-tag-sheet"
                onPick={(tag) => applyTag(tag.id)}
                onCreate={(name) => applyNewTag(name)}
                trigger={
                  <button
                    type="button"
                    className={styles.selectAction}
                    data-testid="mobile-bulk-tag"
                    aria-label={tagWords('bulk.tag')}
                    title={tagWords('bulk.tag')}
                    disabled={tagging || selection.length === 0}
                  >
                    <TagIcon aria-hidden size={20} />
                  </button>
                }
              />
            ) : null}
            {/* An admin's, drawn from the start; it waits until something it may delete is chosen. */}
            {isAdmin(role) ? (
              <button
                type="button"
                className={styles.selectAction}
                data-tone="danger"
                data-testid="mobile-bulk-delete"
                aria-label={t('remove')}
                title={deleteRefused ? supportWords('refused') : t('remove')}
                disabled={busy || deleteRefused || removable.length === 0}
                onClick={() => {
                  setNotice(null);
                  setConfirming(true);
                }}
              >
                <Trash2 aria-hidden size={20} />
              </button>
            ) : null}
          </>
        )}
      </div>
      {notice ? (
        <p className={styles.deleteNotice} role="status" data-testid="mobile-selection-notice">
          {notice}
        </p>
      ) : null}
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent
          title={t('confirmTitle', { count: removable.length })}
          description={t('confirmBody', { count: removable.length })}
          data-testid="mobile-delete-confirm"
        >
          {stillOpen > 0 ? (
            <p className={dialog.confirmNote}>{t('confirmActive', { count: stillOpen })}</p>
          ) : null}
          <div className={dialog.confirmActions}>
            <DialogClose asChild>
              <button
                type="button"
                className={dialog.verbButton}
                data-testid="mobile-delete-cancel"
              >
                {t('cancel')}
              </button>
            </DialogClose>
            <button
              type="button"
              className={dialog.confirmDanger}
              data-testid="mobile-delete-confirm-button"
              disabled={busy}
              onClick={() => {
                setConfirming(false);
                const open = new Set(
                  removable.filter((row) => row.status !== 'CLOSED').map((row) => row.id),
                );
                void run(
                  removable.map((row) => row.id),
                  (id) => deleteConversation(id, open.has(id)),
                );
              }}
            >
              {t('confirm')}
            </button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
