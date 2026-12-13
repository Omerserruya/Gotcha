'use client';

import type { Call as TwilioCall, Device as TwilioDevice } from '@twilio/voice-sdk';
import { Mic, MicOff, PhoneOff } from 'lucide-react';
import { useTranslations } from 'next-intl';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { useRouter, usePathname } from '@/i18n/navigation';
import { useTenant } from '@/tenant/tenant-context';

import { phoneToken } from './phone-actions';
import styles from './Phone.module.css';

/**
 * The browser phone - a line in IN_PLATFORM mode dials from here (the old
 * app's VoiceCallContext, ported for behaviour).
 *
 *   1. The microphone is asked for first: Chrome can bind an empty stream
 *      without it, and the customer then hears nothing while you hear them.
 *   2. A token is minted for this person, from the press, never on load.
 *   3. A Twilio Device is made for this one call and destroyed after it, so
 *      no token outlives its call and nothing stays registered.
 *   4. `connect` sends `To`, `tenantId`, `agentId` and a fresh
 *      `conversationId` to the line's TwiML app. voice-copilot's
 *      `/twiml/outbound` creates the session row from them - only when both
 *      a conversation id and the agent leg's CallSid are there - and dials
 *      the customer into a conference.
 *
 * Nothing here runs except from a press of Call.
 */

export type PhonePhase = 'idle' | 'connecting' | 'ringing' | 'active' | 'ended' | 'failed';

export interface PhoneState {
  readonly phase: PhonePhase;
  /** The number dialled, E.164. */
  readonly to: string | null;
  /** Who it is, when the dialer knew. */
  readonly name: string | null;
  /** When they answered (ms epoch). */
  readonly startedAt: number | null;
  readonly muted: boolean;
  /** Why it failed: `microphone`, `busy`, a token reason, or `failed`. */
  readonly reason: string | null;
}

export type PlaceResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

interface PhoneApi {
  readonly state: PhoneState;
  place(to: string, opts?: { readonly name?: string | null }): Promise<PlaceResult>;
  hangup(): void;
  toggleMute(): void;
}

const IDLE: PhoneState = {
  phase: 'idle',
  to: null,
  name: null,
  startedAt: null,
  muted: false,
  reason: null,
};

/** How long "Call ended" stays before the bar goes. */
export const ENDED_LINGER_MS = 2500;

const PhoneContext = createContext<PhoneApi | null>(null);

/** The phone, or null outside the provider (the mobile app, a test). */
export function useBrowserPhone(): PhoneApi | null {
  return useContext(PhoneContext);
}

const CALLS_PATH = '/outreach/calls';

function busy(phase: PhonePhase): boolean {
  return phase === 'connecting' || phase === 'ringing' || phase === 'active';
}

export function BrowserPhone({ children }: { readonly children: ReactNode }) {
  const { tenantId } = useTenant();
  const router = useRouter();
  const pathname = usePathname();
  const [state, setState] = useState<PhoneState>(IDLE);
  const deviceRef = useRef<TwilioDevice | null>(null);
  const callRef = useRef<TwilioCall | null>(null);
  const phaseRef = useRef<PhonePhase>('idle');
  const lingerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCallsRef = useRef(false);
  useEffect(() => {
    onCallsRef.current = pathname === CALLS_PATH;
  }, [pathname]);

  const patch = useCallback((next: Partial<PhoneState>) => {
    setState((prev) => {
      const merged = { ...prev, ...next };
      phaseRef.current = merged.phase;
      return merged;
    });
  }, []);

  const teardown = useCallback(() => {
    callRef.current = null;
    const device = deviceRef.current;
    deviceRef.current = null;
    if (device) {
      try {
        device.destroy();
      } catch {
        /* already gone */
      }
    }
  }, []);

  /** The call is over: say so, then go. */
  const finish = useCallback(
    (phase: 'ended' | 'failed', reason: string | null = null) => {
      teardown();
      patch({ phase, reason, muted: false });
      if (lingerRef.current) clearTimeout(lingerRef.current);
      lingerRef.current = setTimeout(() => {
        lingerRef.current = null;
        if (!busy(phaseRef.current)) {
          phaseRef.current = 'idle';
          setState(IDLE);
        }
      }, ENDED_LINGER_MS);
      // The calls screen drops its live call and shows the log again.
      if (onCallsRef.current) router.refresh();
    },
    [patch, router, teardown],
  );

  // A call is never left open behind a closed provider.
  useEffect(
    () => () => {
      if (lingerRef.current) clearTimeout(lingerRef.current);
      try {
        callRef.current?.disconnect();
      } catch {
        /* already gone */
      }
      teardown();
    },
    [teardown],
  );

  const place = useCallback<PhoneApi['place']>(
    async (to, opts) => {
      if (busy(phaseRef.current)) return { ok: false, reason: 'busy' };
      if (!tenantId) return { ok: false, reason: 'failed' };
      if (lingerRef.current) {
        clearTimeout(lingerRef.current);
        lingerRef.current = null;
      }
      phaseRef.current = 'connecting';
      setState({ ...IDLE, phase: 'connecting', to, name: opts?.name ?? null });

      const fail = (reason: string): PlaceResult => {
        finish('failed', reason);
        return { ok: false, reason };
      };

      // 1. The microphone, before anything is minted or dialled.
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((track) => track.stop());
      } catch {
        return fail('microphone');
      }

      // 2. This person's token.
      const minted = await phoneToken();
      if (!minted.ok) return fail(minted.reason);

      // 3. A Device for this call.
      let device: TwilioDevice;
      try {
        const { Device, Call } = await import('@twilio/voice-sdk');
        device = new Device(minted.token, {
          logLevel: 'warn',
          codecPreferences: [Call.Codec.Opus, Call.Codec.PCMU],
        });
        deviceRef.current = device;
        try {
          await device.audio?.setAudioConstraints({
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          });
        } catch {
          /* the browser's defaults still carry a voice */
        }
        device.on('error', () => {
          if (deviceRef.current === device) finish('failed', 'failed');
        });
      } catch {
        return fail('failed');
      }

      // 4. Dial. `agent_<userId>` is the identity the token was minted for.
      const agentId = minted.identity.startsWith('agent_') ? minted.identity.slice(6) : '';
      const params: Record<string, string> = {
        To: to,
        tenantId,
        // A fresh id every call: the session row's conversation id is unique.
        conversationId: crypto.randomUUID(),
      };
      if (agentId) params.agentId = agentId;

      let call: TwilioCall;
      try {
        call = await device.connect({ params });
      } catch {
        return fail('failed');
      }
      callRef.current = call;

      call.on('ringing', () => {
        patch({ phase: 'ringing' });
        // The session row exists now: the calls screen shows the live call.
        if (onCallsRef.current) router.refresh();
      });
      call.on('accept', () => {
        patch({ phase: 'active', startedAt: Date.now() });
        if (onCallsRef.current) router.refresh();
      });
      call.on('disconnect', () => finish('ended'));
      call.on('cancel', () => finish('ended'));
      call.on('reject', () => finish('ended'));
      call.on('error', () => finish('failed', 'failed'));
      return { ok: true };
    },
    [finish, patch, router, tenantId],
  );

  const hangup = useCallback(() => {
    const call = callRef.current;
    if (call) {
      try {
        call.disconnect();
      } catch {
        finish('ended');
      }
      return;
    }
    if (busy(phaseRef.current)) finish('ended');
  }, [finish]);

  const toggleMute = useCallback(() => {
    const call = callRef.current;
    if (!call) return;
    const next = !call.isMuted();
    try {
      call.mute(next);
      patch({ muted: next });
    } catch {
      /* the state stays as the call has it */
    }
  }, [patch]);

  const api = useMemo<PhoneApi>(
    () => ({ state, place, hangup, toggleMute }),
    [state, place, hangup, toggleMute],
  );

  return (
    <PhoneContext.Provider value={api}>
      {children}
      {state.phase === 'idle' ? null : <PhoneBar />}
    </PhoneContext.Provider>
  );
}

function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** The call, on every screen while it lasts: who, how it is going, mute and hang up. */
function PhoneBar() {
  const phone = useBrowserPhone();
  const t = useTranslations('calls.phone');
  const [now, setNow] = useState(() => Date.now());
  const active = phone?.state.phase === 'active';

  useEffect(() => {
    if (!active) return;
    const tick = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(tick);
  }, [active]);

  if (!phone) return null;
  const { state } = phone;
  const live = busy(state.phase);

  const status =
    state.phase === 'connecting'
      ? t('connecting')
      : state.phase === 'ringing'
        ? t('ringing')
        : state.phase === 'active'
          ? `${t('connected')} · ${clock(now - (state.startedAt ?? now))}`
          : state.phase === 'ended'
            ? t('ended')
            : t.has(`error.${state.reason}`)
              ? t(`error.${state.reason}` as 'error.failed')
              : t('error.failed');

  return (
    <section
      className={styles.bar}
      aria-label={t('region')}
      data-testid="phone-bar"
      data-phase={state.phase}
    >
      <div className={styles.who}>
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
      </div>
      {live ? (
        <div className={styles.controls}>
          <button
            type="button"
            className={styles.control}
            aria-pressed={state.muted}
            disabled={state.phase !== 'active'}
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
    </section>
  );
}
