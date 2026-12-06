'use client';

import { redeemAppSignIn } from '@/api/client/app-sign-in';
import { appPath } from '@/lib/base-path';

import { appPlugin, authPlugin, browserPlugin, hasNativeMethod, nativePlatform } from './native';
import type { SignInLocale } from '@/auth/locale-landing';

/**
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ "CONTINUE WITH GOOGLE" INSIDE THE APP (Omer, 2026-11-24)
 * ════════════════════════════════════════════════════════════════════════════
 * Google refuses an embedded WebView, so the sign-in runs in the phone's own
 * auth browser and comes back on the app's scheme with a code the WebView
 * trades for the session (the server's side: `auth/app-handoff.ts`).
 *
 *   iPhone   NavigationPolicy.authenticate - ASWebAuthenticationSession,
 *            ephemeral (no Safari cookies), which itself catches gotcha://.
 *   Android  @capacitor/browser (Custom Tabs) out, @capacitor/app's
 *            appUrlOpen back: gotcha:// is the app's own intent filter.
 *
 * ★ Only in a build that registered it (Capacitor's PluginHeaders): iOS
 *   `authenticate`, Android the `appGoogleSignIn` marker. The store and
 *   closed-test builds before them show no Google at all (the Supervisor,
 *   2026-11-24: nothing changes for real users until walked on a phone).
 * ★ The verifier stays in this function: only its S256 leaves the app.
 */

export type AppGoogleOutcome = 'signed_in' | 'cancelled' | 'failed';

const RETURN_PREFIX = 'gotcha://auth/done';
/** After the tab closes, how long a late appUrlOpen may still arrive. */
const LATE_RETURN_MS = 1500;

/*
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ A RELOADED PAGE STILL FINISHES THE TRIP (Omer's Android walk, 29.11 11:24)
 * ════════════════════════════════════════════════════════════════════════════
 * Google answered, the callback sent gotcha://auth/done, and no redeem came:
 * the app's page loaded fresh (server.url) while Chrome was in front - Android
 * had let the app's process or WebView go. The new page had no trip in memory,
 * so the return was rightly refused as nobody's, and the person met the form.
 *
 * So on Android the trip is also kept in the WebView's own storage (its
 * challenge and verifier, for as long as the handoff cookie lives), and a
 * fresh sign-in page that finds it looks for the return: the launch URL (a
 * cold start from gotcha://) and any held appUrlOpen. Only the return that
 * echoes the stored challenge counts, and the record is single use.
 *
 * ★ Not iPhone: ASWebAuthenticationSession lives in the app's process; if the
 *   process goes, so does the trip, and no return can arrive.
 * ★ No new storage plugin (no new dependencies): the WebView's localStorage is
 *   on disk and per origin, like the session cookie it is trading for.
 */
const TRIP_KEY = 'gotcha.appGoogleTrip';
/** As long as the handoff cookie (300 s): no return can come after it. */
export const TRIP_TTL_MS = 300_000;
/** How long a fresh page covers the form while it looks for a held return. */
export const RESUME_LOOK_MS = 1500;

interface StoredTrip {
  readonly challenge: string;
  readonly verifier: string;
  readonly until: number;
}

/** This page's own trip in flight: its listener has it, the resume never does. */
let liveChallenge: string | null = null;

function tripStore(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function saveTrip(trip: StoredTrip): void {
  try {
    tripStore()?.setItem(TRIP_KEY, JSON.stringify(trip));
  } catch {
    // Storage refused: the trip still works for as long as this page lives.
  }
}

function readTrip(): StoredTrip | null {
  const store = tripStore();
  let raw: string | null = null;
  try {
    raw = store?.getItem(TRIP_KEY) ?? null;
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const trip = JSON.parse(raw) as Partial<StoredTrip>;
    if (
      typeof trip.challenge === 'string' &&
      typeof trip.verifier === 'string' &&
      typeof trip.until === 'number' &&
      trip.until > Date.now()
    ) {
      return trip as StoredTrip;
    }
  } catch {
    // Not ours to read: dropped below.
  }
  try {
    store?.removeItem(TRIP_KEY);
  } catch {
    // Nothing more to do.
  }
  return null;
}

/** Drops the stored trip only when it is this one: never a newer trip's record. */
function dropTrip(challenge: string): void {
  const store = tripStore();
  try {
    const raw = store?.getItem(TRIP_KEY);
    if (raw && (JSON.parse(raw) as Partial<StoredTrip>).challenge === challenge) {
      store?.removeItem(TRIP_KEY);
    }
  } catch {
    // Unreadable: it expires on its own.
  }
}

export function appGoogleAvailable(): boolean {
  const platform = nativePlatform();
  if (platform === 'ios') return authPlugin() !== null;
  if (platform === 'android') {
    // A build that carries the marker (NavigationPolicyPlugin.java): never the
    // store or closed-test builds before it was walked on a phone.
    if (!hasNativeMethod('NavigationPolicy', 'appGoogleSignIn')) return false;
    const browser = browserPlugin();
    return (
      browser !== null &&
      typeof browser.addListener === 'function' &&
      typeof appPlugin()?.addListener === 'function'
    );
  }
  return false;
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function makeVerifier(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
}

/**
 * The code on gotcha://auth/done?code=…&c=…, or `null` for any other URL -
 * including a return that is not THIS trip's (its `c` is not our challenge).
 *
 * ★★ A STALE RETURN NEVER ENDS A LIVE TRIP (Omer's Android walk, 29.11
 *   09:54Z): a gotcha:// URL from an earlier trip reached the listener, the
 *   trip "finished" with it, closed the Chrome tab before Google, and its
 *   expired code redeemed to 400. Only the return that echoes our own
 *   challenge counts; anything else is ignored.
 */
export function codeFrom(url: string, challenge: string): string | null {
  if (!url.startsWith(RETURN_PREFIX)) return null;
  try {
    const params = new URL(url).searchParams;
    if (params.get('c') !== challenge) return null;
    return params.get('code');
  } catch {
    return null;
  }
}

/** The auth browser's answer: the return URL, or `null` when the person closed it. */
async function iosTrip(url: string): Promise<string | null> {
  const plugin = authPlugin();
  if (!plugin) throw new Error('unavailable');
  try {
    return (await plugin.authenticate({ url, callbackScheme: 'gotcha' })).url;
  } catch (cause) {
    if (cause instanceof Error && /cancel/i.test(cause.message)) return null;
    throw cause;
  }
}

function androidTrip(url: string, ours: (url: string) => boolean): Promise<string | null> {
  const browser = browserPlugin();
  const app = appPlugin();
  if (!browser?.addListener || !app) return Promise.reject(new Error('unavailable'));
  return new Promise((resolve, reject) => {
    let settled = false;
    const listeners: { remove(): Promise<void> | void }[] = [];
    let late: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      if (late) clearTimeout(late);
      for (const listener of listeners) void listener.remove();
      resolve(value);
    };
    const keep = (listener: { remove(): Promise<void> | void }) => {
      // Added after the trip already ended: removed at once, never left behind.
      if (settled) void listener.remove();
      else listeners.push(listener);
    };
    void (async () => {
      keep(
        await app.addListener('appUrlOpen', (event) => {
          // Not this trip's return: ignored - no finish, no closing the tab.
          if (!ours(event.url)) return;
          finish(event.url);
          void browser.close?.().catch(() => undefined);
        }),
      );
      keep(
        await browser.addListener!('browserFinished', () => {
          // The tab closes as the app comes back: give the return a moment.
          late = setTimeout(() => finish(null), LATE_RETURN_MS);
        }),
      );
      // Ended while the listeners were being added: never open an orphan tab.
      if (settled) return;
      await browser.open({ url });
    })().catch((cause: unknown) => {
      if (settled) return;
      settled = true;
      for (const listener of listeners) void listener.remove();
      reject(cause);
    });
  });
}

/**
 * The whole trip: out to Google, back with a code, the code traded for the
 * session inside the WebView. `signed_in` means the cookies are set; the
 * caller goes on to the app.
 */
export async function signInWithGoogleInApp(
  locale: string,
  /** Told the person's own language, when the sign-in record named one. */
  landedIn?: (locale: SignInLocale | null) => void,
  /**
   * Told when the auth browser has handed a code back, before the redeem:
   * the caller's stall watch starts here, never at the press (the person may
   * still be choosing an account or doing two-step).
   */
  onReturned?: () => void,
): Promise<AppGoogleOutcome> {
  const android = nativePlatform() === 'android';
  let challenge: string | null = null;
  try {
    const made = await makeVerifier();
    challenge = made.challenge;
    const start = new URL(appPath('/api/bff/app-sign-in/start'), window.location.origin);
    start.searchParams.set('challenge', made.challenge);
    start.searchParams.set('locale', locale);

    let back: string | null;
    if (android) {
      liveChallenge = made.challenge;
      saveTrip({ ...made, until: Date.now() + TRIP_TTL_MS });
      back = await androidTrip(start.toString(), (url) => codeFrom(url, made.challenge) !== null);
    } else {
      back = await iosTrip(start.toString());
    }
    if (back === null) return 'cancelled';
    return await redeemReturn(back, made.challenge, made.verifier, landedIn, onReturned);
  } catch {
    return 'failed';
  } finally {
    if (android && challenge) {
      dropTrip(challenge);
      if (liveChallenge === challenge) liveChallenge = null;
    }
  }
}

/** The return's code traded for the session: the last leg of either trip. */
async function redeemReturn(
  back: string,
  challenge: string,
  verifier: string,
  landedIn?: (locale: SignInLocale | null) => void,
  onReturned?: () => void,
): Promise<AppGoogleOutcome> {
  const code = codeFrom(back, challenge);
  if (!code) return 'failed';
  onReturned?.();
  try {
    const redeemed = await redeemAppSignIn(code, verifier);
    if (!redeemed) return 'failed';
    landedIn?.(typeof redeemed === 'object' ? redeemed.locale : null);
    return 'signed_in';
  } catch {
    return 'failed';
  }
}

/**
 * A trip an earlier page of this app left unfinished (Android), still inside
 * its time. Read at once, so the page can cover the form before it looks.
 */
export function pendingAppGoogleTrip(): boolean {
  if (nativePlatform() !== 'android') return false;
  const trip = readTrip();
  return trip !== null && trip.challenge !== liveChallenge;
}

/**
 * Finishes the pending trip from its return, when the return reaches this
 * page: the launch URL, a held appUrlOpen, or one that arrives later while the
 * trip is still inside its time. `null`: no return of its own came (stopped,
 * or the time ran out). `stop` ends the look - the person pressed Google
 * again, or the page is leaving.
 */
export function resumeGoogleInApp(
  landedIn?: (locale: SignInLocale | null) => void,
  onReturned?: () => void,
): { readonly outcome: Promise<AppGoogleOutcome | null>; stop(): void } {
  const trip = pendingAppGoogleTrip() ? readTrip() : null;
  const app = appPlugin();
  if (!trip || !app) return { outcome: Promise.resolve(null), stop: () => undefined };

  let stop: () => void = () => undefined;
  const back = new Promise<string | null>((resolve) => {
    let done = false;
    let listener: { remove(): Promise<void> | void } | undefined;
    const finish = (url: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(expiry);
      if (listener) void listener.remove();
      resolve(url);
    };
    const expiry = setTimeout(() => finish(null), Math.max(0, trip.until - Date.now()));
    stop = () => finish(null);
    const mine = (url: string | undefined) => {
      if (url && codeFrom(url, trip.challenge) !== null) finish(url);
    };
    void (async () => {
      const added = await app.addListener('appUrlOpen', (event) => mine(event.url));
      if (done) void added.remove();
      else listener = added;
      mine((await app.getLaunchUrl?.())?.url);
    })().catch(() => undefined);
  });

  const outcome = back.then((url) => {
    if (url === null) return null;
    // Single use: a launch URL stays the same for the activity's whole life.
    dropTrip(trip.challenge);
    return redeemReturn(url, trip.challenge, trip.verifier, landedIn, onReturned);
  });
  return { outcome, stop: () => stop() };
}
