import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { FlowStep } from '@/api/contracts/auth-flow';
import messages from '@/i18n/messages/en/auth.json';

import { SignInPanel } from './SignInPanel';

/**
 * Screen 00a, and the password that must not go anywhere else.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ⚠⚠ WHAT THESE TESTS ARE ACTUALLY FOR
 * ════════════════════════════════════════════════════════════════════════════
 * This is the first screen in the product that handles a credential. The
 * architecture's whole claim is that the password goes **browser → nginx →
 * Authentik** and never enters our Node process, which holds only while the one
 * module that touches the network here is the executor client.
 *
 * So the first test asserts the negative: nothing else is called, and `fetch`
 * itself is never reached from this component. It is the assertion that would
 * catch somebody "simplifying" this into a server action.
 */

const startFlow = vi.hoisted(() =>
  vi.fn<(flow?: string, query?: string) => Promise<FlowStep | null>>(),
);
const submitStage = vi.hoisted(() => vi.fn());
/** The provider's origin: `null` is the product's proxy build, which offers no outside sign-in. */
const providerOrigin = vi.hoisted(() => vi.fn<() => string | null>());
/** Who the provider already holds in this browser; nobody unless a test says so. */
const providerSession = vi.hoisted(() => vi.fn());
const endProviderSession = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
vi.mock('@/api/client/flow-executor', () => ({
  startFlow,
  submitStage,
  providerOrigin,
  providerSession,
  endProviderSession,
}));

/** The Google source exactly as auth-dev served it (2026-11-22). */
const GOOGLE_SOURCE = {
  name: 'Google',
  icon_url: '/static/authentik/sources/google.svg',
  promoted: false,
  challenge: {
    component: 'xak-flow-redirect',
    to: '/source/oauth/login/google/',
    final_redirect: false,
  },
};
const PROVIDER = 'https://auth-dev.gotcha.co.il';

const identify = (over: Record<string, unknown> = {}): FlowStep => ({
  kind: 'identify',
  challenge: {
    component: 'ak-stage-identification',
    user_fields: ['email', 'username'],
    password_fields: true,
    recovery_url: '/if/flow/gotcha-recovery-self/',
    primary_action: 'Log in',
    response_errors: {},
    ...over,
  } as never,
});

const staySignedIn = (errors: Record<string, unknown> = {}): FlowStep => ({
  kind: 'staySignedIn',
  challenge: {
    component: 'ak-stage-user-login',
    pending_user: 'maya@avivco.il',
    response_errors: errors,
  } as never,
});

const assign = vi.hoisted(() => vi.fn());
const HANDOVER = '/v2/api/auth/login?returnTo=%2Finbox';
const RECOVER = '/v2/en/recover';

const show = (returnTo?: string) =>
  render(
    <NextIntlClientProvider locale="en" messages={{ auth: messages }}>
      <SignInPanel handOverHref={HANDOVER} recoverPath={RECOVER} returnTo={returnTo} />
    </NextIntlClientProvider>,
  );

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new Error('a test must never fetch here'))),
  );
  Object.defineProperty(window, 'location', {
    value: { assign, href: 'https://dev.gotcha.co.il/v2/en/sign-in' },
    writable: true,
    configurable: true,
  });
  assign.mockReset();
  providerOrigin.mockReset().mockReturnValue(PROVIDER);
  window.sessionStorage.clear();
  startFlow.mockReset().mockResolvedValue(identify());
  submitStage.mockReset().mockResolvedValue({ ok: true, step: staySignedIn() });
  providerSession.mockReset().mockResolvedValue({ signedIn: false });
  endProviderSession.mockReset().mockResolvedValue(true);
});

describe('⚠⚠ the password goes to the executor and nowhere else', () => {
  it('⚠⚠ submits it through the executor client, and never touches fetch itself', async () => {
    /*
     * The assertion the architecture rests on. `fetch` is stubbed to reject, so
     * a component that called it directly - or through our own `browserApi`,
     * which would put the credential on the same path as every request carrying
     * our session cookie - fails loudly rather than quietly working.
     */
    const user = userEvent.setup();
    show();
    await user.type(await screen.findByTestId('email'), 'maya@avivco.il');
    await user.type(screen.getByTestId('password'), 'correct horse');
    await user.click(screen.getByRole('button', { name: /sign in/i }));

    await waitFor(() =>
      expect(submitStage).toHaveBeenCalledWith({
        uid_field: 'maya@avivco.il',
        password: 'correct horse',
      }),
    );
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('⚠ the password input is a password field with the right autocomplete', async () => {
    // A `type="text"` here shows the credential to the room and puts it in the
    // browser's ordinary autofill history.
    show();
    const field = await screen.findByTestId('password');
    expect(field).toHaveAttribute('type', 'password');
    expect(field).toHaveAttribute('autocomplete', 'current-password');
  });
});

describe('★★ everything it cannot finish, it hands back', () => {
  it('★★ hands over when the flow will not start', async () => {
    /*
     * The panel has nothing to render without a stage. Handing over reaches the
     * identity provider's own page, which has always worked - this screen is an
     * optimisation over that path, not a replacement for it.
     */
    startFlow.mockResolvedValue(null);
    show();
    await waitFor(() => expect(assign).toHaveBeenCalledWith(HANDOVER));
  });

  it('★★ hands over on a stage it has never heard of', async () => {
    /*
     * ★ NOT A HYPOTHETICAL. `ak-stage-authenticator-validate` is what a colleague
     * who has already enrolled a device would meet here - the flow reports
     * `device_challenges: []` only for users with none, and nobody has been able
     * to read the stage bindings to say whether the stage exists. So this is the
     * ordinary path for an MFA user, not a guard against a future admin change.
     *
     * ⚠ AND ONE THING NOBODY HAS OBSERVED: the handover happens AFTER their
     * password was accepted. Whether the identity provider's page resumes the
     * in-progress flow - its state is a cookie - or asks for the password again
     * is unverified, and it is the difference between a seam and a retype.
     * Testable the moment somebody has an enrolled account.
    submitStage.mockResolvedValue({
      ok: true,
      step: { kind: 'handOver', because: 'ak-stage-authenticator-validate' },
    });
    const user = userEvent.setup();
    show();
    await user.type(await screen.findByTestId('email'), 'a@b.c');
    await user.type(screen.getByTestId('password'), 'x');
    await user.click(screen.getByRole('button', { name: /sign in/i }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(HANDOVER));
  });

  it('★★ on success it goes to OUR login route, never the IdP’s own path', async () => {
    /*
     * A completed flow answers `{ to: "/" }`, and that `/` is Authentik's root.
     * Following it lands somebody who has just signed in successfully on a
     * stranger's home page. The next move is always `/api/auth/login`, which
     * runs the OIDC exchange that gives us OUR session.
     */
    submitStage.mockResolvedValue({ ok: true, step: { kind: 'done', idpPath: '/' } });
    const user = userEvent.setup();
    show();
    await user.type(await screen.findByTestId('email'), 'a@b.c');
    await user.type(screen.getByTestId('password'), 'x');
    await user.click(screen.getByRole('button', { name: /sign in/i }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(HANDOVER));
    expect(assign).not.toHaveBeenCalledWith('/');
  });
});

describe('★★ what a refusal is allowed to say', () => {
  it('★★ shows the stage’s own sentence, not one of ours', async () => {
    /*
     * Authentik deliberately does not say whether the email or the password was
     * wrong. Writing a more specific message would undo that on our side, and
     * telling an attacker which half they got right turns an address list into an
     * account list.
     */
    submitStage.mockResolvedValue({
      ok: true,
      step: identify({
        response_errors: {
          non_field_errors: [{ string: 'Failed to authenticate.', code: 'invalid' }],
        },
      }),
    });
    const user = userEvent.setup();
    show();
    await user.type(await screen.findByTestId('email'), 'a@b.c');
    await user.type(screen.getByTestId('password'), 'wrong');
    await user.click(screen.getByRole('button', { name: /sign in/i }));

    const problem = await screen.findByTestId('sign-in-problem');
    expect(problem).toHaveTextContent('Failed to authenticate.');
    expect(assign).not.toHaveBeenCalled();
  });

  it('★★ offers recovery after a failure, and never an attempt count or a code path', async () => {
    /*
     * 00a specifies "after three attempts it offers the code path instead of
     * locking the account". **Nobody has been able to show that either exists.**
     * The flow reports `device_challenges: []` for an unenrolled user, which does
     * not distinguish "no authenticator stage" from "this user has not enrolled";
     * the endpoints that would settle it answer 403; and the lockout policy is
     * equally unreadable. Both sentences would be promises made on an unread
     * policy, to the one person on this screen who cannot get in by trying
     * harder.
     */
    submitStage.mockResolvedValue({
      ok: true,
      step: identify({
        response_errors: { non_field_errors: [{ string: 'No.', code: 'invalid' }] },
      }),
    });
    const user = userEvent.setup();
    show();
    await user.type(await screen.findByTestId('email'), 'a@b.c');
    await user.type(screen.getByTestId('password'), 'wrong');
    await user.click(screen.getByRole('button', { name: /sign in/i }));

    const problem = await screen.findByTestId('sign-in-problem');
    // Our screen now, carrying the provider's slug. It used to be a link
    // straight to `/if/flow/…` - the provider's own UI, and the report.
    expect(screen.getByTestId('recover-after-fail')).toHaveAttribute(
      'href',
      `${RECOVER}?flow=gotcha-recovery-self`,
    );
    expect(problem.textContent).not.toMatch(/\battempt|\btries|\block|whatsapp|sms|code/i);
  });

  it('★★ a transport failure keeps what was typed and does not blame the password', async () => {
    /*
     * The executor answers 200 with `response_errors` when it REFUSES, so a
     * transport failure means the proxy or the network. Rendering it as a wrong
     * password sends somebody to reset a password that was right - and clearing
     * the form would throw away a submit a second press often fixes.
     */
    submitStage.mockResolvedValue({ ok: false });
    const user = userEvent.setup();
    show();
    await user.type(await screen.findByTestId('email'), 'maya@avivco.il');
    await user.type(screen.getByTestId('password'), 'correct horse');
    await user.click(screen.getByRole('button', { name: /sign in/i }));

    const problem = await screen.findByTestId('sign-in-problem');
    expect(problem).toHaveTextContent(/couldn't reach sign-in/i);
    expect(problem.textContent).not.toMatch(/password|wrong|incorrect/i);
    expect(screen.getByTestId('email')).toHaveValue('maya@avivco.il');
    expect(screen.getByTestId('password')).toHaveValue('correct horse');
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('★★ "keep me signed in" is a real answer to a required field', () => {
  it('★★ sends remember_me, which nothing in the challenge advertises', async () => {
    /*
     * `ak-stage-user-login` returns four keys and requires a field none of them
     * mention; posting `{}` answers "This field is required." So the checkbox is
     * not decorative - the flow cannot complete without the person's answer.
     */
    submitStage.mockResolvedValueOnce({ ok: true, step: staySignedIn() });
    const user = userEvent.setup();
    show();
    await user.type(await screen.findByTestId('email'), 'a@b.c');
    await user.type(screen.getByTestId('password'), 'x');
    await user.click(screen.getByRole('button', { name: /sign in/i }));

    const box = await screen.findByTestId('remember-me');
    expect(box).toBeChecked();
    await user.click(box);
    submitStage.mockResolvedValue({ ok: true, step: { kind: 'done', idpPath: '/' } });
    await user.click(screen.getByRole('button', { name: /continue/i }));

    await waitFor(() => expect(submitStage).toHaveBeenLastCalledWith({ remember_me: false }));
  });

  it('★ a password sign-in answers with its own checkbox, never an answer kept for Google', async () => {
    // A Google press on 00a kept "no"; this person then signed in with a password.
    window.sessionStorage.setItem('gotcha.signIn.remember', '0');
    submitStage
      .mockResolvedValueOnce({ ok: true, step: staySignedIn() })
      .mockResolvedValue({ ok: true, step: { kind: 'done', idpPath: '/' } });
    const user = userEvent.setup();
    show();
    await user.type(await screen.findByTestId('email'), 'a@b.c');
    await user.type(screen.getByTestId('password'), 'x');
    await user.click(screen.getByRole('button', { name: /sign in/i }));
    await waitFor(() => expect(assign).toHaveBeenCalled());
    const answers = submitStage.mock.calls
      .map(([body]) => body as Record<string, unknown>)
      .filter((body) => 'remember_me' in body);
    expect(answers).toEqual([{ remember_me: true }]);
    window.sessionStorage.removeItem('gotcha.signIn.remember');
  });

  it('★★ does not promise a number of days that nothing here enforces', async () => {
    /*
     * The design's label says "for 30 days". Whether `false` shortens the session
     * and what the configured length is are Authentik settings nobody has read -
     * so the sentence would be a promise about session length made by a screen
     * that cannot keep it. Same rule as the absent lockout count.
     */
    submitStage.mockResolvedValueOnce({ ok: true, step: staySignedIn() });
    const user = userEvent.setup();
    show();
    await user.type(await screen.findByTestId('email'), 'a@b.c');
    await user.type(screen.getByTestId('password'), 'x');
    await user.click(screen.getByRole('button', { name: /sign in/i }));

    const label = (await screen.findByTestId('remember-me')).closest('label');
    expect(label).toHaveTextContent(/keep me signed in on this device/i);
    expect(label?.textContent).not.toMatch(/\d+\s*day|30/i);
  });
});

describe('⚠⚠ the two controls the mock draws and the prose does not mention', () => {
  /*
   * ════════════════════════════════════════════════════════════════════════════
   * BOTH WERE REFUSED AS "ADDITIONS" BEFORE ANYONE READ THE MOCK
   * ════════════════════════════════════════════════════════════════════════════
   * `Directions.dc.html`, screen 00a, in the field markup:
   *
   *     email     <span color:#4F7A2E><i data-lucide="check"  width=15 stroke-width=2.4>
   *     password  <span color:#A8A39A><i data-lucide="eye"    width=15 stroke-width=2>
   *
   * Omer reported them missing; two of us told him they were requests. The
   * prose says what the screen is for, the mock says what it is.
   */
  it('★★ shows the green check once the address is well-formed', async () => {
    show();
    const email = await screen.findByTestId('email');
    expect(screen.queryByTestId('email-valid')).toBeNull();

    await userEvent.type(email, 'maya@avivco.il');
    expect(screen.getByTestId('email-valid')).toBeInTheDocument();
  });

  it('⚠⚠ and shows nothing at all while it is still being typed', async () => {
    /*
     * Presence only, never absence. The design draws the affirmative state and
     * nothing else - a field that turns red mid-word is the reason people
     * abandon forms, and `not-an-email` is what every address looks like
     * before it is finished.
     */
    show();
    const email = await screen.findByTestId('email');
    await userEvent.type(email, 'not-an-email');
    expect(screen.queryByTestId('email-valid')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('★★ the reveal turns the password into text and back', async () => {
    show();
    const password = await screen.findByTestId('password');
    expect(password).toHaveAttribute('type', 'password');

    await userEvent.click(screen.getByTestId('reveal-password'));
    expect(password).toHaveAttribute('type', 'text');

    await userEvent.click(screen.getByTestId('reveal-password'));
    expect(password).toHaveAttribute('type', 'password');
  });

  it('⚠⚠ the reveal is a button, so it can never submit the form under it', async () => {
    /*
     * A `<button>` with no `type` inside a form submits it. On this form that
     * would post the credentials on a click meant to look at them.
     */
    show();
    expect(await screen.findByTestId('reveal-password')).toHaveAttribute('type', 'button');
  });

  it('★ and it says which state it is in, for somebody who cannot see the icon', async () => {
    show();
    const reveal = await screen.findByTestId('reveal-password');
    expect(reveal).toHaveAttribute('aria-pressed', 'false');
    expect(reveal).toHaveAccessibleName(/show password/i);

    await userEvent.click(reveal);
    expect(reveal).toHaveAttribute('aria-pressed', 'true');
    expect(reveal).toHaveAccessibleName(/hide password/i);
  });
});

describe('★★ one way in - unless the stage offers Google (Omer, 2026-11-22)', () => {
  it('★★ offers no second method and no social sign-in when the stage offers none', async () => {
    /*
     * The design: "One way in: work email and password. No social sign-in and no
     * second button to weigh up - nobody has to remember which method they picked
     * a year ago."
     *
     * ★★ RE-AIMED, NOT DELETED (2026-11-22). Omer overruled the design for
     *    Google, and for nothing else: Google is drawn only when the stage
     *    offers its source (the tests below). With no source - this stage
     *    carries no `sources` at all - the rule stands exactly as it was.
     *
     * ⚠⚠ THIS COUNTED BUTTONS AND HAD TO BE RE-AIMED. `getAllByRole('button')`
     *    was 1, and it broke the day the design's own password reveal arrived -
     *    **a correct screen failing a green test.** The rule is "no second
     *    sign-in METHOD"; the count was a proxy that held only while the form
     *    had exactly one control.
     *
     * ★ So: exactly one SUBMIT, and nothing offering another way in. A reveal,
     *   or anything else that does not submit, is not a method and must not
     *   redden this.
     */
    show();
    await screen.findByTestId('sign-in-form');

    const submits = screen
      .getAllByRole('button')
      .filter((control) => control.getAttribute('type') !== 'button');
    expect(submits).toHaveLength(1);
    expect(screen.queryByText(/google|microsoft|sso|single sign/i)).toBeNull();
  });

  it('★★ with Google offered: still exactly one submit, and Google is a LINK to the stage’s own source', async () => {
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    show();
    await screen.findByTestId('sign-in-form');

    const submits = screen
      .getAllByRole('button')
      .filter((control) => control.getAttribute('type') !== 'button');
    expect(submits).toHaveLength(1);
    const google = screen.getByTestId('google-sign-in');
    expect(google.tagName).toBe('A');
    expect(google).toHaveAttribute('href', `${PROVIDER}/source/oauth/login/google/`);
    expect(google).toHaveTextContent('Continue with Google');
    expect(screen.getByText('or')).toBeInTheDocument();
    // Below the form's own controls: the password person's one action comes first.
    expect(
      screen.getByTestId('remember-me').compareDocumentPosition(google) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it.each([
    ['another source', { ...GOOGLE_SOURCE, name: 'Microsoft' }],
    [
      'another origin',
      {
        ...GOOGLE_SOURCE,
        challenge: {
          ...GOOGLE_SOURCE.challenge,
          to: 'https://evil.example/source/oauth/login/google/',
        },
      },
    ],
    [
      'a path that is not a source login',
      {
        ...GOOGLE_SOURCE,
        challenge: { ...GOOGLE_SOURCE.challenge, to: '/if/flow/default-authentication-flow/' },
      },
    ],
    [
      'a script',
      { ...GOOGLE_SOURCE, challenge: { ...GOOGLE_SOURCE.challenge, to: 'javascript:alert(1)' } },
    ],
    ['an odd entry', { name: 'Google' }],
  ])('⚠⚠ draws no Google for %s', async (_case, source) => {
    startFlow.mockResolvedValue(identify({ sources: [source] }));
    show();
    await screen.findByTestId('sign-in-form');
    expect(screen.queryByTestId('google-sign-in')).toBeNull();
  });

  it('⚠⚠ draws no Google on the proxy build, whose origin does not serve the source path', async () => {
    providerOrigin.mockReturnValue(null);
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    show();
    await screen.findByTestId('sign-in-form');
    expect(screen.queryByTestId('google-sign-in')).toBeNull();
  });

  it('⚠⚠ draws no Google when told not to offer it (inside the app)', async () => {
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    render(
      <NextIntlClientProvider locale="en" messages={{ auth: messages }}>
        <SignInPanel handOverHref={HANDOVER} recoverPath={RECOVER} offerGoogle={false} />
      </NextIntlClientProvider>,
    );
    await screen.findByTestId('sign-in-form');
    expect(screen.queryByTestId('google-sign-in')).toBeNull();
    expect(screen.queryByText('or')).toBeNull();
  });

  it('★★ pressing Google keeps the "stay signed in" answer for the trip, and says it is leaving', async () => {
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    show();
    await screen.findByTestId('sign-in-form');
    await userEvent.click(screen.getByTestId('remember-me'));
    const google = screen.getByTestId('google-sign-in');
    // jsdom does not navigate; the click handler is what is under test.
    google.addEventListener('click', (event) => event.preventDefault());
    await userEvent.click(google);
    expect(window.sessionStorage.getItem('gotcha.signIn.remember')).toBe('0');
    expect(google).toHaveTextContent('Taking you to Google…');
  });

  it('★★ takes the recovery FLOW from the challenge rather than hardcoding it', async () => {
    /*
     * The intent of this test is unchanged and still the important one: the
     * slug is an administrator's to rename, and a stale one is a 404 for
     * somebody already locked out. What changed is the destination - our
     * screen instead of the provider's, carrying the name it advertises.
     */
    startFlow.mockResolvedValue(identify({ recovery_url: '/if/flow/renamed-recovery/' }));
    show();
    expect(await screen.findByTestId('forgot')).toHaveAttribute(
      'href',
      `${RECOVER}?flow=renamed-recovery`,
    );
  });

  it('⚠⚠ falls back to the provider when the URL is not a flow path', async () => {
    /*
     * An absolute URL, or any shape `recoveryFlowSlug` cannot read, leaves us
     * without a slug to drive. Linking at the provider then looks old - but
     * leaving somebody locked out with NO way to reset a password is worse
     * than a screen that works and looks dated.
     */
    startFlow.mockResolvedValue(
      identify({ recovery_url: 'https://auth-dev.gotcha.co.il/custom/reset' }),
    );
    show();
    expect(await screen.findByTestId('forgot')).toHaveAttribute(
      'href',
      'https://auth-dev.gotcha.co.il/custom/reset',
    );
  });

  it('⚠⚠ refuses a recovery link that would execute instead of navigate', async () => {
    /*
     * ════════════════════════════════════════════════════════════════════════
     * A THIRD PARTY'S STRING, ON THE ONE PAGE WITH A PASSWORD FIELD
     * ════════════════════════════════════════════════════════════════════════
     * `recovery_url` is `z.string().nullable()` in a LOOSE contract - the shape
     * is Authentik's and by design we do not bound it. It rendered straight
     * into an `href`, where `javascript:` executes in the origin holding the
     * password. The narrowed CSP on this route does not stop it: a navigation
     * is not a script source.
     *
     * Not a claim that Authentik would send one - the contract permits any
     * string and this is the most sensitive sink in the app.
     */
    for (const hostile of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>']) {
      startFlow.mockResolvedValue(identify({ recovery_url: hostile }));
      const view = show();
      await screen.findByTestId('sign-in-form');
      expect(screen.queryByTestId('forgot'), hostile).toBeNull();
      view.unmount();
    }
  });

  it('★★ and still accepts an absolute one, which is what the origin move makes it', async () => {
    /*
     * Today the provider sends a path. Once sign-in is served from its own
     * origin this becomes an absolute URL, and a guard that only accepted
     * paths would silently remove the link for the one person on this screen
     * who cannot get in by trying harder.
     */
    startFlow.mockResolvedValue(
      identify({ recovery_url: 'https://auth.gotcha.co.il/if/flow/recovery/' }),
    );
    show();
    expect(await screen.findByTestId('forgot')).toHaveAttribute(
      'href',
      'https://auth.gotcha.co.il/if/flow/recovery/',
    );
  });

  it('★ offers no recovery link when the flow has no recovery configured', async () => {
    // A link to nothing is worse than no link on the one screen where the person
    // reading it already cannot get in.
    startFlow.mockResolvedValue(identify({ recovery_url: null }));
    show();
    await screen.findByTestId('sign-in-form');
    expect(screen.queryByTestId('forgot')).toBeNull();
  });

  it('★ says they will come back where they were, without naming a customer', async () => {
    /*
     * The design says "You were reading Dana Cohen's conversation." A customer's
     * name on a page nobody has authenticated to is a disclosure to whoever opens
     * the laptop; the `returnTo` round trip delivers the benefit without it.
     */
    show('/inbox?c=abc');
    expect(await screen.findByText(/straight back to where you were/i)).toBeInTheDocument();
  });
});

describe('★★ back from Google: the source flow, in this panel (2026-11-22)', () => {
  const resumed = () =>
    render(
      <NextIntlClientProvider locale="en" messages={{ auth: messages }}>
        <SignInPanel
          handOverHref={HANDOVER}
          recoverPath={RECOVER}
          flow="default-source-authentication"
          flowQuery="state=abc&code=xyz&iss=https%3A%2F%2Faccounts.google.com"
        />
      </NextIntlClientProvider>,
    );

  it('★★ resumes THAT flow with Google’s query, as the provider’s own page would', async () => {
    resumed();
    await waitFor(() =>
      expect(startFlow).toHaveBeenCalledWith(
        'default-source-authentication',
        'state=abc&code=xyz&iss=https%3A%2F%2Faccounts.google.com',
      ),
    );
  });

  it('★★ answers "stay signed in" with what was kept before leaving, once', async () => {
    window.sessionStorage.setItem('gotcha.signIn.remember', '0');
    startFlow.mockResolvedValue(staySignedIn());
    submitStage.mockResolvedValue({ ok: true, step: { kind: 'done', idpPath: '/' } });
    resumed();
    await waitFor(() =>
      expect(submitStage).toHaveBeenCalledWith(expect.objectContaining({ remember_me: false })),
    );
    expect(submitStage).toHaveBeenCalledTimes(1);
    expect(window.sessionStorage.getItem('gotcha.signIn.remember')).toBeNull();
  });

  it('⚠⚠ with nothing kept, asks on the stage’s own screen - never a guess', async () => {
    startFlow.mockResolvedValue(staySignedIn());
    resumed();
    expect(await screen.findByTestId('stay-signed-in')).toBeInTheDocument();
    expect(submitStage).not.toHaveBeenCalled();
  });

  it('★ the password flow is untouched: no flow named, the authentication flow starts', async () => {
    show();
    await screen.findByTestId('sign-in-form');
    expect(startFlow).toHaveBeenCalledWith(undefined, undefined);
  });
});

describe('★★ ?google=start: the press already happened on the setup page', () => {
  const following = () =>
    render(
      <NextIntlClientProvider locale="en" messages={{ auth: messages }}>
        <SignInPanel handOverHref={HANDOVER} recoverPath={RECOVER} followGoogle />
      </NextIntlClientProvider>,
    );

  it('★★ follows the stage’s own Google source, once', async () => {
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    following();
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith(`${PROVIDER}/source/oauth/login/google/`),
    );
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it('⚠⚠ not offered (inside the app): it never leaves for Google, whatever the query says', async () => {
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    render(
      <NextIntlClientProvider locale="en" messages={{ auth: messages }}>
        <SignInPanel
          handOverHref={HANDOVER}
          recoverPath={RECOVER}
          followGoogle
          offerGoogle={false}
        />
      </NextIntlClientProvider>,
    );
    await screen.findByTestId('sign-in-form');
    expect(assign).not.toHaveBeenCalled();
  });

  it('⚠⚠ with no Google offered, it does nothing but show the form', async () => {
    startFlow.mockResolvedValue(identify());
    following();
    await screen.findByTestId('sign-in-form');
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('★★ somebody the provider already holds (Binyamina Market, 2026-11-25)', () => {
  const GOOGLE = `${PROVIDER}/source/oauth/login/google/`;
  const HELD = { signedIn: true, email: 'dana@teva.example' };

  it('nobody held: the ordinary panel, and no sign-out', async () => {
    show();
    expect(await screen.findByTestId('sign-in-form')).toBeInTheDocument();
    expect(screen.queryByTestId('sign-in-held')).toBeNull();
    expect(endProviderSession).not.toHaveBeenCalled();
  });

  it('★★ held: says who, before any form or Google button', async () => {
    providerSession.mockResolvedValue(HELD);
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    show();
    const card = await screen.findByTestId('sign-in-held');
    expect(card).toHaveTextContent('You’re already signed in as dana@teva.example');
    expect(screen.getByTestId('sign-in-held-email')).toHaveAttribute('dir', 'ltr');
    expect(screen.queryByTestId('sign-in-form')).toBeNull();
    expect(screen.queryByTestId('google-sign-in')).toBeNull();
  });

  it('★ Continue: the ordinary hand-over, which finishes as that person', async () => {
    providerSession.mockResolvedValue(HELD);
    show();
    await userEvent.click(await screen.findByTestId('sign-in-held-continue'));
    expect(assign).toHaveBeenCalledWith(HANDOVER);
    expect(endProviderSession).not.toHaveBeenCalled();
  });

  it('★★ sign out and use another account: the session ends, then a fresh flow and the form', async () => {
    providerSession.mockResolvedValue(HELD);
    show();
    await screen.findByTestId('sign-in-held');
    expect(startFlow).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByTestId('sign-in-held-other'));
    expect(endProviderSession).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('sign-in-form')).toBeInTheDocument();
    expect(startFlow).toHaveBeenCalledTimes(2);
    expect(assign).not.toHaveBeenCalled();
  });

  it('⚠⚠ a session that will not end: says so, keeps the card, goes nowhere', async () => {
    providerSession.mockResolvedValue(HELD);
    endProviderSession.mockResolvedValue(false);
    show();
    await userEvent.click(await screen.findByTestId('sign-in-held-other'));
    expect(await screen.findByTestId('sign-in-problem')).toHaveTextContent(
      'We couldn’t sign the other account out. Please try again.',
    );
    expect(screen.getByTestId('sign-in-held')).toBeInTheDocument();
    expect(assign).not.toHaveBeenCalled();
  });

  it('★★ Google, nobody held at the press: straight to Google', async () => {
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    show();
    await screen.findByTestId('sign-in-form');
    await userEvent.click(screen.getByTestId('google-sign-in'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(GOOGLE));
    expect(endProviderSession).not.toHaveBeenCalled();
  });

  it('★★ Google, a session appeared since the panel loaded: ended first, then Google', async () => {
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    show();
    await screen.findByTestId('sign-in-form');
    providerSession.mockResolvedValue(HELD);
    await userEvent.click(screen.getByTestId('google-sign-in'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(GOOGLE));
    expect(endProviderSession).toHaveBeenCalledTimes(1);
    expect(endProviderSession.mock.invocationCallOrder[0]).toBeLessThan(
      assign.mock.invocationCallOrder[0]!,
    );
  });

  it('★ Google, the provider could not be read at the press: ended first all the same', async () => {
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    show();
    await screen.findByTestId('sign-in-form');
    providerSession.mockResolvedValue({ signedIn: 'unknown' });
    await userEvent.click(screen.getByTestId('google-sign-in'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(GOOGLE));
    expect(endProviderSession).toHaveBeenCalledTimes(1);
  });

  it('⚠⚠ Google, a session that will not end: an error, never Authentik’s refusal page', async () => {
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    show();
    await screen.findByTestId('sign-in-form');
    providerSession.mockResolvedValue(HELD);
    endProviderSession.mockResolvedValue(false);
    await userEvent.click(screen.getByTestId('google-sign-in'));
    expect(await screen.findByTestId('sign-in-problem')).toHaveTextContent(
      'We couldn’t sign the other account out.',
    );
    expect(assign).not.toHaveBeenCalled();
    expect(screen.getByTestId('google-sign-in')).toHaveTextContent('Continue with Google');
  });

  it('★★ ?google=start with a held session: no card, ended first, then Google', async () => {
    providerSession.mockResolvedValue(HELD);
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    render(
      <NextIntlClientProvider locale="en" messages={{ auth: messages }}>
        <SignInPanel handOverHref={HANDOVER} recoverPath={RECOVER} followGoogle />
      </NextIntlClientProvider>,
    );
    await waitFor(() => expect(assign).toHaveBeenCalledWith(GOOGLE));
    expect(endProviderSession).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('sign-in-held')).toBeNull();
  });

  it('⚠⚠ ?google=start, a session that will not end: an error and no trip', async () => {
    providerSession.mockResolvedValue(HELD);
    endProviderSession.mockResolvedValue(false);
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    render(
      <NextIntlClientProvider locale="en" messages={{ auth: messages }}>
        <SignInPanel handOverHref={HANDOVER} recoverPath={RECOVER} followGoogle />
      </NextIntlClientProvider>,
    );
    expect(await screen.findByTestId('sign-in-problem')).toHaveTextContent(
      'We couldn’t sign the other account out.',
    );
    expect(assign).not.toHaveBeenCalled();
  });

  it('★ back from Google (resuming the source flow): the provider is not asked', async () => {
    render(
      <NextIntlClientProvider locale="en" messages={{ auth: messages }}>
        <SignInPanel
          handOverHref={HANDOVER}
          recoverPath={RECOVER}
          flow="default-source-authentication"
          flowQuery="state=abc&code=xyz"
        />
      </NextIntlClientProvider>,
    );
    await waitFor(() => expect(startFlow).toHaveBeenCalled());
    expect(providerSession).not.toHaveBeenCalled();
  });
});

describe('⚠⚠ telling the layout which screen is on', () => {
  /*
   * ════════════════════════════════════════════════════════════════════════
   * THE LINK NOTHING WAS TESTING, FOUND BY A SURVIVING MUTATION
   * ════════════════════════════════════════════════════════════════════════
   * `SignInScreen` swaps the editorial, the status line and the footnote on
   * this signal - and its own tests use a STUB panel, while these tests never
   * passed `onScreen`. So replacing the whole mapping with a constant
   * `'signIn'` broke nothing anywhere: 71 tests green with the feature
   * destroyed.
   *
   * ★ Two halves, each thoroughly tested, and the join between them tested by
   *   neither. Guards assert hops; this is the hop.
   */
  it('⚠⚠ reports the second factor when the flow reaches it', async () => {
    const onScreen = vi.fn();
    startFlow.mockResolvedValue({
      kind: 'chooseFactor',
      challenge: {
        component: 'ak-stage-authenticator-validate',
        pending_user: 'akadmin',
        device_challenges: [
          { device_class: 'totp', device_uid: '1', challenge: {}, last_used: null },
        ],
        configuration_stages: [],
        response_errors: {},
      } as never,
    });

    render(
      <NextIntlClientProvider locale="en" messages={{ auth: messages }}>
        <SignInPanel handOverHref={HANDOVER} recoverPath={RECOVER} onScreen={onScreen} />
      </NextIntlClientProvider>,
    );

    /*
     * ⚠ WAITS ON THE CALLBACK, NOT ON THE DOM. The first version awaited
     *   `findByTestId('second-factor')` and then asserted - which passed most
     *   runs and failed about one in four. The element appears at the render
     *   commit; `onScreen` is called from an effect, which is flushed after
     *   it. Waiting on the markup is waiting on a PROXY for the thing being
     *   asserted, and the two are not the same instant.
     */
    await waitFor(() => expect(onScreen).toHaveBeenCalledWith('secondFactor'));
  });

  it('★★ and reports sign-in on the identification stage', async () => {
    /*
     * Both directions. A mapping that answered `secondFactor` for everything
     * would satisfy the assertion above and put 00b's editorial behind the
     * password field.
     */
    const onScreen = vi.fn();
    startFlow.mockResolvedValue(identify());

    render(
      <NextIntlClientProvider locale="en" messages={{ auth: messages }}>
        <SignInPanel handOverHref={HANDOVER} recoverPath={RECOVER} onScreen={onScreen} />
      </NextIntlClientProvider>,
    );

    // Same reason as above: the effect, not the markup.
    await waitFor(() => expect(onScreen).toHaveBeenCalledWith('signIn'));
    expect(onScreen).not.toHaveBeenCalledWith('secondFactor');
  });

  it('★ and works without one, because the panel is complete on its own', async () => {
    // `onScreen` is optional: the panel's own tests render it without one and
    // must keep doing so.
    startFlow.mockResolvedValue(identify());
    show();
    expect(await screen.findByTestId('sign-in-form')).toBeInTheDocument();
  });
});

describe('⚠ the panel still hands over on a password-less identification stage', () => {
  it('⚠⚠ because this panel is 00a, not the recovery screen', async () => {
    /*
     * The contract now REPORTS that stage instead of refusing it, so that the
     * recovery screen can render it. This panel must not: it is a single
     * submit carrying an email AND a password, and drawing a password box the
     * stage will reject fails after the typing rather than before.
     *
     * ★ This assertion is what lets the contract change be safe. Without it,
     *   "report instead of refuse" would silently start rendering 00a against
     *   a flow that cannot accept it.
     */
    startFlow.mockResolvedValue({
      kind: 'identifyOnly',
      challenge: {
        component: 'ak-stage-identification',
        user_fields: ['email', 'username'],
        password_fields: false,
        primary_action: 'Continue',
        sources: [],
        response_errors: {},
      } as never,
    });

    show();
    await waitFor(() => expect(assign).toHaveBeenCalledWith(HANDOVER));
    expect(screen.queryByTestId('sign-in-form')).toBeNull();
  });
});

describe('⚠⚠ where a completed flow sends the browser', () => {
  const CALLBACK = 'https://dev.gotcha.co.il/v2/api/auth/callback';

  const withCallback = () =>
    render(
      <NextIntlClientProvider locale="en" messages={{ auth: messages }}>
        <SignInPanel handOverHref={HANDOVER} recoverPath={RECOVER} callbackUrl={CALLBACK} />
      </NextIntlClientProvider>,
    );

  it('⚠⚠ REFUSES the provider’s root, which is what a completed sign-in returns today', async () => {
    /*
     * ════════════════════════════════════════════════════════════════════════
     * `to: "/"` IS AUTHENTIK'S ROOT, NOT OURS
     * ════════════════════════════════════════════════════════════════════════
     * Measured on the authentication flow. Following it lands somebody who has
     * just signed in successfully on a stranger's home page - and it is
     * same-origin, relative and harmless-looking, which is why a generic URL
     * check would wave it through.
     */
    startFlow.mockResolvedValue({ kind: 'done', idpPath: '/' });
    withCallback();
    await waitFor(() => expect(assign).toHaveBeenCalledWith(HANDOVER));
  });

  it('★★ follows a completion that IS our callback, with a code', async () => {
    const to = `${CALLBACK}?code=abc&state=xyz`;
    startFlow.mockResolvedValue({ kind: 'done', idpPath: to });
    withCallback();
    await waitFor(() => expect(assign).toHaveBeenCalledWith(to));
  });

  it('⚠⚠ refuses a callback-shaped URL on somebody else’s origin', async () => {
    startFlow.mockResolvedValue({
      kind: 'done',
      idpPath: 'https://evil.example/v2/api/auth/callback?code=abc&state=xyz',
    });
    withCallback();
    await waitFor(() => expect(assign).toHaveBeenCalledWith(HANDOVER));
  });

  it('⚠⚠ and with no callback configured, behaves exactly as before', async () => {
    /*
     * The fallback is the point, not a safety net. Every path that is not a
     * verified completion lands on `/api/auth/login` - which is what keeps the
     * eight stage types we do not render working: an unrecognised component
     * hands over to a page that COMPLETES, rather than hanging on a blank one.
     */
    startFlow.mockResolvedValue({ kind: 'done', idpPath: `${CALLBACK}?code=abc&state=xyz` });
    show();
    await waitFor(() => expect(assign).toHaveBeenCalledWith(HANDOVER));
  });

  it('⚠ an unknown component still hands over, callback configured or not', async () => {
    startFlow.mockResolvedValue({ kind: 'handOver', because: 'ak-stage-consent' });
    withCallback();
    await waitFor(() => expect(assign).toHaveBeenCalledWith(HANDOVER));
  });
});

describe('⚠⚠ "Keep me signed in" - on 00a, and it carries', () => {
  it('★★ is on the sign-in form itself, where the mock draws it', async () => {
    show();
    await screen.findByTestId('sign-in-form');
    const box = screen.getByTestId('remember-me');
    expect(box).toBeInTheDocument();
    // Drawn checked in the mock, so checked here - a real decision on a
    // shared machine, not a styling detail.
    expect(box).toBeChecked();
  });

  it('⚠⚠ never promises a duration, because nothing enforces one', async () => {
    /*
     * The design's label reads "…on this device for 30 days". Whether `false`
     * shortens the session, and what the configured length is, are Authentik
     * settings nobody has read. Ruled 2026-09-30: show the control, drop the
     * number - the same rule that keeps a lockout count off the failed
     * password message.
     */
    show();
    await screen.findByTestId('sign-in-form');
    const label = screen.getByTestId('remember-me').closest('label');
    expect(label?.textContent ?? '').not.toMatch(/\d/);
    expect(label?.textContent ?? '').not.toMatch(/day|week|month|30/i);
  });

  it('★★ and the answer completes the later stage without a second screen', async () => {
    /*
     * The design has one screen here; the provider has two stages. By the time
     * `ak-stage-user-login` arrives the person has already answered, and
     * asking again is the flow's shape leaking into the design's.
     */
    startFlow.mockResolvedValue(identify());
    show();
    await screen.findByTestId('sign-in-form');

    await userEvent.click(screen.getByTestId('remember-me'));
    expect(screen.getByTestId('remember-me')).not.toBeChecked();

    submitStage.mockResolvedValue({ ok: true, step: staySignedIn() });
    await userEvent.type(screen.getByTestId('email'), 'maya@avivco.il');
    await userEvent.type(screen.getByTestId('password'), 'hunter2');
    await userEvent.click(screen.getByRole('button', { name: /sign in|continue/i }));

    // The held answer is posted, unticked, without the stage being drawn.
    await waitFor(() =>
      expect(submitStage).toHaveBeenLastCalledWith(expect.objectContaining({ remember_me: false })),
    );
  });

  it('⚠⚠ and posts it ONCE, or the last step of sign-in loops', async () => {
    /*
     * An effect that resubmits on every arrival of the stage would spin on the
     * final step - and it would look like a hang rather than like a failure,
     * which is the worst way for this to break.
     */
    startFlow.mockResolvedValue(staySignedIn());
    submitStage.mockResolvedValue({ ok: true, step: staySignedIn() });

    show();
    await waitFor(() => expect(submitStage).toHaveBeenCalledTimes(1));
    // The stage came back; it must now be rendered rather than resubmitted.
    expect(await screen.findByTestId('stay-signed-in')).toBeInTheDocument();
    expect(submitStage).toHaveBeenCalledTimes(1);
  });
});

describe('★ recovery’s stages, named since password reset screen two, still hand over HERE', () => {
  it.each([['consent'], ['prompt']])(
    'a %s stage on the sign-in flow is not drawn as 00a: it hands over, as before',
    async (which) => {
      /*
       * Before 2026-10-22 these parsed as `handOver`. Naming them for the
       * recovery screen must not change what sign-in does with them.
       */
      const { readChallenge } = await import('@/api/contracts/auth-flow');
      const { CAPTURED } = await import('@/api/contracts/recovery-capture');
      const step = readChallenge(which === 'consent' ? CAPTURED.consent : CAPTURED.prompt);
      expect(step.kind).toBe(which);
      startFlow.mockResolvedValue(step);
      show();
      await waitFor(() => expect(assign).toHaveBeenCalledWith(HANDOVER));
      expect(screen.queryByTestId('sign-in-form')).toBeNull();
    },
  );
});

describe('★★ Google inside the app: a button that runs the phone’s auth browser (2026-11-24)', () => {
  const native = (onGoogle: () => Promise<'signed_in' | 'cancelled' | 'failed' | 'stalled'>) =>
    render(
      <NextIntlClientProvider locale="en" messages={{ auth: messages }}>
        <SignInPanel
          handOverHref={HANDOVER}
          recoverPath={RECOVER}
          offerGoogle={false}
          onGoogle={onGoogle}
        />
      </NextIntlClientProvider>,
    );

  it('★★ a BUTTON, not a link, when the stage offers Google', async () => {
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    native(vi.fn());
    const google = await screen.findByTestId('google-sign-in');
    expect(google.tagName).toBe('BUTTON');
    expect(google).not.toHaveAttribute('href');
    expect(google).toHaveTextContent('Continue with Google');
  });

  it('⚠⚠ the stage offers no Google: no button, whatever the app can do', async () => {
    startFlow.mockResolvedValue(identify());
    native(vi.fn());
    await screen.findByTestId('sign-in-form');
    expect(screen.queryByTestId('google-sign-in')).toBeNull();
  });

  it('★★ pressed: says it is leaving, runs the trip, and leaves the navigation to the root', async () => {
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    const onGoogle = vi.fn(async () => 'signed_in' as const);
    native(onGoogle);
    await userEvent.click(await screen.findByTestId('google-sign-in'));
    expect(onGoogle).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('google-sign-in')).toHaveTextContent('Taking you to Google…');
    expect(screen.queryByTestId('sign-in-problem')).toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });

  it.each([
    ['cancelled', messages.google.cancelled],
    ['failed', messages.google.failed],
    ['stalled', messages.google.stalled],
  ] as const)('★ %s: the button is back, with the existing line', async (outcome, line) => {
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    native(async () => outcome);
    await userEvent.click(await screen.findByTestId('google-sign-in'));
    expect(await screen.findByTestId('sign-in-problem')).toHaveTextContent(line);
    expect(screen.getByTestId('google-sign-in')).toHaveTextContent('Continue with Google');
    expect(screen.getByTestId('google-sign-in')).toBeEnabled();
  });

  it('★★ a held provider session is ended BEFORE the app’s trip (Mobile-Team, 2026-11-25)', async () => {
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    const onGoogle = vi.fn(async () => 'signed_in' as const);
    native(onGoogle);
    const google = await screen.findByTestId('google-sign-in');
    providerSession.mockResolvedValue({ signedIn: true, email: 'dana@teva.example' });
    await userEvent.click(google);
    await waitFor(() => expect(onGoogle).toHaveBeenCalledTimes(1));
    expect(endProviderSession).toHaveBeenCalledTimes(1);
    expect(endProviderSession.mock.invocationCallOrder[0]).toBeLessThan(
      onGoogle.mock.invocationCallOrder[0]!,
    );
  });

  it('⚠⚠ a held session that will not end: the error, and the app’s trip never starts', async () => {
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    const onGoogle = vi.fn(async () => 'signed_in' as const);
    native(onGoogle);
    const google = await screen.findByTestId('google-sign-in');
    providerSession.mockResolvedValue({ signedIn: true, email: 'dana@teva.example' });
    endProviderSession.mockResolvedValue(false);
    await userEvent.click(google);
    expect(await screen.findByTestId('sign-in-problem')).toHaveTextContent(
      'We couldn’t sign the other account out.',
    );
    expect(onGoogle).not.toHaveBeenCalled();
    expect(screen.getByTestId('google-sign-in')).toBeEnabled();
  });

  it('⚠⚠ ?google=start never follows a link inside the app', async () => {
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    render(
      <NextIntlClientProvider locale="en" messages={{ auth: messages }}>
        <SignInPanel
          handOverHref={HANDOVER}
          recoverPath={RECOVER}
          followGoogle
          offerGoogle={false}
          onGoogle={vi.fn()}
        />
      </NextIntlClientProvider>,
    );
    await screen.findByTestId('google-sign-in');
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('★★ a Google leg draws "Connecting with Google…", never the form (Omer, 29.11)', () => {
  /*
   * Prod, 29.11: `?google=start` drew the form for about 1 s before Google,
   * and the `?flow=` resume for about 2 s, then through the hand-over.
   */
  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };
  const connecting = () => screen.queryByTestId('google-connecting');
  const form = () => screen.queryByTestId('sign-in-form');
  const following = () =>
    render(
      <NextIntlClientProvider locale="en" messages={{ auth: messages }}>
        <SignInPanel handOverHref={HANDOVER} recoverPath={RECOVER} followGoogle />
      </NextIntlClientProvider>,
    );
  const resumed = () =>
    render(
      <NextIntlClientProvider locale="en" messages={{ auth: messages }}>
        <SignInPanel
          handOverHref={HANDOVER}
          recoverPath={RECOVER}
          flow="default-source-authentication"
          flowQuery="state=abc&code=xyz"
        />
      </NextIntlClientProvider>,
    );

  it('★★ ?google=start: connecting from the first paint, through the stage, to Google', async () => {
    const first = deferred<FlowStep | null>();
    const session = deferred<{ signedIn: false }>();
    startFlow.mockReturnValue(first.promise);
    providerSession.mockReturnValue(session.promise);
    following();
    expect(connecting()).toHaveTextContent('Connecting with Google…');
    expect(form()).toBeNull();
    // The stage with Google lands; the held-session check is still running.
    first.resolve(identify({ sources: [GOOGLE_SOURCE] }));
    await waitFor(() => expect(providerSession).toHaveBeenCalled());
    expect(connecting()).not.toBeNull();
    expect(form()).toBeNull();
    session.resolve({ signedIn: false });
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith(`${PROVIDER}/source/oauth/login/google/`),
    );
    expect(connecting()).not.toBeNull();
    expect(form()).toBeNull();
  });

  it('★★ ?google=start that cannot clear a held session: the form, with why', async () => {
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    providerSession.mockResolvedValue({ signedIn: true, email: 'dana@teva.example' });
    endProviderSession.mockResolvedValue(false);
    following();
    expect(await screen.findByTestId('sign-in-problem')).toBeInTheDocument();
    expect(connecting()).toBeNull();
    expect(form()).not.toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });

  it('★ ?google=start with no Google source: the form, the only way in', async () => {
    startFlow.mockResolvedValue(identify());
    following();
    await screen.findByTestId('sign-in-form');
    expect(connecting()).toBeNull();
  });

  it('★★ the resume: connecting from the first paint, through "stay signed in", to the hand-over', async () => {
    window.sessionStorage.setItem('gotcha.signIn.remember', '1');
    const first = deferred<FlowStep | null>();
    const answer = deferred<{ ok: true; step: FlowStep }>();
    startFlow.mockReturnValue(first.promise);
    submitStage.mockReturnValue(answer.promise);
    resumed();
    expect(connecting()).toHaveTextContent('Connecting with Google…');
    first.resolve(staySignedIn());
    await waitFor(() => expect(submitStage).toHaveBeenCalledTimes(1));
    expect(connecting()).not.toBeNull();
    expect(screen.queryByTestId('stay-signed-in')).toBeNull();
    answer.resolve({ ok: true, step: { kind: 'done', idpPath: '/' } });
    await waitFor(() => expect(assign).toHaveBeenCalledWith(HANDOVER));
    expect(connecting()).not.toBeNull();
    expect(form()).toBeNull();
  });

  it('★★ the resume that needs a password: the form', async () => {
    startFlow.mockResolvedValue(identify());
    resumed();
    await screen.findByTestId('sign-in-form');
    expect(connecting()).toBeNull();
  });

  it('★ the resume whose "stay signed in" comes back: its own screen, answered once', async () => {
    window.sessionStorage.setItem('gotcha.signIn.remember', '1');
    startFlow.mockResolvedValue(staySignedIn());
    submitStage.mockResolvedValue({ ok: true, step: staySignedIn() });
    resumed();
    expect(await screen.findByTestId('stay-signed-in')).toBeInTheDocument();
    expect(connecting()).toBeNull();
    expect(submitStage).toHaveBeenCalledTimes(1);
  });

  it('★ the resume whose answer could not be sent: the stage, with why', async () => {
    window.sessionStorage.setItem('gotcha.signIn.remember', '1');
    startFlow.mockResolvedValue(staySignedIn());
    submitStage.mockResolvedValue({ ok: false });
    resumed();
    expect(await screen.findByTestId('sign-in-problem')).toBeInTheDocument();
    expect(connecting()).toBeNull();
  });

  it('★ the resume that asks for a second factor: its screen', async () => {
    startFlow.mockResolvedValue({
      kind: 'chooseFactor',
      challenge: {
        component: 'ak-stage-authenticator-validate',
        pending_user: 'akadmin',
        device_challenges: [
          { device_class: 'totp', device_uid: '1', challenge: {}, last_used: null },
        ],
        configuration_stages: [],
        response_errors: {},
      } as never,
    });
    resumed();
    expect(await screen.findByTestId('second-factor')).toBeInTheDocument();
    expect(connecting()).toBeNull();
  });

  it('★ the password sign-in never shows it, not even before its first stage', async () => {
    const first = deferred<FlowStep | null>();
    startFlow.mockReturnValue(first.promise);
    show();
    expect(connecting()).toBeNull();
    first.resolve(identify({ sources: [GOOGLE_SOURCE] }));
    await screen.findByTestId('sign-in-form');
    expect(connecting()).toBeNull();
  });
});

describe('★★ the connecting screen never spins forever (Supervisor, 29.11)', () => {
  const STALLED = '/v2/en/sign-in?google=stalled';
  const never = () => new Promise<never>(() => {});
  const panel = (props: { followGoogle?: boolean; flow?: string; returnTo?: string }) =>
    render(
      <NextIntlClientProvider locale="en" messages={{ auth: messages }}>
        <SignInPanel handOverHref={HANDOVER} recoverPath={RECOVER} {...props} />
      </NextIntlClientProvider>,
    );
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  beforeEach(() => {
    vi.useFakeTimers();
    return () => {
      vi.useRealTimers();
    };
  });

  it('★★ ?google=start that never gets a stage: after 15 s, the sign-in page that says so', async () => {
    startFlow.mockReturnValue(never());
    panel({ followGoogle: true });
    await wait(14_900);
    expect(assign).not.toHaveBeenCalled();
    expect(screen.getByTestId('google-connecting')).toBeInTheDocument();
    await wait(200);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith(STALLED);
  });

  it('★★ the resume whose executor never answers: the same, keeping returnTo', async () => {
    window.sessionStorage.setItem('gotcha.signIn.remember', '1');
    startFlow.mockResolvedValue(staySignedIn());
    submitStage.mockReturnValue(never());
    panel({ flow: 'default-source-authentication', returnTo: '/en/inbox' });
    await wait(15_100);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith(`${STALLED}&returnTo=%2Fen%2Finbox`);
  });

  it('★★ once the panel has navigated (the hand-over), a slow provider is never cut off', async () => {
    startFlow.mockResolvedValue({ kind: 'done', idpPath: '/' });
    panel({ flow: 'default-source-authentication' });
    await wait(1_000);
    expect(assign).toHaveBeenCalledWith(HANDOVER);
    await wait(30_000);
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it('★ once it has left for Google, nothing follows it', async () => {
    startFlow.mockResolvedValue(identify({ sources: [GOOGLE_SOURCE] }));
    panel({ followGoogle: true });
    await wait(1_000);
    expect(assign).toHaveBeenCalledWith(`${PROVIDER}/source/oauth/login/google/`);
    await wait(30_000);
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it('★ a stage that needs the person stands it down', async () => {
    startFlow.mockResolvedValue(identify());
    panel({ flow: 'default-source-authentication' });
    await wait(1_000);
    expect(screen.getByTestId('sign-in-form')).toBeInTheDocument();
    await wait(30_000);
    expect(assign).not.toHaveBeenCalled();
  });

  it('★ the password sign-in has none', async () => {
    startFlow.mockReturnValue(never());
    panel({});
    await wait(30_000);
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('★★ the wait before the first stage is the GOTCHA loader (Omer, 29.11)', () => {
  it('the mark, with "One moment." under it, while the provider has not answered', () => {
    startFlow.mockReturnValue(new Promise(() => {}));
    providerSession.mockReturnValue(new Promise(() => {}));
    show();
    expect(screen.getByRole('status', { name: 'One moment.' })).toHaveAttribute(
      'data-testid',
      'loader',
    );
    expect(screen.getByTestId('centered-loader-word')).toHaveTextContent('One moment.');
  });

  it('the same after the provider answered, while the first stage has not', async () => {
    startFlow.mockReturnValue(new Promise(() => {}));
    show();
    await waitFor(() => expect(providerSession).toHaveBeenCalled());
    expect(screen.getByTestId('loader')).toBeInTheDocument();
    expect(screen.queryByTestId('sign-in-form')).toBeNull();
  });
});
