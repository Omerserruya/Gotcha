'use client';

import { useTranslations } from 'next-intl';
import { useId, useState, useTransition } from 'react';

import type { ChannelHandler } from '@/api/contracts/channels';
import { PERMISSIONS } from '@/permissions/catalogue';
import { usePermissions } from '@/permissions/permissions-context';

import styles from './ChannelHandler.module.css';
import { setChannelHandler, type HandlerProblem } from './handler-actions';

/** The value of "the whole team" in the dropdown: empty, the default (Omer, 29.11). */
const TEAM = '';

/**
 * ★★ "Who handles this channel" (Omer, 29.11; Backend's item 7): the whole
 * team, or one person. One person means only they see its conversations in
 * their queue and get its notifications; GOTCHA still answers first.
 *
 * A dropdown of the team's active members with "כל הצוות" (empty) first and
 * the default (Omer). The person handling it now is an option even when they
 * are no longer active, so the dropdown shows what is saved, never a choice
 * nobody made.
 *
 * Optimistic: the choice moves at once; a refusal moves it back and says why.
 * Admins only (Backend): without the channels settings permission it is drawn,
 * disabled.
 */
export function ChannelHandlerPicker({
  channelAccountId,
  handler,
  members,
}: {
  readonly channelAccountId: string;
  readonly handler: ChannelHandler;
  /** Active members; `null`: not read, so only the saved choice is offered. */
  readonly members: readonly { readonly id: string; readonly name: string }[] | null;
}) {
  const t = useTranslations('channels.handler');
  const { canSee } = usePermissions();
  const canChange = canSee(PERMISSIONS.channels.manage.update);
  const [value, setValue] = useState(handler.kind === 'user' ? handler.userId : TEAM);
  const [said, setSaid] = useState<'saved' | HandlerProblem | null>(null);
  const [saving, startSaving] = useTransition();
  const id = useId();

  const options = [...(members ?? [])];
  if (handler.kind === 'user' && !options.some((m) => m.id === handler.userId)) {
    options.unshift({ id: handler.userId, name: handler.name || t('someone') });
  }

  const choose = (next: string) => {
    const before = value;
    setValue(next);
    setSaid(null);
    startSaving(async () => {
      const result = await setChannelHandler(
        channelAccountId,
        next === TEAM ? { kind: 'team' } : { kind: 'user', userId: next },
      );
      if (result.ok) {
        setSaid('saved');
        return;
      }
      setValue(before);
      setSaid(result.reason);
    });
  };

  return (
    <div className={styles.handler} data-testid={`channel-handler-${channelAccountId}`}>
      <label htmlFor={id} className={styles.label}>
        {t('title')}
      </label>
      <select
        id={id}
        className={styles.select}
        value={value}
        disabled={saving || !canChange}
        onChange={(event) => choose(event.target.value)}
        data-testid={`channel-handler-select-${channelAccountId}`}
      >
        <option value={TEAM}>{t('team')}</option>
        {options.map((member) => (
          <option key={member.id} value={member.id}>
            {member.name}
          </option>
        ))}
      </select>
      {value !== TEAM ? (
        <p className={styles.help} data-testid={`channel-handler-help-${channelAccountId}`}>
          {t('onePerson')}
        </p>
      ) : null}
      {said === 'saved' ? (
        <p
          className={styles.saved}
          role="status"
          data-testid={`channel-handler-said-${channelAccountId}`}
        >
          {t('saved')}
        </p>
      ) : said ? (
        <p
          className={styles.problem}
          role="alert"
          data-testid={`channel-handler-said-${channelAccountId}`}
        >
          {t(`problem.${said}`)}
        </p>
      ) : null}
    </div>
  );
}
