/**
 * The native shell, as the page sees it.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ READ FROM THE BRIDGE, NOT IMPORTED: THE WEBSITE HAS NO CAPACITOR PACKAGE
 * ════════════════════════════════════════════════════════════════════════════
 * The app loads this site remotely, and Capacitor injects `window.Capacitor`
 * into it with the plugins the shell was built with (`mobile/`). In a normal
 * browser there is no bridge and every function here answers "not native",
 * so the same page serves the phone's browser and the app.
 *
 * Only the few calls the page makes are typed, and every one is optional: a
 * shell built without a plugin is a shell without that feature, not a crash.
 */

export interface PushToken {
  readonly value: string;
}

export interface PushAction {
  readonly notification: { readonly data?: Record<string, unknown> };
}

interface Listener {
  remove(): Promise<void> | void;
}

/*
 * ★ addListener answers a promise on Android and the listener itself on iOS
 *   (its bridge's legacy plugin object). Never call `.then` on it: `await`
 *   it, or wrap it in Promise.resolve.
 */
interface PushNotificationsPlugin {
  checkPermissions(): Promise<{ receive: string }>;
  requestPermissions(): Promise<{ receive: string }>;
  register(): Promise<void>;
  addListener(event: 'registration', fn: (token: PushToken) => void): Promise<Listener> | Listener;
  addListener(
    event: 'registrationError',
    fn: (error: unknown) => void,
  ): Promise<Listener> | Listener;
  addListener(
    event: 'pushNotificationActionPerformed',
    fn: (action: PushAction) => void,
  ): Promise<Listener> | Listener;
  removeAllDeliveredNotifications?(): Promise<void>;
}

interface BrowserPlugin {
  open(options: { url: string }): Promise<void>;
  close?(): Promise<void>;
  addListener?(event: 'browserFinished', fn: () => void): Promise<Listener> | Listener;
}

/** @capacitor/app: the Android Back button. */
interface AppPlugin {
  addListener(
    event: 'backButton',
    fn: (event: { readonly canGoBack: boolean }) => void,
  ): Promise<Listener> | Listener;
  exitApp(): Promise<void>;
  addListener(
    event: 'appUrlOpen',
    fn: (event: { readonly url: string }) => void,
  ): Promise<Listener> | Listener;
  /** The URL that started this activity (a cold start from a deep link), if any. */
  getLaunchUrl?(): Promise<{ readonly url?: string } | undefined>;
}

/** The app's own plugin (NavigationPolicyPlugin.java): a document in the phone's viewer. */
interface DocumentPlugin {
  openDocument(options: { url: string; fileName: string }): Promise<{ opened: boolean }>;
}

/** The app's own plugin (NavigationPolicyPlugin.swift): the iPhone's auth browser. */
interface AuthPlugin {
  authenticate(options: { url: string; callbackScheme: string }): Promise<{ url: string }>;
}

/**
 * ★ The app's own calls plugin (GotchaVoice, 13.12): Twilio's push-woken calls
 *   - CallKit on iOS, Telecom on Android. Same calls and shapes on both
 *   (mobile/ios/App/App/GotchaVoicePlugin.swift, .../voice/GotchaVoicePlugin.java).
 */
export interface VoiceInvite {
  readonly callSid: string;
  readonly from?: string;
  /** The live call: an answered ring, or one the page dialed natively (13.12). */
  readonly direction?: 'incoming' | 'outgoing';
  readonly to?: string;
  readonly name?: string;
  readonly params?: {
    readonly sessionId?: string;
    readonly conversationId?: string;
    readonly customerName?: string;
    readonly lineName?: string;
  };
}

export interface VoiceLive extends VoiceInvite {
  readonly state: 'connecting' | 'ringing' | 'connected';
  readonly muted?: boolean;
  readonly speaker?: boolean;
  /** Epoch ms, once connected. */
  readonly connectedAt?: number | null;
}

export type VoiceEndReason = 'ended' | 'failed' | 'busy' | 'answeredElsewhere' | 'microphone';

export interface VoiceEnded extends Partial<VoiceInvite> {
  readonly reason: VoiceEndReason;
  readonly duration?: number;
}

export interface VoicePlugin {
  register(options: { accessToken: string }): Promise<{ deviceId: string }>;
  unregister(options: { accessToken: string }): Promise<void>;
  deviceId(): Promise<{ deviceId: string }>;
  state(): Promise<{ ringing: readonly VoiceInvite[]; call?: VoiceLive }>;
  accept(options: { callSid: string }): Promise<{ accepted: boolean }>;
  reject(options: { callSid: string }): Promise<void>;
  hangup(): Promise<void>;
  setMuted(options: { muted: boolean }): Promise<{ ok: boolean }>;
  setSpeaker(options: { on: boolean }): Promise<{ ok: boolean }>;
  fullScreenAllowed(): Promise<{ allowed: boolean }>;
  openFullScreenSettings(): Promise<void>;
  /** An outgoing call through CallKit / Telecom (builds from 13.12 on: check `call`). */
  call(options: {
    accessToken: string;
    to: string;
    params: Record<string, string>;
    name?: string;
  }): Promise<{ placed: boolean }>;
  sendDigits(options: { digits: string }): Promise<{ ok: boolean }>;
  addListener(
    event:
      | 'callInvite'
      | 'callCancelled'
      | 'callAccepted'
      | 'callRejected'
      | 'callRinging'
      | 'callConnected',
    fn: (data: VoiceInvite & { connectedAt?: number }) => void,
  ): Promise<Listener> | Listener;
  addListener(event: 'callEnded', fn: (data: VoiceEnded) => void): Promise<Listener> | Listener;
}

/** What the native side registered: each plugin's REAL methods (Capacitor's JSExport). */
interface PluginHeader {
  readonly name: string;
  readonly methods?: readonly { readonly name: string }[];
}

interface CapacitorGlobal {
  isNativePlatform?(): boolean;
  getPlatform?(): string;
  PluginHeaders?: readonly PluginHeader[];
  Plugins?: {
    PushNotifications?: PushNotificationsPlugin;
    Browser?: BrowserPlugin;
    NavigationPolicy?: Partial<DocumentPlugin & AuthPlugin>;
    App?: AppPlugin;
    GotchaVoice?: VoicePlugin;
  };
}

function capacitor(): CapacitorGlobal | null {
  if (typeof window === 'undefined') return null;
  const found = (window as unknown as { Capacitor?: CapacitorGlobal }).Capacitor;
  return found?.isNativePlatform?.() === true ? found : null;
}

/** `ios` / `android` inside the app, `null` in any browser. */
export function nativePlatform(): 'ios' | 'android' | null {
  const platform = capacitor()?.getPlatform?.();
  return platform === 'ios' || platform === 'android' ? platform : null;
}

export function pushPlugin(): PushNotificationsPlugin | null {
  return capacitor()?.Plugins?.PushNotifications ?? null;
}

export function appPlugin(): AppPlugin | null {
  return capacitor()?.Plugins?.App ?? null;
}

export function browserPlugin(): BrowserPlugin | null {
  return capacitor()?.Plugins?.Browser ?? null;
}

/**
 * The phone's document viewer, or `null` outside the app.
 *
 * ⚠ Not a feature check. Capacitor's plugin proxy answers with a function for
 *   any method name, so an app built before 2026-11-04 (no `openDocument` in
 *   Java) gets one too, and its call rejects. The caller treats a rejection
 *   as "use the browser", which is what such an app did before.
 */
export function documentPlugin(): DocumentPlugin | null {
  const plugin = capacitor()?.Plugins?.NavigationPolicy;
  return typeof plugin?.openDocument === 'function' ? (plugin as DocumentPlugin) : null;
}

/**
 * Whether THIS build's native side has the method. Unlike the plugin proxy
 * (which answers for any name, see `documentPlugin`), the headers list only
 * what the native code registered - so an app from the store before a method
 * shipped says no, and its page can leave the feature out.
 */
export function hasNativeMethod(plugin: string, method: string): boolean {
  const header = capacitor()?.PluginHeaders?.find((h) => h.name === plugin);
  return header?.methods?.some((m) => m.name === method) === true;
}

/** The iPhone's auth browser, or `null`: not an iPhone, or a build without it. */
export function authPlugin(): AuthPlugin | null {
  if (nativePlatform() !== 'ios' || !hasNativeMethod('NavigationPolicy', 'authenticate')) {
    return null;
  }
  return (capacitor()?.Plugins?.NavigationPolicy as AuthPlugin | undefined) ?? null;
}

/**
 * The app's calls plugin, or `null`: a browser, or an app from before the
 * plugin shipped (its headers have no `GotchaVoice.register`, so the proxy's
 * answer-for-anything is not trusted - see `documentPlugin`).
 */
export function voicePlugin(): VoicePlugin | null {
  if (!hasNativeMethod('GotchaVoice', 'register')) return null;
  return capacitor()?.Plugins?.GotchaVoice ?? null;
}

/**
 * The app's calls for the phone's call screen (13.12): the plugin, and what
 * THIS build can do - dial natively (`call`) and send keypad tones
 * (`sendDigits`). `null` in a browser or an app from before the plugin.
 */
export function nativeCalls(): {
  readonly platform: 'ios' | 'android';
  readonly voice: VoicePlugin;
  readonly canDial: boolean;
  readonly canDigits: boolean;
} | null {
  const platform = nativePlatform();
  const voice = voicePlugin();
  if (platform === null || voice === null) return null;
  return {
    platform,
    voice,
    canDial: hasNativeMethod('GotchaVoice', 'call'),
    canDigits: hasNativeMethod('GotchaVoice', 'sendDigits'),
  };
}

/** Where this phone's token is kept between starts, so sign-out can forget it. */
export const PUSH_TOKEN_KEY = 'gotcha:push-token';

export function storedPushToken(): string | null {
  try {
    return window.localStorage.getItem(PUSH_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function storePushToken(token: string | null): void {
  try {
    if (token === null) window.localStorage.removeItem(PUSH_TOKEN_KEY);
    else window.localStorage.setItem(PUSH_TOKEN_KEY, token);
  } catch {
    // Private storage refused: sign-out cannot forget this phone, the platform's
    // own clean-up of dead tokens still applies.
  }
}
