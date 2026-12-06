'use client';

import { useTranslations } from 'next-intl';
import { useId, useState, useTransition } from 'react';

import { PERMISSIONS } from '@/permissions/catalogue';
import { usePermissions } from '@/permissions/permissions-context';

import styles from './Channels.module.css';
import { setReopenTemplate, type ReopenResult } from './reopen-template-actions';

/** The value of GOTCHA's own reopening in the select: no template id is empty. */
const DEFAULT = '';

/**
 * ★ I4 (Omer, 01.12): which template reopens a conversation on this number.
 * GOTCHA's own, or one of this number's approved templates. A saved choice
 * that is no longer offered (since rejected, switched off) is still drawn,
 * named as such, so the screen never hides what is in force. Optimistic: a
 * choice moves at once; a refusal moves it back and says why. Admins only:
 * without the channels settings permission it is drawn, disabled.
 */
export function ReopenTemplatePicker({
  channelAccountId,
  saved,
  options,
  savedName,
}: {
  readonly channelAccountId: string;
  /** The template in force; `null` is GOTCHA's own. */
  readonly saved: string | null;
  readonly options: readonly { readonly id: string; readonly name: string }[];
  /** The saved template's name when it is not among the options; `null` when unknown. */
  readonly savedName: string | null;
}) {
  const t = useTranslations('channels.whatsapp.reopen');
  const { canSee } = usePermissions();
  const canChange = canSee(PERMISSIONS.channels.manage.update);
  const [value, setValue] = useState(saved ?? DEFAULT);
  const [said, setSaid] = useState<'saved' | Exclude<ReopenResult, { ok: true }>['reason'] | null>(
    null,
  );
  const [saving, startSaving] = useTransition();
  const id = useId();
  const stale = value !== DEFAULT && !options.some((o) => o.id === value);

  const choose = (next: string) => {
    const before = value;
    setValue(next);
    setSaid(null);
    startSaving(async () => {
      const result = await setReopenTemplate(channelAccountId, next === DEFAULT ? null : next);
      if (result.ok) {
        setSaid('saved');
        return;
      }
      setValue(before);
      setSaid(result.reason);
    });
  };

  return (
    <div className={styles.reopen} data-testid={`reopen-${channelAccountId}`}>
      <label htmlFor={id} className={styles.reopenLabel}>
        {t('label')}
      </label>
      <select
        id={id}
        className={styles.reopenSelect}
        value={value}
        disabled={saving || !canChange}
        onChange={(e) => choose(e.target.value)}
        data-testid={`reopen-select-${channelAccountId}`}
      >
        <option value={DEFAULT}>{t('default')}</option>
        {options.map((o) => (
          <option key={o.id} value={o.id} dir="auto">
            {o.name}
          </option>
        ))}
        {stale ? (
          <option value={value}>{t('notOffered', { name: savedName ?? value })}</option>
        ) : null}
      </select>
      {options.length === 0 ? (
        <p className={styles.tabNote} data-testid={`reopen-none-${channelAccountId}`}>
          {t('none')}
        </p>
      ) : null}
      {said === 'saved' ? (
        <p
          className={styles.reopenSaved}
          role="status"
          data-testid={`reopen-said-${channelAccountId}`}
        >
          {t('saved')}
        </p>
      ) : said ? (
        <p
          className={styles.reopenProblem}
          role="alert"
          data-testid={`reopen-said-${channelAccountId}`}
        >
          {t(`problem.${said}`)}
        </p>
      ) : null}
    </div>
  );
}
