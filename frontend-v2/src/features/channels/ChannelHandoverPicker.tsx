'use client';

import { useTranslations } from 'next-intl';
import { useId, useState, useTransition } from 'react';

import {
  HANDOVER_MODES,
  MAX_CHANNEL_HANDOVER_MESSAGE,
  type ChannelHandover,
  type HandoverMode,
} from '@/api/contracts/channels';
import { PERMISSIONS } from '@/permissions/catalogue';
import { usePermissions } from '@/permissions/permissions-context';

import styles from './ChannelHandler.module.css';
import { setChannelHandover, type HandoverProblem } from './handover-actions';

/**
 * ★★ What happens when the employee would hand over, per account (Omer, 30.11;
 * Backend's final contract). One choice:
 *   - inbox:    a person in the inbox, as today (the default);
 *   - message:  the same hand-over, with the owner's message instead of the
 *               fixed line (the field and limit of the hand-over step's);
 *   - none:     the employee keeps the conversation; a customer who asks for a
 *               person gets the team notified, and the offer to continue on
 *               WhatsApp when it can work (Omer's B + C);
 *   - whatsapp: the employee offers to continue on WhatsApp on the primary
 *               number; drawn only where the server says it can work, or
 *               where it is what is saved.
 *
 * Offered: only the modes in the server's `availableModes` (routing ships in
 * phases; absent means inbox and message), "whatsapp" also only where it can
 * work. The saved mode is always drawn, checked, so the screen never hides
 * what is in force; its hint is drawn only once its routing is live.
 *
 * An automation step's own hand-over setting wins over this (Backend).
 *
 * Optimistic: a choice moves at once; a refusal moves it back and says why.
 * "message" with no saved text opens the field and saves nothing until the
 * text is saved: the server refuses an empty one. Admins only: without the
 * channels settings permission it is drawn, disabled.
 */
export function ChannelHandoverPicker({
  channelAccountId,
  handover,
}: {
  readonly channelAccountId: string;
  readonly handover: ChannelHandover;
}) {
  const t = useTranslations('channels.handover');
  const { canSee } = usePermissions();
  const canChange = canSee(PERMISSIONS.channels.manage.update);
  const [mode, setMode] = useState<HandoverMode>(handover.mode);
  const [savedText, setSavedText] = useState(handover.message?.trim() ?? '');
  const [draft, setDraft] = useState(handover.message ?? '');
  // "message" chosen while no text is saved: shown, not saved yet.
  const [writing, setWriting] = useState(false);
  const [said, setSaid] = useState<'saved' | HandoverProblem | null>(null);
  const [saving, startSaving] = useTransition();
  const name = useId();
  const fieldId = useId();

  const shown: HandoverMode = writing ? 'message' : mode;
  // Only the modes whose routing works (the server's availableModes), plus
  // whatever is saved or being written, so a saved choice is never undrawn.
  const routed = (option: HandoverMode) => handover.availableModes.includes(option);
  const offered = (option: HandoverMode) =>
    routed(option) && (option !== 'whatsapp' || handover.whatsappAvailable);
  const modes = HANDOVER_MODES.filter(
    (option) => offered(option) || option === mode || option === shown,
  );
  const text = draft.trim();
  const tooLong = text.length > MAX_CHANNEL_HANDOVER_MESSAGE;
  const canSaveText = text !== '' && !tooLong && (text !== savedText || mode !== 'message');

  const save = (next: HandoverMode, message?: string) => {
    const before = { mode, writing };
    setMode(next);
    setWriting(false);
    setSaid(null);
    startSaving(async () => {
      const result = await setChannelHandover(channelAccountId, next, message);
      if (result.ok) {
        if (message !== undefined) setSavedText(message.trim());
        setSaid('saved');
        return;
      }
      setMode(before.mode);
      setWriting(before.writing || (next === 'message' && message !== undefined));
      setSaid(result.reason);
    });
  };

  const choose = (next: HandoverMode) => {
    if (writing && next === mode) {
      // Back to what is saved, from a message never saved: nothing to send.
      setWriting(false);
      return;
    }
    if (next === 'message' && savedText === '') {
      // Nothing to hand over with yet: open the field, save on "Save".
      setWriting(true);
      setSaid(null);
      return;
    }
    save(next);
  };

  return (
    <div className={styles.handover} data-testid={`channel-handover-${channelAccountId}`}>
      <span className={styles.label} id={`${name}-title`}>
        {t('title')}
      </span>
      <div
        className={styles.modes}
        role="radiogroup"
        aria-labelledby={`${name}-title`}
        data-testid={`channel-handover-modes-${channelAccountId}`}
      >
        {modes.map((option) => (
          <label key={option} className={styles.mode}>
            <input
              type="radio"
              name={name}
              checked={shown === option}
              disabled={saving || !canChange}
              onChange={() => choose(option)}
              data-testid={`channel-handover-${option}-${channelAccountId}`}
            />
            {t(`mode.${option}`)}
          </label>
        ))}
      </div>
      {shown === 'message' ? (
        <div className={styles.message}>
          <label htmlFor={fieldId} className={styles.label}>
            {t('messageLabel')}
          </label>
          <textarea
            id={fieldId}
            dir="auto"
            className={styles.textarea}
            value={draft}
            rows={3}
            disabled={saving || !canChange}
            onChange={(event) => {
              setDraft(event.target.value);
              setSaid(null);
            }}
            aria-invalid={tooLong || undefined}
            data-testid={`channel-handover-text-${channelAccountId}`}
          />
          <span className={styles.messageBar}>
            <span
              className={tooLong ? styles.problem : styles.help}
              data-testid={`channel-handover-count-${channelAccountId}`}
            >
              {tooLong
                ? t('problem.message_too_long', { max: MAX_CHANNEL_HANDOVER_MESSAGE })
                : t('count', { count: text.length, max: MAX_CHANNEL_HANDOVER_MESSAGE })}
            </span>
            <button
              type="button"
              className={styles.save}
              disabled={saving || !canChange || !canSaveText}
              onClick={() => save('message', draft)}
              data-testid={`channel-handover-save-${channelAccountId}`}
            >
              {t('saveMessage')}
            </button>
          </span>
        </div>
      ) : null}
      {/* A hint describes routing, so none for a mode whose routing is not live. */}
      {!routed(shown) ? null : shown === 'none' ? (
        <p className={styles.help} data-testid={`channel-handover-hint-${channelAccountId}`}>
          {t(handover.whatsappAvailable ? 'hint.noneWhatsapp' : 'hint.none')}
        </p>
      ) : shown === 'whatsapp' ? (
        <p className={styles.help} data-testid={`channel-handover-hint-${channelAccountId}`}>
          {t(handover.whatsappAvailable ? 'hint.whatsapp' : 'hint.whatsappGone')}
        </p>
      ) : null}
      {said === 'saved' ? (
        <p
          className={styles.saved}
          role="status"
          data-testid={`channel-handover-said-${channelAccountId}`}
        >
          {t('saved')}
        </p>
      ) : said ? (
        <p
          className={styles.problem}
          role="alert"
          data-testid={`channel-handover-said-${channelAccountId}`}
        >
          {t(`problem.${said}`, { max: MAX_CHANNEL_HANDOVER_MESSAGE })}
        </p>
      ) : null}
    </div>
  );
}
