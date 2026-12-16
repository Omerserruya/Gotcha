'use client';

import { Check, X } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useEffect, useId, useState, useTransition } from 'react';

import { postedAt, type ChannelPost } from '@/api/contracts/channel-posts';
import { Button } from '@/design-system/primitives/button/Button';
import { Dialog, DialogContent } from '@/design-system/primitives/overlay/Dialog';

import styles from './Builder.module.css';
import { readPosts, type PostsRead } from './post-actions';
import type { ChannelAccountRow } from './TriggerChannelList';

type Failure = Extract<PostsRead, { ok: false }>;
interface Page {
  readonly posts: readonly ChannelPost[];
  readonly nextCursor: string | null;
}

/**
 * ★★ A1 (Omer, 01.12; Backend c83c36b3): which posts a comment trigger
 * answers - any post (as before), or the ones picked from the account's own
 * recent posts and reels: a thumbnail, the caption, the date. Saved as
 * `postIds`, the ids the comment webhook carries; none is any post.
 *
 * Meta's thumbnail links expire, so nothing is kept: the account's posts are
 * read when chosen, and the saved ones again by id. A saved post Meta no
 * longer has is said, and can be taken off. A failed read says why, with
 * Meta's own words.
 *
 * ★ Omer, 15.12: the grid is no longer in the panel. "בחירת פוסטים" opens it
 * in a dialog, with checkbox tiles; Confirm saves the picks and Cancel
 * changes nothing. The panel shows only the chosen posts.
 */
export function PostPicker({
  accounts,
  postIds,
  onChange,
}: {
  /** The workspace's connected Instagram and Messenger accounts. */
  readonly accounts: readonly ChannelAccountRow[];
  readonly postIds: readonly string[];
  readonly onChange: (ids: readonly string[]) => void;
}) {
  const t = useTranslations('automations.postPicker');
  const format = useFormatter();
  const name = useId();
  const [choosing, setChoosing] = useState(postIds.length > 0);
  // The dialog's picks, while it is open; `null` when it is closed.
  const [draft, setDraft] = useState<readonly string[] | null>(null);
  const open = draft !== null;
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? '');
  const [pages, setPages] = useState<Readonly<Record<string, Page | Failure>>>({});
  // The saved ones, read again by id: a post, or `null` when Meta no longer has it.
  const [saved, setSaved] = useState<Readonly<Record<string, ChannelPost | null>>>({});
  const [reading, startReading] = useTransition();

  const page = pages[accountId];
  const read = (id: string, cursor?: string) =>
    startReading(async () => {
      const got = await readPosts(id, cursor ? { cursor } : {});
      setPages((now) => {
        const before = now[id];
        if (!got.ok) return { ...now, [id]: got };
        const kept = cursor && before && 'posts' in before ? before.posts : [];
        return { ...now, [id]: { posts: [...kept, ...got.posts], nextCursor: got.nextCursor } };
      });
    });

  // The account's posts, once the dialog shows them.
  useEffect(() => {
    if (open && accountId !== '' && pages[accountId] === undefined) read(accountId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per account shown
  }, [open, accountId]);

  // The saved ones by id, once: fresh thumbnails, and which are gone.
  useEffect(() => {
    if (postIds.length === 0 || accounts.length === 0) return;
    let live = true;
    void (async () => {
      const reads = await Promise.all(accounts.map((a) => readPosts(a.id, { ids: postIds })));
      if (!live) return;
      const found = new Map(reads.flatMap((r) => (r.ok ? r.posts : [])).map((p) => [p.id, p]));
      // "Gone" only when every account answered: a failed read is not an absence.
      const sure = reads.every((r) => r.ok);
      const known: Record<string, ChannelPost | null> = {};
      for (const id of postIds) {
        const hit = found.get(id);
        if (hit) known[id] = hit;
        else if (sure) known[id] = null;
      }
      setSaved(known);
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the saved ones, as they were opened
  }, []);

  const takeOff = (id: string) => onChange(postIds.filter((x) => x !== id));
  const toggle = (id: string) =>
    setDraft((now) =>
      now === null ? now : now.includes(id) ? now.filter((x) => x !== id) : [...now, id],
    );
  const shown = page && 'posts' in page ? page.posts : [];
  // A chosen post as last read: from the dialog's pages, else read again by id.
  const readAny = (id: string): ChannelPost | null | undefined => {
    for (const got of Object.values(pages)) {
      const hit = 'posts' in got ? got.posts.find((p) => p.id === id) : undefined;
      if (hit) return hit;
    }
    return saved[id];
  };

  const kind = (post: ChannelPost) => {
    const type = (post.mediaType ?? '').toUpperCase();
    return t.has(`kind.${type}`) ? t(`kind.${type}` as 'kind.REEL') : null;
  };
  const when = (post: ChannelPost) => {
    const at = postedAt(post);
    return at ? format.dateTime(at, { day: 'numeric', month: 'short', year: 'numeric' }) : null;
  };

  return (
    <div className={styles.posts} data-testid="post-picker">
      <span className={styles.fieldLabel} id={`${name}-label`}>
        {t('label')}
      </span>
      <div className={styles.checks} role="radiogroup" aria-labelledby={`${name}-label`}>
        <label className={styles.check}>
          <input
            type="radio"
            name={name}
            checked={!choosing}
            onChange={() => {
              setChoosing(false);
              onChange([]);
            }}
            data-testid="post-picker-any"
          />
          {t('any')}
        </label>
        <label className={styles.check}>
          <input
            type="radio"
            name={name}
            checked={choosing}
            onChange={() => setChoosing(true)}
            data-testid="post-picker-chosen"
          />
          {t('chosen')}
        </label>
      </div>

      {choosing ? (
        <>
          {postIds.length === 0 ? (
            <p className={styles.quiet} data-testid="post-picker-none-yet">
              {t('noneYet')}
            </p>
          ) : (
            <p className={styles.quiet} data-testid="post-picker-count">
              {t('count', { count: postIds.length })}
            </p>
          )}

          {/* Only the chosen ones, in the panel: a thumbnail, the caption, and take it off. */}
          {postIds.length > 0 ? (
            <ul className={styles.postChosen} data-testid="post-picker-chosen-list">
              {postIds.map((id) => {
                const post = readAny(id);
                return (
                  <li key={id} data-testid={`post-picker-saved-${id}`}>
                    <span className={styles.postChosenThumb} aria-hidden="true">
                      {post?.thumbnailUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element -- Meta's own link, short-lived
                        <img src={post.thumbnailUrl} alt="" referrerPolicy="no-referrer" />
                      ) : null}
                    </span>
                    {post === null ? (
                      <span className={styles.postGone}>{t('gone')}</span>
                    ) : (
                      <bdi dir="auto" className={styles.postCaption}>
                        {post?.caption ?? (post ? when(post) : null) ?? t('unknown')}
                      </bdi>
                    )}
                    <button
                      type="button"
                      className={styles.iconButton}
                      onClick={() => takeOff(id)}
                      aria-label={t('takeOff')}
                      data-testid={`post-picker-takeoff-${id}`}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}

          <span>
            <Button size="sm" onClick={() => setDraft([...postIds])} data-testid="post-picker-open">
              {postIds.length > 0 ? t('change') : t('choose')}
            </Button>
          </span>

          <Dialog open={open} onOpenChange={(next) => (next ? null : setDraft(null))}>
            {open ? (
              <DialogContent
                title={t('dialogTitle')}
                aria-describedby={undefined}
                data-testid="post-picker-dialog"
              >
                <div className={styles.postDialogBody}>
                  {accounts.length > 1 ? (
                    <select
                      className={styles.postAccount}
                      value={accountId}
                      onChange={(e) => setAccountId(e.target.value)}
                      aria-label={t('account')}
                      data-testid="post-picker-account"
                    >
                      {accounts.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  ) : null}

                  {page && 'reason' in page ? (
                    <p
                      className={styles.buttonProblem}
                      role="alert"
                      data-testid="post-picker-problem"
                    >
                      {t(`problem.${page.reason}`)}
                      {page.detail ? (
                        <>
                          {' '}
                          {t('metaSaid')} <bdi dir="auto">{page.detail}</bdi>
                        </>
                      ) : null}
                    </p>
                  ) : page && shown.length === 0 ? (
                    <p className={styles.quiet} data-testid="post-picker-empty">
                      {t('empty')}
                    </p>
                  ) : (
                    <ul
                      className={styles.postGrid}
                      data-testid="post-picker-grid"
                      aria-busy={reading}
                    >
                      {shown.map((post) => {
                        const on = (draft ?? []).includes(post.id);
                        const date = when(post);
                        const type = kind(post);
                        return (
                          <li key={post.id}>
                            <button
                              type="button"
                              role="checkbox"
                              className={styles.postTile}
                              aria-checked={on}
                              onClick={() => toggle(post.id)}
                              data-testid={`post-picker-post-${post.id}`}
                            >
                              <span className={styles.postThumb}>
                                {post.thumbnailUrl ? (
                                  // eslint-disable-next-line @next/next/no-img-element -- Meta's own link, short-lived
                                  <img
                                    src={post.thumbnailUrl}
                                    alt=""
                                    referrerPolicy="no-referrer"
                                    loading="lazy"
                                  />
                                ) : null}
                                <span
                                  className={styles.postBox}
                                  data-on={on || undefined}
                                  aria-hidden="true"
                                >
                                  {on ? <Check size={12} /> : null}
                                </span>
                              </span>
                              <bdi dir="auto" className={styles.postCaption}>
                                {post.caption ?? t('noCaption')}
                              </bdi>
                              <span className={styles.postMeta}>
                                {[type, date].filter(Boolean).join(' · ')}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {page && 'posts' in page && page.nextCursor ? (
                    <button
                      type="button"
                      className={styles.textButton}
                      disabled={reading}
                      onClick={() => read(accountId, page.nextCursor!)}
                      data-testid="post-picker-more"
                    >
                      {reading ? t('reading') : t('more')}
                    </button>
                  ) : !page && reading ? (
                    <p className={styles.quiet}>{t('reading')}</p>
                  ) : null}
                </div>
                <span className={styles.postDialogActions}>
                  <Button onClick={() => setDraft(null)} data-testid="post-picker-cancel">
                    {t('cancel')}
                  </Button>
                  <Button
                    variant="primary"
                    disabled={(draft ?? []).length === 0}
                    onClick={() => {
                      onChange(draft ?? []);
                      setDraft(null);
                    }}
                    data-testid="post-picker-confirm"
                  >
                    {t('confirm', { count: (draft ?? []).length })}
                  </Button>
                </span>
              </DialogContent>
            ) : null}
          </Dialog>
        </>
      ) : null}
    </div>
  );
}
