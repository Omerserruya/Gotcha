'use client';

import {
  Bot,
  Check,
  CornerUpLeft,
  Hand,
  Mail,
  MailOpen,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState, useTransition, type MouseEvent, type ReactNode } from 'react';

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/design-system/primitives/overlay/ContextMenu';
import { Dialog, DialogClose, DialogContent } from '@/design-system/primitives/overlay/Dialog';
import { Link, useRouter } from '@/i18n/navigation';

import {
  claimConversation,
  stopAi,
  closeConversation,
  deleteConversation,
  markConversationRead,
  markConversationUnread,
  releaseConversation,
  returnToAi,
  transferConversation,
  type VerbResult,
} from './conversation-actions';
import { inboxQuery, viewAfter, type InboxView } from './inbox-views';
import { menuPlan, type MenuRow } from './queue-menu-rules';
import {
  clearSelected,
  currentSelection,
  setSelecting,
  toggleSelected,
  usePendingTag,
  useSelecting,
  useSelection,
} from './queue-selection';
import { TagChip, TagPicker } from '@/features/tags/TagPicker';
import { createTag, tagConversations } from '@/features/tags/tag-actions';
import type { Tag } from '@/features/tags/tag';
import styles from './Inbox.module.css';
import { useSupport } from '@/support/support-context';
import { useSoleHuman } from '@/tenant/sole-human-context';

/**
 * 02's right-click menu on the queue - and shift-click to pick several.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ WHAT IT ACTS ON
 * ════════════════════════════════════════════════════════════════════════════
 * Right-click a row that is part of the shift-click selection: the menu acts
 * on the whole selection. Right-click any other row: on that row alone, and
 * the selection is let go. What each item may do is `menuPlan`'s, which
 * follows the routes' own rules; an item is drawn only when it has targets.
 *
 * ⚠ The menu is never an action's only way in: Take control, Resolve and
 *   Transfer are in the conversation header too (the primitive's own rule).
 *   Mark as read is what opening a conversation does. Mark as unread is the
 *   exception: the header has no menu to carry it, and is not given one.
 *
 * ⚠⚠ ASSIGNING GREETS THE CUSTOMER. Claim and reassign both enqueue the
 *    workspace's greeting on the customer's channel. The items say so before
 *    they are pressed, as the header's "Take control" does.
 */
export function QueueMenu({
  rows,
  meId,
  role,
  colleagues,
  greeting,
  tags = null,
  children,
}: {
  readonly rows: readonly MenuRow[];
  readonly meId: string | null;
  readonly role: string | null;
  readonly colleagues: readonly { readonly id: string; readonly name: string }[];
  /** Does the workspace greet on assignment? `null` = we could not ask. */
  readonly greeting: boolean | null;
  /** The workspace's tags, for the selection bar's "תיוג"; `null` when unread (no tagging then). */
  readonly tags?: readonly Tag[] | null;
  readonly children: ReactNode;
}) {
  const t = useTranslations('inbox.queue.menu');
  const problems = useTranslations('inbox.verbs.problem');
  const viewName = useTranslations('navigation.inbox');
  // Support mode: deleting a conversation is refused (Omer, 2026-11-01).
  const deleteRefused = useSupport().refuses('delete');
  // One person: a claim lands on "Open", the view that holds it (`viewAfter`).
  const soleHuman = useSoleHuman();
  const supportWords = useTranslations('console.support');
  const router = useRouter();
  const selection = useSelection();
  const selecting = useSelecting();
  const pendingTag = usePendingTag();
  const select = useTranslations('inbox.queue.select');
  const tagWords = useTranslations('inbox.tags');
  const [tagging, startTagging] = useTransition();
  const [knownTags, setKnownTags] = useState<readonly Tag[]>(tags ?? []);
  const [targets, setTargets] = useState<readonly MenuRow[]>([]);
  const [busy, setBusy] = useState(false);
  /** A sentence, or "N moved to <view>" with a link there. */
  const [notice, setNotice] = useState<
    string | { readonly moved: number; readonly view: InboxView } | null
  >(null);
  const [confirming, setConfirming] = useState(false);

  const plan = menuPlan(targets, { meId, role, hasColleagues: colleagues.length > 0 });
  const byId = (ids: readonly string[]) => targets.filter((row) => ids.includes(row.id));

  const onContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    const row = (event.target as Element).closest<HTMLElement>('[data-conversation-id]');
    const id = row?.dataset.conversationId ?? null;
    const picked = currentSelection();
    /*
     * Nothing under the pointer and nothing picked: there is nothing to act
     * on, so no menu at all - not an empty one.
     */
    if (id === null && picked.length === 0) {
      event.preventDefault();
      return;
    }
    let ids: readonly string[];
    if (id !== null && !picked.includes(id)) {
      clearSelected();
      ids = [id];
    } else {
      ids = picked;
    }
    setNotice(null);
    setTargets(rows.filter((it) => ids.includes(it.id)));
  };

  /**
   * Run one action over its targets, and say how it went.
   *
   * ★★ `landsOn`: the view the conversations now live in, as the header's
   * buttons do (supervisor, 2026-10-11). One row: the list goes there with
   * that conversation open. Several: the list stays put - the reader may be
   * working through it - and says where they went, with a link.
   *
   * `said`: a sentence for when every one went through - for an action whose
   * effect is otherwise only a mark on the row (read and unread, which are
   * this person's alone, and say so).
   */
  const run = async (
    ids: readonly string[],
    action: (id: string) => Promise<VerbResult>,
    landsOn?: InboxView,
    said?: (count: number) => string,
    /** Say where it went, never go there: "Return to AI" keeps the agent on their list (I2). */
    stay = false,
  ) => {
    setBusy(true);
    setNotice(null);
    let done = 0;
    let last: VerbResult | null = null;
    for (const id of ids) {
      try {
        last = await action(id);
      } catch {
        last = { ok: false, reason: 'failed' };
      }
      if (last.ok) done += 1;
    }
    setBusy(false);
    clearSelected();
    if (done === ids.length) {
      if (said) setNotice(said(done));
      if (landsOn === undefined) return;
      if (ids.length === 1 && !stay) {
        router.push(
          { pathname: '/inbox', query: inboxQuery({ view: landsOn, channel: null, c: ids[0] }) },
          { scroll: false },
        );
      } else {
        setNotice({ moved: done, view: landsOn });
      }
      return;
    }
    if (ids.length === 1 && last && !last.ok) {
      setNotice(problems(last.reason as 'failed'));
    } else {
      setNotice(done === 0 ? t('failed') : t('partial', { done, total: ids.length }));
    }
  };

  /*
   * The bar acts on what is picked, by the same rules as the menu: Delete only where the route allows it
   * (ADMIN), read only where something is unread.
   */
  const selectedRows = rows.filter((row) => selection.includes(row.id));
  const bar = menuPlan(selectedRows, { meId, role, hasColleagues: colleagues.length > 0 });
  // Done: select mode ends once what was picked has been acted on (a failure keeps nothing picked either).
  const finish = () => setSelecting(false);

  /*
   * One tag on every picked conversation. There is no bulk route (`tagConversations`). What failed stays
   * picked, in select mode, with the count said - so the next try is exactly those; all done ends the mode
   * and the rows show the tag. No "added" sentence: the rows are the answer.
   */
  const tagPicked = (tagId: string) => {
    const ids = [...currentSelection()];
    return tagConversations(ids, tagId).then(({ failed }) => {
      if (failed.length === 0) {
        finish();
      } else {
        setNotice(tagWords('bulk.partial', { failed: failed.length, count: ids.length }));
        clearSelected();
        for (const id of failed) toggleSelected(id);
      }
      router.refresh();
    });
  };
  const applyTag = (tagId: string) =>
    startTagging(async () => {
      setNotice(null);
      await tagPicked(tagId);
    });
  const applyNewTag = (name: string) =>
    startTagging(async () => {
      setNotice(null);
      const made = await createTag(name);
      if (!made.ok) {
        setNotice(tagWords('failed'));
        return;
      }
      setKnownTags((now) => (now.some((x) => x.id === made.tag.id) ? now : [...now, made.tag]));
      await tagPicked(made.tag.id);
    });
  // The "+" chip's Save: a new name becomes a tag only now, so Cancel never leaves one behind.
  const saveTag = () => {
    if (pendingTag === null) return;
    if (pendingTag.id !== null) applyTag(pendingTag.id);
    else applyNewTag(pendingTag.name);
  };

  const greets = greeting === true ? t('greets') : greeting === null ? t('greetsMaybe') : null;
  const removing = byId(plan.remove);
  const stillOpen = removing.filter((row) => row.status !== 'CLOSED').length;

  const anyFirst =
    plan.assignToMe.length +
      plan.assignToSomeone.length +
      plan.release.length +
      plan.stopAi.length +
      plan.backToAi.length >
    0;
  const anySecond = plan.markUnread.length + plan.markRead.length + plan.resolve.length > 0;

  return (
    <>
      {/*
        ★★ THE SELECTION BAR (Omer, 2026-12-09, as WhatsApp's): while selecting, or with rows shift-clicked,
        the count and what can be done to them - read, a tag, delete - and nothing that explains. With the "+"
        chip's tag waiting, the tag and Save instead.
      */}
      {selecting || selection.length > 0 ? (
        <div
          className={styles.selectBar}
          data-testid="queue-selection"
          role="toolbar"
          aria-label={t('label')}
        >
          {pendingTag ? (
            <TagChip
              tag={{
                id: pendingTag.id ?? '',
                name: pendingTag.name,
                color: pendingTag.color,
                count: null,
                archived: false,
              }}
              testid="queue-pending-tag"
            />
          ) : null}
          <span className={styles.selectCount} data-testid="queue-selection-count">
            {select('count', { count: selection.length })}
          </span>
          {pendingTag ? (
            <button
              type="button"
              className={styles.selectSave}
              data-testid="queue-tag-save"
              disabled={selection.length === 0 || tagging}
              onClick={() => saveTag()}
            >
              {select('save')}
            </button>
          ) : (
            <>
              <button
                type="button"
                className={styles.selectAction}
                data-testid="queue-bulk-read"
                aria-label={t('markRead')}
                title={t('markRead')}
                disabled={busy || bar.markRead.length === 0}
                onClick={() => void run(bar.markRead, markConversationRead).then(finish)}
              >
                <MailOpen size={16} aria-hidden="true" />
              </button>
              {tags ? (
                <TagPicker
                  tags={knownTags}
                  applied={null}
                  onPick={(tag) => applyTag(tag.id)}
                  onCreate={(name) => applyNewTag(name)}
                  busy={tagging || selection.length === 0}
                  trigger={null}
                  label={tagWords('bulk.tag')}
                  title={tagWords('bulk.title', { count: selection.length })}
                  testid="queue-bulk-tag"
                  look="icon"
                />
              ) : null}
              {bar.remove.length > 0 ? (
                <button
                  type="button"
                  className={styles.selectAction}
                  data-tone="danger"
                  data-testid="queue-bulk-delete"
                  aria-label={t('remove')}
                  title={deleteRefused ? supportWords('refused') : t('remove')}
                  disabled={busy || deleteRefused}
                  onClick={() => {
                    setNotice(null);
                    setTargets(selectedRows);
                    setConfirming(true);
                  }}
                >
                  <Trash2 size={16} aria-hidden="true" />
                </button>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      {notice ? (
        <p className={styles.queueNotice} data-testid="queue-menu-notice" role="status">
          {typeof notice === 'string'
            ? notice
            : t.rich('moved', {
                count: notice.moved,
                view: viewName(notice.view),
                link: (chunks) => (
                  <Link
                    href={{
                      pathname: '/inbox',
                      query: inboxQuery({ view: notice.view, channel: null }),
                    }}
                    prefetch={false}
                    className={styles.queueNoticeAction}
                    data-testid="queue-menu-moved-link"
                  >
                    {chunks}
                  </Link>
                ),
              })}
        </p>
      ) : null}

      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div onContextMenu={onContextMenu} data-testid="queue-menu-area">
            {children}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent appearance="dark" aria-label={t('label')} data-testid="queue-menu">
          {plan.assignToMe.length > 0 ? (
            <ContextMenuItem
              data-testid="menu-assign-me"
              disabled={busy}
              onSelect={() =>
                void run(
                  plan.assignToMe,
                  claimConversation,
                  viewAfter('claim', meId !== null, soleHuman),
                )
              }
            >
              <UserPlus size={13} aria-hidden="true" />
              <span className={styles.menuText}>
                {t('assignToMe')}
                {greets ? <span className={styles.menuHint}>{greets}</span> : null}
              </span>
            </ContextMenuItem>
          ) : null}

          {plan.assignToSomeone.length > 0 ? (
            <ContextMenuSub>
              <ContextMenuSubTrigger data-testid="menu-assign-someone" disabled={busy}>
                <Users size={13} aria-hidden="true" />
                {t('assignToSomeone')}
              </ContextMenuSubTrigger>
              <ContextMenuSubContent appearance="dark">
                {colleagues.map((colleague) => (
                  <ContextMenuItem
                    key={colleague.id}
                    data-testid={`menu-assign-${colleague.id}`}
                    onSelect={() =>
                      void run(plan.assignToSomeone, (id) => transferConversation(id, colleague.id))
                    }
                  >
                    <span className={styles.menuText}>
                      {colleague.name}
                      {greets ? <span className={styles.menuHint}>{greets}</span> : null}
                    </span>
                  </ContextMenuItem>
                ))}
              </ContextMenuSubContent>
            </ContextMenuSub>
          ) : null}

          {plan.release.length > 0 ? (
            <ContextMenuItem
              data-testid="menu-release"
              disabled={busy}
              onSelect={() => void run(plan.release, releaseConversation)}
            >
              <CornerUpLeft size={13} aria-hidden="true" />
              {t('release')}
            </ContextMenuItem>
          ) : null}

          {/* Omer: Stop AI on what the AI is driving; Back to the AI once taken. */}
          {plan.stopAi.length > 0 ? (
            <ContextMenuItem
              data-testid="menu-stop-ai"
              disabled={busy}
              onSelect={() => void run(plan.stopAi, stopAi)}
            >
              <Hand size={13} aria-hidden="true" />
              {t('stopAi')}
            </ContextMenuItem>
          ) : null}

          {plan.backToAi.length > 0 ? (
            <ContextMenuItem
              data-testid="menu-back-to-ai"
              disabled={busy}
              onSelect={() =>
                void run(
                  plan.backToAi,
                  returnToAi,
                  viewAfter('returnToAi', meId !== null),
                  undefined,
                  true,
                )
              }
            >
              <Bot size={13} aria-hidden="true" />
              {t('backToAi')}
            </ContextMenuItem>
          ) : null}

          {anyFirst && anySecond ? <ContextMenuSeparator /> : null}

          {/*
            ★ READ AND UNREAD, FOR THIS PERSON ONLY - `menuPlan` picks which:
              the one that changes the row, or Mark as unread alone when the
              list did not say. With several picked, each acts on its share.
          */}
          {plan.markUnread.length > 0 ? (
            <ContextMenuItem
              data-testid="menu-mark-unread"
              disabled={busy}
              onSelect={() =>
                void run(plan.markUnread, markConversationUnread, undefined, (count) =>
                  t('markedUnread', { count }),
                )
              }
            >
              <Mail size={13} aria-hidden="true" />
              {t('markUnread')}
            </ContextMenuItem>
          ) : null}

          {plan.markRead.length > 0 ? (
            <ContextMenuItem
              data-testid="menu-mark-read"
              disabled={busy}
              onSelect={() =>
                void run(plan.markRead, markConversationRead, undefined, (count) =>
                  t('markedRead', { count }),
                )
              }
            >
              <MailOpen size={13} aria-hidden="true" />
              {t('markRead')}
            </ContextMenuItem>
          ) : null}

          {plan.resolve.length > 0 ? (
            <ContextMenuItem
              data-testid="menu-resolve"
              disabled={busy}
              onSelect={() => void run(plan.resolve, closeConversation)}
            >
              <Check size={13} aria-hidden="true" />
              {t('resolve')}
            </ContextMenuItem>
          ) : null}

          {plan.remove.length > 0 ? (
            <>
              {anyFirst || anySecond ? <ContextMenuSeparator /> : null}
              {/* ⚠⚠ Irreversible: it asks first, every time. */}
              <ContextMenuItem
                tone="danger"
                data-testid="menu-delete"
                disabled={busy || deleteRefused}
                onSelect={() => setConfirming(true)}
              >
                <Trash2 size={13} aria-hidden="true" />
                {t('remove')}
                {deleteRefused ? (
                  <span data-testid="menu-delete-support"> · {supportWords('refused')}</span>
                ) : null}
              </ContextMenuItem>
            </>
          ) : null}
        </ContextMenuContent>
      </ContextMenu>

      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent
          title={t('confirmTitle', { count: removing.length })}
          description={t('confirmBody', { count: removing.length })}
          data-testid="queue-delete-confirm"
        >
          {stillOpen > 0 ? (
            <p className={styles.confirmNote}>{t('confirmActive', { count: stillOpen })}</p>
          ) : null}
          <div className={styles.confirmActions}>
            <DialogClose asChild>
              <button type="button" className={styles.verbButton} data-testid="queue-delete-cancel">
                {t('cancel')}
              </button>
            </DialogClose>
            <button
              type="button"
              className={styles.confirmDanger}
              data-testid="queue-delete-confirm-button"
              disabled={busy}
              onClick={() => {
                setConfirming(false);
                /*
                 * Omer's ruling: deleting an active conversation forces. A
                 * CLOSED one is deleted without it, which is what the route
                 * expects.
                 */
                void run(
                  removing.map((row) => row.id),
                  (id) =>
                    deleteConversation(
                      id,
                      removing.find((row) => row.id === id)?.status !== 'CLOSED',
                    ),
                ).then(finish);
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
