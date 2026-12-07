import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { requiredTemplatesSchema } from '@/api/contracts/required-templates';
import { embeddedSignupLaunchSchema } from '@/api/contracts/whatsapp-connect';
import drawer from '@/design-system/styles/drawer.module.css';
import messages from '@/i18n/messages/en/channels.json';
import heMessages from '@/i18n/messages/he/channels.json';

import styles from './Channels.module.css';

/* Nothing here reaches Meta: the SDK is stubbed; inspect and connect are spies. */
const inspectNumbers = vi.hoisted(() => vi.fn());
const connectNumber = vi.hoisted(() => vi.fn());
const resumeInspection = vi.hoisted(() => vi.fn());
vi.mock('./whatsapp-actions', () => ({ inspectNumbers, connectNumber, resumeInspection }));
/* The required templates' reads and writes are spies too: a submit is a real Meta write. */
const required = vi.hoisted(() => ({
  requiredForConnected: vi.fn(),
  saveRequiredTemplate: vi.fn(),
  loadRequiredTemplates: vi.fn(),
}));
vi.mock('./required-templates-actions', () => required);
vi.mock('./signup/facebook-sdk', () => ({ useFacebookSdk: () => 'ready' }));
const push = vi.hoisted(() => vi.fn());
vi.mock('@/i18n/navigation', () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
  Link: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { ConnectWhatsApp, otherProviderHelp } from './ConnectWhatsApp';

const launch = embeddedSignupLaunchSchema.parse({
  appId: 'app',
  configId: 'cfg-1',
  responseType: 'code',
  extras: { sessionInfoVersion: '3' },
  configured: true,
  inspectPath: 'business-app',
});
const fresh = embeddedSignupLaunchSchema.parse({
  ...launch,
  configId: 'cfg-new',
  inspectPath: 'new',
});
/** Drawn, and the resume read answered (nothing to resume unless a test says so). */
const show = async (l: typeof launch | null = launch, n: typeof launch | null = fresh) => {
  const drawn = render(
    <NextIntlClientProvider locale="en" messages={{ channels: messages }}>
      <ConnectWhatsApp
        launches={{ coexistence: l, newNumber: n }}
        closeHref="/settings/channels?panel=whatsapp"
      />
    </NextIntlClientProvider>,
  );
  await act(async () => {});
  return drawn;
};

const login = vi.fn();
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  inspectNumbers.mockReset();
  connectNumber.mockReset();
  resumeInspection.mockReset();
  resumeInspection.mockResolvedValue(null);
  required.requiredForConnected.mockReset();
  required.saveRequiredTemplate.mockReset();
  required.requiredForConnected.mockResolvedValue(null);
  push.mockReset();
  login.mockReset();
  window.FB = { init: vi.fn(), login };
});
afterEach(() => {
  vi.useRealTimers();
  delete window.FB;
});

const candidate = (over: Record<string, unknown>) => ({
  phoneNumberId: 'p1',
  phoneNumber: '+972 52 611 0290',
  name: 'Aviv Studio',
  usesBusinessApp: false,
  alreadyConnectedHere: false,
  scenario: 'NEW_NUMBER',
  message: null,
  customerAction: null,
  blockers: [],
  ...over,
});

/** Through Meta to 13d, with these numbers. */
/**
 * ★★ `.connectLead` pulls itself up 10px (margin -10px): it assumes it sits
 * straight in a flex column with a 16px gap - the drawer body, or a step's
 * `.connectStep`. Step 4 wrapped its heading in a plain div and the lead rose
 * into "Required templates" (Omer, prod 2026-11-10). Measured in Chromium:
 * -10px before, 6px after.
 */
function expectLeadsInAGappedColumn() {
  const leads = document.querySelectorAll(`.${styles.connectLead}`);
  expect(leads.length).toBeGreaterThan(0);
  for (const lead of leads) {
    const parent = lead.parentElement!;
    expect(
      parent.classList.contains(drawer.drawerBody!) ||
        parent.classList.contains(styles.connectStep!),
      `the lead's parent is <${parent.tagName.toLowerCase()} class="${parent.className}">`,
    ).toBe(true);
  }
  const css = readFileSync(
    join(process.cwd(), 'src/features/channels/Channels.module.css'),
    'utf8',
  );
  const rule = /\.connectStep \{([^}]*)\}/.exec(css)?.[1] ?? '';
  expect(rule).toMatch(/display:\s*flex/);
  expect(rule).toMatch(/flex-direction:\s*column/);
  expect(rule).toMatch(/gap:\s*var\(--space-16\)/);
}

async function toNumbers(candidates: unknown[]) {
  inspectNumbers.mockResolvedValue({ sessionId: 's1', candidates });
  await show();
  await userEvent.click(screen.getByTestId('continue-meta'));
  await act(async () => {
    login.mock.calls[0]![0]({ authResponse: { code: 'abc' } });
    await vi.advanceTimersByTimeAsync(700);
  });
}

describe('★★ 13c - one question before Meta', () => {
  it('step 1: two paths, "You’ll need", and nothing opened until Continue', async () => {
    await show();
    expect(
      screen.getByTestId('connect-steps').querySelector('[aria-current="step"]'),
    ).toHaveTextContent('Where it lives');
    expect(screen.getByTestId('path-business_app')).toHaveAttribute('aria-checked', 'true');
    // Omer: Meta asks the same thing again - said once, quietly, under the two.
    expect(screen.getByTestId('paths-again')).toHaveTextContent(
      'Meta asks this again in its window - pick the same answer there.',
    );
    await userEvent.click(screen.getByTestId('path-new'));
    expect(screen.getByTestId('path-new')).toHaveAttribute('aria-checked', 'true');
    expect(login).not.toHaveBeenCalled();
    expect(screen.getByTestId('connect-cancel')).toHaveAttribute(
      'href',
      '/settings/channels?panel=whatsapp',
    );
  });

  it('Continue opens Meta with exactly the server’s config; the stepper moves to Meta', async () => {
    await show();
    await userEvent.click(screen.getByTestId('continue-meta'));
    expect(login.mock.calls[0]![1]).toStrictEqual({
      config_id: 'cfg-1',
      response_type: 'code',
      override_default_response_type: true,
      extras: { sessionInfoVersion: '3' },
    });
    expect(
      screen.getByTestId('connect-steps').querySelector('[aria-current="step"]'),
    ).toHaveTextContent('Meta');
    expect(screen.getByTestId('connect-waiting')).toBeInTheDocument();
  });

  it('★ each choice launches with ITS parameters, and inspect follows its path (294adc0c)', async () => {
    inspectNumbers.mockResolvedValue({ sessionId: 's1', candidates: [] });
    await show();
    await userEvent.click(screen.getByTestId('path-new'));
    await userEvent.click(screen.getByTestId('continue-meta'));
    expect(login.mock.calls[0]![1].config_id).toBe('cfg-new');
    await act(async () => {
      login.mock.calls[0]![0]({ authResponse: { code: 'abc' } });
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(inspectNumbers.mock.calls[0]![2]).toBe('new');
  });

  it('the Business app choice inspects as business-app', async () => {
    inspectNumbers.mockResolvedValue({ sessionId: 's1', candidates: [] });
    await show();
    await userEvent.click(screen.getByTestId('continue-meta'));
    expect(login.mock.calls[0]![1].config_id).toBe('cfg-1');
    await act(async () => {
      login.mock.calls[0]![0]({ authResponse: { code: 'abc' } });
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(inspectNumbers.mock.calls[0]![2]).toBe('business-app');
  });

  it('not set up on the server: Continue is off, with why', async () => {
    const off = embeddedSignupLaunchSchema.parse({ ...launch, configured: false });
    await show(off, off);
    expect(screen.getByTestId('continue-meta')).toBeDisabled();
    expect(screen.getByTestId('continue-meta').getAttribute('title')).toMatch(/isn't set up/);
  });

  it('the window’s assets are believed from Meta only', async () => {
    inspectNumbers.mockResolvedValue({ sessionId: 's1', candidates: [] });
    await show();
    await userEvent.click(screen.getByTestId('continue-meta'));
    const post = (origin: string, waba: string) =>
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin,
            data: JSON.stringify({
              type: 'WA_EMBEDDED_SIGNUP',
              event: 'FINISH',
              data: { business_id: 'b1', waba_ids: [waba] },
            }),
          }),
        );
      });
    post('https://www.facebook.com', 'w1');
    post('https://evilfacebook.com', 'w-evil');
    await act(async () => {
      login.mock.calls[0]![0]({ authResponse: { code: 'abc' } });
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(inspectNumbers.mock.calls[0]![1].wabaIds).toEqual(['w1']);
    expect(await screen.findByTestId('connect-none')).toBeInTheDocument();
  });

  it('closed without a code: back on step 1, nothing inspected - and SAID, never silent', async () => {
    await show();
    await userEvent.click(screen.getByTestId('continue-meta'));
    act(() => login.mock.calls[0]![0]({ authResponse: null, status: 'unknown' }));
    expect(inspectNumbers).not.toHaveBeenCalled();
    expect(screen.getByTestId('path-business_app')).toBeInTheDocument();
    expect(screen.getByTestId('launcher-problem')).toHaveTextContent('You closed Meta');
  });
});

describe('★★ a number is drawn in one piece (a 390 phone broke it mid-number, 07.12)', () => {
  it('left to right, isolated, and never wrapped inside', async () => {
    await toNumbers([candidate({ phoneNumber: '+972 52-611-0290' })]);
    const number = screen.getByTestId('candidate-number');
    expect(number.tagName).toBe('BDI');
    expect(number).toHaveAttribute('dir', 'ltr');
    expect(number).toHaveTextContent(/^\+972 52-611-0290$/);
    expect(number.className).toContain(styles.pathNumber!);
    // jsdom has no layout: the rule itself, read from the stylesheet (measured in Chromium at 390 and 360).
    const css = readFileSync(
      join(process.cwd(), 'src/features/channels/Channels.module.css'),
      'utf8',
    );
    expect(/\.pathNumber \{([^}]*)\}/.exec(css)?.[1]).toMatch(/white-space:\s*nowrap/);
    expect(/\.candidateTitle \{([^}]*)\}/.exec(css)?.[1]).toMatch(/flex-wrap:\s*wrap/);
  });
});

describe('★★ a closed window resumes at number selection (Omer 07.12)', () => {
  const resumedSession = (candidates: unknown[]) =>
    resumeInspection.mockResolvedValue({ sessionId: 's-kept', candidates });
  const current = () => screen.getByTestId('connect-steps').querySelector('[aria-current="step"]');

  it('★★ a live session: straight to the numbers Meta returned, with no Meta window and no code spent', async () => {
    resumedSession([
      candidate({ phoneNumberId: 'p1' }),
      candidate({ phoneNumberId: 'p2', phoneNumber: '+972 3 555 0000' }),
    ]);
    await show();
    expect(resumeInspection).toHaveBeenCalledTimes(1);
    expect(current()).toHaveTextContent('Number');
    expect(screen.getByTestId('candidate-p2')).toBeInTheDocument();
    expect(screen.queryByTestId('continue-meta')).toBeNull();
    expect(login).not.toHaveBeenCalled();
    expect(inspectNumbers).not.toHaveBeenCalled();
  });

  it('★★ Connect uses the kept session, as the window that made it would have', async () => {
    connectNumber.mockResolvedValue({ ok: true, pendingAction: null });
    resumedSession([candidate({ phoneNumberId: 'p1' })]);
    await show();
    await userEvent.click(screen.getByTestId('candidate-p1'));
    await userEvent.click(screen.getByTestId('connect-number'));
    expect(connectNumber).toHaveBeenCalledWith('s-kept', 'p1', undefined);
    expect(await screen.findByTestId('connect-templates')).toBeInTheDocument();
  });

  it('★ until the read answers: a wait, and nothing can open Meta', async () => {
    resumeInspection.mockReturnValue(new Promise(() => {}));
    render(
      <NextIntlClientProvider locale="en" messages={{ channels: messages }}>
        <ConnectWhatsApp launches={{ coexistence: launch, newNumber: fresh }} closeHref="/x" />
      </NextIntlClientProvider>,
    );
    expect(screen.getByTestId('connect-resuming')).toBeInTheDocument();
    expect(screen.queryByTestId('path-business_app')).toBeNull();
    expect(screen.getByTestId('continue-meta')).toBeDisabled();
  });

  it('★ nothing to resume (404, 15 minutes passed, Meta unreadable): the normal start', async () => {
    resumeInspection.mockResolvedValue(null);
    await show();
    expect(screen.getByTestId('path-business_app')).toBeInTheDocument();
    expect(screen.getByTestId('continue-meta')).toBeEnabled();
    expect(screen.queryByTestId('connect-resuming')).toBeNull();
  });

  it('★ Back from a resumed session: the start, and it stays there', async () => {
    resumedSession([candidate({ phoneNumberId: 'p1' })]);
    await show();
    await userEvent.click(screen.getByTestId('connect-back'));
    expect(screen.getByTestId('path-business_app')).toBeInTheDocument();
    expect(current()).toHaveTextContent('Where');
  });

  it('★★ a fresh Meta window after Back: its own session, never the kept one', async () => {
    connectNumber.mockResolvedValue({ ok: true, pendingAction: null });
    resumedSession([candidate({ phoneNumberId: 'p1' })]);
    inspectNumbers.mockResolvedValue({ sessionId: 's-new', candidates: [candidate({})] });
    await show();
    await userEvent.click(screen.getByTestId('connect-back'));
    await userEvent.click(screen.getByTestId('continue-meta'));
    await act(async () => {
      login.mock.calls[0]![0]({ authResponse: { code: 'abc' } });
    });
    await userEvent.click(await screen.findByTestId('candidate-p1'));
    await userEvent.click(screen.getByTestId('connect-number'));
    expect(connectNumber).toHaveBeenCalledWith('s-new', 'p1', undefined);
  });

  it('★★ the session ran out (410): said plainly, and back to the start', async () => {
    connectNumber.mockResolvedValue({ ok: false, message: 'expired' });
    resumedSession([candidate({ phoneNumberId: 'p1' })]);
    await show();
    await userEvent.click(screen.getByTestId('candidate-p1'));
    await userEvent.click(screen.getByTestId('connect-number'));
    expect(await screen.findByTestId('connect-failure')).toHaveTextContent(
      /^The connection expired\. Start it again in Meta\.$/,
    );
    expect(screen.getByTestId('path-business_app')).toBeInTheDocument();
    expect(screen.getByTestId('continue-meta')).toBeEnabled();
  });

  it("★★ Hebrew: Omer's words for an expired session", async () => {
    connectNumber.mockResolvedValue({ ok: false, message: 'expired' });
    resumedSession([candidate({ phoneNumberId: 'p1' })]);
    render(
      <NextIntlClientProvider locale="he" messages={{ channels: heMessages }}>
        <ConnectWhatsApp launches={{ coexistence: launch, newNumber: fresh }} closeHref="/x" />
      </NextIntlClientProvider>,
    );
    await act(async () => {});
    await userEvent.click(screen.getByTestId('candidate-p1'));
    await userEvent.click(screen.getByTestId('connect-number'));
    expect(await screen.findByTestId('connect-failure')).toHaveTextContent(
      /^החיבור פג, צריך להתחיל שוב את החיבור במטא\.$/,
    );
  });
});

describe('★★ 13d - exactly one number per pass', () => {
  it('the numbers Meta shared; one already here is shown and off; Connect waits for a choice', async () => {
    await toNumbers([
      candidate({ phoneNumberId: 'p1', usesBusinessApp: true, scenario: 'COEXISTENCE' }),
      candidate({
        phoneNumberId: 'p3',
        alreadyConnectedHere: true,
        phoneNumber: '+972 3 921 4400',
      }),
    ]);
    expect(
      screen.getByTestId('connect-steps').querySelector('[aria-current="step"]'),
    ).toHaveTextContent('Number');
    expect(screen.getByText(/Meta shared 2 numbers/)).toBeInTheDocument();
    expect(screen.getByTestId('candidate-p3')).toBeDisabled();
    expect(screen.getByTestId('candidate-p3')).toHaveTextContent('Already connected to GOTCHA');
    expect(screen.getByTestId('connect-number')).toBeDisabled();
    await userEvent.click(screen.getByTestId('candidate-p1'));
    expect(screen.getByTestId('connect-number')).toHaveTextContent('Connect and import');
  });

  it('connects the one chosen, then its required templates, then to 13e', async () => {
    connectNumber.mockResolvedValue({ ok: true, pendingAction: null });
    required.requiredForConnected.mockResolvedValue({
      channelAccountId: 'ca2',
      read: {
        ok: true,
        data: requiredTemplatesSchema.parse({
          channelAccountId: 'ca2',
          canSubmit: true,
          languages: ['en'],
          items: [
            { role: 'reopen', name: 'gotcha_reopen', language: 'en', state: 'missing', body: 'Hi' },
          ],
        }),
      },
    });
    await toNumbers([
      candidate({ phoneNumberId: 'p1' }),
      candidate({ phoneNumberId: 'p2', phoneNumber: '+972 3 555 0000' }),
    ]);
    await userEvent.click(screen.getByTestId('candidate-p2'));
    await userEvent.click(screen.getByTestId('connect-number'));
    expect(connectNumber).toHaveBeenCalledWith('s1', 'p2', undefined);
    expect(required.requiredForConnected).toHaveBeenCalledWith('p2', '+972 3 555 0000');
    // Step 4: the templates, and no move until Continue.
    expect(await screen.findByTestId('connect-templates')).toBeInTheDocument();
    expectLeadsInAGappedColumn();
    expect(
      screen.getByTestId('connect-steps').querySelector('[aria-current="step"]'),
    ).toHaveTextContent('Required templates');
    expect(screen.getByTestId('required-state-reopen-en')).toHaveTextContent('Not saved yet');
    expect(push).not.toHaveBeenCalled();
    // ★ Passing the step sends nothing to Meta.
    await userEvent.click(screen.getByTestId('templates-continue'));
    expect(required.saveRequiredTemplate).not.toHaveBeenCalled();
    expect(push).toHaveBeenCalledWith('/settings/channels?panel=whatsapp&view=progress');
  });

  it('the new number not found yet: said where its templates wait, and Continue', async () => {
    connectNumber.mockResolvedValue({ ok: true, pendingAction: null });
    await toNumbers([candidate({ phoneNumberId: 'p1' })]);
    await userEvent.click(screen.getByTestId('candidate-p1'));
    await userEvent.click(screen.getByTestId('connect-number'));
    expect(await screen.findByTestId('required-not-found')).toHaveTextContent(
      'Settings · Channels · WhatsApp · Templates',
    );
    await userEvent.click(screen.getByTestId('templates-continue'));
    expect(push).toHaveBeenCalledWith('/settings/channels?panel=whatsapp&view=progress');
  });

  it('a 403 on the read: only an Owner, in words', async () => {
    connectNumber.mockResolvedValue({ ok: true, pendingAction: null });
    required.requiredForConnected.mockResolvedValue({
      channelAccountId: 'ca1',
      read: { ok: false, reason: 'forbidden' },
    });
    await toNumbers([candidate({ phoneNumberId: 'p1' })]);
    await userEvent.click(screen.getByTestId('candidate-p1'));
    await userEvent.click(screen.getByTestId('connect-number'));
    expect(await screen.findByTestId('required-unread')).toHaveTextContent(
      'Only an Owner can see and send the required templates.',
    );
  });

  it('a number that needs its PIN: six digits, then sent with it', async () => {
    connectNumber.mockResolvedValue({ ok: true, pendingAction: null });
    await toNumbers([candidate({ phoneNumberId: 'p1', customerAction: 'TWO_STEP_PIN' })]);
    await userEvent.click(screen.getByTestId('candidate-p1'));
    expect(screen.getByTestId('connect-number')).toBeDisabled();
    await userEvent.type(screen.getByTestId('connect-pin'), '12a3456');
    expect(screen.getByTestId('connect-pin')).toHaveValue('123456');
    await userEvent.click(screen.getByTestId('connect-number'));
    expect(connectNumber).toHaveBeenCalledWith('s1', 'p1', '123456');
  });

  describe('★★ Meta still needs a step: said in our words from the code, and no move to 13e', () => {
    const pending = messages.whatsapp.wizard.number.pendingAction;
    async function connectWith(code: string) {
      connectNumber.mockResolvedValue({
        ok: true,
        pendingAction: code,
        message: 'RAW ENGLISH FROM THE ROUTE',
      });
      await toNumbers([candidate({ phoneNumberId: 'p1' })]);
      await userEvent.click(screen.getByTestId('candidate-p1'));
      await userEvent.click(screen.getByTestId('connect-number'));
      const said = screen.getByTestId('connect-failure');
      expect(said).not.toHaveTextContent('RAW ENGLISH');
      expect(push).not.toHaveBeenCalled();
      return said;
    }

    it.each([
      ['TWO_STEP_PIN', pending.twoStepPin],
      ['VERIFICATION_CODE', pending.verificationCode],
      ['BUSINESS_APP_CONFIRMATION', pending.businessAppConfirmation],
      ['BUSINESS_VERIFICATION', pending.businessVerification],
      ['DISPLAY_NAME_REVIEW', pending.displayNameReview],
    ])('%s', async (code, sentence) => {
      expect((await connectWith(code)).textContent).toBe(sentence);
    });

    it('an unknown code: the generic sentence', async () => {
      expect((await connectWith('SOMETHING_NEW')).textContent).toBe(
        messages.whatsapp.wizard.number.pending,
      );
    });
  });

  describe('★★ a blocked number says why in our words - never the platform’s sentence', () => {
    const flow = messages.whatsapp.wizard.number.flow;
    const blockedRow = async (...codes: string[]) => {
      await toNumbers([
        candidate({
          phoneNumberId: 'p1',
          scenario: 'BLOCKED',
          message: 'RAW ENGLISH FROM THE ROUTE',
          blockers: codes.map((code) => ({
            code,
            message: 'RAW BLOCKER ENGLISH',
            customerActionable: true,
          })),
        }),
      ]);
      const row = screen.getByTestId('candidate-p1');
      expect(row).toBeDisabled();
      expect(row).not.toHaveTextContent('RAW');
      return row;
    };

    it.each([
      ['CONNECTED_ELSEWHERE', flow.blockedBy.connectedElsewhere],
      ['ON_PREMISE', flow.blockedBy.onPremise],
      ['PHONE_BANNED', flow.blockedBy.banned],
      ['WEBHOOK_OVERRIDDEN', flow.blockedBy.otherPlatform],
      ['MISSING_PERMISSION_WHATSAPP_BUSINESS_MANAGEMENT', flow.blockedBy.permission],
      ['MISSING_PERMISSION_WHATSAPP_BUSINESS_MESSAGING', flow.blockedBy.permission],
    ])('%s', async (code, sentence) => {
      expect(await blockedRow(code)).toHaveTextContent(sentence);
    });

    it('no code it knows: the generic sentence', async () => {
      expect(await blockedRow('SOMETHING_NEW')).toHaveTextContent(flow.blocked);
    });
  });

  it('who answers, the import and contacts are drawn, each saying why; Back returns to step 1', async () => {
    await toNumbers([candidate({ phoneNumberId: 'p1' })]);
    for (const id of ['connect-owner', 'connect-import', 'connect-contacts']) {
      expect(screen.getByTestId(id)).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByTestId(id).getAttribute('title')).toBeTruthy();
    }
    await userEvent.click(screen.getByTestId('connect-back'));
    expect(screen.getByTestId('path-business_app')).toBeInTheDocument();
  });
});

describe('★★ a number with another provider is its own answer (Backend 06.12)', () => {
  it('★ three answers, in order; the provider one says the number is shared, not moved', async () => {
    await show();
    const radios = screen.getAllByRole('radio');
    expect(radios.map((radio) => radio.dataset.testid)).toEqual([
      'path-business_app',
      'path-other_provider',
      'path-new',
    ]);
    expect(screen.getByTestId('path-other_provider')).toHaveTextContent(
      'With another provider (Glassix, etc.)',
    );
    expect(screen.getByTestId('path-other_provider')).toHaveTextContent(
      'stays where it is and is shared with GOTCHA',
    );
    expect(screen.getByTestId('path-new')).toHaveTextContent('Not on WhatsApp yet');
    expect(screen.getByTestId('path-new')).not.toHaveTextContent('another provider');
  });

  it('★★ it opens Meta exactly as "Not on WhatsApp yet" does (the newNumber launch)', async () => {
    inspectNumbers.mockResolvedValue({ sessionId: 's1', candidates: [] });
    await show();
    await userEvent.click(screen.getByTestId('path-other_provider'));
    expect(screen.getByTestId('path-other_provider')).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(screen.getByTestId('continue-meta'));
    expect(login.mock.calls[0]![1].config_id).toBe('cfg-new');
    await act(async () => {
      login.mock.calls[0]![0]({ authResponse: { code: 'abc' } });
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(inspectNumbers.mock.calls[0]![2]).toBe('new');
  });

  it('★ its "?" opens the help article in a new tab, beside the card (never inside its button)', async () => {
    await show();
    const help = screen.getByTestId('path-other_provider-help');
    expect(help).toHaveAttribute(
      'href',
      'https://help.gotcha.co.il/channels/whatsapp-number-with-another-provider',
    );
    expect(help).toHaveAttribute('target', '_blank');
    expect(help).toHaveAttribute('rel', 'noopener noreferrer');
    expect(help).toHaveAccessibleName('About a number with another provider (opens in a new tab)');
    expect(screen.getByTestId('path-other_provider').contains(help)).toBe(false);
    // Pressing it does not choose the answer.
    await userEvent.click(help);
    expect(screen.getByTestId('path-business_app')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getAllByTestId(/-help$/)).toHaveLength(1);
  });

  it('the article in the reader’s language', () => {
    expect(otherProviderHelp('he')).toBe(
      'https://help.gotcha.co.il/he/channels/whatsapp-number-with-another-provider',
    );
    expect(otherProviderHelp('en')).toBe(
      'https://help.gotcha.co.il/channels/whatsapp-number-with-another-provider',
    );
  });
});
