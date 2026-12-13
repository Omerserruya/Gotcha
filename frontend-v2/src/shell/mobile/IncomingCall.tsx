'use client';

import { Mic, MicOff, Phone, PhoneOff, Volume2, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useReducer, useRef, useState } from 'react';

import { useRouter } from '@/i18n/navigation';

import {
  FULL_SCREEN_ASKED_KEY,
  callerOf,
  elapsed,
  idle,
  reduceCall,
  type CallEvent,
} from './incoming-call';
import styles from './IncomingCall.module.css';
import { nativePlatform, voicePlugin, type VoicePlugin } from './native';
import { mintIncomingToken, registerVoiceDevice } from './voice-device-actions';

/** How long the line said when a call ends stays. */
const NOTICE_MS = 4000;

function asked(): boolean {
  try {
    return window.localStorage.getItem(FULL_SCREEN_ASKED_KEY) !== null;
  } catch {
    return true;
  }
}

function markAsked(): void {
  try {
    window.localStorage.setItem(FULL_SCREEN_ASKED_KEY, '1');
  } catch {
    // Private storage refused: asked again next start, which is all it costs.
  }
}

/**
 * ★ A CUSTOMER'S CALL RINGS THE APP (Omer, 13.12: "פלואו מלא כולל ההתראות שיחת טלפון").
 *
 * The ring itself is native - CallKit on the iPhone, a full-screen call
 * notification on Android - so it rings with the app closed and the phone
 * locked. This is the same call inside the app: Answer and Decline while it
 * rings, then a bar with the time, mute, speaker and hang up, over whatever
 * screen the person is on. Answering opens the customer's conversation.
 *
 * Also where this phone is put on the list of phones that ring: on every
 * start, a token minted for this platform registers it with Twilio and the
 * platform. A workspace whose line is not IN_PLATFORM (or has no line)
 * answers `incoming: false` or 503, and nothing is registered.
 *
 * Renders nothing in a browser, or in an app from before the calls plugin.
 */
export function IncomingCall() {
  const t = useTranslations('mobile');
  const tc = useTranslations('calls');
  const router = useRouter();
  const routerRef = useRef(router);
  useEffect(() => {
    routerRef.current = router;
  }, [router]);

  const [screen, dispatch] = useReducer(reduceCall, idle);
  const [speaker, setSpeaker] = useState(false);
  const [askFullScreen, setAskFullScreen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const voice = useRef<VoicePlugin | null>(null);

  useEffect(() => {
    const platform = nativePlatform();
    const plugin = voicePlugin();
    if (platform === null || plugin === null) return;
    voice.current = plugin;

    let cancelled = false;
    const listeners: { remove(): Promise<void> | void }[] = [];
    const send = (event: CallEvent) => {
      if (!cancelled) dispatch(event);
    };
    const sync = () =>
      plugin
        .state()
        .then((state) => send({ type: 'sync', ringing: state.ringing, call: state.call }))
        .catch(() => undefined);

    void (async () => {
      listeners.push(
        await plugin.addListener('callInvite', (invite) => send({ type: 'invite', invite })),
        await plugin.addListener('callCancelled', ({ callSid }) => send({ type: 'gone', callSid })),
        await plugin.addListener('callRejected', ({ callSid }) => send({ type: 'gone', callSid })),
        await plugin.addListener('callAccepted', (invite) => {
          send({ type: 'accepted', invite });
          setSpeaker(false);
          const conversationId = invite.params?.conversationId;
          if (conversationId) {
            routerRef.current.push(`/m/inbox/${encodeURIComponent(conversationId)}` as '/m/inbox');
          }
        }),
        await plugin.addListener('callConnected', (data) =>
          send({ type: 'connected', invite: data, at: data.connectedAt ?? Date.now() }),
        ),
        await plugin.addListener('callEnded', (ended) => send({ type: 'ended', ended })),
      );
      await sync();

      const minted = await mintIncomingToken(platform);
      if (cancelled || minted === null || !minted.incoming) return;
      const { deviceId } = await plugin.register({ accessToken: minted.token });
      if (cancelled) return;
      const listed = await registerVoiceDevice(platform, deviceId);
      /*
       * ★ Android 14 lets an app ring over the lock screen only with the
       *   person's grant (USE_FULL_SCREEN_INTENT). Without it the ring is a
       *   heads-up notification, so ask once, on a phone that will ring.
       */
      if (listed && platform === 'android' && !asked()) {
        const { allowed } = await plugin.fullScreenAllowed();
        if (!cancelled && !allowed) setAskFullScreen(true);
      }
    })().catch(() => undefined);

    const onVisible = () => {
      if (document.visibilityState === 'visible') void sync();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      for (const listener of listeners) void listener.remove();
    };
  }, []);

  // The call's clock.
  const connectedAt = screen.live?.connectedAt ?? null;
  useEffect(() => {
    if (connectedAt === null) return;
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, [connectedAt]);

  useEffect(() => {
    if (screen.notice === null) return;
    const done = window.setTimeout(() => dispatch({ type: 'dismiss' }), NOTICE_MS);
    return () => window.clearTimeout(done);
  }, [screen.notice]);

  const plugin = voice.current;
  const { ringing, live, notice } = screen;

  const answer = async (callSid: string) => {
    if (plugin === null) return;
    try {
      const { accepted } = await plugin.accept({ callSid });
      if (!accepted) dispatch({ type: 'ended', ended: { callSid, reason: 'failed' } });
    } catch {
      dispatch({ type: 'ended', ended: { callSid, reason: 'microphone' } });
    }
  };

  const toggleMute = async () => {
    if (plugin === null || live === null) return;
    const muted = !live.muted;
    const { ok } = await plugin.setMuted({ muted }).catch(() => ({ ok: false }));
    if (ok) dispatch({ type: 'muted', muted });
  };

  const toggleSpeaker = async () => {
    if (plugin === null) return;
    const on = !speaker;
    const { ok } = await plugin.setSpeaker({ on }).catch(() => ({ ok: false }));
    if (ok) setSpeaker(on);
  };

  const noticeText =
    notice === 'answeredElsewhere'
      ? t('call.answeredElsewhere')
      : notice === 'microphone'
        ? t('call.microphone')
        : notice === 'failed'
          ? tc('phone.error.failed')
          : notice === 'ended'
            ? tc('phone.ended')
            : null;

  return (
    <>
      {ringing !== null ? (
        <div
          className={styles.ring}
          role="dialog"
          aria-modal="true"
          aria-labelledby="incoming-call-name"
          data-testid="incoming-call"
        >
          <p className={styles.kicker}>{t('call.incoming')}</p>
          <h2 id="incoming-call-name" className={styles.name} dir="auto">
            {callerOf(ringing)}
          </h2>
          {ringing.params?.lineName ? (
            <p className={styles.line}>{t('call.onLine', { line: ringing.params.lineName })}</p>
          ) : null}
          <div className={styles.answers}>
            <button
              type="button"
              className={`${styles.round} ${styles.decline}`}
              onClick={() => void plugin?.reject({ callSid: ringing.callSid })}
              data-testid="incoming-call-decline"
            >
              <PhoneOff aria-hidden size={28} />
              <span>{t('call.decline')}</span>
            </button>
            <button
              type="button"
              className={`${styles.round} ${styles.answer}`}
              onClick={() => void answer(ringing.callSid)}
              data-testid="incoming-call-answer"
            >
              <Phone aria-hidden size={28} />
              <span>{t('call.answer')}</span>
            </button>
          </div>
        </div>
      ) : null}

      {live !== null ? (
        <section
          className={styles.bar}
          aria-label={tc('phone.region')}
          data-testid="incoming-call-bar"
        >
          <div className={styles.who}>
            <span className={styles.barName} dir="auto">
              {callerOf(live)}
            </span>
            <span className={styles.status} role="status">
              {live.state === 'connected' && connectedAt !== null
                ? elapsed(now - connectedAt)
                : tc('phone.connecting')}
            </span>
          </div>
          <button
            type="button"
            className={styles.control}
            aria-pressed={live.muted === true}
            aria-label={live.muted ? tc('phone.unmute') : tc('phone.mute')}
            onClick={() => void toggleMute()}
          >
            {live.muted ? <MicOff aria-hidden size={20} /> : <Mic aria-hidden size={20} />}
          </button>
          <button
            type="button"
            className={styles.control}
            aria-pressed={speaker}
            aria-label={t('call.speaker')}
            onClick={() => void toggleSpeaker()}
          >
            <Volume2 aria-hidden size={20} />
          </button>
          <button
            type="button"
            className={`${styles.control} ${styles.hangup}`}
            aria-label={tc('phone.hangup')}
            onClick={() => void plugin?.hangup()}
            data-testid="incoming-call-hangup"
          >
            <PhoneOff aria-hidden size={20} />
          </button>
        </section>
      ) : null}

      {noticeText !== null && ringing === null && live === null ? (
        <p className={styles.notice} role="status" data-testid="incoming-call-notice">
          {noticeText}
        </p>
      ) : null}

      {askFullScreen && ringing === null && live === null ? (
        <div className={styles.ask} role="region" aria-label={t('call.fullScreenTitle')}>
          <p className={styles.askText}>{t('call.fullScreen')}</p>
          <button
            type="button"
            className={styles.askGo}
            onClick={() => {
              markAsked();
              setAskFullScreen(false);
              void plugin?.openFullScreenSettings();
            }}
          >
            {t('call.fullScreenAllow')}
          </button>
          <button
            type="button"
            className={styles.askClose}
            aria-label={t('call.fullScreenLater')}
            onClick={() => {
              markAsked();
              setAskFullScreen(false);
            }}
          >
            <X aria-hidden size={18} />
          </button>
        </div>
      ) : null}
    </>
  );
}
