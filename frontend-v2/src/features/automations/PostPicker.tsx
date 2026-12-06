'use client';

import { Check, X } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useEffect, useId, useState, useTransition } from 'react';

import { postedAt, type ChannelPost } from '@/api/contracts/channel-posts';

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

  // The account's posts, once it is shown.
  useEffect(() => {
    if (choosing && accountId !== '' && pages[accountId] === undefined) read(accountId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per account shown
  }, [choosing, accountId]);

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

  const toggle = (id: string) =>
    onChange(postIds.includes(id) ? postIds.filter((x) => x !== id) : [...postIds, id]);
  const shown = page && 'posts' in page ? page.posts : [];
  const elsewhere = postIds.filter((id) => !shown.some((p) => p.id === id));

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

          {/* Chosen and not on the page shown: another account's, an older one, or gone. */}
          {elsewhere.length > 0 ? (
            <ul className={styles.postChosen} data-testid="post-picker-elsewhere">
              {elsewhere.map((id) => {
                const post = saved[id];
                return (
                  <li key={id} data-testid={`post-picker-saved-${id}`}>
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
                      onClick={() => toggle(id)}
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
            <p className={styles.buttonProblem} role="alert" data-testid="post-picker-problem">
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
            <ul className={styles.postGrid} data-testid="post-picker-grid" aria-busy={reading}>
              {shown.map((post) => {
                const on = postIds.includes(post.id);
                const date = when(post);
                const type = kind(post);
                return (
                  <li key={post.id}>
                    <button
                      type="button"
                      className={styles.postTile}
                      aria-pressed={on}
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
                        {on ? (
                          <span className={styles.postOn} aria-hidden="true">
                            <Check size={12} />
                          </span>
                        ) : null}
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
        </>
      ) : null}
    </div>
  );
}
