'use client';

import { ChevronDown, Grid3x3, Mic, MicOff, PhoneOff, Volume2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';

import { busy, useBrowserPhone, type PhoneApi } from './phone-context';
import { KEYPAD } from './native-phone';
import styles from './Phone.module.css';

/**
 * What the phone draws (13.12, the call screen round): one call screen for
 * every call - dialled here, dialled by the app, or a ring answered.
 *
 *   PhoneScreen  the app's full call screen: who, the clock, mute, keypad,
 *                speaker (the app only) and hang up; minimizes to the bar.
 *   PhoneBar     the bar: the website's corner card, and in the app the
 *                minimized call over the tabs (MobileShell.module.css), a
 *                press on it opens the screen again.
 */

export function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** Ticks while the call is connected. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const tick = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(tick);
  }, [active]);
  return now;
}

function useStatus(phone: PhoneApi | null): string {
  const t = useTranslations('calls.phone');
  const active = phone?.state.phase === 'active';
  const now = useNow(active);
  if (!phone) return '';
  const { state } = phone;
  switch (state.phase) {
    case 'connecting':
      return t('connecting');
    case 'ringing':
      return t('ringing');
    case 'active':
      return `${t('connected')} · ${clock(now - (state.startedAt ?? now))}`;
    case 'ended':
      if (state.reason === 'answeredElsewhere') return t('answeredElsewhere');
      return state.duration !== null && state.duration > 0
        ? `${t('ended')} · ${clock(state.duration)}`
        : t('ended');
    default:
      return t.has(`error.${state.reason}`)
        ? t(`error.${state.reason}` as 'error.failed')
        : t('error.failed');
  }
}

function Keypad({ phone }: { readonly phone: PhoneApi }) {
  return (
    <div className={styles.keypad} role="group" data-testid="phone-keypad">
      {KEYPAD.map((key) => (
        <button
          key={key}
          type="button"
          className={styles.key}
          onClick={() => phone.sendDigit(key)}
          data-testid={`phone-key-${key === '*' ? 'star' : key === '#' ? 'hash' : key}`}
        >
          {key}
        </button>
      ))}
    </div>
  );
}

/** The bar: the website's call, and the app's minimized call. */
export function PhoneBar() {
  const phone = useBrowserPhone();
  const t = useTranslations('calls.phone');
  const status = useStatus(phone);
  const [keypadOpen, setKeypad] = useState(false);
  const active = phone?.state.phase === 'active';
  // Only while connected: the view is unmounted between calls, so it starts closed.
  const keypad = keypadOpen && active;

  if (!phone) return null;
  const { state } = phone;
  const live = busy(state.phase);
  const minimized = phone.layout === 'mobile';

  const who = (
    <>
      <span className={styles.name}>
        {state.name ? <bdi>{state.name}</bdi> : <bdi dir="ltr">{state.to}</bdi>}
      </span>
      {state.name && state.to ? (
        <span className={styles.number} dir="ltr">
          {state.to}
        </span>
      ) : null}
      <span className={styles.status} role="status" data-testid="phone-status">
        {status}
      </span>
    </>
  );

  return (
    <section
      className={styles.bar}
      aria-label={t('region')}
      data-testid="phone-bar"
      data-phase={state.phase}
    >
      {minimized ? (
        <button
          type="button"
          className={`${styles.who} ${styles.whoButton}`}
          aria-label={t('expand')}
          onClick={() => phone.setExpanded(true)}
          data-testid="phone-expand"
        >
          {who}
        </button>
      ) : (
        <div className={styles.who}>{who}</div>
      )}
      {live ? (
        <div className={styles.controls}>
          {!minimized && phone.canKeypad ? (
            <button
              type="button"
              className={styles.control}
              aria-pressed={keypad}
              aria-label={keypad ? t('hideKeypad') : t('keypad')}
              disabled={!active}
              onClick={() => setKeypad((open) => !open)}
              data-testid="phone-keypad-toggle"
            >
              <Grid3x3 size={15} strokeWidth={2} aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            className={styles.control}
            aria-pressed={state.muted}
            disabled={!active}
            onClick={phone.toggleMute}
            data-testid="phone-mute"
          >
            {state.muted ? (
              <MicOff size={15} strokeWidth={2} aria-hidden="true" />
            ) : (
              <Mic size={15} strokeWidth={2} aria-hidden="true" />
            )}
            {state.muted ? t('unmute') : t('mute')}
          </button>
          <button
            type="button"
            className={`${styles.control} ${styles.hangup}`}
            onClick={phone.hangup}
            data-testid="phone-hangup"
          >
            <PhoneOff size={15} strokeWidth={2} aria-hidden="true" />
            {t('hangup')}
          </button>
        </div>
      ) : null}
      {keypad && active ? (
        <div className={styles.barKeypad}>
          {state.digits ? (
            <p className={styles.digits} dir="ltr" data-testid="phone-digits">
              {state.digits}
            </p>
          ) : null}
          <Keypad phone={phone} />
        </div>
      ) : null}
    </section>
  );
}

/** The app's full call screen. */
export function PhoneScreen() {
  const phone = useBrowserPhone();
  const t = useTranslations('calls.phone');
  const status = useStatus(phone);
  const [keypadOpen, setKeypad] = useState(false);
  const active = phone?.state.phase === 'active';
  // Only while connected: the view is unmounted between calls, so it starts closed.
  const keypad = keypadOpen && active;

  if (!phone) return null;
  const { state } = phone;
  const live = busy(state.phase);

  return (
    <section
      className={styles.screen}
      aria-label={t('region')}
      data-testid="phone-screen"
      data-phase={state.phase}
    >
      <div className={styles.screenTop}>
        <button
          type="button"
          className={styles.minimize}
          aria-label={t('minimize')}
          onClick={() => phone.setExpanded(false)}
          data-testid="phone-minimize"
        >
          <ChevronDown size={26} aria-hidden="true" />
        </button>
      </div>

      <div className={styles.screenWho}>
        {state.direction === 'incoming' ? <p className={styles.kicker}>{t('incoming')}</p> : null}
        <h2 className={styles.screenName} dir="auto">
          {state.name ? <bdi>{state.name}</bdi> : <bdi dir="ltr">{state.to}</bdi>}
        </h2>
        {state.name && state.to ? (
          <p className={styles.screenNumber} dir="ltr">
            {state.to}
          </p>
        ) : null}
        {state.line ? (
          <p className={styles.screenLine} dir="auto">
            {state.line}
          </p>
        ) : null}
        <p className={styles.screenStatus} role="status" data-testid="phone-status">
          {status}
        </p>
      </div>

      {state.digits || keypad ? (
        <p className={styles.screenDigits} dir="ltr" data-testid="phone-digits">
          {state.digits || ' '}
        </p>
      ) : null}

      {live ? (
        keypad ? (
          <div className={styles.screenKeypad}>
            <Keypad phone={phone} />
            <button
              type="button"
              className={styles.textButton}
              onClick={() => setKeypad(false)}
              data-testid="phone-keypad-hide"
            >
              {t('hideKeypad')}
            </button>
          </div>
        ) : (
          <div className={styles.grid}>
            <button
              type="button"
              className={styles.round}
              aria-pressed={state.muted}
              disabled={!active}
              onClick={phone.toggleMute}
              data-testid="phone-mute"
            >
              {state.muted ? (
                <MicOff size={26} aria-hidden="true" />
              ) : (
                <Mic size={26} aria-hidden="true" />
              )}
              <span>{state.muted ? t('unmute') : t('mute')}</span>
            </button>
            {phone.canKeypad ? (
              <button
                type="button"
                className={styles.round}
                disabled={!active}
                onClick={() => setKeypad(true)}
                data-testid="phone-keypad-toggle"
              >
                <Grid3x3 size={26} aria-hidden="true" />
                <span>{t('keypad')}</span>
              </button>
            ) : null}
            {phone.canSpeaker ? (
              <button
                type="button"
                className={styles.round}
                aria-pressed={state.speaker}
                onClick={phone.toggleSpeaker}
                data-testid="phone-speaker"
              >
                <Volume2 size={26} aria-hidden="true" />
                <span>{t('speaker')}</span>
              </button>
            ) : null}
          </div>
        )
      ) : null}

      {live ? (
        <button
          type="button"
          className={styles.hangupRound}
          aria-label={t('hangup')}
          onClick={phone.hangup}
          data-testid="phone-hangup"
        >
          <PhoneOff size={30} aria-hidden="true" />
        </button>
      ) : null}
    </section>
  );
}
