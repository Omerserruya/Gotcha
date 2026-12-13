/**
 * The app's native calls, as the phone sees them (13.12, the call screen round).
 *
 * Inside the GOTCHA app the GotchaVoice plugin (mobile/ios/App/App/
 * GotchaVoicePlugin.swift, .../voice/GotchaVoicePlugin.java) dials and holds
 * calls through CallKit and Telecom, so a call lives on with the screen
 * locked. The page reaches it through the shell (`shell/mobile/native.ts`),
 * which a feature may not import - so the app's /m layout hands the phone
 * this shape (`app/[locale]/(mobile)/m/MobilePhone.tsx`). In any browser the
 * phone gets none and dials with WebRTC, as before.
 */

export interface NativeLeg {
  readonly callSid?: string;
  readonly from?: string;
  readonly direction?: 'incoming' | 'outgoing';
  /** Outgoing: the number dialled, and the name the dialer knew. */
  readonly to?: string;
  readonly name?: string;
  readonly params?: {
    readonly customerName?: string;
    readonly lineName?: string;
    readonly conversationId?: string;
  };
}

export interface NativeLive extends NativeLeg {
  readonly state: 'connecting' | 'ringing' | 'connected';
  readonly muted?: boolean;
  readonly speaker?: boolean;
  readonly connectedAt?: number | null;
}

export type NativeEndReason = 'ended' | 'failed' | 'busy' | 'answeredElsewhere' | 'microphone';

export interface NativeEnded extends NativeLeg {
  readonly reason: NativeEndReason;
  /** How long it was connected, ms. */
  readonly duration?: number;
}

interface Listener {
  remove(): Promise<void> | void;
}

/** The plugin's calls the phone uses. */
export interface NativeVoice {
  state(): Promise<{ call?: NativeLive }>;
  /**
   * `params` go to /twiml/outbound as the browser's do (tenantId, agentId,
   * conversationId). `To` is not among them: the plugin sets it from `to`
   * itself (VoiceCalls.place on both platforms) and drops any `To` passed.
   */
  call(options: {
    accessToken: string;
    to: string;
    params: Record<string, string>;
    name?: string;
  }): Promise<{ placed: boolean }>;
  hangup(): Promise<void>;
  setMuted(options: { muted: boolean }): Promise<{ ok: boolean }>;
  setSpeaker(options: { on: boolean }): Promise<{ ok: boolean }>;
  sendDigits(options: { digits: string }): Promise<{ ok: boolean }>;
  addListener(
    event: 'callAccepted' | 'callRinging' | 'callConnected',
    fn: (data: NativeLeg & { connectedAt?: number }) => void,
  ): Promise<Listener> | Listener;
  addListener(event: 'callEnded', fn: (data: NativeEnded) => void): Promise<Listener> | Listener;
}

export interface NativePhone {
  readonly platform: 'ios' | 'android';
  readonly voice: NativeVoice;
  /** This build dials natively (GotchaVoice.call). Older builds only hold answered calls. */
  readonly canDial: boolean;
  /** This build sends keypad tones (GotchaVoice.sendDigits). */
  readonly canDigits: boolean;
}

/** The keypad's keys, in a phone's order. */
export const KEYPAD = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'] as const;
