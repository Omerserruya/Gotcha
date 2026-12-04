'use client';

import { useTranslations } from 'next-intl';
import { useState, useTransition } from 'react';

import type { Employee } from '@/api/contracts/employees';
import { isTemplateLanguage, stateOfItem } from '@/api/contracts/required-templates';
import { UserText } from '@/design-system/primitives/text/UserText';
import {
  loadRequiredTemplates,
  saveRequiredTemplate,
} from '@/features/channels/required-templates-actions';
import { Link, useRouter } from '@/i18n/navigation';

import hire from '../hire/Hire.module.css';
import styles from './EmployeePage.module.css';

type Available = NonNullable<Employee['orderVerificationAvailable']>;
type Outcome = 'submitted' | 'refused' | 'not_connected' | 'forbidden' | 'failed';

/** The number's Templates tab, where every required template is listed. */
const TEMPLATES_HREF = {
  pathname: '/settings/channels' as const,
  query: { panel: 'whatsapp', tab: 'templates' },
};
const CHANNELS_HREF = '/settings/channels' as const;

/**
 * ★★ Order verification by code (Omer, 03.12; Backend 929aa4ce3, 11258ef5e).
 *
 * On channels that prove no identity (website chat, Instagram, Messenger,
 * email) a customer who asks about an order gets a code at the phone or email
 * STORED on it, and sees the order only after typing it. The switch is part
 * of the profile's draft and saves with its one Save.
 *
 * While it is on, what carries the code, end to end (Omer's rule: the
 * prerequisite's state and its fix in place): the WhatsApp number's
 * order_code template in words, Meta's reason when rejected, and its send to
 * Meta from here; email until it is approved; email only with no number.
 *
 * ★ `submit: true` SENDS A TEMPLATE TO META FOR REVIEW - only from the
 *   confirm's own button, pressed by the owner. Tests mock the actions.
 */
export function OrderVerification({
  enabled,
  available,
  onChange,
}: {
  /** The draft's value. */
  readonly enabled: boolean;
  /** What carries the code, as the agent GET read it; `null`: not said. */
  readonly available: Available | null;
  readonly onChange: (enabled: boolean) => void;
}) {
  const t = useTranslations('employees.profile.orderVerify');
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [sending, startSend] = useTransition();
  const whatsapp = available?.whatsapp ?? null;
  const state = whatsapp ? stateOfItem({ state: whatsapp.template }) : null;
  // A state the screen does not word reads as the one that offers the fix.
  const shown = state === 'draft' || state === 'unknown' ? 'missing' : state;
  const canSend = shown === 'missing' || shown === 'rejected';

  const send = () =>
    startSend(async () => {
      if (!whatsapp) return;
      setConfirming(false);
      setOutcome(null);
      // The language is the workspace's own: the one the route lists it in.
      const read = await loadRequiredTemplates(whatsapp.channelAccountId);
      if (!read.ok) {
        setOutcome(read.reason === 'forbidden' ? 'forbidden' : 'failed');
        return;
      }
      const item = read.data.items.find((i) => i.role === 'order_code');
      const language =
        item?.language ?? read.data.defaultLanguage ?? read.data.languages.find(isTemplateLanguage);
      if (!language) {
        setOutcome('failed');
        return;
      }
      // No body and no button: Meta writes an authentication template's text.
      const result = await saveRequiredTemplate({
        channelAccountId: whatsapp.channelAccountId,
        role: 'order_code',
        language,
        submit: true,
      });
      if (result.ok) {
        setOutcome(result.submitted ? 'submitted' : 'failed');
      } else if (result.reason === 'already_submitted') {
        // Someone sent it meanwhile: the state read again says where it is.
        setOutcome(null);
      } else {
        setOutcome(
          result.reason === 'not_connected' ||
            result.reason === 'forbidden' ||
            result.reason === 'refused'
            ? result.reason
            : 'failed',
        );
      }
      // The template's state moved: read the employee again.
      router.refresh();
    });

  return (
    <section className={styles.section} data-testid="profile-order-verify-section">
      <h2 className={styles.title}>{t('title')}</h2>
      <p className={styles.quiet}>{t('lead')}</p>
      <label className={styles.switchRow} data-testid="profile-order-verify-row">
        <span className={styles.quiet} data-testid="profile-order-verify-says">
          {enabled ? t('on') : t('off')}
        </span>
        <input
          type="checkbox"
          role="switch"
          className={hire.switch}
          checked={enabled}
          aria-label={t('title')}
          data-testid="profile-order-verify"
          onChange={(e) => onChange(e.target.checked)}
        />
      </label>

      {enabled && available ? (
        <div className={styles.block} data-testid="profile-order-verify-how">
          <h3 className={styles.subtitle}>{t('how')}</h3>
          {whatsapp && shown ? (
            <>
              <p
                className={styles.quiet}
                data-testid="profile-order-verify-whatsapp"
                data-state={shown}
              >
                {t(`whatsapp.${shown}`)}
              </p>
              {shown === 'rejected' && whatsapp.templateReason ? (
                <p className={styles.quiet} data-testid="profile-order-verify-reason">
                  {t('reason')} <UserText>{whatsapp.templateReason}</UserText>
                </p>
              ) : null}
              {shown !== 'approved' ? (
                <p className={styles.quiet} data-testid="profile-order-verify-email-until">
                  {t('emailUntil')}
                </p>
              ) : null}
              {canSend ? (
                confirming ? (
                  /* The question on its own line, the buttons under it: a phone keeps both readable. */
                  <div
                    className={styles.block}
                    role="alertdialog"
                    aria-labelledby="profile-order-verify-confirm"
                    data-testid="profile-order-verify-confirm"
                  >
                    <p id="profile-order-verify-confirm" className={styles.quiet}>
                      {t('confirm')}
                    </p>
                    <span className={styles.confirmActions}>
                      <button
                        type="button"
                        className={styles.confirmKeep}
                        onClick={() => setConfirming(false)}
                        data-testid="profile-order-verify-confirm-no"
                      >
                        {t('confirmNo')}
                      </button>
                      <button
                        type="button"
                        className={styles.confirmSave}
                        disabled={sending}
                        onClick={send}
                        data-testid="profile-order-verify-confirm-yes"
                      >
                        {t('confirmYes')}
                      </button>
                    </span>
                  </div>
                ) : (
                  <span className={styles.confirmActions}>
                    <button
                      type="button"
                      className={styles.confirmKeep}
                      disabled={sending}
                      onClick={() => {
                        setOutcome(null);
                        setConfirming(true);
                      }}
                      data-testid="profile-order-verify-submit"
                    >
                      {sending ? t('sending') : shown === 'rejected' ? t('resubmit') : t('submit')}
                    </button>
                  </span>
                )
              ) : null}
            </>
          ) : (
            <p className={styles.quiet} data-testid="profile-order-verify-no-whatsapp">
              {t.rich('noWhatsapp', {
                channels: (chunks) => (
                  <Link href={CHANNELS_HREF} className={styles.inlineLink}>
                    {chunks}
                  </Link>
                ),
              })}
            </p>
          )}
          {outcome ? (
            <p
              className={outcome === 'submitted' ? styles.quiet : styles.problem}
              role={outcome === 'submitted' ? 'status' : 'alert'}
              data-testid="profile-order-verify-outcome"
            >
              {t.rich(`outcome.${outcome}`, {
                templates: (chunks) => (
                  <Link href={TEMPLATES_HREF} className={styles.inlineLink}>
                    {chunks}
                  </Link>
                ),
              })}
            </p>
          ) : null}
          <p className={styles.note} data-testid="profile-order-verify-neither">
            {t('neither')}
          </p>
        </div>
      ) : null}
    </section>
  );
}
