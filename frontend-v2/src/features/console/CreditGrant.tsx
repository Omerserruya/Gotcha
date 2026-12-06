'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useState } from 'react';

import { Input } from '@/design-system/primitives/input/Input';

import { ConfirmedAction } from './ConfirmedAction';
import styles from './Console.module.css';
import { manualBillingEdit, type ManualBillingResult } from './edit-actions';
import { useEditRefusal, useEditWarnings } from './TenantStatusEdit';

/** The route's ceiling on credits given at once (`billingManualSchema`). */
const CREDITS_MAX = 1_000_000;

/**
 * A one-off grant of credits (Supervisor 05.12: kept from the retired "plan
 * and credits" card, under its own label in the terms). Backend's POST
 * /billing/manual `add_credits`: NEVER A CHARGE, and it leaves the plan and
 * its renewal as they are.
 */
export function CreditGrant({ tenantId }: { readonly tenantId: string }) {
  const t = useTranslations('console.edit');
  const tGrant = useTranslations('console.terms.grant');
  const format = useFormatter();
  const refusal = useEditRefusal();
  const warnings = useEditWarnings();
  const [credits, setCredits] = useState('');
  const value = Number(credits);
  const valid = credits !== '' && Number.isInteger(value) && value > 0 && value <= CREDITS_MAX;

  return (
    <div className={styles.grant} data-testid="credit-grant">
      <h3 id="credit-grant" className={styles.cardTitle}>
        {tGrant('title')}
      </h3>
      <p className={styles.quiet}>{tGrant('lead')}</p>
      <Input
        label={t('plan.credits')}
        inputMode="numeric"
        value={credits}
        error={
          credits === '' || valid
            ? undefined
            : t('plan.creditsInvalid', { max: format.number(CREDITS_MAX) })
        }
        onChange={(event) => setCredits(event.target.value)}
      />
      <ConfirmedAction<ManualBillingResult>
        label={tGrant('title')}
        variant="primary"
        disabled={!valid}
        sentences={
          valid ? [t('plan.what.add_credits', { credits: value }), t('plan.renewalUnchanged')] : []
        }
        reason={t('reason')}
        yes={t('plan.yes')}
        run={({ reason }) =>
          valid
            ? manualBillingEdit(tenantId, { action: 'add_credits', units: value }, reason)
            : Promise.resolve({ ok: false, reason: 'invalid' } as const)
        }
        done={() => t('plan.done.add_credits')}
        notes={warnings}
        refused={refusal}
        testid="credit-grant-submit"
      />
    </div>
  );
}
