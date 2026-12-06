'use client';

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

import { cancelAppTrip } from '@/api/client/app-sign-in';

import { GOOGLE_CONNECTING_TIMEOUT_MS, GoogleConnecting } from '@/features/auth/GoogleConnecting';
import { SignInPanel, type SignInScreenName } from '@/features/auth/SignInPanel';
import { appPath } from '@/lib/base-path';
import { safeInternalPath } from '@/lib/safe-url';
import {
  appGoogleAvailable,
  pendingAppGoogleTrip,
  RESUME_LOOK_MS,
  resumeGoogleInApp,
  signInWithGoogleInApp,
  type AppGoogleOutcome,
} from '@/shell/mobile/app-google';
import { useOutsideTheApp } from '@/shell/mobile/web-only';

import styles from './SignIn.module.css';
import { inLocale, type SignInLocale } from '@/auth/locale-landing';

/**
 * The two halves of screens 00a and 00b, composed around one stage.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ WHY THIS EXISTS: THE PAGE COULD NOT KNOW WHICH SCREEN WAS SHOWING
 * ════════════════════════════════════════════════════════════════════════════
 * The editorial panel and the footnote were server-rendered siblings of
 * `SignInPanel`, which owns the flow stage in client state. Nothing connected
 * them, so the second-factor screen wore the sign-in screen's figures **and**
 * its footnote - *"New here? Ask your workspace admin for an invitation."*,
 * which is not merely the wrong copy on 00b but an actively wrong statement to
 * somebody already halfway signed in.
 *
 * ── WHY SLOTS AND NOT COPY IN HERE ──
 * Every string still comes from the server page, rendered there and handed
 * across as `ReactNode`. This component decides **which** of them is on screen
 * and nothing else - no `useTranslations`, no catalogue, no copy.
 *
 * ★ That is what keeps the panel bundle from growing: the two editorials are
 *   already-rendered markup, not two catalogues plus a switch.
 *
 * ── AND WHY THE FRAME MOVED HERE RATHER THAN THE STAGE MOVING UP ──
 * The alternative was lifting the whole flow state out of `SignInPanel` into a
 * new owner. That is a larger change to the component with the most tests on
 * it, on the screen that holds a password, for no gain: the stage belongs
 * where the stage machine is, and what the layout needs is one fact about it.
 * A callback carries that fact; nothing else moves.
 */
export function SignInScreen({
  handOverHref,
  recoverPath,
  returnTo,
  flow,
  flowQuery,
  followGoogle,
  staleAppTrip = false,
  notice,
  brand,
  status,
  figures,
  footnote,
  ticks,
}: {
  readonly handOverHref: string;
  readonly recoverPath: string;
  readonly returnTo?: string;
  /** Google sign-in: the source flow to resume, its query, and `?google=start`. */
  readonly flow?: string;
  readonly flowQuery?: string;
  readonly followGoogle?: boolean;
  /**
   * A fresh visit while an app trip's marker is in this browser: an
   * abandoned trip (Android's Custom Tabs share Chrome's jar). Cleared here,
   * so this website sign-in lands on the website.
   */
  readonly staleAppTrip?: boolean;
  /** The `?error=` explanation, when there is one. Sign-in only. */
  readonly notice?: ReactNode;
  readonly brand: ReactNode;
  readonly ticks: ReactNode;
  /** One per screen - the rotating figures and the line under the ticks. */
  readonly figures: Record<SignInScreenName, ReactNode>;
  /**
   * The line after the ticks. `null`: none, and no dot - sign-in had "All
   * systems operational", fixed, with a green dot: a health claim nothing
   * measured (Omer: no dummy data). It returns only from a real check.
   */
  readonly status: Record<SignInScreenName, ReactNode | null>;
  /**
   * Sign-in only, and deliberately absent on the second factor: "New here?"
   * is a question somebody mid-sign-in has already answered.
   */
  readonly footnote: ReactNode;
}) {
  const [screen, setScreen] = useState<SignInScreenName>('signIn');
  /*
   * ★ The app's Google trip, from the press to the inbox (2026-11-29): the
   *   auth browser covers the page while it is up; when it closes, this
   *   covers the form through the redeem until the navigation replaces the
   *   page. Off again only when the trip did not sign in.
   */
  const [connecting, setConnecting] = useState(false);
  useEffect(() => {
    if (staleAppTrip) void cancelAppTrip();
  }, [staleAppTrip]);
  /* No Google LINK inside the app: it would finish in the system browser (useOutsideTheApp). */
  const outsideTheApp = useOutsideTheApp();
  /*
   * ★★ GOOGLE IN THE APP, THE PHONE'S WAY (Omer, 2026-11-24): a build that can
   *   run the phone's auth browser gets the button back as a native trigger
   *   (`shell/mobile/app-google`). An older store build cannot, and keeps none.
   *   False in the first HTML, decided once the bridge is there.
   */
  const appGoogle = useSyncExternalStore(
    noSubscription,
    () => appGoogleAvailable(),
    () => false,
  );
  /*
   * ★ The stall watch (the Supervisor, 2026-11-29): 15 s from the auth
   *   browser's return to the navigation, the redeem's leg. A late success
   *   still lands in the inbox; the screen just stops waiting. One follower
   *   for both ways a trip ends here: pressed on this page, or resumed.
   */
  const followTrip = async (
    run: (
      landedIn: (locale: SignInLocale | null) => void,
      onReturned: () => void,
    ) => Promise<AppGoogleOutcome | null>,
  ): Promise<AppGoogleOutcome | 'stalled' | null> => {
    const locale = pageLocale();
    // The person's own language, when the sign-in record names one (as on the web).
    let theirs = null as SignInLocale | null;
    let watch: ReturnType<typeof setTimeout> | undefined;
    let returned = () => {};
    const stalled = new Promise<'stalled'>((resolve) => {
      returned = () => {
        watch = setTimeout(() => resolve('stalled'), GOOGLE_CONNECTING_TIMEOUT_MS);
      };
    });
    const trip = run(
      (l) => {
        theirs = l;
      },
      () => returned(),
    ).then((result) => {
      if (watch) clearTimeout(watch);
      if (result === 'signed_in') {
        const landing = landingInApp(returnTo, theirs ?? locale);
        window.location.assign(appPath(theirs ? inLocale(landing, theirs) : landing));
      }
      return result;
    });
    return Promise.race([trip, stalled]);
  };

  /*
   * ★★ A TRIP AN EARLIER PAGE LEFT (Omer's Android walk, 29.11 11:24): the
   *   app's page loaded fresh while Chrome was in front, and Google's return
   *   arrived to a page that knew no trip. This page finishes it: the form is
   *   covered while it looks for the return, and a failure says so in the
   *   same sentences as a press would.
   */
  const resumed = useRef<{ stop(): void } | null>(null);
  /* Decided once, at the first look on the phone: the record is single use. */
  const firstLook = useRef<boolean | null>(null);
  const tripLeft = useSyncExternalStore(
    noSubscription,
    () => (firstLook.current ??= appGoogleAvailable() && pendingAppGoogleTrip()),
    () => false,
  );
  /* The form stays covered for the look (RESUME_LOOK_MS), and on once a return is found. */
  const [looking, setLooking] = useState(true);
  useEffect(() => {
    if (!tripLeft) return;
    const quiet = setTimeout(() => setLooking(false), RESUME_LOOK_MS);
    let resume: ReturnType<typeof resumeGoogleInApp> | undefined;
    void followTrip((landedIn, onReturned) => {
      resume = resumeGoogleInApp(landedIn, () => {
        clearTimeout(quiet);
        setConnecting(true);
        onReturned();
      });
      return resume.outcome;
    }).then((outcome) => {
      // null: no return of its own came; the quiet look already showed the form.
      if (outcome === null || outcome === 'signed_in') return;
      const again = new URLSearchParams({ google: outcome });
      if (returnTo) again.set('returnTo', returnTo);
      window.location.replace(`${window.location.pathname}?${again.toString()}`);
    });
    resumed.current = resume ?? null;
    return () => {
      clearTimeout(quiet);
      resume?.stop();
      resumed.current = null;
    };
    // Once per page: the stored trip is single use.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tripLeft]);

  const onGoogle = appGoogle
    ? async () => {
        // A new press ends any look for an earlier trip's return.
        resumed.current?.stop();
        setLooking(false);
        setConnecting(true);
        const outcome = await followTrip((landedIn, onReturned) =>
          signInWithGoogleInApp(pageLocale(), landedIn, onReturned),
        );
        if (outcome !== 'signed_in') setConnecting(false);
        return outcome ?? 'failed';
      }
    : undefined;

  return (
    <div className={styles.frame}>
      {connecting || (tripLeft && looking) ? <GoogleConnecting /> : null}
      <aside className={styles.editorial}>
        {brand}

        {/*
          Both editorials are in the tree; one is rendered. `aria-hidden` and
          the reduced-motion rules live in the stylesheet, on the stage itself,
          so they hold whichever screen is showing.
        */}
        {figures[screen]}

        <div className={styles.systemStatus}>
          {ticks}
          {status[screen] ? (
            <>
              <span className={styles.editorialRule} aria-hidden="true" />
              <span className={styles.statusDot} aria-hidden="true" />
              {status[screen]}
            </>
          ) : null}
        </div>
      </aside>

      <main className={styles.surface}>
        {/*
          ★★ THE COLUMN IS NOT THE SAME WIDTH ON BOTH SCREENS.
          00a's mock gives the form `width:400px`; 00b's gives it `430px`.
          Thirty pixels, and it is the column the six code slots divide - so
          it is not only the column that changes width.
        */}
        <div className={styles.form} data-screen={screen}>
          {screen === 'signIn' ? notice : null}

          <SignInPanel
            handOverHref={handOverHref}
            recoverPath={recoverPath}
            returnTo={returnTo}
            flow={flow}
            flowQuery={flowQuery}
            followGoogle={followGoogle}
            offerGoogle={outsideTheApp}
            onGoogle={onGoogle}
            onScreen={setScreen}
          />

          {screen === 'signIn' ? footnote : null}
        </div>
      </main>
    </div>
  );
}

const noSubscription = () => () => {};

/** The page's own language, read when needed (the path's first segments). */
function pageLocale(): 'he' | 'en' {
  const head = window.location.pathname.split('/').slice(1, 3);
  return head.includes('en') ? 'en' : 'he';
}

/**
 * Where the app goes once Google has signed it in: back to the phone screen it
 * came from, else the inbox. Never a website page - the app would hand that to
 * the system browser (NavigationPolicy).
 */
export function landingInApp(returnTo: string | undefined, locale: string): `/${string}` {
  const safe = safeInternalPath(returnTo);
  if (safe && /^\/(he|en)\/m(\/|$|\?)/.test(safe)) return safe as `/${string}`;
  return `/${locale}/m/inbox`;
}
