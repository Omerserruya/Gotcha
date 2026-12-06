'use client';

import { useTranslations } from 'next-intl';
import { useState, useTransition } from 'react';

import styles from './Tags.module.css';
import { TagDot } from './TagPicker';
import { updateTag } from './tag-actions';
import { typedTagName, type Tag } from './tag';

type Read = { readonly tags: readonly Tag[]; readonly palette: readonly string[] } | null;

/**
 * The workspace's tags, to manage (ADMIN): rename in place, recolour from `meta.palette` (the server's twelve,
 * never a free colour), archive or restore. Each change is the server's answer once it lands; a refusal is said
 * on its row. Live tags first, archived after them, each group by name.
 */
export function TagsAdmin({ read, admin }: { readonly read: Read; readonly admin: boolean }) {
  const t = useTranslations('inbox.tags.manage');
  const [tags, setTags] = useState<readonly Tag[]>(read?.tags ?? []);
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [colouring, setColouring] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ id: string; text: string } | null>(null);
  const [busy, startTransition] = useTransition();

  if (read === null) {
    return (
      <p className={styles.problem} role="alert" data-testid="tags-admin-unread">
        {t('unread')}
      </p>
    );
  }

  const change = (tag: Tag, patch: { name?: string; color?: string; archived?: boolean }) =>
    startTransition(async () => {
      setProblem(null);
      const result = await updateTag(tag.id, patch);
      if (result.ok) {
        setTags((now) => now.map((x) => (x.id === tag.id ? { ...result.tag, count: x.count } : x)));
        setEditing(null);
        setColouring(null);
      } else {
        setProblem({
          id: tag.id,
          text:
            result.code === 'TAG_EXISTS'
              ? t('exists')
              : result.code === 'FORBIDDEN'
                ? t('forbidden')
                : t('saveFailed'),
        });
      }
    });

  const ordered = [...tags].sort(
    (a, b) => Number(a.archived) - Number(b.archived) || a.name.localeCompare(b.name),
  );

  return (
    <div className={styles.manage} data-testid="tags-admin">
      {admin ? null : (
        <p className={styles.note} data-testid="tags-admin-only">
          {t('adminOnly')}
        </p>
      )}
      {ordered.length === 0 ? (
        <p className={styles.note} data-testid="tags-admin-empty">
          {t('empty')}
        </p>
      ) : (
        <ul className={styles.manageList}>
          {ordered.map((tag) => {
            const named = editing?.id === tag.id ? typedTagName(editing.name) : '';
            const clash =
              named !== '' &&
              tags.some(
                (x) => x.id !== tag.id && x.name.toLocaleLowerCase() === named.toLocaleLowerCase(),
              );
            return (
              <li
                key={tag.id}
                className={styles.manageRow}
                data-archived={tag.archived ? '' : undefined}
                data-testid={`tags-admin-${tag.id}`}
              >
                {editing?.id === tag.id ? (
                  <form
                    className={styles.new}
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (named === '' || clash || busy) return;
                      if (named === tag.name) setEditing(null);
                      else change(tag, { name: named });
                    }}
                  >
                    <input
                      className={styles.newInput}
                      value={editing.name}
                      maxLength={40}
                      aria-label={t('rename')}
                      autoFocus
                      data-testid={`tags-admin-name-${tag.id}`}
                      onChange={(event) => setEditing({ id: tag.id, name: event.target.value })}
                    />
                    <button
                      type="submit"
                      className={styles.create}
                      disabled={named === '' || clash || busy}
                      data-testid={`tags-admin-save-${tag.id}`}
                    >
                      {t('save')}
                    </button>
                    <button
                      type="button"
                      className={styles.trigger}
                      onClick={() => setEditing(null)}
                    >
                      {t('cancel')}
                    </button>
                  </form>
                ) : (
                  <span className={styles.manageName}>
                    <TagDot color={tag.color} />
                    <bdi>{tag.name}</bdi>
                    {tag.archived ? <span className={styles.more}>{t('archived')}</span> : null}
                    {tag.count !== null ? (
                      <span className={styles.more}>{t('count', { count: tag.count })}</span>
                    ) : null}
                  </span>
                )}
                {admin && editing?.id !== tag.id ? (
                  <span className={styles.manageActions}>
                    {tag.archived ? null : (
                      <>
                        <button
                          type="button"
                          className={styles.trigger}
                          disabled={busy}
                          data-testid={`tags-admin-rename-${tag.id}`}
                          onClick={() => setEditing({ id: tag.id, name: tag.name })}
                        >
                          {t('rename')}
                        </button>
                        <button
                          type="button"
                          className={styles.trigger}
                          disabled={busy || read.palette.length === 0}
                          aria-expanded={colouring === tag.id}
                          data-testid={`tags-admin-color-${tag.id}`}
                          onClick={() => setColouring(colouring === tag.id ? null : tag.id)}
                        >
                          {t('color')}
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className={styles.trigger}
                      disabled={busy}
                      data-testid={`tags-admin-archive-${tag.id}`}
                      onClick={() => change(tag, { archived: !tag.archived })}
                    >
                      {tag.archived ? t('restore') : t('archive')}
                    </button>
                  </span>
                ) : null}
                {admin && colouring === tag.id ? (
                  <span className={styles.swatches} data-testid={`tags-admin-palette-${tag.id}`}>
                    {read.palette.map((color) => (
                      <button
                        key={color}
                        type="button"
                        className={styles.swatch}
                        style={{ '--tag-color': color } as React.CSSProperties}
                        aria-label={t('colorOf', { color })}
                        aria-pressed={tag.color === color}
                        disabled={busy}
                        data-testid={`tags-admin-swatch-${tag.id}-${color.slice(1)}`}
                        onClick={() => change(tag, { color })}
                      />
                    ))}
                  </span>
                ) : null}
                {problem?.id === tag.id ? (
                  <p
                    className={styles.problem}
                    role="alert"
                    data-testid={`tags-admin-problem-${tag.id}`}
                  >
                    {problem.text}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
