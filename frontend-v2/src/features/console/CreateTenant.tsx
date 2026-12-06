'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useState } from 'react';

import type { ProvisionablePlan } from '@/api/contracts/console';
import { Button } from '@/design-system/primitives/button/Button';
import { Input } from '@/design-system/primitives/input/Input';

import { BillingTermsFields, DEFAULT_TRIAL_DAYS, useBillingTerms } from './billing-terms';
import { ConfirmedAction } from './ConfirmedAction';
import { CreateCustomApp } from './CreateCustomApp';
import { customAppOf, NO_CUSTOM_APP } from './create-custom-app';
import styles from './Console.module.css';
import { createTenant, quoteProvisioning, type NewTenant } from './create-actions';
import { SELECTION_REFUSALS, type SelectionRefusal } from './selection-refusals';

/** Legacy's slug rule, the route's own regex (system.ts:342). */
export const slugify = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
const SLUG = /^[a-z0-9-]{2,50}$/;

/**
 * Create an organization (legacy tenants page's form and `BillingSection`).
 *
 * Always a plan, monthly or annual (Omer 05.12): the POC, an organization
 * with credits and no plan, is gone. The plan and its volume options by KEY,
 * its credits a month (the plan's own, editable as an override), a trial
 * whose length and first charge date move together, and any discount.
 *
 * The SERVER's quote is read again on every change - the screen computes no
 * figure, so what the operator approves is what provisioning freezes.
 */
export function CreateTenant({
  plans,
}: {
  readonly plans: readonly ProvisionablePlan[] | undefined;
}) {
  const t = useTranslations('console.create');
  const tRefusal = useTranslations('console.create.refusal');
  const format = useFormatter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [adminName, setAdminName] = useState('');
  const [adminEmail, setAdminEmail] = useState('');
  // The workspace's language: its emails and its onboarding (system.ts, 02bd198f). Hebrew first.
  const [locale, setLocale] = useState<NewTenant['locale']>('he');
  const [note, setNote] = useState('');
  const [app, setApp] = useState(NO_CUSTOM_APP);
  const terms = useBillingTerms({ plans, ask: (selection) => quoteProvisioning(selection) });

  if (!open) {
    return (
      <Button variant="primary" size="sm" onClick={() => setOpen(true)} data-testid="create-open">
        {t('open')}
      </Button>
    );
  }

  const ready =
    name.trim() !== '' &&
    SLUG.test(slug) &&
    adminName.trim() !== '' &&
    /^\S+@\S+\.\S+$/.test(adminEmail.trim()) &&
    terms.ready &&
    customAppOf(app).state !== 'invalid';
  const custom = customAppOf(app);

  const input: NewTenant = {
    name: name.trim(),
    slug,
    adminEmail: adminEmail.trim(),
    adminName: adminName.trim(),
    locale,
    billing: {
      planVersionId: terms.planId,
      billingInterval: terms.interval,
      chatVolumeOptionKey: terms.chatKey,
      voiceVolumeOptionKey: terms.voiceKey,
      monthlyCreditsOverride: terms.selection?.monthlyCreditsOverride ?? null,
      trialDays: terms.daysValid ? terms.days : DEFAULT_TRIAL_DAYS,
      discount: terms.discount,
      ...(note.trim() ? { commercialNote: note.trim() } : {}),
    },
    // Left out entirely when there is no app (Backend 06.12).
    ...(custom.state === 'ok' ? { shopifyCustomApp: custom.value } : {}),
  };
  const date = (day: string) =>
    format.dateTime(new Date(day), { dateStyle: 'long', timeZone: 'UTC' });

  return (
    <section className={styles.card} aria-labelledby="create-tenant" data-testid="create-tenant">
      <h2 id="create-tenant" className={styles.cardTitle}>
        {t('title')}
      </h2>
      <div className={styles.fieldRow}>
        <Input
          label={t('name')}
          value={name}
          maxLength={100}
          onChange={(event) => {
            const next = event.target.value;
            // The slug follows the name until somebody edits it.
            if (slug === '' || slug === slugify(name)) setSlug(slugify(next));
            setName(next);
          }}
        />
        <Input
          label={t('slug')}
          value={slug}
          dir="ltr"
          maxLength={50}
          hint={t('slugHint')}
          error={slug === '' || SLUG.test(slug) ? undefined : t('slugInvalid')}
          onChange={(event) => setSlug(event.target.value)}
        />
        <Input
          label={t('adminName')}
          value={adminName}
          onChange={(e) => setAdminName(e.target.value)}
        />
        <Input
          label={t('adminEmail')}
          type="email"
          dir="ltr"
          value={adminEmail}
          onChange={(event) => setAdminEmail(event.target.value)}
        />
      </div>

      <div className={styles.field}>
        <span className={styles.fieldLabel} id="create-language">
          {t('language')}
        </span>
        <div className={styles.assign} role="radiogroup" aria-labelledby="create-language">
          {(['he', 'en'] as const).map((each) => (
            <Button
              key={each}
              size="sm"
              role="radio"
              aria-checked={locale === each}
              variant={locale === each ? 'primary' : 'secondary'}
              onClick={() => setLocale(each)}
              lang={each}
              dir={each === 'he' ? 'rtl' : 'ltr'}
              data-testid={`locale-${each}`}
            >
              {t(`languages.${each}`)}
            </Button>
          ))}
        </div>
        <span className={styles.quiet}>{t('languageHint')}</span>
      </div>

      <BillingTermsFields terms={terms} id="create" />

      <CreateCustomApp draft={app} onChange={setApp} />

      <Input
        label={t('note')}
        value={note}
        maxLength={2000}
        placeholder={t('notePlaceholder')}
        onChange={(event) => setNote(event.target.value)}
      />

      <span className={styles.confirmActions}>
        <Button size="sm" onClick={() => setOpen(false)}>
          {t('cancel')}
        </Button>
      </span>
      <ConfirmedAction
        label={t('submit')}
        variant="primary"
        disabled={!ready}
        sentences={[
          t('confirm', {
            name: input.name,
            plan: terms.plan?.name ?? '',
            days: input.billing.trialDays,
            date: terms.firstCharge ? date(terms.firstCharge) : '',
          }),
          t('confirmEmail', { email: input.adminEmail }),
          ...(custom.state === 'ok'
            ? [t('customApp.confirm', { shop: custom.value.shopDomain })]
            : []),
        ]}
        yes={t('yes')}
        run={async () => {
          const result = await createTenant(input);
          // ★★ The secret never stays in the page once it was sent - nor after a refusal.
          setApp((now) =>
            now.clientSecret === '' ? now : { ...now, clientSecret: '', secretCleared: true },
          );
          return result;
        }}
        done={() => t('done', { name: input.name })}
        refused={(result) =>
          result.reason === 'setup_incomplete'
            ? t('setupIncomplete', { name: input.name })
            : result.reason === 'custom_app'
              ? t(`customApp.refused.${result.code}`, {
                  shop: input.shopifyCustomApp?.shopDomain ?? '',
                })
              : (SELECTION_REFUSALS as readonly string[]).includes(result.reason)
                ? t(`quoteRefused.${result.reason as SelectionRefusal}`)
                : tRefusal(
                    result.reason as
                      'held' | 'slug_taken' | 'invalid' | 'poc_retired' | 'forbidden',
                  )
        }
        testid="create-submit"
      />
    </section>
  );
}
