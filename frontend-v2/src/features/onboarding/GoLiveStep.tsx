'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useState, useTransition, type CSSProperties } from 'react';

import type { GoLive } from '@/api/contracts/onboarding-v2';
import { channelName } from '@/api/contracts/inbox';
import { ChannelPlate } from '@/design-system/brand/channel-plate';
import { Input } from '@/design-system/primitives/input/Input';
import { UnavailableAction } from '@/design-system/primitives/unavailable/Unavailable';
import { Link, useRouter } from '@/i18n/navigation';

import { goLive, type GoLiveResult } from './live-actions';
import { inPlace } from './channel-reach';
import styles from './Onboarding.module.css';
import { stepHref } from './preview';
import { nameOf } from './ScanFeed';
import { saveStep } from './step-actions';

/** The warnings go-live answers with that are said; any other is not guessed at. */
const WARNINGS = [
  'no_channels',
  'no_reachable_channel',
  'no_platform_connected',
  'playbook_customized',
  'employee_customized',
] as const;
type Warning = (typeof WARNINGS)[number];
const isWarning = (value: string): value is Warning =>
  (WARNINGS as readonly string[]).includes(value);

/**
 * Step 4's end: the one press that makes the first employee and puts it to
 * work. (The sandboxed question to the employee after it was removed, Omer
 * 06.12: the questions before the press check what it learned.)
 *
 * ★ Before the press it says plainly what happens: where the employee will
 *   answer (only channels a customer can write on now), or that it will be
 *   live but answering nowhere yet. The press sends nothing to anyone.
 * ★ After it, each channel says whether it answers there now or waits for
 *   install, as Backend found it; order tools are said as looking up orders,
 *   never more.
 */
export function GoLiveStep({
  reach,
  current,
  preview = false,
}: {
  /**
   * The channels a customer can write on now, as one phrase built on the
   * server ("the website and WhatsApp"); `''` none; `null` unread.
   */
  readonly reach: string | null;
  /** The employee go-live already made (GET /step); `null` before go-live. Pressing again updates it. */
  readonly current: { readonly name: string } | null;
  readonly preview?: boolean;
}) {
  const t = useTranslations('onboarding.goLive');
  const tn = useTranslations('onboarding');
  const alreadyLive = current !== null;
  // The current name, so the field never suggests a rename; an empty field keeps it (Backend 92196d5d).
  const [name, setName] = useState(current?.name ?? '');
  const [result, setResult] = useState<GoLiveResult | null>(null);
  const [isPending, start] = useTransition();
  const live = result?.ok ? result.live : null;
  const who = live?.employee.name || name.trim() || t('someone');
  const noReach = reach === '';

  const press = () =>
    start(async () => {
      setResult(await goLive(name).catch((): GoLiveResult => ({ ok: false, reason: 'failed' })));
    });

  return (
    <section className={styles.system} aria-label={t('title')} data-testid="go-live">
      <h2 className={styles.systemName}>{t('title')}</h2>

      {live ? (
        <Result live={live} payAt={result?.ok ? result.payAt : null} />
      ) : (
        <>
          {alreadyLive ? (
            <p className={styles.quiet} data-testid="go-live-again">
              {t('again', { name: current.name })}
            </p>
          ) : null}
          <Input
            dir="auto"
            label={t('nameLabel')}
            hint={alreadyLive ? t('nameHintLive') : t('nameHint')}
            maxLength={40}
            value={name}
            onChange={(event) => setName(event.target.value)}
            disabled={isPending || preview}
          />
          {/* What the press does, before it: where it answers, or that it answers nowhere yet. */}
          <p className={styles.itemTitle} data-testid="go-live-what">
            {reach === null
              ? t('reachUnread', { name: who })
              : noReach
                ? t('noReach', { name: who })
                : t('willAnswer', { name: who, channels: reach })}
          </p>
          <p className={styles.quiet}>{t('nothingSent', { name: who })}</p>
          <span className={styles.actions}>
            {preview ? (
              <UnavailableAction
                label={t('press')}
                tag={tn('preview.tag')}
                why={tn('preview.why')}
              />
            ) : (
              <button
                type="button"
                className={styles.primary}
                onClick={press}
                disabled={isPending}
                data-testid="go-live-press"
              >
                {isPending
                  ? t('pressing')
                  : alreadyLive
                    ? t('pressAgain')
                    : noReach
                      ? t('pressNoReach')
                      : t('press')}
              </button>
            )}
            {noReach ? (
              <Link
                href={stepHref('/onboarding/channels', preview)}
                className={styles.secondary}
                data-testid="go-live-to-channels"
              >
                {t('toChannels')}
              </Link>
            ) : null}
          </span>
          {result && !result.ok ? (
            <p className={styles.problem} role="alert" data-testid="go-live-refused">
              {t(`refused.${result.reason}`)}
            </p>
          ) : null}
        </>
      )}

      {live || alreadyLive ? <Finish preview={preview} /> : null}
    </section>
  );
}

/** What went live: the employee, where it answers now, what it can do, and what to know. */
function Result({ live, payAt }: { readonly live: GoLive; readonly payAt: string | null }) {
  const t = useTranslations('onboarding.goLive');
  const tc = useTranslations('channels');
  const locale = useLocale();
  const name = live.employee.name;
  const warnings = live.warnings.filter(isWarning);
  return (
    <div className={styles.connectHere} data-testid="go-live-done">
      {/* Set up but unpaid: ready, answering no one until payment clears - never "live". */}
      {live.paymentRequired ? (
        <>
          <p className={styles.itemTitle} role="status" data-testid="go-live-awaiting-payment">
            {t('ready', { name })}
          </p>
          {payAt ? (
            <span className={styles.actions}>
              <a href={payAt} className={styles.primary} data-testid="go-live-pay">
                {t('toPayment')}
              </a>
            </span>
          ) : null}
        </>
      ) : (
        <Celebration />
      )}
      {live.channels.length && !live.paymentRequired ? (
        <p className={styles.itemTitle} data-testid="go-live-answers-now">
          {t('celebrate.body')}
        </p>
      ) : null}
      {live.channels.length && !live.paymentRequired ? (
        <ul className={styles.liveChannels} data-testid="go-live-channels">
          {live.channels.map((channel) => (
            <li
              key={channel.id}
              className={styles.liveChannel}
              data-testid={`go-live-channel-${channel.id}`}
            >
              {/* The channels step's own mark (Omer 07.12); the name beside it says the channel. */}
              <ChannelPlate channel={channel.type} size="lg" decorative />
              {/* The channel by its kind ("WhatsApp"): an account's name is often the business's own. */}
              <bdi dir="auto">{channelName(channel.type, tc) ?? channel.displayName}</bdi>
              {/*
               * No "answering here" beside each (Omer 07.12): the line above says it. A channel
               * still waiting for install says so, or the list would claim it answers.
               */}
              {channel.reach === 'live' ? null : (
                <span className={styles.liveChannelWaiting}>{t('reachWaiting')}</span>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {/* Read tools only: it looks orders up, never changes them. */}
      {live.tools.platform && live.tools.granted.length ? (
        <p className={styles.quiet} data-testid="go-live-orders">
          {t('orders', { name, inPlatform: inPlace(nameOf(live.tools.platform), locale) })}
        </p>
      ) : null}
      {warnings.map((warning) => (
        <p key={warning} className={styles.why} data-testid={`go-live-warning-${warning}`}>
          {t(`warn.${warning}`, { name })}
        </p>
      ))}
      {/* Live, so it can be stopped: the setup route go-live made is an automation (Omer 07.12). */}
      {live.paymentRequired ? null : (
        <p className={styles.quiet} data-testid="go-live-stop">
          {t.rich('celebrate.stop', {
            link: (chunks) => (
              <Link
                href="/studio/automations"
                className={styles.inlineLink}
                data-testid="go-live-to-automations"
              >
                {chunks}
              </Link>
            ),
          })}
        </p>
      )}
    </div>
  );
}

/** Confetti pieces: a fixed set, so the server and the browser draw the same thing. */
const CONFETTI = Array.from({ length: 18 }, (_, i) => i);

/**
 * The moment it goes live (Omer 07.12): drawn only in the press's answer, so a
 * reload after go-live never celebrates again, and never for a workspace that
 * has not paid (it answers no one yet). The confetti is decoration: hidden
 * from assistive tech, and not drawn at all under prefers-reduced-motion.
 */
function Celebration() {
  const t = useTranslations('onboarding.goLive');
  return (
    <div className={styles.celebrate} data-testid="go-live-celebrate">
      <span className={styles.confetti} aria-hidden="true">
        {CONFETTI.map((i) => (
          <i
            key={i}
            className={styles.piece}
            style={{ '--x': `${(i * 37) % 97}%`, '--d': `${(i % 6) * 90}ms` } as CSSProperties}
          />
        ))}
      </span>
      <p className={styles.celebrateTitle} role="status">
        {t('celebrate.title')}
      </p>
    </div>
  );
}

/** Onboarding is done: the step is saved, then home. */
function Finish({ preview }: { readonly preview: boolean }) {
  const t = useTranslations('onboarding.goLive');
  const router = useRouter();
  const [isPending, start] = useTransition();
  return (
    <span className={styles.actions}>
      <button
        type="button"
        className={styles.secondary}
        disabled={preview || isPending}
        onClick={() =>
          start(async () => {
            await saveStep('done').catch(() => false);
            router.push('/home');
          })
        }
        data-testid="go-live-finish"
      >
        {t('finish')}
      </button>
    </span>
  );
}
