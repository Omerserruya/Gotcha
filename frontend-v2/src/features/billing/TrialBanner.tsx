'use client';

import { useFormatter, useTranslations } from 'next-intl';

import { SupportRefused } from '@/features/support/SupportRefused';

import { CardSession } from './CardSession';
import type { TrialPhase } from './trial-phase';
import styles from './TrialBanner.module.css';

/**
 * ★★ The trial is ending, on every product page (Omer 05.12): 4 days before,
 * the day before, the day, and after it, when the AI has stopped. No dead
 * end: its Add a card is Billing's own card entry, opened right here.
 */
export function TrialBanner({
  phase,
  endsAt,
  live,
}: {
  readonly phase: TrialPhase;
  readonly endsAt: string;
  /** BILLING_WRITES=on for this deployment - decided on the server. */
  readonly live: boolean;
}) {
  const t = useTranslations('billing.trialBanner');
  const held = useTranslations('billing.held');
  const format = useFormatter();
  const date = format.dateTime(new Date(endsAt), {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  });
  const urgent = phase.phase === 'today' || phase.phase === 'ended';
  return (
    <div
      className={urgent ? `${styles.banner} ${styles.urgent}` : styles.banner}
      role={phase.phase === 'ended' ? 'alert' : 'status'}
      data-testid="trial-banner"
      data-phase={phase.phase}
    >
      <p className={styles.line}>
        {phase.phase === 'days' ? t('days', { days: phase.days, date }) : t(phase.phase)}
      </p>
      <SupportRefused kind="billing">
        <CardSession
          live={live}
          label={t('add')}
          className={styles.action}
          sentence={held('addCard')}
          heldTag={held('tag')}
          heldWhy={held('why')}
          testid="trial-add-card"
        />
      </SupportRefused>
    </div>
  );
}
