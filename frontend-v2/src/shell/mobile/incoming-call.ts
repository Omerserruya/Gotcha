import type { VoiceEndReason, VoiceEnded, VoiceInvite, VoiceLive } from './native';

/**
 * What the call screen shows, from what the app's calls plugin says.
 *
 * One call at a time (the native side declines a second ring while one is
 * live), so the state is at most one ring, or one live call, plus the line
 * said once when a call ends.
 */
export interface CallScreen {
  readonly ringing: VoiceInvite | null;
  readonly live: VoiceLive | null;
  readonly notice: VoiceEndReason | null;
}

export const idle: CallScreen = { ringing: null, live: null, notice: null };

export type CallEvent =
  | { readonly type: 'sync'; readonly ringing: readonly VoiceInvite[]; readonly call?: VoiceLive }
  | { readonly type: 'invite'; readonly invite: VoiceInvite }
  | { readonly type: 'gone'; readonly callSid: string }
  | { readonly type: 'accepted'; readonly invite: VoiceInvite }
  | { readonly type: 'connected'; readonly invite: VoiceInvite; readonly at: number }
  | { readonly type: 'muted'; readonly muted: boolean }
  | { readonly type: 'ended'; readonly ended: VoiceEnded }
  | { readonly type: 'dismiss' };

export function reduceCall(state: CallScreen, event: CallEvent): CallScreen {
  switch (event.type) {
    case 'sync':
      // The native side is the truth; a page that opens mid-ring or mid-call catches up.
      return {
        ringing: event.call ? null : (event.ringing[0] ?? null),
        live: event.call ?? null,
        notice: state.notice,
      };
    case 'invite':
      if (state.live !== null) return state;
      return { ringing: event.invite, live: null, notice: null };
    case 'gone':
      // Cancelled (someone else answered, the customer hung up, 60s) or declined here.
      return state.ringing?.callSid === event.callSid ? { ...state, ringing: null } : state;
    case 'accepted':
      return {
        ringing: null,
        live: { ...event.invite, state: 'connecting', muted: false, connectedAt: null },
        notice: null,
      };
    case 'connected': {
      const base = state.live ?? { ...event.invite, muted: false };
      return {
        ...state,
        ringing: null,
        live: { ...base, state: 'connected', connectedAt: event.at },
      };
    }
    case 'muted':
      return state.live === null
        ? state
        : { ...state, live: { ...state.live, muted: event.muted } };
    case 'ended': {
      const sid = event.ended.callSid;
      const ofLive = state.live !== null && (sid === undefined || sid === state.live.callSid);
      const ofRing = state.ringing !== null && sid === state.ringing.callSid;
      if (!ofLive && !ofRing) return state;
      return {
        ringing: ofRing ? null : state.ringing,
        live: ofLive ? null : state.live,
        notice: event.ended.reason,
      };
    }
    case 'dismiss':
      return { ...state, notice: null };
  }
}

/** Who is calling, as the ring says it: the customer's name, else the number. */
export function callerOf(invite: VoiceInvite): string {
  const name = invite.params?.customerName?.trim();
  if (name) return name;
  const from = invite.from?.replace(/^client:/, '').trim();
  if (from) return from;
  return invite.params?.lineName?.trim() ?? '';
}

/** `m:ss`, or `h:mm:ss` past an hour. */
export function elapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** Where the "full-screen ring" ask was put away, so it is asked once. */
export const FULL_SCREEN_ASKED_KEY = 'gotcha:calls-full-screen-asked';

/**
 * The line's name already says "line" in Hebrew ("קו בדיקה"): then the ring
 * says "לקו בדיקה", never "לקו קו בדיקה" (dev 14.12). The word itself, not
 * any name that happens to begin with those letters ("קומה 3").
 */
export function startsWithKav(lineName: string): boolean {
  return /^קו(?![֐-׿])/.test(lineName.trim());
}
