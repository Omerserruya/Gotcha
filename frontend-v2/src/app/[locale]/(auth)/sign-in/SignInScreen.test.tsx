import { readFileSync } from 'node:fs';

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

/**
 * The composition root that lets the two halves of the screen agree.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ⚠⚠ THE BUG THIS EXISTS FOR IS INVISIBLE TO EVERY OTHER TEST HERE
 * ════════════════════════════════════════════════════════════════════════════
 * The editorial panel and the footnote were server-rendered siblings of
 * `SignInPanel`, which owns the flow stage in client state. Nothing connected
 * them, so the second-factor screen wore sign-in's figures **and** its
 * footnote - *"New here? Ask your workspace admin for an invitation."* to
 * somebody already halfway signed in.
 *
 * ★ `page.test.tsx` mocks the panel, so it renders the first screen and can
 *   never see the change. The panel's own tests do not know the layout
 *   exists. **This file is the only place the two facts meet**, which is
 *   exactly where the defect lived.
 */

/*
 * A panel that does nothing but announce a screen when asked. The real one
 * drives a flow over `fetch`; what this file is about is what happens AROUND
 * it when the stage changes, and a stub makes that the only variable.
 */
vi.mock('@/features/auth/SignInPanel', () => ({
  SignInPanel: ({
    onScreen,
    offerGoogle,
    onGoogle,
  }: {
    onScreen?: (screen: 'signIn' | 'secondFactor') => void;
    offerGoogle?: boolean;
    onGoogle?: () => Promise<string>;
  }) => (
    <>
      <button
        type="button"
        data-offer-google={String(offerGoogle)}
        data-native-google={String(onGoogle !== undefined)}
        onClick={() => onScreen?.('secondFactor')}
      >
        advance
      </button>
      <button type="button" onClick={() => void onGoogle?.()}>
        native google
      </button>
    </>
  ),
}));

const appGoogle = vi.hoisted(() => ({ available: false }));
vi.mock('@/features/auth/GoogleConnecting', () => ({
  GOOGLE_CONNECTING_TIMEOUT_MS: 15_000,
  GoogleConnecting: () => <div data-testid="google-connecting" />,
}));

const signInWithGoogleInApp = vi.hoisted(() => vi.fn());
const leftTrip = vi.hoisted(() => ({
  pending: false,
  stop: vi.fn(),
  resume: vi.fn(),
}));
vi.mock('@/shell/mobile/app-google', () => ({
  appGoogleAvailable: () => appGoogle.available,
  pendingAppGoogleTrip: () => leftTrip.pending,
  RESUME_LOOK_MS: 1500,
  resumeGoogleInApp: leftTrip.resume,
  signInWithGoogleInApp,
}));

const cancelAppTrip = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/api/client/app-sign-in', () => ({ cancelAppTrip, redeemAppSignIn: vi.fn() }));

const { SignInScreen, landingInApp } = await import('./SignInScreen');

const show = (extra: { staleAppTrip?: boolean } = {}) =>
  render(
    <SignInScreen
      {...extra}
      handOverHref="/api/auth/login"
      recoverPath="/v2/en/recover"
      brand={<div>GOTCHA</div>}
      ticks={<div data-testid="ticks" />}
      figures={{
        signIn: <p>Customers get answers while your team sleeps</p>,
        secondFactor: <p>A refund is real money</p>,
      }}
      status={{ signIn: 'Sign-in status', secondFactor: 'Two-step is required' }}
      notice={<p role="alert">Your sign-in expired</p>}
      footnote={<p>New here? Ask your workspace admin</p>}
    />,
  );

describe('⚠⚠ the editorial panel follows the screen', () => {
  it('★ starts on sign-in: its figures, its status, its footnote', async () => {
    show();
    expect(screen.getByText(/while your team sleeps/i)).toBeInTheDocument();
    expect(screen.getByText(/sign-in status/i)).toBeInTheDocument();
    expect(screen.getByText(/new here\?/i)).toBeInTheDocument();
  });

  it('⚠⚠ swaps all three when the panel reaches the second factor', async () => {
    show();
    await userEvent.click(screen.getByRole('button', { name: 'advance' }));

    expect(screen.getByText(/a refund is real money/i)).toBeInTheDocument();
    expect(screen.queryByText(/while your team sleeps/i)).toBeNull();
    expect(screen.getByText(/two-step is required/i)).toBeInTheDocument();
  });

  it('⚠⚠ and the footnote goes, because "New here?" is already answered', async () => {
    /*
     * The one that is not cosmetic. Somebody on the second factor has typed a
     * password; telling them to ask an admin for an invitation is a wrong
     * statement, not merely the wrong copy.
     */
    show();
    await userEvent.click(screen.getByRole('button', { name: 'advance' }));
    expect(screen.queryByText(/new here\?/i)).toBeNull();
  });

  it('★ the arrival error goes with it', async () => {
    /*
     * `?error=expired` explains how somebody arrived at sign-in. It says
     * nothing about a code screen reached two stages later, and leaving it up
     * would attach a stale reason to a new question.
     */
    show();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'advance' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('★★ the shell does not move - same brand, same ticks, on both', async () => {
    /*
     * Both directions. A switch that swapped the whole aside would satisfy
     * every assertion above and rebuild the panel on each stage, losing the
     * rotation's 15s cycle mid-turn.
     */
    show();
    expect(screen.getByText('GOTCHA')).toBeInTheDocument();
    expect(screen.getByTestId('ticks')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'advance' }));
    expect(screen.getByText('GOTCHA')).toBeInTheDocument();
    expect(screen.getByTestId('ticks')).toBeInTheDocument();
  });
});

describe('⚠⚠ the form column is not the same width on both screens', () => {
  /*
   * ════════════════════════════════════════════════════════════════════════
   * 400px ON 00a, 430px ON 00b - AND THE SLOTS DIVIDE IT
   * ════════════════════════════════════════════════════════════════════════
   * Thirty pixels, read out of each screen's own mock. It is not only the
   * column that changes: the six code boxes are `flex: 1`, so they divide
   * whatever this is -
   *
   *     400px → 60px each        430px → 65px each
   *
   * ★ Which is also the correction to something I wrote: "the mock's slots
   *   are square" was arithmetic on OUR 400px column, not a fact about the
   *   design. At 430 they are 65×60. Using the design's RULE rather than its
   *   number is what made that mistake cost nothing.
   */
  it('⚠⚠ marks which screen the column belongs to', async () => {
    const { container } = show();
    const column = container.querySelector('[data-screen]');
    expect(column).toHaveAttribute('data-screen', 'signIn');

    await userEvent.click(screen.getByRole('button', { name: 'advance' }));
    expect(container.querySelector('[data-screen]')).toHaveAttribute('data-screen', 'secondFactor');
  });

  it('★★ and the stylesheet gives each screen its own width', () => {
    /*
     * The attribute is only half of it - a marker nothing styles would pass
     * the assertion above and change no pixel. Asserted against the rule that
     * consumes it, and against the arithmetic the slots depend on.
     */
    const css = readFileSync('src/app/[locale]/(auth)/sign-in/SignIn.module.css', 'utf8');
    expect(/\.form\s*\{[^}]*inline-size:\s*400px/.test(css)).toBe(true);
    expect(/\.form\[data-screen='secondFactor'\]\s*\{[^}]*inline-size:\s*430px/.test(css)).toBe(
      true,
    );
  });
});

describe('⚠⚠ no Google inside the app (Omer, 2026-11-24)', () => {
  /*
   * In the app Google opened in the system browser, signed the person in
   * THERE, and left the app signed out. The screen tells the panel not to
   * offer it; the website keeps it.
   */
  it('⚠⚠ inside the app: the panel is told not to offer Google', () => {
    (window as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {},
    };
    try {
      show();
      expect(screen.getByRole('button', { name: 'advance' })).toHaveAttribute(
        'data-offer-google',
        'false',
      );
    } finally {
      delete (window as unknown as { Capacitor?: unknown }).Capacitor;
    }
  });

  it('★ in a browser: the panel may offer it', () => {
    show();
    expect(screen.getByRole('button', { name: 'advance' })).toHaveAttribute(
      'data-offer-google',
      'true',
    );
  });
});

describe('★★ Google in the app, the phone’s way (2026-11-24)', () => {
  it('★★ a build that can run the auth browser: the panel gets the native trigger', () => {
    appGoogle.available = true;
    try {
      show();
      expect(screen.getByRole('button', { name: 'advance' })).toHaveAttribute(
        'data-native-google',
        'true',
      );
    } finally {
      appGoogle.available = false;
    }
  });

  it('⚠⚠ an older store build, or a browser: no trigger', () => {
    show();
    expect(screen.getByRole('button', { name: 'advance' })).toHaveAttribute(
      'data-native-google',
      'false',
    );
  });

  it.each([
    [undefined, '/he/m/inbox'],
    ['/he/m/inbox/c1', '/he/m/inbox/c1'],
    ['/en/m/approvals', '/en/m/approvals'],
    ['/inbox', '/he/m/inbox'],
    ['//evil.example', '/he/m/inbox'],
    ['/he/mx', '/he/m/inbox'],
  ])('★ after Google the app lands on a phone screen: %s -> %s', (returnTo, landing) => {
    expect(landingInApp(returnTo, 'he')).toBe(landing);
  });
});

describe('★★ an abandoned app trip in this browser is cleared (2026-11-25)', () => {
  it('★★ a fresh visit with the trip’s marker clears it, once', async () => {
    cancelAppTrip.mockClear();
    show({ staleAppTrip: true });
    await waitFor(() => expect(cancelAppTrip).toHaveBeenCalledTimes(1));
  });

  it('⚠ and an ordinary visit asks nothing', async () => {
    cancelAppTrip.mockClear();
    show();
    await new Promise((r) => setTimeout(r, 0));
    expect(cancelAppTrip).not.toHaveBeenCalled();
  });
});

describe('★★ the app lands in the person’s language, as the web does (Alea, 2026-11-25)', () => {
  const assign = vi.fn();
  const atSignIn = (pathname: string) =>
    Object.defineProperty(window, 'location', {
      value: { assign, pathname, origin: 'https://app.gotcha.co.il' },
      writable: true,
      configurable: true,
    });

  it('★★ a Hebrew account pressing Google on /en/ lands on /he/m/inbox', async () => {
    appGoogle.available = true;
    atSignIn('/en/sign-in');
    assign.mockReset();
    signInWithGoogleInApp.mockImplementation(
      async (_locale: string, landedIn?: (l: string | null) => void) => {
        landedIn?.('he');
        return 'signed_in';
      },
    );
    show();
    await userEvent.click(screen.getByRole('button', { name: 'native google' }));
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(String(assign.mock.calls[0]![0])).toMatch(/\/he\/m\/inbox$/);
    appGoogle.available = false;
  });

  it('⚠ no language named: the page’s own, as before', async () => {
    appGoogle.available = true;
    atSignIn('/en/sign-in');
    assign.mockReset();
    signInWithGoogleInApp.mockImplementation(
      async (_locale: string, landedIn?: (l: string | null) => void) => {
        landedIn?.(null);
        return 'signed_in';
      },
    );
    show();
    await userEvent.click(screen.getByRole('button', { name: 'native google' }));
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(String(assign.mock.calls[0]![0])).toMatch(/\/en\/m\/inbox$/);
    appGoogle.available = false;
  });
});

describe('★★ the app’s Google trip shows one connecting screen, never the form (2026-11-29)', () => {
  const assign = vi.fn();
  const atSignIn = () =>
    Object.defineProperty(window, 'location', {
      value: { assign, pathname: '/he/sign-in', origin: 'https://app.gotcha.co.il' },
      writable: true,
      configurable: true,
    });

  it('★★ from the press through the redeem, and it stays up into the navigation', async () => {
    appGoogle.available = true;
    atSignIn();
    assign.mockReset();
    let finish: (outcome: string) => void = () => {};
    signInWithGoogleInApp.mockImplementation(
      () => new Promise<string>((resolve) => (finish = resolve)),
    );
    show();
    expect(screen.queryByTestId('google-connecting')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'native google' }));
    expect(await screen.findByTestId('google-connecting')).toBeInTheDocument();
    finish('signed_in');
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('google-connecting')).toBeInTheDocument();
    appGoogle.available = false;
  });

  it.each(['cancelled', 'failed'])('⚠ and goes when the trip %s, back to the form', async (outcome) => {
    appGoogle.available = true;
    atSignIn();
    assign.mockReset();
    signInWithGoogleInApp.mockImplementation(async () => outcome);
    show();
    await userEvent.click(screen.getByRole('button', { name: 'native google' }));
    await waitFor(() => expect(screen.queryByTestId('google-connecting')).toBeNull());
    expect(assign).not.toHaveBeenCalled();
    appGoogle.available = false;
  });
});

describe('★★ the app’s stall watch counts from the return, not the press (2026-11-29)', () => {
  const assign = vi.fn();
  const atSignIn = () =>
    Object.defineProperty(window, 'location', {
      value: { assign, pathname: '/he/sign-in', origin: 'https://app.gotcha.co.il' },
      writable: true,
      configurable: true,
    });
  type Trip = (locale: string, landedIn?: unknown, onReturned?: () => void) => Promise<string>;

  it('★★ still on Google after a minute: the screen waits, nothing stalls', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    appGoogle.available = true;
    atSignIn();
    signInWithGoogleInApp.mockImplementation((() => new Promise<string>(() => {})) as Trip);
    show();
    await userEvent.click(screen.getByRole('button', { name: 'native google' }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(screen.getByTestId('google-connecting')).toBeInTheDocument();
    vi.useRealTimers();
    appGoogle.available = false;
  });

  it('★★ back from Google but the redeem hangs 15 s: stalled, the form again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    appGoogle.available = true;
    atSignIn();
    let late: (r: string) => void = () => {};
    signInWithGoogleInApp.mockImplementation(((_l, _t, onReturned) => {
      onReturned?.();
      return new Promise<string>((resolve) => (late = resolve));
    }) as Trip);
    show();
    await userEvent.click(screen.getByRole('button', { name: 'native google' }));
    await vi.advanceTimersByTimeAsync(14_000);
    expect(screen.getByTestId('google-connecting')).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(1_500);
    await waitFor(() => expect(screen.queryByTestId('google-connecting')).toBeNull());
    // A late success still lands in the inbox.
    assign.mockReset();
    late('signed_in');
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    vi.useRealTimers();
    appGoogle.available = false;
  });
});

describe('★★ a trip an earlier page left is finished here (Omer’s Android walk, 29.11 11:24)', () => {
  const assign = vi.fn();
  const replace = vi.fn();
  const atSignIn = () =>
    Object.defineProperty(window, 'location', {
      value: { assign, replace, pathname: '/he/sign-in', origin: 'https://app.gotcha.co.il' },
      writable: true,
      configurable: true,
    });
  type Resume = (landedIn?: (l: string | null) => void, onReturned?: () => void) => unknown;
  const resumeWith = (impl: (onReturned?: () => void) => Promise<string | null>) =>
    leftTrip.resume.mockImplementation(((_landedIn, onReturned) => ({
      outcome: impl(onReturned),
      stop: leftTrip.stop,
    })) as Resume);
  const reset = () => {
    appGoogle.available = false;
    leftTrip.pending = false;
    leftTrip.resume.mockReset();
    leftTrip.stop.mockReset();
    assign.mockReset();
    replace.mockReset();
  };

  it('★★ the return is here: covered from the first look, redeemed, into the inbox', async () => {
    appGoogle.available = true;
    leftTrip.pending = true;
    atSignIn();
    resumeWith(async (onReturned) => {
      onReturned?.();
      return 'signed_in';
    });
    show();
    expect(screen.getByTestId('google-connecting')).toBeInTheDocument();
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(String(assign.mock.calls[0]![0])).toMatch(/\/he\/m\/inbox$/);
    expect(screen.getByTestId('google-connecting')).toBeInTheDocument();
    reset();
  });

  it('★ no return of its own after the look: the form, nothing said', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    appGoogle.available = true;
    leftTrip.pending = true;
    atSignIn();
    resumeWith(() => new Promise<string | null>(() => {}));
    show();
    expect(screen.getByTestId('google-connecting')).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(1_600);
    await waitFor(() => expect(screen.queryByTestId('google-connecting')).toBeNull());
    expect(assign).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    vi.useRealTimers();
    reset();
  });

  it('⚠⚠ a refused redeem says so, as a press would (?google=failed)', async () => {
    appGoogle.available = true;
    leftTrip.pending = true;
    atSignIn();
    resumeWith(async (onReturned) => {
      onReturned?.();
      return 'failed';
    });
    show();
    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    expect(String(replace.mock.calls[0]![0])).toBe('/he/sign-in?google=failed');
    reset();
  });

  it('★ a new press ends the look for the old return', async () => {
    appGoogle.available = true;
    leftTrip.pending = true;
    atSignIn();
    resumeWith(() => new Promise<string | null>(() => {}));
    signInWithGoogleInApp.mockImplementation(() => new Promise<string>(() => {}));
    show();
    await userEvent.click(screen.getByRole('button', { name: 'native google' }));
    expect(leftTrip.stop).toHaveBeenCalled();
    expect(signInWithGoogleInApp).toHaveBeenCalled();
    reset();
  });

  it('⚠ no trip left (every ordinary visit): no look, no cover', () => {
    appGoogle.available = true;
    atSignIn();
    show();
    expect(leftTrip.resume).not.toHaveBeenCalled();
    expect(screen.queryByTestId('google-connecting')).toBeNull();
    reset();
  });
});
