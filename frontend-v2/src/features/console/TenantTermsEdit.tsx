'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useState, type ComponentProps } from 'react';

import type { ProvisionablePlan, TenantBilling } from '@/api/contracts/console';
import { Button } from '@/design-system/primitives/button/Button';

import { BillingTermsFields, useBillingTerms } from './billing-terms';
import { ConfirmedAction } from './ConfirmedAction';
import styles from './Console.module.css';
import { CreditGrant } from './CreditGrant';
import { TenantBilling as BillingSetup } from './TenantBilling';
import { quoteProvisioning, setTenantTerms } from './create-actions';
import { SELECTION_REFUSALS, type SelectionRefusal } from './selection-refusals';

/** What the edit does to the tenant, by its state today (PLAN.md 3.8). */
type Effect = 'starts' | 'pauses' | 'replaces';

/** A POC, no plan, or a canceled one starts a trial; a paying plan pauses; a trial is replaced. */
export function editEffect(current: TenantBilling | null): Effect {
  if (!current || current.mode !== 'PLAN' || current.status === 'CANCELED') return 'starts';
  return current.status === 'TRIALING' ? 'replaces' : 'pauses';
}

/**
 * Edit billing on an existing organization (Omer 05.12; PLAN.md 3.8): the
 * create's own controls - the plan (or keep it), credits, the trial and its
 * first charge date, any discount - priced by the server with the tenant's
 * billing today beside it. Omer goes through the tenants one by one to set
 * each first charge date; a tenant never edited runs as before.
 */
export function TenantTermsEdit({
  tenantId,
  plans,
  billing,
}: {
  readonly tenantId: string;
  readonly plans: readonly ProvisionablePlan[] | undefined;
  /**
   * The tenant's billing setup (the old "billing" card, Supervisor 05.12):
   * its plan, its setup, Resend or Repair - drawn at the top of this card.
   */
  readonly billing: Omit<ComponentProps<typeof BillingSetup>, 'tenantId' | 'embedded'>;
}) {
  const t = useTranslations('console.terms');
  const tCreate = useTranslations('console.create');
  const format = useFormatter();
  const [open, setOpen] = useState(false);
  const terms = useBillingTerms({
    plans,
    planOptional: true,
    // Asked only while open: a closed card reads nothing.
    enabled: open,
    ask: (selection) => quoteProvisioning(selection, tenantId),
  });

  const setup = <BillingSetup tenantId={tenantId} embedded {...billing} />;

  if (!open) {
    return (
      <section className={styles.card} aria-labelledby="tenant-terms" data-testid="tenant-terms">
        <h2 id="tenant-terms" className={styles.cardTitle}>
          {t('title')}
        </h2>
        {setup}
        <p className={styles.quiet}>{t('lead')}</p>
        <span className={styles.confirmActions}>
          <Button size="sm" onClick={() => setOpen(true)} data-testid="terms-open">
            {t('open')}
          </Button>
        </span>
        <CreditGrant tenantId={tenantId} />
      </section>
    );
  }

  const date = (day: string) =>
    format.dateTime(new Date(`${day.slice(0, 10)}T00:00:00Z`), {
      dateStyle: 'long',
      timeZone: 'UTC',
    });
  const quote = terms.quote.state === 'ready' ? terms.quote.quote : null;
  const current = quote?.current ?? null;
  const effect = editEffect(current);
  const firstCharge = quote?.firstChargeAt ?? terms.firstCharge;
  const plan = quote?.plan.name ?? terms.plan?.name ?? '';

  return (
    <section className={styles.card} aria-labelledby="tenant-terms" data-testid="tenant-terms">
      <h2 id="tenant-terms" className={styles.cardTitle}>
        {t('title')}
      </h2>
      {setup}
      {current ? <Today current={current} date={date} /> : null}

      <BillingTermsFields
        terms={terms}
        id="edit"
        keepLabel={billing.access.state === 'ACTIVE_POC' ? 'keepPlanPoc' : 'keepPlan'}
      />

      {/* Never a date the trial fields do not show: hidden while either says it is wrong. */}
      {quote && !terms.trialWrong ? (
        <p className={styles.quiet} data-testid="terms-effect">
          {terms.days === 0
            ? t('effectToday')
            : t(`effect.${effect}`, { plan, date: date(firstCharge) })}
        </p>
      ) : null}

      <span className={styles.confirmActions}>
        <Button size="sm" onClick={() => setOpen(false)} data-testid="terms-close">
          {tCreate('cancel')}
        </Button>
      </span>
      <ConfirmedAction
        label={t('submit')}
        variant="primary"
        disabled={!terms.ready}
        sentences={[
          terms.days === 0
            ? t('effectToday')
            : t(`effect.${effect}`, { plan, date: date(firstCharge) }),
          t('confirmNotice'),
        ]}
        yes={t('yes')}
        run={() =>
          terms.selection
            ? setTenantTerms(tenantId, terms.selection)
            : Promise.resolve({ ok: false, reason: 'invalid' } as const)
        }
        done={(result) => t('done', { date: date(result.firstChargeAt ?? firstCharge) })}
        refused={(result) =>
          (SELECTION_REFUSALS as readonly string[]).includes(result.reason)
            ? tCreate(`quoteRefused.${result.reason as SelectionRefusal}`)
            : t(`refusal.${result.reason as 'held' | 'invalid' | 'forbidden' | 'unreachable'}`)
        }
        testid="terms-submit"
      />
      <CreditGrant tenantId={tenantId} />
    </section>
  );
}

/** The tenant's billing today, as the list has it (PLAN.md 3.7). */
function Today({
  current,
  date,
}: {
  readonly current: TenantBilling;
  readonly date: (day: string) => string;
}) {
  const t = useTranslations('console.terms.today');
  const tList = useTranslations('console.tenants.billing');
  const mode = (['POC', 'PLAN', 'NONE'] as const).find((each) => each === current.mode);
  return (
    <dl className={styles.facts} data-testid="terms-today">
      <dt>{t('mode')}</dt>
      <dd>
        {mode ? tList(`mode.${mode}`) : current.mode}
        {current.planName && mode !== 'NONE' && current.planName !== current.mode
          ? ` · ${current.planName}`
          : ''}
      </dd>
      <dt>{t('credits')}</dt>
      <dd>
        {current.monthlyCredits === null
          ? '-'
          : tList('perMonth', { credits: current.monthlyCredits })}
        {current.creditsLeft !== null
          ? ` · ${tList('left', { credits: Math.round(current.creditsLeft) })}`
          : ''}
      </dd>
      <dt>{t('card')}</dt>
      <dd>
        {current.hasCard === null ? '-' : current.hasCard ? tList('card.yes') : tList('card.no')}
      </dd>
      <dt>{t('firstCharge')}</dt>
      <dd>
        {current.chargeDateSet && current.firstChargeAt
          ? date(current.firstChargeAt)
          : tList('notSet')}
        {current.aiStopped ? ` · ${tList('aiStopped')}` : ''}
      </dd>
    </dl>
  );
}
