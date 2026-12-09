'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useState, useTransition } from 'react';

import type { ChannelPurgeJob, ChannelPurgePreview } from '@/api/contracts/channel-delete';
import { Dialog, DialogContent } from '@/design-system/primitives/overlay/Dialog';
import { useRouter } from '@/i18n/navigation';

import styles from './Channels.module.css';
import {
  deleteChannel,
  previewChannelDelete,
  readChannelPurge,
  type DeleteRefusal,
} from './delete-actions';

/** How often the progress is read while the purge runs. */
export const PURGE_POLL_MS = 1500;

type Step =
  | { readonly kind: 'confirm' }
  | {
      readonly kind: 'progress';
      readonly jobId: string;
      readonly done: number;
      readonly total: number;
    }
  | { readonly kind: 'done' }
  | { readonly kind: 'stopped' };

/**
 * "Done of total" for the conversations line. The worker reports conversations, then the people
 * (a different count), then done: past the conversations phase every conversation is gone, so the
 * line holds at total of total rather than counting people under the word "conversations".
 */
export function purgeProgress(
  job: ChannelPurgeJob,
  fallbackTotal: number,
): { readonly done: number; readonly total: number } {
  const p = job.progress;
  if (!p) return { done: 0, total: fallbackTotal };
  if (p.phase === 'conversations') return { done: Math.min(p.done, p.total), total: p.total };
  return { done: fallbackTotal, total: fallbackTotal };
}

/**
 * A connected row's Delete (Omer, 2026-12-09): a confirmation with what goes and what stays, in
 * counts read from the server before anything is deleted; then the deletion's progress in the same
 * dialog, until the channel and its conversations are gone.
 *
 * ★ The channel row is deleted at once; its conversations follow in a background job. The list is
 *   refreshed when the dialog closes, not before: a refresh while it is open would unmount the row,
 *   and with it this dialog and its progress.
 */
export function DeleteChannel({
  id,
  name,
  identity,
}: {
  readonly id: string;
  /** The channel's name in the reader's language: "Instagram", "Email". */
  readonly name: string;
  /** Which account - the address or handle - when the row has one. */
  readonly identity: string | null;
}) {
  const t = useTranslations('channels.delete');
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>({ kind: 'confirm' });
  const [preview, setPreview] = useState<ChannelPurgePreview | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [failed, setFailed] = useState<DeleteRefusal | null>(null);
  const [deleting, startDelete] = useTransition();

  // The counts, read each time the dialog opens.
  useEffect(() => {
    if (!open) return;
    let live = true;
    void previewChannelDelete(id).then((r) => {
      if (!live) return;
      if (r.ok) setPreview(r.preview);
      else setPreviewFailed(true);
    });
    return () => {
      live = false;
    };
  }, [open, id]);

  // The purge's progress, while it runs and the dialog is open.
  const jobId = step.kind === 'progress' ? step.jobId : null;
  const total = step.kind === 'progress' ? step.total : 0;
  useEffect(() => {
    if (!open || !jobId) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const r = await readChannelPurge(jobId);
      if (!live) return;
      if (r.ok) {
        if (r.job.state === 'completed') return setStep({ kind: 'done' });
        if (r.job.state === 'failed') return setStep({ kind: 'stopped' });
        const p = purgeProgress(r.job, total);
        setStep({ kind: 'progress', jobId, done: p.done, total: p.total });
      }
      // A reading that failed is not the purge failing: read again.
      timer = setTimeout(() => void read(), PURGE_POLL_MS);
    };
    timer = setTimeout(() => void read(), PURGE_POLL_MS);
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [open, jobId, total]);

  const close = () => {
    if (deleting) return;
    const deleted = step.kind !== 'confirm';
    setOpen(false);
    setStep({ kind: 'confirm' });
    setPreview(null);
    setPreviewFailed(false);
    setFailed(null);
    if (deleted) router.refresh();
  };

  return (
    <>
      <button
        type="button"
        className={styles.rowDisconnect}
        aria-label={t('title', { channel: name })}
        onClick={() => setOpen(true)}
        data-testid={`channel-delete-${id}`}
      >
        {t('action')}
      </button>
      {open ? (
        <Dialog open onOpenChange={(next) => (next ? null : close())}>
          <DialogContent
            title={t('title', { channel: name })}
            description={
              step.kind === 'confirm' && preview
                ? t('what', {
                    conversations: preview.conversations,
                    customers: preview.contactsErased,
                  })
                : undefined
            }
            data-testid={`channel-delete-confirm-${id}`}
          >
            {identity ? (
              <p className={styles.detail}>
                <bdi>{identity}</bdi>
              </p>
            ) : null}
            {step.kind === 'confirm' ? (
              <>
                {previewFailed ? (
                  <p
                    className={styles.footProblem}
                    role="alert"
                    data-testid={`channel-delete-preview-failed-${id}`}
                  >
                    {t('previewFailed')}
                  </p>
                ) : null}
                {failed ? (
                  <p
                    className={styles.footProblem}
                    role="alert"
                    data-testid={`channel-delete-failed-${id}`}
                  >
                    {t(`failed.${failed}`)}
                  </p>
                ) : null}
                <span className={styles.confirmRow}>
                  <button
                    type="button"
                    className={styles.confirmKeep}
                    onClick={close}
                    disabled={deleting}
                  >
                    {t('cancel')}
                  </button>
                  <button
                    type="button"
                    className={styles.confirmDanger}
                    // Never without the counts: the person confirms what they were told.
                    disabled={deleting || !preview}
                    onClick={() =>
                      startDelete(async () => {
                        if (!preview) return;
                        setFailed(null);
                        const r = await deleteChannel(id);
                        if (!r.ok) {
                          setFailed(r.reason);
                          return;
                        }
                        if (!r.jobId) return setStep({ kind: 'done' });
                        setStep({
                          kind: 'progress',
                          jobId: r.jobId,
                          done: 0,
                          total: r.conversations ?? preview.conversations,
                        });
                      })
                    }
                    data-testid={`channel-delete-yes-${id}`}
                  >
                    {deleting ? t('working') : t('yes')}
                  </button>
                </span>
              </>
            ) : (
              <>
                <p
                  className={styles.detail}
                  role="status"
                  data-testid={`channel-delete-status-${id}`}
                >
                  {step.kind === 'progress'
                    ? t('progress', { done: step.done, total: step.total })
                    : step.kind === 'done'
                      ? t('done')
                      : t('stopped')}
                </p>
                {step.kind === 'progress' ? (
                  <progress
                    className={styles.deleteProgress}
                    max={Math.max(step.total, 1)}
                    value={step.total === 0 ? 0 : step.done}
                    aria-label={t('progress', { done: step.done, total: step.total })}
                  />
                ) : null}
                <span className={styles.confirmRow}>
                  <button
                    type="button"
                    className={styles.confirmKeep}
                    onClick={close}
                    data-testid={`channel-delete-close-${id}`}
                  >
                    {t('close')}
                  </button>
                </span>
              </>
            )}
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}
