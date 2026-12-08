import { act, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { goLiveSchema } from '@/api/contracts/onboarding-v2';
import channelsEn from '@/i18n/messages/en/channels.json';
import onboardingEn from '@/i18n/messages/en/onboarding.json';
import channelsHe from '@/i18n/messages/he/channels.json';
import onboardingHe from '@/i18n/messages/he/onboarding.json';

/** Step 4's end. Mocked: nothing goes live, nothing is asked, nothing is saved. */
const { actions, steps, router } = vi.hoisted(() => ({
  actions: { goLive: vi.fn() },
  steps: { saveStep: vi.fn() },
  router: { push: vi.fn() },
}));
vi.mock('./live-actions', () => actions);
vi.mock('./step-actions', () => steps);
vi.mock('@/i18n/navigation', () => ({
  useRouter: () => router,
  Link: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { GoLiveStep } from './GoLiveStep';

const live = (over: object = {}) =>
  goLiveSchema.parse({
    employee: { id: 'a1', name: 'Noa', status: 'ACTIVE' },
    channels: [
      { id: 'c1', type: 'WHATSAPP', displayName: null, routed: true, reach: 'live' },
      {
        id: 'c2',
        type: 'WEBCHAT',
        displayName: 'avivco.il',
        routed: true,
        reach: 'waiting_for_install',
      },
    ],
    tools: { platform: 'shopify', granted: ['shopify.get_order'] },
    warnings: [],
    test: { suggestedOrderQuestion: 'Where is my order #1001?' },
    ...over,
  });
const show = (props: Partial<Parameters<typeof GoLiveStep>[0]> = {}, he = false) =>
  render(
    <NextIntlClientProvider
      locale={he ? 'he' : 'en'}
      messages={{
        onboarding: he ? onboardingHe : onboardingEn,
        channels: he ? channelsHe : channelsEn,
      }}
    >
      <GoLiveStep reach="Web chat and WhatsApp" current={null} {...props} />
    </NextIntlClientProvider>,
  );

/** Press, and let the answer land. */
const press = async () => {
  await act(async () => fireEvent.click(screen.getByTestId('go-live-press')));
};

beforeEach(() => {
  actions.goLive.mockReset();
  steps.saveStep.mockReset();
  router.push.mockReset();
});

describe('★★ before the press: what happens, said plainly', () => {
  it('★★ where it will answer: only the channels a customer can write on now; the press sends nothing', () => {
    show();
    expect(screen.getByTestId('go-live-what')).toHaveTextContent(
      /^Your AI employee answers customers on Web chat and WhatsApp from now on\.$/,
    );
    expect(screen.getByTestId('go-live')).toHaveTextContent('Pressing sends nothing to anyone.');
    expect(screen.getByTestId('go-live-press')).toHaveTextContent(/^Go live$/);
  });

  it('★ the name typed is the name said', () => {
    show();
    fireEvent.change(screen.getByLabelText("Your employee's name"), { target: { value: 'Dana' } });
    expect(screen.getByTestId('go-live-what')).toHaveTextContent(/^Dana answers customers/);
  });

  it('★★ no reachable channel: live, but answering nowhere yet - the button says so, and the way to a channel', () => {
    show({ reach: '' });
    expect(screen.getByTestId('go-live-what')).toHaveTextContent(
      "Going live, but there's no channel customers can write on yet",
    );
    expect(screen.getByTestId('go-live-press')).toHaveTextContent(/^Go live, with no channel yet$/);
    expect(screen.getByTestId('go-live-to-channels')).toHaveAttribute(
      'href',
      '/onboarding/channels',
    );
  });

  it('★ channels unread: said as unknown, never "nowhere"', () => {
    show({ reach: null });
    expect(screen.getByTestId('go-live-what')).toHaveTextContent("We couldn't read your channels");
    expect(screen.getByTestId('go-live-press')).toHaveTextContent(/^Go live$/);
    expect(screen.queryByTestId('go-live-to-channels')).toBeNull();
  });

  it('★★ Hebrew: no gendered verb after the name (its gender is not known); the server’s phrase as is', () => {
    show({ reach: 'בצ׳אט באתר ובוואטסאפ' }, true);
    expect(screen.getByTestId('go-live-what')).toHaveTextContent(
      /^מעכשיו העובד הדיגיטלי שלכם על המשמרת: לקוחות שכותבים בצ׳אט באתר ובוואטסאפ יקבלו תשובה\.$/,
    );
  });

  it('preview: no press, and no test', () => {
    show({ preview: true });
    expect(screen.queryByTestId('go-live-press')).toBeNull();
    expect(screen.queryByTestId('go-live-test')).toBeNull();
  });
});

describe('★★ the press, and what went live', () => {
  it('★★ the name is sent; each channel says whether it answers there NOW or waits for install', async () => {
    actions.goLive.mockResolvedValue({ ok: true, live: live() });
    show();
    fireEvent.change(screen.getByLabelText("Your employee's name"), { target: { value: ' Noa ' } });
    await press();
    expect(actions.goLive).toHaveBeenCalledWith(' Noa ');
    expect(screen.getByTestId('go-live-celebrate')).toHaveTextContent(
      /^Your employee is starting work$/,
    );
    expect(screen.getByTestId('go-live-channel-c1')).toHaveTextContent(/^WhatsApp$/);
    expect(screen.getByTestId('go-live-channel-c2')).toHaveTextContent(
      /^Web chatWaiting for install$/,
    );
    expect(screen.queryByTestId('go-live-press')).toBeNull();
  });

  it('★★ order tools are said as looking orders up, never more', async () => {
    actions.goLive.mockResolvedValue({ ok: true, live: live() });
    show();
    await press();
    expect(screen.getByTestId('go-live-orders')).toHaveTextContent(
      /^Noa can look up orders in Shopify\.$/,
    );
    expect(screen.getByTestId('go-live')).not.toHaveTextContent(/refund|edit|cancel|change/i);
  });

  it('★ a store connected but no order tool granted: no orders line, never claimed', async () => {
    actions.goLive.mockResolvedValue({
      ok: true,
      live: live({ tools: { platform: 'shopify', granted: [] } }),
    });
    show();
    await press();
    expect(screen.queryByTestId('go-live-orders')).toBeNull();
  });

  it('no tool granted: no orders line', async () => {
    actions.goLive.mockResolvedValue({
      ok: true,
      live: live({ tools: { platform: null, granted: [] }, warnings: ['no_platform_connected'] }),
    });
    show();
    await press();
    expect(screen.queryByTestId('go-live-orders')).toBeNull();
    expect(screen.getByTestId('go-live-warning-no_platform_connected')).toHaveTextContent(
      "No store is connected, so there's no access to orders yet.",
    );
  });

  it('★ each warning Backend names is said; one it does not is not guessed at', async () => {
    actions.goLive.mockResolvedValue({
      ok: true,
      live: live({
        warnings: [
          'no_reachable_channel',
          'playbook_customized',
          'employee_customized',
          'no_channels',
          'cosmic_rays',
        ],
      }),
    });
    show();
    await press();
    for (const warning of [
      'no_reachable_channel',
      'playbook_customized',
      'employee_customized',
      'no_channels',
    ]) {
      expect(screen.getByTestId(`go-live-warning-${warning}`)).toBeInTheDocument();
    }
    expect(screen.queryByTestId('go-live-warning-cosmic_rays')).toBeNull();
  });

  it('★★ a paid plan not paid yet: ready, answering no one until payment clears, the payment page right there; never "live"', async () => {
    actions.goLive.mockResolvedValue({
      ok: true,
      live: live({ paymentRequired: true }),
      payAt: '/en/checkout/payment-required?ref=r1',
    });
    show();
    await press();
    expect(screen.getByTestId('go-live-awaiting-payment')).toHaveTextContent(
      /^Everything is ready\. Noa starts answering as soon as payment clears\.$/,
    );
    expect(screen.getByTestId('go-live-pay')).toHaveAttribute(
      'href',
      '/en/checkout/payment-required?ref=r1',
    );
    // Not live yet: no celebration, and nothing to switch off.
    expect(screen.queryByTestId('go-live-celebrate')).toBeNull();
    expect(screen.queryByTestId('go-live-answers-now')).toBeNull();
    expect(screen.queryByTestId('go-live-stop')).toBeNull();
    // "Answering here" would be false while unpaid.
    expect(screen.queryByTestId('go-live-channels')).toBeNull();
  });

  it('★★ refused: said, nothing went live, the press stays', async () => {
    actions.goLive.mockResolvedValue({ ok: false, reason: 'suspended' });
    show();
    await press();
    expect(screen.getByTestId('go-live-refused')).toHaveTextContent(
      'This account is suspended, so nothing went live.',
    );
    expect(screen.getByTestId('go-live-press')).toBeInTheDocument();
    expect(screen.queryByTestId('go-live-test')).toBeNull();
  });

  it('paid, or nothing owed: no payment link, and "live"', async () => {
    actions.goLive.mockResolvedValue({ ok: true, live: live(), payAt: null });
    show();
    await press();
    expect(screen.queryByTestId('go-live-pay')).toBeNull();
    expect(screen.queryByTestId('go-live-awaiting-payment')).toBeNull();
    expect(screen.getByTestId('go-live-celebrate')).toBeInTheDocument();
  });

  it('★ a press that rejects reads as failed, never hangs', async () => {
    actions.goLive.mockRejectedValue(new Error('Failed to fetch'));
    show();
    await press();
    expect(screen.getByTestId('go-live-refused')).toHaveTextContent("We couldn't go live");
  });

  it('★★ already live (GET /step): "<name> is already live", its name in the field, pressing again updates it', () => {
    show({ current: { name: 'Dana' } });
    expect(screen.getByTestId('go-live-again')).toHaveTextContent(/^Dana is already live\./);
    // The current name, never an empty field that reads as "we'll choose a new one".
    expect(screen.getByLabelText("Your employee's name")).toHaveValue('Dana');
    expect(screen.getByTestId('go-live')).toHaveTextContent('Changing it here renames it.');
    expect(screen.getByTestId('go-live')).not.toHaveTextContent("we'll choose one");
    expect(screen.getByTestId('go-live-press')).toHaveTextContent(/^Update the employee$/);
    // ★ Omer 06.12: no sandboxed question to the employee, before or after the press.
    expect(screen.queryByTestId('go-live-test')).toBeNull();
  });

  it('before go-live: an empty name field, and "we\'ll choose one"', () => {
    show();
    expect(screen.getByLabelText("Your employee's name")).toHaveValue('');
    expect(screen.getByTestId('go-live')).toHaveTextContent("Leave it empty and we'll choose one.");
    expect(screen.queryByTestId('go-live-again')).toBeNull();
  });
});

describe('★★ no test after the press (Omer 06.12: the questions before it check what was learned)', () => {
  it('★★ live: what went live, and Finish - never a question box', async () => {
    actions.goLive.mockResolvedValue({ ok: true, live: live() });
    show();
    await press();
    expect(screen.getByTestId('go-live-done')).toBeInTheDocument();
    expect(screen.getByTestId('go-live-finish')).toBeInTheDocument();
    expect(screen.queryByTestId('go-live-test')).toBeNull();
    expect(screen.queryByRole('textbox', { name: /question/i })).toBeNull();
  });
});

describe('★★ the moment it goes live (Omer 07.12)', () => {
  it('★★ the title, then "answers by itself on the channels you connected:" and those channels, from the answer', async () => {
    actions.goLive.mockResolvedValue({ ok: true, live: live() });
    show();
    await press();
    expect(screen.getByRole('status')).toHaveTextContent(/^Your employee is starting work$/);
    expect(screen.getByTestId('go-live-answers-now')).toHaveTextContent(
      /^From now on it answers customers by itself on the channels you connected:$/,
    );
    // The channels are the press's answer, never a fixed list: only what is connected.
    const items = screen.getByTestId('go-live-channels').querySelectorAll('li');
    expect([...items].map((li) => li.textContent)).toEqual([
      'WhatsApp',
      'Web chatWaiting for install',
    ]);
    // ★ Omer 07.12: each with the channels step's mark, and no "answering here" beside it.
    for (const li of items) expect(li.querySelector('[data-channel-plate="lg"]')).not.toBeNull();
    expect(screen.getByTestId('go-live-channels')).not.toHaveTextContent('Answering here');
  });

  it('★★ one channel connected: only that one is named', async () => {
    actions.goLive.mockResolvedValue({
      ok: true,
      live: live({
        channels: [
          { id: 'c9', type: 'INSTAGRAM', displayName: 'shop', routed: true, reach: 'live' },
        ],
      }),
    });
    show();
    await press();
    const items = screen.getByTestId('go-live-channels').querySelectorAll('li');
    expect([...items].map((li) => li.textContent)).toEqual(['Instagram']);
  });

  it('★ nothing connected: no "on the channels you connected:" over an empty list', async () => {
    actions.goLive.mockResolvedValue({
      ok: true,
      live: live({ channels: [], warnings: ['no_channels'] }),
    });
    show();
    await press();
    expect(screen.getByTestId('go-live-celebrate')).toBeInTheDocument();
    expect(screen.queryByTestId('go-live-answers-now')).toBeNull();
    expect(screen.queryByTestId('go-live-channels')).toBeNull();
    expect(screen.getByTestId('go-live-warning-no_channels')).toBeInTheDocument();
  });

  it('★★ it can be stopped: the line links to Automations', async () => {
    actions.goLive.mockResolvedValue({ ok: true, live: live() });
    show();
    await press();
    expect(screen.getByTestId('go-live-stop')).toHaveTextContent(
      /^Want to stop it\? You can switch it off any time in Automations\.$/,
    );
    expect(screen.getByTestId('go-live-to-automations')).toHaveAttribute(
      'href',
      '/studio/automations',
    );
    expect(screen.getByTestId('go-live-to-automations')).toHaveTextContent(/^in Automations$/);
  });

  it("★★ Hebrew: Omer's words", async () => {
    actions.goLive.mockResolvedValue({ ok: true, live: live() });
    show({}, true);
    await press();
    expect(screen.getByTestId('go-live-celebrate')).toHaveTextContent(/^העובד שלכם מתחיל לעבוד$/);
    expect(screen.getByTestId('go-live-answers-now')).toHaveTextContent(
      /^מעכשיו הוא עונה בעצמו ללקוחות בערוצים שחיברתם:$/,
    );
    expect(screen.getByTestId('go-live-stop')).toHaveTextContent(
      /^רוצים לעצור אותו\? אפשר לכבות בכל רגע באוטומציות\.$/,
    );
    expect(screen.getByTestId('go-live-to-automations')).toHaveTextContent(/^באוטומציות$/);
  });

  it("★★ a reload after go-live never celebrates again: only the press's answer does", () => {
    show({ current: { name: 'Dana' } });
    expect(screen.queryByTestId('go-live-celebrate')).toBeNull();
    expect(screen.queryByTestId('go-live-stop')).toBeNull();
  });

  it('★ the confetti is decoration: hidden from assistive tech', async () => {
    actions.goLive.mockResolvedValue({ ok: true, live: live() });
    show();
    await press();
    const confetti = screen.getByTestId('go-live-celebrate').querySelector('[aria-hidden="true"]');
    expect(confetti).not.toBeNull();
    expect(confetti!.children.length).toBeGreaterThan(0);
  });
});

describe('★★ Hebrew: never a gendered verb after the name or "העובד"', () => {
  it('the store, with ב joined by a non-breaking hyphen before Latin; the system is the subject', async () => {
    actions.goLive.mockResolvedValue({ ok: true, live: live() });
    show({}, true);
    await press();
    expect(screen.getByTestId('go-live-orders')).toHaveTextContent(
      /^יש גישה לקריאת הזמנות ב\u2011Shopify\.$/,
    );
  });
});

describe('★★ done', () => {
  it('saves "done", THEN goes home', async () => {
    const order: string[] = [];
    steps.saveStep.mockImplementation(async () => {
      await Promise.resolve();
      order.push('saved');
      return true;
    });
    router.push.mockImplementation(() => order.push('home'));
    actions.goLive.mockResolvedValue({ ok: true, live: live() });
    show();
    await press();
    await act(async () => fireEvent.click(screen.getByTestId('go-live-finish')));
    expect(steps.saveStep).toHaveBeenCalledWith('done');
    expect(router.push).toHaveBeenCalledWith('/home');
    expect(order).toEqual(['saved', 'home']);
  });

  it('not before going live', () => {
    show();
    expect(screen.queryByTestId('go-live-finish')).toBeNull();
  });
});
