'use client';

import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';

import {
  CANNED_BODY_MAX,
  CANNED_TITLE_MAX,
  type CannedReply,
} from '@/api/contracts/canned-replies';
import { Button } from '@/design-system/primitives/button/Button';
import { Input } from '@/design-system/primitives/input/Input';
import { UserText } from '@/design-system/primitives/text/UserText';

import {
  createCannedReply,
  deleteCannedReply,
  updateCannedReply,
  type CannedListResult,
  type CannedWriteRefusal,
} from './actions';

import styles from './CannedReplies.module.css';

type Editing = { readonly id: null } | { readonly id: string };

/**
 * Knowledge · Prepared replies: what "/" offers in every chat's composer.
 *
 * A manager adds, edits and deletes; everyone else reads, and is told why
 * there are no controls. GOTCHA learns from them too (Backend indexes each
 * as knowledge); nothing here is sent to a customer.
 */
export function CannedReplies({ read }: { readonly read: CannedListResult }) {
  const t = useTranslations('knowledge.canned');
  const router = useRouter();
  const [editing, setEditing] = useState<Editing | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [deleteFailed, setDeleteFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const canManage = read.ok && read.list.canManage;

  const remove = (id: string) => {
    setBusy(true);
    setDeleteFailed(null);
    void deleteCannedReply(id)
      .catch(() => ({ ok: false, reason: 'failed' }) as const)
      .then((outcome) => {
        if (outcome.ok) {
          setDeleting(null);
          router.refresh();
        } else setDeleteFailed(id);
      })
      .finally(() => setBusy(false));
  };

  return (
    <section
      className={styles.card}
      data-testid="canned-section"
      tabIndex={-1}
      aria-labelledby="knowledge-canned-heading"
    >
      <header className={styles.head}>
        <h2 className={styles.title} id="knowledge-canned-heading">
          {t('title')}
        </h2>
        {canManage && editing === null ? (
          <Button size="sm" data-testid="canned-add" onClick={() => setEditing({ id: null })}>
            {t('add')}
          </Button>
        ) : null}
      </header>
      <p className={styles.lede}>{t('lede')}</p>
      <div className={styles.body}>
        {!read.ok ? (
          <p className={styles.note} data-testid="canned-unavailable">
            {t('failed')}{' '}
            <button type="button" className={styles.link} onClick={() => router.refresh()}>
              {t('retry')}
            </button>
          </p>
        ) : (
          <>
            {read.ok && !canManage ? (
              <p className={styles.note} data-testid="canned-read-only">
                {t('readOnly')}
              </p>
            ) : null}
            {editing?.id === null ? (
              <ReplyForm
                onDone={() => {
                  setEditing(null);
                  router.refresh();
                }}
                onCancel={() => setEditing(null)}
              />
            ) : null}
            {read.list.items.length === 0 && editing?.id !== null ? (
              <p className={styles.note} data-testid="canned-empty">
                {t('empty')}
              </p>
            ) : (
              <ul className={styles.list}>
                {read.list.items.map((reply) =>
                  editing?.id === reply.id ? (
                    <li
                      key={reply.id}
                      className={styles.row}
                      data-testid={`canned-row-${reply.id}`}
                    >
                      <ReplyForm
                        reply={reply}
                        onDone={() => {
                          setEditing(null);
                          router.refresh();
                        }}
                        onCancel={() => setEditing(null)}
                      />
                    </li>
                  ) : (
                    <li
                      key={reply.id}
                      className={styles.row}
                      data-testid={`canned-row-${reply.id}`}
                    >
                      <span className={styles.rowTitle}>
                        <UserText>{reply.title}</UserText>
                      </span>
                      <span className={styles.rowBody}>
                        <UserText>{reply.body}</UserText>
                      </span>
                      {canManage && deleting === reply.id ? (
                        <span className={styles.actions} data-testid={`canned-confirm-${reply.id}`}>
                          <span>{t('deleteConfirm', { title: reply.title })}</span>
                          <Button
                            size="sm"
                            variant="danger"
                            disabled={busy}
                            data-testid={`canned-delete-yes-${reply.id}`}
                            onClick={() => remove(reply.id)}
                          >
                            {t('delete')}
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setDeleting(null)}>
                            {t('cancel')}
                          </Button>
                          {deleteFailed === reply.id ? (
                            <span className={styles.problem} role="alert">
                              {t('error.deleteFailed')}
                            </span>
                          ) : null}
                        </span>
                      ) : canManage ? (
                        <span className={styles.actions}>
                          <Button
                            size="sm"
                            variant="ghost"
                            data-testid={`canned-edit-${reply.id}`}
                            onClick={() => {
                              setDeleting(null);
                              setEditing({ id: reply.id });
                            }}
                          >
                            {t('edit')}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            data-testid={`canned-delete-${reply.id}`}
                            onClick={() => {
                              setDeleteFailed(null);
                              setDeleting(reply.id);
                            }}
                          >
                            {t('delete')}
                          </Button>
                        </span>
                      ) : null}
                    </li>
                  ),
                )}
              </ul>
            )}
          </>
        )}
      </div>
    </section>
  );
}

/** Add (no reply) or edit (a reply): a short name and the text. */
function ReplyForm({
  reply,
  onDone,
  onCancel,
}: {
  readonly reply?: CannedReply;
  readonly onDone: () => void;
  readonly onCancel: () => void;
}) {
  const t = useTranslations('knowledge.canned');
  const bodyId = useId();
  const [title, setTitle] = useState(reply?.title ?? '');
  const [body, setBody] = useState(reply?.body ?? '');
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<CannedWriteRefusal | null>(null);

  return (
    <form
      className={styles.form}
      data-testid="canned-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (saving) return;
        setSaving(true);
        setRefusal(null);
        void (reply ? updateCannedReply(reply.id, title, body) : createCannedReply(title, body))
          .catch(() => ({ ok: false, reason: 'failed' }) as const)
          .then((outcome) => {
            if (outcome.ok) onDone();
            else setRefusal(outcome.reason);
          })
          .finally(() => setSaving(false));
      }}
    >
      <Input
        label={t('titleLabel')}
        value={title}
        maxLength={CANNED_TITLE_MAX}
        data-testid="canned-title"
        onChange={(event) => setTitle(event.target.value)}
      />
      <label className={styles.label} htmlFor={bodyId}>
        {t('bodyLabel')}
      </label>
      <textarea
        id={bodyId}
        className={styles.textarea}
        value={body}
        rows={4}
        maxLength={CANNED_BODY_MAX}
        data-testid="canned-body"
        onChange={(event) => setBody(event.target.value)}
      />
      {refusal ? (
        <p className={styles.problem} role="alert" data-testid="canned-refusal">
          {t(`error.${refusal}`)}
        </p>
      ) : null}
      <span className={styles.actions}>
        <Button
          type="submit"
          size="sm"
          variant="primary"
          disabled={saving}
          data-testid="canned-save"
        >
          {t('save')}
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {t('cancel')}
        </Button>
      </span>
    </form>
  );
}
