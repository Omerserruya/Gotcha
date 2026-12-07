'use client';

import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { CalendarDays } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import type { ProvisionablePlan, ProvisioningQuote } from '@/api/contracts/console';
import { Button } from '@/design-system/primitives/button/Button';
import { Input } from '@/design-system/primitives/input/Input';
import { moneyText } from '@/i18n/money';

import styles from './Console.module.css';
import type { NewDiscount, QuoteResult, TermsSelection } from './create-actions';
import type { SelectionRefusal } from './selection-refusals';
import {
  chargeDateValid,
  dayAfter,
  daysUntil,
  fromDate,
  fromDays,
  MAX_TRIAL_DAYS,
  trialDaysValid,
  trialFields,
} from './trial-sync';

export { dayAfter, daysUntil, MAX_TRIAL_DAYS };

/*
 * A tenant's commercial terms, drawn the same on create and on an existing
 * tenant's edit (Omer 05.12): the period, the plan, its credits a month, a
 * trial whose days and first charge date move together, and any discount -
 * priced by the SERVER on every change, and only its answer drawn.
 */

export type Quote =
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

/** Today in Asia/Jerusalem, where the server counts the trial's days (PLAN.md 3.1). */
export const jerusalemToday = (now: Date = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(now);
/** An annual charge covers 12 months: its discount is 12 months or forever (PLAN.md 3.2). */
export const ANNUAL_DURATIONS: readonly Duration[] = ['12', 'forever'];

/** `YYYY-MM-DD` as Israel writes it: `19.12.2026`. */
export const dotted = (iso: string) => {
  const [y, m, d] = iso.split('-');
  return `${d}.${m}.${y}`;
};
/** `19.12.2026` (or `19/12/2026`, one-digit day or month) → `YYYY-MM-DD`; null when it is no real day. */
export const fromDotted = (text: string): string | null => {
  const match = /^(\d{1,2})[./](\d{1,2})[./](\d{4})$/.exec(text.trim());
  if (!match) return null;
  const iso = `${match[3]}-${match[2]!.padStart(2, '0')}-${match[1]!.padStart(2, '0')}`;
  const at = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== iso ? null : iso;
};

/** What is being typed in the date field, and the date it was typed over. */
type DateTyping = { readonly text: string; readonly over: string } | null;

/**
 * The text typed, while it is current: once the days move the date, a draft
 * typed over the old date is stale and the new date shows.
 */
const currentDraft = (typing: DateTyping, value: string) =>
  typing && typing.over === value ? typing.text : null;

/** The typed text is not a day the route takes (empty is cleared, not wrong). */
const draftWrong = (draft: string | null, today: string) => {
  if (draft === null || draft.trim() === '') return false;
  const typed = fromDotted(draft);
  return !typed || !chargeDateValid(today, typed);
};

/**
 * The terms' state, and the server's quote for them. `planOptional`: an
 * existing tenant's edit, where no plan means "keep the current one" and an
 * empty credits field means "the plan's own".
 */
export function useBillingTerms({
  plans,
  planOptional = false,
  enabled = true,
  ask,
}: {
  readonly plans: readonly ProvisionablePlan[] | undefined;
  readonly planOptional?: boolean;
  /** False: no selection, so no quote is asked (a closed card). */
  readonly enabled?: boolean;
  readonly ask: (selection: TermsSelection) => Promise<QuoteResult>;
}) {
  const [interval, setPeriod] = useState<Interval>('MONTHLY');
  const [planId, setPlanId] = useState('');
  const [chatKey, setChatKey] = useState<string | null>(null);
  const [voiceKey, setVoiceKey] = useState<string | null>(null);
  const [credits, setCredits] = useState('');
  const [discountKind, setDiscountKind] = useState<DiscountKind>('none');
  const [discountValue, setDiscountValue] = useState('');
  const [duration, setDuration] = useState<Duration>('3');
  const [answer, setAnswer] = useState<{
    readonly key: string;
    readonly result: QuoteResult;
  } | null>(null);
  // Read once: the trial's dates count from the day the page drew, in Jerusalem.
  const [today] = useState(() => jerusalemToday());
  // The days and the first charge date, kept in step (trial-sync.ts).
  const [trial, setTrial] = useState(() => trialFields(today, DEFAULT_TRIAL_DAYS));
  const trialDays = trial.days;
  const setTrialDays = (text: string) => setTrial((before) => fromDays(today, text, before));
  const setFirstCharge = (iso: string) => setTrial((before) => fromDate(today, iso, before));

  const plan = plans?.find((candidate) => candidate.id === planId) ?? null;
  const days = Number(trialDays);
  const daysValid = trialDaysValid(trialDays);
  // Days out of range leave the date at its last good day.
  const firstCharge = trial.date;
  // The date field's typing, here so every line naming the date can hide while it is wrong.
  const [dateTyping, setDateTyping] = useState<DateTyping>(null);
  const dateWrong = draftWrong(currentDraft(dateTyping, firstCharge), today);

  const creditsValue = Number(credits);
  const creditsGiven =
    credits !== '' &&
    Number.isInteger(creditsValue) &&
    creditsValue > 0 &&
    creditsValue <= 1_000_000;
  // On an edit, empty is "the plan's own"; on create the plan's number is prefilled.
  const creditsValid = creditsGiven || (planOptional && credits === '');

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
  const override = creditsGiven && creditsValue !== plan?.includedCredits ? creditsValue : null;

  /*
   * The server is the only source of the total: asked again on every change
   * of selection, and an answer counts only for the selection it was asked
   * for - a slow answer to an older choice is never the one approved.
   */
  const selection: TermsSelection | null =
    enabled && (planId || planOptional) && daysValid && discountValid && creditsValid
      ? {
          ...(planId ? { planVersionId: planId } : {}),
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
    void ask(JSON.parse(selectionKey) as TermsSelection)
      // A rejected action (network, a deploy in between) is a failed quote,
      // never a "quoting" that waits forever with the action greyed out.
      .catch(() => ({ ok: false, reason: 'failed' }) as const)
      .then((result) => {
        if (!cancelled) setAnswer({ key: selectionKey, result });
      });
    return () => {
      cancelled = true;
    };
    // `ask` is the page's action: the selection alone decides a new question.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionKey]);
  const quote: Quote = !selectionKey
    ? { state: 'none' }
    : answer?.key !== selectionKey
      ? { state: 'loading' }
      : answer.result.ok
        ? { state: 'ready', quote: answer.result.quote }
        : { state: 'refused', reason: answer.result.reason };

  const choosePlan = (id: string) => {
    setPlanId(id);
    setChatKey(null);
    setVoiceKey(null);
    // The plan's own credits a month, until somebody types another number.
    const next = plans?.find((each) => each.id === id);
    setCredits(next?.includedCredits != null ? String(next.includedCredits) : '');
  };

  return {
    plans,
    planOptional,
    plan,
    planId,
    choosePlan,
    interval,
    setPeriod,
    chatKey,
    setChatKey,
    voiceKey,
    setVoiceKey,
    credits,
    setCredits,
    creditsValid,
    trialDays,
    setTrialDays,
    setFirstCharge,
    days,
    daysValid,
    firstCharge,
    today,
    dateTyping,
    setDateTyping,
    /** Either trial field shows an error: no line may name a first charge date. */
    trialWrong: !daysValid || dateWrong,
    discountKind,
    setDiscountKind,
    discountValue,
    setDiscountValue,
    discountValid,
    duration,
    setDuration,
    discount,
    selection,
    quote,
    /** Every field valid and the server's quote in, for a currency it can charge. */
    ready: !!selection && quote.state === 'ready' && quote.quote.chargeable,
  };
}

export type BillingTerms = ReturnType<typeof useBillingTerms>;

/** The terms' fields, the quote and the line saying what they pay. `id`: create · edit. */
export function BillingTermsFields({
  terms,
  id,
  keepLabel = 'keepPlan',
}: {
  readonly terms: BillingTerms;
  readonly id: 'create' | 'edit';
  /**
   * The plan's empty choice on an edit. A POC kept moves onto AI Workforce
   * (the server's rule), so it says so (Omer 06.12): "keepPlanPoc".
   */
  readonly keepLabel?: 'keepPlan' | 'keepPlanPoc';
}) {
  const t = useTranslations('console.create');
  const format = useFormatter();
  const {
    plans,
    plan,
    interval,
    duration,
    discountKind,
    daysValid,
    days,
    firstCharge,
    today,
    quote,
  } = terms;
  const durations = interval === 'ANNUAL' ? ANNUAL_DURATIONS : DURATIONS;
  const locale = useLocale();
  const money = (amount: string, currency: string) => moneyText(Number(amount), currency, locale);
  const date = (day: string) =>
    format.dateTime(new Date(day), { dateStyle: 'long', timeZone: 'UTC' });
  const per = (q: ProvisioningQuote) => (q.interval === 'ANNUAL' ? 'year' : 'month');
  const showTerms = !!plan || terms.planOptional;

  return (
    <>
      <div className={styles.field}>
        <span className={styles.fieldLabel} id={`${id}-interval`}>
          {t('interval.label')}
        </span>
        <div className={styles.assign} role="radiogroup" aria-labelledby={`${id}-interval`}>
          {(['MONTHLY', 'ANNUAL'] as const).map((each) => (
            <Button
              key={each}
              size="sm"
              role="radio"
              aria-checked={interval === each}
              variant={interval === each ? 'primary' : 'secondary'}
              onClick={() => {
                terms.setPeriod(each);
                // An annual charge covers the year: its discount runs 12 months or forever.
                if (each === 'ANNUAL' && !ANNUAL_DURATIONS.includes(duration)) {
                  terms.setDuration('12');
                }
              }}
              data-testid={`${id === 'create' ? '' : 'edit-'}interval-${each}`}
            >
              {t(`interval.${each}`)}
            </Button>
          ))}
        </div>
      </div>

      {plans === undefined ? (
        <p className={styles.refused} role="alert" data-testid={`${id}-plans-unread`}>
          {t('plansUnread')}
        </p>
      ) : (
        <>
          <div className={styles.fieldRow}>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>{t('plan')}</span>
              <select
                className={styles.select}
                value={terms.planId}
                onChange={(event) => terms.choosePlan(event.target.value)}
                data-testid={`${id}-plan`}
              >
                <option value="">{terms.planOptional ? t(keepLabel) : t('choosePlan')}</option>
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
                channel="chat"
                options={plan.chatOptions}
                value={terms.chatKey}
                onChange={terms.setChatKey}
                testid={`${id}-chat`}
              />
            ) : null}
            {plan?.voiceVolumeEnabled && plan.voiceOptions.length > 0 ? (
              <VolumeSelect
                label={t('voiceVolume')}
                channel="voice"
                options={plan.voiceOptions}
                value={terms.voiceKey}
                onChange={terms.setVoiceKey}
                testid={`${id}-voice`}
              />
            ) : null}
          </div>

          {showTerms ? (
            <>
              <div className={styles.fieldRow}>
                <Input
                  label={t('credits')}
                  inputMode="numeric"
                  value={terms.credits}
                  hint={
                    plan?.includedCredits != null
                      ? t('creditsHint', { plan: plan.name, credits: plan.includedCredits })
                      : terms.planOptional
                        ? t('creditsKeepHint')
                        : undefined
                  }
                  error={
                    terms.credits === '' || terms.creditsValid ? undefined : t('creditsInvalid')
                  }
                  onChange={(event) => terms.setCredits(event.target.value)}
                  data-testid={`${id}-credits`}
                />
                <Input
                  label={t('trial.days')}
                  inputMode="numeric"
                  value={terms.trialDays}
                  error={daysValid ? undefined : t('trial.daysInvalid', { max: MAX_TRIAL_DAYS })}
                  onChange={(event) => terms.setTrialDays(event.target.value)}
                  data-testid={`${id}-trial-days`}
                />
                <FirstChargeDate
                  value={firstCharge}
                  today={today}
                  // The date moves the days, and the days move the date.
                  onDate={terms.setFirstCharge}
                  typing={terms.dateTyping}
                  onTyping={terms.setDateTyping}
                  testid={`${id}-first-charge`}
                />
              </div>
              {/* Never a date neither field shows: hidden while either says it is wrong. */}
              {!terms.trialWrong ? (
                <p className={styles.quiet} data-testid={`${id}-trial-line`}>
                  {days === 0 ? t('trial.none') : t('trial.cardBy', { date: date(firstCharge) })}
                </p>
              ) : null}

              <div className={styles.field}>
                <span className={styles.fieldLabel} id={`${id}-discount`}>
                  {t('discount.label')}
                </span>
                <div className={styles.assign} role="radiogroup" aria-labelledby={`${id}-discount`}>
                  {(['none', 'PERCENT', 'FIXED'] as const).map((each) => (
                    <Button
                      key={each}
                      size="sm"
                      role="radio"
                      aria-checked={discountKind === each}
                      variant={discountKind === each ? 'primary' : 'secondary'}
                      onClick={() => terms.setDiscountKind(each)}
                      data-testid={`${id === 'create' ? '' : 'edit-'}discount-${each}`}
                    >
                      {t(`discount.${each}`)}
                    </Button>
                  ))}
                </div>
              </div>
              {discountKind !== 'none' ? (
                <div className={styles.fieldRow}>
                  <Input
                    label={
                      discountKind === 'PERCENT'
                        ? t('discount.percentValue')
                        : t('discount.fixedValue')
                    }
                    inputMode="decimal"
                    value={terms.discountValue}
                    error={
                      terms.discountValue === '' || terms.discountValid
                        ? undefined
                        : discountKind === 'PERCENT'
                          ? t('discount.percentInvalid')
                          : t('discount.fixedInvalid')
                    }
                    onChange={(event) => terms.setDiscountValue(event.target.value)}
                    data-testid={`${id}-discount-value`}
                  />
                  <label className={styles.field}>
                    <span className={styles.fieldLabel}>{t('discount.for')}</span>
                    <select
                      className={styles.select}
                      value={duration}
                      onChange={(event) => terms.setDuration(event.target.value as Duration)}
                      data-testid={`${id}-discount-duration`}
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
            <p className={styles.refused} role="alert" data-testid={`${id}-quote-refused`}>
              {t(`quoteRefused.${quote.reason}`)}
            </p>
          ) : null}
          {quote.state === 'ready' ? (
            <>
              <dl className={styles.facts} data-testid={`${id}-quote`}>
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
                {quote.quote.estimatedChatsMonthly != null &&
                quote.quote.estimatedChatsDaily != null ? (
                  <>
                    <dt>{t('quote.chats')}</dt>
                    <dd data-testid={`${id}-quote-chats`}>
                      {t('quote.chatsValue', {
                        monthly: format.number(Math.floor(quote.quote.estimatedChatsMonthly)),
                        daily: format.number(Math.floor(quote.quote.estimatedChatsDaily)),
                      })}
                    </dd>
                  </>
                ) : null}
              </dl>
              <PayLine
                quote={quote.quote}
                discounted={terms.discount !== null}
                money={money}
                date={date}
                testid={`${id}-pays`}
              />
            </>
          ) : null}
          {quote.state === 'ready' && !quote.quote.chargeable ? (
            <p className={styles.notice} data-testid={`${id}-not-chargeable`}>
              {t('quote.notChargeable')}
            </p>
          ) : null}
        </>
      )}
    </>
  );
}

/**
 * The first charge date, written as Israel writes dates (19.12.2026), never
 * in the browser's own format: a native date field draws the OS locale, and
 * showed 12/19/2026 on a Hebrew screen. Typed, or chosen from the calendar
 * its button opens. A day outside today..365 days says so.
 */
function FirstChargeDate({
  value,
  today,
  onDate,
  typing,
  onTyping: setTyping,
  testid,
}: {
  /** `YYYY-MM-DD`, or empty when the trial is cleared. */
  readonly value: string;
  readonly today: string;
  /** A day in range, or `''` for cleared. */
  readonly onDate: (iso: string) => void;
  readonly typing: DateTyping;
  readonly onTyping: (typing: DateTyping) => void;
  readonly testid: string;
}) {
  const t = useTranslations('console.create.trial');
  const picker = useRef<HTMLInputElement>(null);
  const draft = currentDraft(typing, value);
  const last = dayAfter(today, MAX_TRIAL_DAYS);
  const wrong = draftWrong(draft, today);
  return (
    <span className={styles.dateField}>
      <Input
        label={t('firstCharge')}
        inputMode="numeric"
        // No dir="ltr": digits and dots keep their order in a Hebrew field, and
        // forced LTR put the text under the calendar button at the field's end.
        placeholder={t('datePattern')}
        value={draft ?? (value ? dotted(value) : '')}
        error={wrong ? t('dateInvalid', { last: dotted(last) }) : undefined}
        onChange={(event) => {
          const text = event.target.value;
          const iso = fromDotted(text);
          if (text.trim() === '') {
            setTyping({ text, over: '' });
            onDate('');
          } else if (iso && chargeDateValid(today, iso)) {
            setTyping({ text, over: iso });
            onDate(iso);
          } else {
            // A day out of range or not yet a day: the days keep theirs.
            setTyping({ text, over: value });
          }
        }}
        onBlur={() => {
          if (!wrong) setTyping(null);
        }}
        data-testid={testid}
        trailing={
          <button
            type="button"
            className={styles.dateButton}
            aria-label={t('pickDate')}
            onClick={() => picker.current?.showPicker?.()}
            data-testid={`${testid}-pick`}
          >
            <CalendarDays size={16} aria-hidden />
          </button>
        }
      />
      {/* The calendar only: never seen, so its format never shows. */}
      <input
        ref={picker}
        type="date"
        tabIndex={-1}
        aria-hidden
        className={styles.datePicker}
        value={value}
        min={today}
        max={last}
        onChange={(event) => {
          if (event.target.value) {
            setTyping(null);
            onDate(event.target.value);
          }
        }}
      />
    </span>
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
  testid,
}: {
  readonly quote: ProvisioningQuote;
  readonly discounted: boolean;
  readonly money: (amount: string, currency: string) => string;
  readonly date: (day: string) => string;
  readonly testid: string;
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
    <p className={styles.confirmSentence} data-testid={testid}>
      {line}
    </p>
  ) : null;
}

/**
 * A plan's volume picker, by KEY (the route prices it). A chat option reads
 * "about N a day" from the route's estimate, rounded down (Omer 06.12: the
 * figure is the credits' estimate, never the key); with no estimate it reads
 * its key. Voice reads its volume (the ai_voice copy is a later decision).
 */
export function VolumeSelect({
  label,
  channel,
  options,
  value,
  onChange,
  testid,
}: {
  readonly label: string;
  readonly channel: 'chat' | 'voice';
  readonly options: readonly {
    readonly key: string;
    readonly dailyVolume: number;
    readonly estimate: { readonly daily: number } | null;
  }[];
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
            {channel === 'voice'
              ? t('perDay', { count: option.dailyVolume })
              : option.estimate
                ? t('perDayAbout', { count: Math.floor(option.estimate.daily) })
                : option.key}
          </option>
        ))}
      </select>
    </label>
  );
}
