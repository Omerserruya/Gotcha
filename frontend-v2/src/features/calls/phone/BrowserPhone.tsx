'use client';

import type { Call as TwilioCall, Device as TwilioDevice } from '@twilio/voice-sdk';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useRouter, usePathname } from '@/i18n/navigation';
import { useTenant } from '@/tenant/tenant-context';

import type { NativeEnded, NativeLeg, NativeLive, NativePhone } from './native-phone';
import {
  busy,
  PhoneContext,
  useBrowserPhone,
  type PhoneApi,
  type PhonePhase,
  type PhoneState,
  type PlaceResult,
} from './phone-context';
import { phoneToken } from './phone-actions';
import { PhoneBar, PhoneScreen } from './PhoneViews';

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
 * ★ INSIDE THE APP (13.12, the call screen round) the phone is handed the
 *   app's native calls (`native`): a build that dials natively places the
 *   call through CallKit / Telecom with the app's token and the same params,
 *   so it lives on with the screen locked; a call answered from the ring
 *   (IncomingCall, or the lock screen) is shown and held here too, so there
 *   is one call screen for both. A native dial that fails for any reason but
 *   the microphone falls back to WebRTC, as in a browser.
 *
 * Nothing here runs except from a press of Call (or an answered ring).
 */

const IDLE: PhoneState = {
  phase: 'idle',
  to: null,
  name: null,
  startedAt: null,
  muted: false,
  reason: null,
  source: 'web',
  direction: 'outgoing',
  line: null,
  speaker: false,
  digits: '',
  duration: null,
};

/** How long "Call ended" stays before the bar goes. */
export const ENDED_LINGER_MS = 2500;

export { busy, useBrowserPhone };
export type { PhoneApi, PhonePhase, PhoneState, PlaceResult };

const CALLS_PATH = '/outreach/calls';

/** A caller id that is a phone number (not `client:...`), for the screen's second line. */
function numberOf(leg: NativeLeg): string | null {
  const candidate = leg.direction === 'outgoing' ? leg.to : leg.from;
  return candidate && /^\+?[0-9]{3,20}$/.test(candidate) ? candidate : null;
}

function nameOf(leg: NativeLeg): string | null {
  const name = (leg.name ?? leg.params?.customerName)?.trim();
  return name ? name : null;
}

/** A native call, as the phone's state. */
function fromNative(
  leg: NativeLeg,
  phase: PhonePhase,
  extra: Partial<PhoneState> = {},
): PhoneState {
  return {
    ...IDLE,
    phase,
    to: numberOf(leg),
    name: nameOf(leg),
    source: 'native',
    direction: leg.direction === 'outgoing' ? 'outgoing' : 'incoming',
    line: leg.params?.lineName?.trim() || null,
    ...extra,
  };
}

export function BrowserPhone({
  children,
  native = null,
  layout = 'desktop',
}: {
  readonly children: ReactNode;
  readonly native?: NativePhone | null;
  readonly layout?: 'mobile' | 'desktop';
}) {
  const { tenantId } = useTenant();
  const router = useRouter();
  // A ref: the native listeners must not be re-made (and re-synced) on every render.
  const routerRef = useRef(router);
  useEffect(() => {
    routerRef.current = router;
  }, [router]);
  const pathname = usePathname();
  const [state, setState] = useState<PhoneState>(IDLE);
  const [expanded, setExpandedState] = useState(false);
  const deviceRef = useRef<TwilioDevice | null>(null);
  const callRef = useRef<TwilioCall | null>(null);
  const phaseRef = useRef<PhonePhase>('idle');
  const sourceRef = useRef<'web' | 'native'>('web');
  const stateRef = useRef<PhoneState>(IDLE);
  const lingerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCallsRef = useRef(false);
  const nativeRef = useRef<NativePhone | null>(native);
  useEffect(() => {
    nativeRef.current = native;
  }, [native]);
  useEffect(() => {
    onCallsRef.current = pathname === CALLS_PATH;
  }, [pathname]);

  const commit = useCallback((next: PhoneState) => {
    phaseRef.current = next.phase;
    sourceRef.current = next.source;
    stateRef.current = next;
    setState(next);
  }, []);

  const patch = useCallback(
    (next: Partial<PhoneState>) => commit({ ...stateRef.current, ...next }),
    [commit],
  );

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
    (phase: 'ended' | 'failed', reason: string | null = null, duration: number | null = null) => {
      teardown();
      const was = stateRef.current;
      const lasted =
        duration ?? (was.phase === 'active' && was.startedAt ? Date.now() - was.startedAt : null);
      patch({ phase, reason, muted: false, speaker: false, duration: lasted });
      if (lingerRef.current) clearTimeout(lingerRef.current);
      lingerRef.current = setTimeout(() => {
        lingerRef.current = null;
        if (!busy(phaseRef.current)) {
          commit(IDLE);
          setExpandedState(false);
        }
      }, ENDED_LINGER_MS);
      // The calls screen drops its live call and shows the log again.
      if (onCallsRef.current) routerRef.current.refresh();
    },
    [commit, patch, teardown],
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

  /* ── The app's native calls: answered rings, and calls this page placed natively ── */
  useEffect(() => {
    if (native === null) return;
    const voice = native.voice;
    let cancelled = false;
    const listeners: { remove(): Promise<void> | void }[] = [];
    const clearLinger = () => {
      if (lingerRef.current) {
        clearTimeout(lingerRef.current);
        lingerRef.current = null;
      }
    };

    /*
     * ★ A native call taking over (a ring answered on the lock screen) while
     *   this page holds a WebRTC call (an app that cannot dial natively, or a
     *   native dial that fell back): the web call is hung up and its Device
     *   destroyed first, or it would stay live with no control on screen.
     */
    const dropWeb = () => {
      if (sourceRef.current !== 'web' || !busy(phaseRef.current)) return;
      const call = callRef.current;
      teardown(); // callRef is cleared first: the call's own handlers stand down
      try {
        call?.disconnect();
      } catch {
        /* already gone */
      }
    };

    const adopt = (live: NativeLive) => {
      dropWeb();
      clearLinger();
      const phase: PhonePhase =
        live.state === 'connected' ? 'active' : live.state === 'ringing' ? 'ringing' : 'connecting';
      const keep =
        busy(phaseRef.current) && sourceRef.current === 'native' ? stateRef.current : null;
      commit(
        fromNative(live, phase, {
          startedAt: live.connectedAt ?? (phase === 'active' ? Date.now() : null),
          muted: live.muted === true,
          speaker: live.speaker === true,
          digits: keep?.digits ?? '',
          // The dialer's name outlives the native description.
          name: nameOf(live) ?? keep?.name ?? null,
          to: numberOf(live) ?? keep?.to ?? null,
        }),
      );
    };

    const sync = () =>
      voice
        .state()
        .then(({ call }) => {
          if (cancelled) return;
          if (call) adopt(call);
          // Ended while the page slept (the lock screen's hang up).
          else if (busy(phaseRef.current) && sourceRef.current === 'native') finish('ended');
        })
        .catch(() => undefined);

    void (async () => {
      const add = async (
        l: { remove(): Promise<void> | void } | Promise<{ remove(): Promise<void> | void }>,
      ) => {
        const listener = await l;
        if (cancelled) void listener.remove();
        else listeners.push(listener);
      };
      await add(
        voice.addListener('callAccepted', (leg) => {
          // A ring answered (in the app or on the lock screen): the call screen opens.
          dropWeb();
          clearLinger();
          commit(fromNative({ ...leg, direction: 'incoming' }, 'connecting'));
          setExpandedState(true);
        }),
      );
      await add(
        voice.addListener('callRinging', () => {
          if (sourceRef.current === 'native' && phaseRef.current === 'connecting') {
            patch({ phase: 'ringing' });
            if (onCallsRef.current) routerRef.current.refresh();
          }
        }),
      );
      await add(
        voice.addListener('callConnected', (leg) => {
          if (sourceRef.current !== 'native' || !busy(phaseRef.current)) {
            adopt({ ...leg, state: 'connected' });
            return;
          }
          patch({ phase: 'active', startedAt: leg.connectedAt ?? Date.now() });
          if (onCallsRef.current) routerRef.current.refresh();
        }),
      );
      await add(
        voice.addListener('callEnded', (ended: NativeEnded) => {
          if (sourceRef.current !== 'native' || !busy(phaseRef.current)) return;
          const duration = typeof ended.duration === 'number' ? ended.duration : null;
          switch (ended.reason) {
            case 'ended':
              finish('ended', null, duration);
              break;
            case 'answeredElsewhere':
              finish('ended', 'answeredElsewhere', null);
              break;
            case 'microphone':
              finish('failed', 'microphone_app');
              break;
            case 'busy':
              finish('failed', 'busy');
              break;
            default:
              finish('failed', 'failed');
          }
        }),
      );
      await sync();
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
  }, [commit, finish, native, patch, teardown]);

  /** WebRTC, in this page: a browser, or an app that cannot dial natively. */
  const placeWeb = useCallback(
    async (to: string, name: string | null): Promise<PlaceResult> => {
      const inApp = nativeRef.current !== null;
      commit({ ...IDLE, phase: 'connecting', to, name });

      const fail = (reason: string): PlaceResult => {
        finish('failed', reason);
        return { ok: false, reason };
      };

      // 1. The microphone, before anything is minted or dialled.
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((track) => track.stop());
      } catch {
        return fail(inApp ? 'microphone_app' : 'microphone');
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
        tenantId: tenantId ?? '',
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

      // Each handler acts only while this is still the page's call: a call
      // dropped for a native one (dropWeb) must not end the native call's screen.
      const mine = () => callRef.current === call;
      call.on('ringing', () => {
        if (!mine()) return;
        patch({ phase: 'ringing' });
        // The session row exists now: the calls screen shows the live call.
        if (onCallsRef.current) routerRef.current.refresh();
      });
      call.on('accept', () => {
        if (!mine()) return;
        patch({ phase: 'active', startedAt: Date.now() });
        if (onCallsRef.current) routerRef.current.refresh();
      });
      call.on('disconnect', () => mine() && finish('ended'));
      call.on('cancel', () => mine() && finish('ended'));
      call.on('reject', () => mine() && finish('ended'));
      call.on('error', () => mine() && finish('failed', 'failed'));
      return { ok: true };
    },
    [commit, finish, patch, tenantId],
  );

  const place = useCallback<PhoneApi['place']>(
    async (to, opts) => {
      if (busy(phaseRef.current)) return { ok: false, reason: 'busy' };
      if (!tenantId) return { ok: false, reason: 'failed' };
      if (lingerRef.current) {
        clearTimeout(lingerRef.current);
        lingerRef.current = null;
      }
      const name = opts?.name ?? null;
      if (layout === 'mobile') setExpandedState(true);
      const app = nativeRef.current;
      if (app === null || !app.canDial) return placeWeb(to, name);

      // ★ The app dials: CallKit / Telecom, alive with the screen locked.
      commit({ ...IDLE, phase: 'connecting', to, name, source: 'native' });
      const minted = await phoneToken(app.platform);
      if (!minted.ok) {
        finish('failed', minted.reason);
        return { ok: false, reason: minted.reason };
      }
      const userId = minted.identity.replace(/^(mobile|agent)_/, '');
      const params: Record<string, string> = {
        tenantId,
        conversationId: crypto.randomUUID(),
      };
      if (userId) params.agentId = userId;
      try {
        const { placed } = await app.voice.call({
          accessToken: minted.token,
          to,
          params,
          ...(name ? { name } : {}),
        });
        if (!placed) {
          finish('failed', 'busy');
          return { ok: false, reason: 'busy' };
        }
        return { ok: true };
      } catch (cause) {
        const code = (cause as { code?: unknown } | null)?.code;
        if (code === 'microphone') {
          finish('failed', 'microphone_app');
          return { ok: false, reason: 'microphone_app' };
        }
        // Anything else: the page's own phone, as in a browser. No dead end.
        return placeWeb(to, name);
      }
    },
    [commit, finish, layout, placeWeb, tenantId],
  );

  const hangup = useCallback(() => {
    if (sourceRef.current === 'native') {
      const app = nativeRef.current;
      if (app) void app.voice.hangup().catch(() => undefined);
      else if (busy(phaseRef.current)) finish('ended');
      return;
    }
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
    const next = !stateRef.current.muted;
    if (sourceRef.current === 'native') {
      const app = nativeRef.current;
      if (!app) return;
      void app.voice
        .setMuted({ muted: next })
        .then(({ ok }) => {
          if (ok) patch({ muted: next });
        })
        .catch(() => undefined);
      return;
    }
    const call = callRef.current;
    if (!call) return;
    try {
      call.mute(!call.isMuted());
      patch({ muted: call.isMuted() });
    } catch {
      /* the state stays as the call has it */
    }
  }, [patch]);

  const toggleSpeaker = useCallback(() => {
    const app = nativeRef.current;
    if (sourceRef.current !== 'native' || !app) return;
    const on = !stateRef.current.speaker;
    void app.voice
      .setSpeaker({ on })
      .then(({ ok }) => {
        if (ok) patch({ speaker: on });
      })
      .catch(() => undefined);
  }, [patch]);

  const sendDigit = useCallback(
    (digit: string) => {
      if (!/^[0-9*#]$/.test(digit) || phaseRef.current !== 'active') return;
      const echo = () => patch({ digits: (stateRef.current.digits + digit).slice(-24) });
      if (sourceRef.current === 'native') {
        const app = nativeRef.current;
        if (!app?.canDigits) return;
        echo();
        void app.voice.sendDigits({ digits: digit }).catch(() => undefined);
        return;
      }
      const call = callRef.current;
      if (!call) return;
      try {
        call.sendDigits(digit);
        echo();
      } catch {
        /* the tone did not go: nothing is echoed */
      }
    },
    [patch],
  );

  const setExpanded = useCallback((open: boolean) => setExpandedState(open), []);

  const canSpeaker = state.source === 'native';
  const canKeypad = state.source === 'web' || native?.canDigits === true;

  const api = useMemo<PhoneApi>(
    () => ({
      state,
      expanded,
      canSpeaker,
      canKeypad,
      layout,
      place,
      hangup,
      toggleMute,
      toggleSpeaker,
      sendDigit,
      setExpanded,
    }),
    [
      state,
      expanded,
      canSpeaker,
      canKeypad,
      layout,
      place,
      hangup,
      toggleMute,
      toggleSpeaker,
      sendDigit,
      setExpanded,
    ],
  );

  const idle = state.phase === 'idle';
  return (
    <PhoneContext.Provider value={api}>
      {children}
      {idle ? null : layout === 'mobile' && expanded ? <PhoneScreen /> : <PhoneBar />}
    </PhoneContext.Provider>
  );
}
