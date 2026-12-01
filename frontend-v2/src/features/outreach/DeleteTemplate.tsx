'use client';

import { useTranslations } from 'next-intl';
import { useState, useTransition } from 'react';

import { useRouter } from '@/i18n/navigation';

import { MetaSaid } from './MetaSaid';
import styles from './Outreach.module.css';
import { deleteTemplate, type TemplateWriteResult } from './template-write-actions';

/**
 * I6 (Omer, 01.12): delete a template, asked first. A draft goes from here
 * only; one already at Meta goes from WhatsApp too, and the question says so.
 * Meta refusing keeps ours, and says why in Meta's words.
 */
export function DeleteTemplate({
  id,
  atMeta,
}: {
  readonly id: string;
  /** Sent to Meta at some point: deleting it deletes it there too. */
  readonly atMeta: boolean;
}) {
  const t = useTranslations('templates.remove');
  const router = useRouter();
  const [asking, setAsking] = useState(false);
  const [said, setSaid] = useState<Exclude<TemplateWriteResult, { ok: true }> | null>(null);
  const [isPending, startTransition] = useTransition();

  if (!asking) {
    return (
      <button
        type="button"
        className={styles.tplSecondary}
        data-testid="template-delete"
        onClick={() => {
          setSaid(null);
          setAsking(true);
        }}
      >
        {t('button')}
      </button>
    );
  }
  return (
    <div className={styles.tplConfirm} role="alertdialog" aria-labelledby="template-delete-q">
      <p id="template-delete-q">{atMeta ? t('askAtMeta') : t('askDraft')}</p>
      <span className={styles.tplConfirmActions}>
        <button
          type="button"
          className={styles.tplSecondary}
          disabled={isPending}
          data-testid="template-delete-keep"
          onClick={() => setAsking(false)}
        >
          {t('keep')}
        </button>
        <button
          type="button"
          className={styles.tplDanger}
          disabled={isPending}
          data-testid="template-delete-yes"
          onClick={() =>
            startTransition(async () => {
              const result = await deleteTemplate(id);
              if (result.ok) {
                router.push('/outreach/templates');
                return;
              }
              setSaid(result);
            })
          }
        >
          {t('yes')}
        </button>
      </span>
      {said ? (
        said.reason === 'meta' ? (
          <MetaSaid message={said.message} testId="template-delete-problem" />
        ) : (
          <span className={styles.formProblem} role="alert" data-testid="template-delete-problem">
            {t(`error.${said.reason}`)}
          </span>
        )
      ) : null}
    </div>
  );
}
