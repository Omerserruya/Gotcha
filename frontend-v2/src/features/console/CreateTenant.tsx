'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';

import type { ProvisionablePlan, ProvisioningQuote } from '@/api/contracts/console';
import { Button } from '@/design-system/primitives/button/Button';
import { Input } from '@/design-system/primitives/input/Input';

import { ConfirmedAction } from './ConfirmedAction';
import styles from './Console.module.css';
import {
  createTenant,
  quoteProvisioning,
  type NewDiscount,
  type NewTenant,
  type PaidSelection,
} from './create-actions';
import { SELECTION_REFUSALS, type SelectionRefusal } from './selection-refusals';

/** Legacy's slug rule, the route's own regex (system.ts:342). */
export const slugify = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
const SLUG = /^[a-z0-9-]{2,50}$/;

type Quote =
  | { readonly state: 'none' }
  | { readonly state: 'loading' }
  | { readonly state: 'ready'; readonly quote: ProvisioningQuote }
  | { readonly state: 'refused'; readonly reason: SelectionRefusal };

type Interval = 'MONTHLY' | 'ANNUAL';
export const DURATIONS = ['1', '2', '3', '6', '12', 'forever'] as const;
type Duration = (typeof DURATIONS)[number];
type DiscountKind = 'none' | 'PERCENT' | 'FIXED';

/** Omer 05.12: 14 days, unless the operator says otherwise. */
export const DEFAULT_TRIAL_DAYS = 14;
const MAX_TRIAL_DAYS = 90;
const DAY_MS = 86_400_000;

/** Today in Asia/Jerusalem, where the server counts the trial's days (PLAN.md 3.1). */
export const jerusalemToday = (now: Date = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(now);
/** An annual charge covers 12 months: its discount is 12 months or forever (PLAN.md 3.2). */
export const ANNUAL_DURATIONS: readonly Duration[] = ['12', 'forever'];

/** `YYYY-MM-DD` of the calendar day `days` after `today`. */
export const dayAfter = (today: string, days: number) =>
  new Date(Date.parse(`${today}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
/** Whole days from `today` to `date` (both `YYYY-MM-DD`). */
export const daysUntil = (today: string, date: string) =>
  Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS);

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
  const [interval, setPeriod] = useState<Interval>('MONTHLY');
  const [planId, setPlanId] = useState('');
  const [chatKey, setChatKey] = useState<string | null>(null);
  const [voiceKey, setVoiceKey] = useState<string | null>(null);
  const [credits, setCredits] = useState('');
  const [trialDays, setTrialDays] = useState(String(DEFAULT_TRIAL_DAYS));
  const [discountKind, setDiscountKind] = useState<DiscountKind>('none');
  const [discountValue, setDiscountValue] = useState('');
  const [duration, setDuration] = useState<Duration>('3');
  const [note, setNote] = useState('');
  const [answer, setAnswer] = useState<{
    readonly key: string;
    readonly result: Awaited<ReturnType<typeof quoteProvisioning>>;
  } | null>(null);
  // Read once: the trial's dates count from the day the page drew, in Jerusalem.
  const [today] = useState(() => jerusalemToday());

  const plan = plans?.find((candidate) => candidate.id === planId) ?? null;
  const durations = interval === 'ANNUAL' ? ANNUAL_DURATIONS : DURATIONS;

  const days = Number(trialDays);
  const daysValid =
    trialDays !== '' && Number.isInteger(days) && days >= 0 && days <= MAX_TRIAL_DAYS;
  const firstCharge = daysValid ? dayAfter(today, days) : '';

  const creditsValue = Number(credits);
  const creditsValid =
    credits !== '' &&
    Number.isInteger(creditsValue) &&
    creditsValue > 0 &&
    creditsValue <= 1_000_000;

  const value = Number(discountValue);
  const discountValid =
    discountKind === 'none' ||
    (discountValue !== '' &&
      Number.isFinite(value) &&
      value > 0 &&
      (discountKind === 'FIXED' || (Number.isInteger(value) && value <= 100)));
  const discount: NewDiscount | null =
    discountKind === 'none' || !discountValid
      ? null
      : {
          type: discountKind,
          value,
          durationMonths: duration === 'forever' ? null : (Number(duration) as 1 | 2 | 3 | 6 | 12),
        };
  // The plan's own credits are no override: null, and the plan decides.
  const override = creditsValid && creditsValue !== plan?.includedCredits ? creditsValue : null;

  /*
   * The server is the only source of the total: asked again on every change
   * of selection, and an answer counts only for the selection it was asked
   * for - a slow answer to an older choice is never the one approved.
   */
  const selection: PaidSelection | null =
    planId && daysValid && discountValid && creditsValid
      ? {
          planVersionId: planId,
          billingInterval: interval,
          chatVolumeOptionKey: chatKey,
          voiceVolumeOptionKey: voiceKey,
          monthlyCreditsOverride: override,
          trialDays: days,
          discount,
        }
      : null;
  const selectionKey = selection ? JSON.stringify(selection) : null;
  useEffect(() => {
    if (!selectionKey) return;
    let cancelled = false;
    void quoteProvisioning(JSON.parse(selectionKey) as PaidSelection)
      // A rejected action (network, a deploy in between) is a failed quote,
      // never a "quoting" that waits forever with Create greyed out.
      .catch(() => ({ ok: false, reason: 'failed' }) as const)
      .then((result) => {
        if (!cancelled) setAnswer({ key: selectionKey, result });
      });
    return () => {
      cancelled = true;
    };
  }, [selectionKey]);
  const quote: Quote = !selectionKey
    ? { state: 'none' }
    : answer?.key !== selectionKey
      ? { state: 'loading' }
      : answer.result.ok
        ? { state: 'ready', quote: answer.result.quote }
        : { state: 'refused', reason: answer.result.reason };

  if (!open) {
    return (
      <Button variant="primary" size="sm" onClick={() => setOpen(true)} data-testid="create-open">
        {t('open')}
      </Button>
    );
  }

  const choosePlan = (id: string) => {
    setPlanId(id);
    setChatKey(null);
    setVoiceKey(null);
    // The plan's own credits a month, until somebody types another number.
    const next = plans?.find((each) => each.id === id);
    setCredits(next?.includedCredits != null ? String(next.includedCredits) : '');
  };

  const ready =
    name.trim() !== '' &&
    SLUG.test(slug) &&
    adminName.trim() !== '' &&
    /^\S+@\S+\.\S+$/.test(adminEmail.trim()) &&
    !!plan &&
    creditsValid &&
    quote.state === 'ready' &&
    quote.quote.chargeable;

  const input: NewTenant = {
    name: name.trim(),
    slug,
    adminEmail: adminEmail.trim(),
    adminName: adminName.trim(),
    locale,
    billing: {
      planVersionId: planId,
      billingInterval: interval,
      chatVolumeOptionKey: chatKey,
      voiceVolumeOptionKey: voiceKey,
      monthlyCreditsOverride: override,
      trialDays: daysValid ? days : DEFAULT_TRIAL_DAYS,
      discount,
      ...(note.trim() ? { commercialNote: note.trim() } : {}),
    },
  };
  const money = (amount: string, currency: string) =>
    format.number(Number(amount), { style: 'currency', currency, maximumFractionDigits: 2 });
  const date = (day: string) =>
    format.dateTime(new Date(day), { dateStyle: 'long', timeZone: 'UTC' });
  const per = (q: ProvisioningQuote) => (q.interval === 'ANNUAL' ? 'year' : 'month');

  return (
    <section className={styles.card} aria-labelledby="create-tenant" data-testid="create-tenant">
      <h2 id="create-tenant" className={styles.cardTitle}>
        {t('title')}
      </h2>
      <div className={styles.assign}>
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

      <div className={styles.field}>
        <span className={styles.fieldLabel} id="create-interval">
          {t('interval.label')}
        </span>
        <div className={styles.assign} role="radiogroup" aria-labelledby="create-interval">
          {(['MONTHLY', 'ANNUAL'] as const).map((each) => (
            <Button
              key={each}
              size="sm"
              role="radio"
              aria-checked={interval === each}
              variant={interval === each ? 'primary' : 'secondary'}
              onClick={() => {
                setPeriod(each);
                // An annual charge covers the year: its discount runs 12 months or forever.
                if (each === 'ANNUAL' && !ANNUAL_DURATIONS.includes(duration)) setDuration('12');
              }}
              data-testid={`interval-${each}`}
            >
              {t(`interval.${each}`)}
            </Button>
          ))}
        </div>
      </div>

      {plans === undefined ? (
        <p className={styles.refused} role="alert" data-testid="create-plans-unread">
          {t('plansUnread')}
        </p>
      ) : (
        <>
          <div className={styles.assign}>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>{t('plan')}</span>
              <select
                className={styles.select}
                value={planId}
                onChange={(event) => choosePlan(event.target.value)}
                data-testid="create-plan"
              >
                <option value="">{t('choosePlan')}</option>
                {plans.map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.name}
                  </option>
                ))}
              </select>
            </label>
            {plan?.chatVolumeEnabled && plan.chatOptions.length > 0 ? (
              <VolumeSelect
                label={t('chatVolume')}
                options={plan.chatOptions}
                value={chatKey}
                onChange={setChatKey}
                testid="create-chat"
              />
            ) : null}
            {plan?.voiceVolumeEnabled && plan.voiceOptions.length > 0 ? (
              <VolumeSelect
                label={t('voiceVolume')}
                options={plan.voiceOptions}
                value={voiceKey}
                onChange={setVoiceKey}
                testid="create-voice"
              />
            ) : null}
          </div>

          {plan ? (
            <>
              <div className={styles.assign}>
                <Input
                  label={t('credits')}
                  inputMode="numeric"
                  value={credits}
                  hint={
                    plan.includedCredits != null
                      ? t('creditsHint', { plan: plan.name, credits: plan.includedCredits })
                      : undefined
                  }
                  error={credits === '' || creditsValid ? undefined : t('creditsInvalid')}
                  onChange={(event) => setCredits(event.target.value)}
                  data-testid="create-credits"
                />
                <Input
                  label={t('trial.days')}
                  inputMode="numeric"
                  value={trialDays}
                  error={daysValid ? undefined : t('trial.daysInvalid', { max: MAX_TRIAL_DAYS })}
                  onChange={(event) => setTrialDays(event.target.value)}
                  data-testid="create-trial-days"
                />
                <Input
                  label={t('trial.firstCharge')}
                  type="date"
                  value={firstCharge}
                  min={today}
                  max={dayAfter(today, MAX_TRIAL_DAYS)}
                  onChange={(event) => {
                    // The date moves the days, and the days move the date.
                    if (event.target.value)
                      setTrialDays(String(daysUntil(today, event.target.value)));
                  }}
                  data-testid="create-first-charge"
                />
              </div>
              {daysValid ? (
                <p className={styles.quiet} data-testid="create-trial-line">
                  {days === 0 ? t('trial.none') : t('trial.cardBy', { date: date(firstCharge) })}
                </p>
              ) : null}

              <div className={styles.field}>
                <span className={styles.fieldLabel} id="create-discount">
                  {t('discount.label')}
                </span>
                <div className={styles.assign} role="radiogroup" aria-labelledby="create-discount">
                  {(['none', 'PERCENT', 'FIXED'] as const).map((each) => (
                    <Button
                      key={each}
                      size="sm"
                      role="radio"
                      aria-checked={discountKind === each}
                      variant={discountKind === each ? 'primary' : 'secondary'}
                      onClick={() => setDiscountKind(each)}
                      data-testid={`discount-${each}`}
                    >
                      {t(`discount.${each}`)}
                    </Button>
                  ))}
                </div>
              </div>
              {discountKind !== 'none' ? (
                <div className={styles.assign}>
                  <Input
                    label={
                      discountKind === 'PERCENT'
                        ? t('discount.percentValue')
                        : t('discount.fixedValue')
                    }
                    inputMode="decimal"
                    value={discountValue}
                    error={
                      discountValue === '' || discountValid
                        ? undefined
                        : discountKind === 'PERCENT'
                          ? t('discount.percentInvalid')
                          : t('discount.fixedInvalid')
                    }
                    onChange={(event) => setDiscountValue(event.target.value)}
                    data-testid="create-discount-value"
                  />
                  <label className={styles.field}>
                    <span className={styles.fieldLabel}>{t('discount.for')}</span>
                    <select
                      className={styles.select}
                      value={duration}
                      onChange={(event) => setDuration(event.target.value as Duration)}
                      data-testid="create-discount-duration"
                    >
                      {durations.map((each) => (
                        <option key={each} value={each}>
                          {each === 'forever'
                            ? t('discount.forever')
                            : t('discount.months', { count: Number(each) })}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              ) : null}
            </>
          ) : null}

          {quote.state === 'loading' ? <p className={styles.quiet}>{t('quoting')}</p> : null}
          {quote.state === 'refused' ? (
            <p className={styles.refused} role="alert" data-testid="create-quote-refused">
              {t(`quoteRefused.${quote.reason}`)}
            </p>
          ) : null}
          {quote.state === 'ready' ? (
            <>
              <dl className={styles.facts} data-testid="create-quote">
                <dt>{t('quote.plan')}</dt>
                <dd>{quote.quote.plan.name}</dd>
                <dt>{t('quote.total')}</dt>
                <dd>
                  {t('quote.per', {
                    amount: money(quote.quote.fullAmount, quote.quote.currency),
                    interval: per(quote.quote),
                  })}
                </dd>
                {quote.quote.annualDiscountPercent > 0 ? (
                  <>
                    <dt>{t('quote.annual')}</dt>
                    <dd>{t('quote.annualOff', { percent: quote.quote.annualDiscountPercent })}</dd>
                  </>
                ) : null}
                <dt>{t('quote.credits')}</dt>
                <dd>{format.number(quote.quote.includedCredits)}</dd>
              </dl>
              <PayLine
                quote={quote.quote}
                discounted={discount !== null}
                money={money}
                date={date}
              />
            </>
          ) : null}
          {quote.state === 'ready' && !quote.quote.chargeable ? (
            <p className={styles.notice} data-testid="create-not-chargeable">
              {t('quote.notChargeable')}
            </p>
          ) : null}
        </>
      )}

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
            plan: plan?.name ?? '',
            days: input.billing.trialDays,
            date: firstCharge ? date(firstCharge) : '',
          }),
          t('confirmEmail', { email: input.adminEmail }),
        ]}
        yes={t('yes')}
        run={() => createTenant(input)}
        done={() => t('done', { name: input.name })}
        refused={(result) =>
          result.reason === 'setup_incomplete'
            ? t('setupIncomplete', { name: input.name })
            : (SELECTION_REFUSALS as readonly string[]).includes(result.reason)
              ? t(`quoteRefused.${result.reason as SelectionRefusal}`)
              : tRefusal(
                  result.reason as 'held' | 'slug_taken' | 'invalid' | 'poc_retired' | 'forbidden',
                )
        }
        testid="create-submit"
      />
    </section>
  );
}

/**
 * What they pay and until when, in the server's figures only. A discount the
 * server has not priced draws no line: never a figure the screen made up.
 */
function PayLine({
  quote,
  discounted,
  money,
  date,
}: {
  readonly quote: ProvisioningQuote;
  readonly discounted: boolean;
  readonly money: (amount: string, currency: string) => string;
  readonly date: (day: string) => string;
}) {
  const t = useTranslations('console.create.pays');
  const interval = quote.interval === 'ANNUAL' ? 'year' : 'month';
  const full = money(quote.fullAmount, quote.currency);
  let line: string | null = null;
  if (!discounted) {
    line = t('plain', { amount: full, interval });
  } else if (quote.discount) {
    const amount = money(quote.discountedAmount, quote.currency);
    line = quote.discount.endsAt
      ? t('until', { amount, interval, date: date(quote.discount.endsAt), full })
      : t('forever', { amount, interval });
  }
  return line ? (
    <p className={styles.confirmSentence} data-testid="create-pays">
      {line}
    </p>
  ) : null;
}

/** A plan's volume picker, by KEY (the route prices it). */
export function VolumeSelect({
  label,
  options,
  value,
  onChange,
  testid,
}: {
  readonly label: string;
  readonly options: readonly { readonly key: string; readonly dailyVolume: number }[];
  readonly value: string | null;
  readonly onChange: (key: string | null) => void;
  readonly testid: string;
}) {
  const t = useTranslations('console.create');
  return (
    <label className={styles.field}>
      <span className={styles.fieldLabel}>{label}</span>
      <select
        className={styles.select}
        value={value ?? ''}
        onChange={(event) => onChange(event.target.value || null)}
        data-testid={testid}
      >
        <option value="">{t('planDefault')}</option>
        {options.map((option) => (
          <option key={option.key} value={option.key}>
            {t('perDay', { count: option.dailyVolume })}
          </option>
        ))}
      </select>
    </label>
  );
}
