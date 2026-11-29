import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redeemAppSignIn = vi.hoisted(() => vi.fn());
vi.mock('@/api/client/app-sign-in', () => ({ redeemAppSignIn }));

const { appGoogleAvailable, codeFrom, makeVerifier, signInWithGoogleInApp } =
  await import('./app-google');

type W = { Capacitor?: unknown };
const native = (
  platform: 'ios' | 'android',
  plugins: Record<string, unknown>,
  methods: string[],
) => {
  (window as unknown as W).Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => platform,
    PluginHeaders: [{ name: 'NavigationPolicy', methods: methods.map((name) => ({ name })) }],
    Plugins: plugins,
  };
};

beforeEach(() => {
  redeemAppSignIn.mockReset().mockResolvedValue(true);
  window.localStorage.clear();
});
afterEach(() => {
  delete (window as unknown as W).Capacitor;
});

/** The return the callback sends for the trip that started at `start` (its challenge echoed). */
const ours = (start: string, code = 'C') =>
  `gotcha://auth/done?code=${code}&c=${new URL(start).searchParams.get('challenge')}`;
const openedUrl = (browser: { open: { mock: { calls: unknown[][] } } }) =>
  (browser.open.mock.calls[0]![0] as { url: string }).url;

describe('★★ where Google can run inside the app (2026-11-24)', () => {
  it('★★ an iPhone build that registered authenticate: yes', () => {
    native('ios', { NavigationPolicy: { authenticate: vi.fn() } }, [
      'openDocument',
      'authenticate',
    ]);
    expect(appGoogleAvailable()).toBe(true);
  });

  it('⚠⚠ an older iPhone build (the proxy answers any name, the headers do not): no', () => {
    native('ios', { NavigationPolicy: { authenticate: vi.fn() } }, ['openDocument']);
    expect(appGoogleAvailable()).toBe(false);
  });

  it('★ an Android build with the marker, Browser and App: yes', () => {
    native(
      'android',
      { Browser: { open: vi.fn(), addListener: vi.fn() }, App: { addListener: vi.fn() } },
      ['openDocument', 'appGoogleSignIn'],
    );
    expect(appGoogleAvailable()).toBe(true);
  });

  it('⚠⚠ the store and closed-test Android builds (no marker): no, though both plugins are there', () => {
    native(
      'android',
      { Browser: { open: vi.fn(), addListener: vi.fn() }, App: { addListener: vi.fn() } },
      ['openDocument'],
    );
    expect(appGoogleAvailable()).toBe(false);
  });

  it('⚠ a browser: no', () => {
    expect(appGoogleAvailable()).toBe(false);
  });
});

describe('★ the verifier and the return', () => {
  it('★ a 43-character verifier and its S256', async () => {
    const { verifier, challenge } = await makeVerifier();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it.each([
    ['gotcha://auth/done?code=abc&c=OURS', 'abc'],
    ['gotcha://auth/done?code=abc&c=THEIRS', null],
    ['gotcha://auth/done?code=abc', null],
    ['gotcha://m/inbox/1', null],
    ['https://app.gotcha.co.il/auth/done?code=abc&c=OURS', null],
  ])('%s -> %s', (url, code) => {
    expect(codeFrom(url, 'OURS')).toBe(code);
  });
});

describe('★★ the iPhone trip', () => {
  it('★★ the person’s language from the redeem is handed to the caller (Alea, 2026-11-25)', async () => {
    const authenticate = vi.fn(async ({ url }: { url: string }) => ({ url: ours(url) }));
    native('ios', { NavigationPolicy: { authenticate } }, ['authenticate']);
    redeemAppSignIn.mockResolvedValue({ locale: 'en' });
    const landedIn = vi.fn();
    expect(await signInWithGoogleInApp('he', landedIn)).toBe('signed_in');
    expect(landedIn).toHaveBeenCalledWith('en');
  });

  it('★ a redeem that names none: told null; a failed one: never told', async () => {
    const authenticate = vi.fn(async ({ url }: { url: string }) => ({ url: ours(url) }));
    native('ios', { NavigationPolicy: { authenticate } }, ['authenticate']);
    redeemAppSignIn.mockResolvedValue({ locale: null });
    const landedIn = vi.fn();
    await signInWithGoogleInApp('he', landedIn);
    expect(landedIn).toHaveBeenCalledWith(null);
    landedIn.mockReset();
    redeemAppSignIn.mockResolvedValue(false);
    expect(await signInWithGoogleInApp('he', landedIn)).toBe('failed');
    expect(landedIn).not.toHaveBeenCalled();
  });

  it('★★ out to the start with the challenge, back with a code, the code redeemed', async () => {
    const authenticate = vi.fn(async ({ url }: { url: string }) => ({ url: ours(url) }));
    native('ios', { NavigationPolicy: { authenticate } }, ['authenticate']);
    expect(await signInWithGoogleInApp('he')).toBe('signed_in');
    const [{ url, callbackScheme }] = authenticate.mock.calls[0] as unknown as [
      { url: string; callbackScheme: string },
    ];
    const start = new URL(url);
    expect(start.pathname).toBe('/api/bff/app-sign-in/start');
    expect(start.searchParams.get('locale')).toBe('he');
    expect(callbackScheme).toBe('gotcha');
    const [code, verifier] = redeemAppSignIn.mock.calls[0] as [string, string];
    expect(code).toBe('C');
    // Only the challenge left the app: the verifier is not in the start URL.
    expect(url).not.toContain(verifier);
  });

  it('★★ tells the caller when the code is back, before the redeem (the stall watch starts there)', async () => {
    const authenticate = vi.fn(async ({ url }: { url: string }) => ({ url: ours(url) }));
    native('ios', { NavigationPolicy: { authenticate } }, ['authenticate']);
    const order: string[] = [];
    redeemAppSignIn.mockImplementation(async () => {
      order.push('redeem');
      return true;
    });
    await signInWithGoogleInApp('he', undefined, () => order.push('returned'));
    expect(order).toEqual(['returned', 'redeem']);
  });

  it('⚠ and never when the person closed it, or no code came back', async () => {
    const onReturned = vi.fn();
    native(
      'ios',
      { NavigationPolicy: { authenticate: vi.fn(async () => Promise.reject(new Error('cancelled'))) } },
      ['authenticate'],
    );
    await signInWithGoogleInApp('he', undefined, onReturned);
    native(
      'ios',
      { NavigationPolicy: { authenticate: vi.fn(async () => ({ url: 'gotcha://auth/done' })) } },
      ['authenticate'],
    );
    expect(await signInWithGoogleInApp('he', undefined, onReturned)).toBe('failed');
    expect(onReturned).not.toHaveBeenCalled();
  });

  it('★ closed by the person: cancelled, nothing redeemed', async () => {
    native(
      'ios',
      {
        NavigationPolicy: {
          authenticate: vi.fn(async () => Promise.reject(new Error('cancelled'))),
        },
      },
      ['authenticate'],
    );
    expect(await signInWithGoogleInApp('he')).toBe('cancelled');
    expect(redeemAppSignIn).not.toHaveBeenCalled();
  });

  it('⚠⚠ a refused redeem: failed', async () => {
    redeemAppSignIn.mockResolvedValue(false);
    native(
      'ios',
      {
        NavigationPolicy: {
          authenticate: vi.fn(async ({ url }: { url: string }) => ({ url: ours(url) })),
        },
      },
      ['authenticate'],
    );
    expect(await signInWithGoogleInApp('he')).toBe('failed');
  });
});

describe('★★ the Android trip', () => {
  const android = () => {
    const handlers: Record<string, (event?: { url: string }) => void> = {};
    const listener = { remove: vi.fn() };
    const browser = {
      open: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      addListener: vi.fn(async (event: string, fn: () => void) => {
        handlers[event] = fn;
        return listener;
      }),
    };
    const app = {
      addListener: vi.fn(async (event: string, fn: (e: { url: string }) => void) => {
        handlers[event] = fn as never;
        return listener;
      }),
    };
    native('android', { Browser: browser, App: app }, ['appGoogleSignIn']);
    return { handlers, browser, listener };
  };

  it('★★ a Custom Tab out, gotcha:// back through appUrlOpen, redeemed', async () => {
    const { handlers, browser, listener } = android();
    const trip = signInWithGoogleInApp('he');
    await vi.waitFor(() => expect(browser.open).toHaveBeenCalled());
    handlers.appUrlOpen?.({ url: 'gotcha://m/inbox/1' }); // a deep link, not ours
    handlers.appUrlOpen?.({ url: ours(openedUrl(browser)) });
    expect(await trip).toBe('signed_in');
    expect(redeemAppSignIn.mock.calls[0]?.[0]).toBe('C');
    expect(listener.remove).toHaveBeenCalled();
  });

  it('★★ a stale return (another trip’s) is ignored: the tab stays, only ours finishes it (29.11)', async () => {
    const { handlers, browser } = android();
    const trip = signInWithGoogleInApp('he');
    await vi.waitFor(() => expect(browser.open).toHaveBeenCalled());
    handlers.appUrlOpen?.({ url: 'gotcha://auth/done?code=OLD&c=an-earlier-trip' });
    handlers.appUrlOpen?.({ url: 'gotcha://auth/done?code=OLD' });
    await Promise.resolve();
    expect(browser.close).not.toHaveBeenCalled();
    expect(redeemAppSignIn).not.toHaveBeenCalled();
    handlers.appUrlOpen?.({ url: ours(openedUrl(browser)) });
    expect(await trip).toBe('signed_in');
    expect(redeemAppSignIn.mock.calls[0]?.[0]).toBe('C');
  });

  it('★ the tab closed with no return: cancelled, after a moment for a late one', async () => {
    vi.useFakeTimers();
    try {
      const { handlers, browser } = android();
      const trip = signInWithGoogleInApp('he');
      await vi.waitFor(() => expect(browser.open).toHaveBeenCalled());
      handlers.browserFinished?.();
      await vi.advanceTimersByTimeAsync(2000);
      expect(await trip).toBe('cancelled');
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ the tab closes just before the return arrives: still signed in', async () => {
    vi.useFakeTimers();
    try {
      const { handlers, browser } = android();
      const trip = signInWithGoogleInApp('he');
      await vi.waitFor(() => expect(browser.open).toHaveBeenCalled());
      handlers.browserFinished?.();
      await vi.advanceTimersByTimeAsync(300);
      handlers.appUrlOpen?.({ url: ours(openedUrl(browser)) });
      expect(await trip).toBe('signed_in');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('★★ a reloaded page still finishes the trip (Omer’s Android walk, 29.11 11:24)', () => {
  /** A phone whose App plugin answers getLaunchUrl and holds appUrlOpen handlers. */
  const phone = (launchUrl?: string) => {
    const handlers: Record<string, (event?: { url: string }) => void> = {};
    const listener = { remove: vi.fn() };
    const browser = {
      open: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      addListener: vi.fn(async (event: string, fn: () => void) => {
        handlers[event] = fn;
        return listener;
      }),
    };
    const app = {
      addListener: vi.fn(async (event: string, fn: (e: { url: string }) => void) => {
        handlers[event] = fn as never;
        return listener;
      }),
      getLaunchUrl: vi.fn(async () => (launchUrl ? { url: launchUrl } : undefined)),
    };
    native('android', { Browser: browser, App: app }, ['appGoogleSignIn']);
    return { handlers, browser, listener, app };
  };
  /** The page goes while Chrome is in front: a fresh module is a fresh JS context. */
  const freshPage = async () => {
    vi.resetModules();
    return import('./app-google');
  };
  const leaveATrip = async () => {
    const { browser } = phone();
    void signInWithGoogleInApp('he');
    await vi.waitFor(() => expect(browser.open).toHaveBeenCalled());
    return openedUrl(browser);
  };

  it('★★ cold start from the return: the new page redeems it with the stored verifier', async () => {
    const start = await leaveATrip();
    const page = await freshPage();
    phone(ours(start, 'FROM-LAUNCH'));
    expect(page.pendingAppGoogleTrip()).toBe(true);
    const onReturned = vi.fn();
    expect(await page.resumeGoogleInApp(undefined, onReturned).outcome).toBe('signed_in');
    expect(onReturned).toHaveBeenCalledTimes(1);
    const [code, verifier] = redeemAppSignIn.mock.calls[0] as [string, string];
    expect(code).toBe('FROM-LAUNCH');
    // The verifier of THAT trip: its S256 is the challenge the start carried.
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const s256 = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    expect(s256).toBe(new URL(start).searchParams.get('challenge'));
    // Single use: the launch URL stays, the record does not.
    expect(page.pendingAppGoogleTrip()).toBe(false);
  });

  it('★★ a warm page reload: the held appUrlOpen finishes it', async () => {
    const start = await leaveATrip();
    const page = await freshPage();
    const { handlers } = phone();
    const resume = page.resumeGoogleInApp();
    await vi.waitFor(() => expect(handlers.appUrlOpen).toBeDefined());
    handlers.appUrlOpen?.({ url: 'gotcha://m/inbox/1' });
    handlers.appUrlOpen?.({ url: ours(start, 'HELD') });
    expect(await resume.outcome).toBe('signed_in');
    expect(redeemAppSignIn.mock.calls[0]?.[0]).toBe('HELD');
  });

  it('⚠⚠ another trip’s return is never redeemed; stopped, nothing', async () => {
    await leaveATrip();
    const page = await freshPage();
    const { listener } = phone('gotcha://auth/done?code=OLD&c=an-earlier-trip');
    const resume = page.resumeGoogleInApp();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    resume.stop();
    expect(await resume.outcome).toBeNull();
    expect(redeemAppSignIn).not.toHaveBeenCalled();
    expect(listener.remove).toHaveBeenCalled();
  });

  it('⚠⚠ the page that started the trip never resumes it (its own listener has it)', async () => {
    const page = await freshPage();
    const { browser } = phone();
    void page.signInWithGoogleInApp('he');
    await vi.waitFor(() => expect(browser.open).toHaveBeenCalled());
    // Stored for a page that may follow, but never this one's to resume.
    expect(window.localStorage.length).toBe(1);
    expect(page.pendingAppGoogleTrip()).toBe(false);
  });

  it('⚠ past the handoff’s 300 s: nothing to resume', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await leaveATrip();
      const page = await freshPage();
      phone();
      vi.setSystemTime(Date.now() + 301_000);
      expect(page.pendingAppGoogleTrip()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('★ a trip that ended on its own page leaves no record', async () => {
    const { handlers, browser } = phone();
    const trip = signInWithGoogleInApp('he');
    await vi.waitFor(() => expect(browser.open).toHaveBeenCalled());
    handlers.appUrlOpen?.({ url: ours(openedUrl(browser)) });
    expect(await trip).toBe('signed_in');
    const page = await freshPage();
    phone();
    expect(page.pendingAppGoogleTrip()).toBe(false);
  });

  it('⚠ iPhone keeps nothing: its trip dies with the process', async () => {
    const authenticate = vi.fn(async () => {
      throw new Error('cancelled');
    });
    native('ios', { NavigationPolicy: { authenticate } }, ['authenticate']);
    await signInWithGoogleInApp('he');
    expect(window.localStorage.length).toBe(0);
  });
});
