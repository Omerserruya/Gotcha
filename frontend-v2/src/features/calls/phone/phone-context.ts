'use client';

import { createContext, useContext } from 'react';

/** The phone's state and controls, shared by BrowserPhone (the provider) and PhoneViews (what it draws). */

export type PhonePhase = 'idle' | 'connecting' | 'ringing' | 'active' | 'ended' | 'failed';

export interface PhoneState {
  readonly phase: PhonePhase;
  /** The number dialled, E.164 (an incoming call: the caller's, when known). */
  readonly to: string | null;
  /** Who it is, when the dialer knew. */
  readonly name: string | null;
  /** When they answered (ms epoch). */
  readonly startedAt: number | null;
  readonly muted: boolean;
  /**
   * Why it failed: `microphone` (`microphone_app` inside the app), `busy`,
   * a token reason, or `failed`. An ended call: `answeredElsewhere` or null.
   */
  readonly reason: string | null;
  /** `native`: held by the app (CallKit / Telecom); `web`: this page's WebRTC. */
  readonly source: 'web' | 'native';
  readonly direction: 'outgoing' | 'incoming';
  /** The line an incoming call came in on. */
  readonly line: string | null;
  readonly speaker: boolean;
  /** The keypad's tones so far, echoed on screen. */
  readonly digits: string;
  /** How long it was connected, once ended (ms). */
  readonly duration: number | null;
}

export type PlaceResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export interface PhoneApi {
  readonly state: PhoneState;
  /** The full call screen is open (the app); false: the bar. */
  readonly expanded: boolean;
  /** Speaker and keypad are offered for this call. */
  readonly canSpeaker: boolean;
  readonly canKeypad: boolean;
  /** `mobile`: a full call screen that minimizes to a bar; `desktop`: the corner bar. */
  readonly layout: 'mobile' | 'desktop';
  place(to: string, opts?: { readonly name?: string | null }): Promise<PlaceResult>;
  hangup(): void;
  toggleMute(): void;
  toggleSpeaker(): void;
  sendDigit(digit: string): void;
  setExpanded(open: boolean): void;
}

export const PhoneContext = createContext<PhoneApi | null>(null);

/** The phone, or null outside the provider (the mobile app, a test). */
export function useBrowserPhone(): PhoneApi | null {
  return useContext(PhoneContext);
}

export function busy(phase: PhonePhase): boolean {
  return phase === 'connecting' || phase === 'ringing' || phase === 'active';
}
