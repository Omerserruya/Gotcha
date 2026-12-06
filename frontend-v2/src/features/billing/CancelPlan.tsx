'use client';

import { useTranslations } from 'next-intl';
import { useState, useTransition } from 'react';

import { SupportRefused } from '@/features/support/SupportRefused';

import styles from './Billing.module.css';
import { cancelSubscription, type CancelOutcome } from './cancel-action';

/**
 * ★ Cancel anytime, from Billing (Omer 05.12; PLAN.md 3.5). In a trial it is
 * immediate and nothing is charged; after paying, the plan stays on to the
 * period's end. The confirm says which. A plan already ending draws nothing
 * here - the hero says "ends on".
 */
export function CancelPlan({
  plan,
  until,
  trialing,
}: {
  readonly plan: string;
  /** TRIALING: the cancel is immediate. */
  readonly trialing: boolean;
  /** The period's end, already in words; null when the subscription does not say. */
  readonly until: string | null;
}) {
  const t = useTranslations('billing.cancel');
  const [confirming, setConfirming] = useState(false);
  const [outcome, setOutcome] = useState<CancelOutcome | null>(null);
  const [pending, start] = useTransition();

  if (outcome?.ok) {
    return (
      <p className={styles.cancelDone} role="status" data-testid="cancel-done">
        {trialing
          ? t('doneTrial')
          : until
            ? t('done', { plan, date: until })
            : t('doneNoDate', { plan })}
      </p>
    );
  }
  return (
    <SupportRefused kind="billing">
      <div className={styles.cancel} data-testid="cancel-plan">
        {confirming ? (
          <div role="alertdialog" aria-labelledby="cancel-plan-ask" className={styles.cancelAsk}>
            <p id="cancel-plan-ask">
              {trialing
                ? t('askTrial')
                : until
                  ? t('ask', { plan, date: until })
                  : t('askNoDate', { plan })}
            </p>
            <span className={styles.cancelActions}>
              <button
                type="button"
                className={styles.cancelKeep}
                onClick={() => setConfirming(false)}
                data-testid="cancel-plan-no"
              >
                {t('keep')}
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={() =>
                  start(async () => {
                    setOutcome(
                      await cancelSubscription().catch(
                        () => ({ ok: false, reason: 'failed' }) as const,
                      ),
                    );
                    setConfirming(false);
                  })
                }
                data-testid="cancel-plan-yes"
              >
                {t('yes')}
              </button>
            </span>
          </div>
        ) : (
          <button
            type="button"
            className={styles.cancelOpen}
            onClick={() => {
              setOutcome(null);
              setConfirming(true);
            }}
            data-testid="cancel-plan-open"
          >
            {t('open')}
          </button>
        )}
        {outcome && !outcome.ok ? (
          <p className={styles.cancelProblem} role="alert" data-testid="cancel-problem">
            {t(`refused.${outcome.reason}`)}
          </p>
        ) : null}
      </div>
    </SupportRefused>
  );
}
