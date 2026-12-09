import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  bodyOfConfig,
  MAX_STARTER_CHARS,
  MAX_STARTERS,
  webchatSettingsSchema,
  type WebchatConfig,
} from '@/api/contracts/webchat';
import {
  bodyOfWidget,
  widgetInstallSchema,
  type HandoffNumber,
  type WebsiteWidget,
  type WidgetInstall,
  type WidgetSettings,
} from '@/api/contracts/website-widget';
import channelsMessages from '@/i18n/messages/en/channels.json';
import heChannelsMessages from '@/i18n/messages/he/channels.json';

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: unknown; children: ReactNode }) => (
    <a href={typeof href === 'string' ? href : JSON.stringify(href)} {...rest}>
      {children}
    </a>
  ),
  useRouter: () => router,
}));
const actions = vi.hoisted(() => ({ saveWebsiteWidget: vi.fn(), loadWidgetPromotions: vi.fn() }));
/* W3/W4: the upload is the platform's - mocked here, nothing leaves. */
const browser = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/api/client/browser-api', () => ({ browserApi: browser }));
vi.mock('./website-widget-actions', () => actions);
/*
 * The real widget runs in an iframe jsdom cannot boot. In its place: exactly
 * what the settings would boot it with (previewWidget), so a test reads the
 * draft the merchant would see in the real widget.
 */
vi.mock('./WidgetFrame', async (load) => {
  const real = await load<typeof Frame>();
  return {
    ...real,
    WidgetFrame: (props: Parameters<typeof real.WidgetFrame>[0]) => (
      <pre data-testid="webchat-preview-widget">
        {JSON.stringify(real.previewWidget(props.config, props))}
      </pre>
    ),
  };
});
/** What the real widget would be booted with, as read from the stub. */
const booted = () =>
  JSON.parse(screen.getByTestId('webchat-preview-widget').textContent ?? '{}') as {
    welcome: { assistantName: string; suggestedQuestions: string[] };
    appearance: { showPoweredBy: boolean; language: string };
    features: { whatsappHandoff: boolean; humanHandoff: boolean };
    brand: { name: string; initial: string } | null;
  };
/* The website widget's WhatsApp template: never reaches Meta from here. */
const templateActions = vi.hoisted(() => ({
  loadRequiredTemplates: vi.fn(),
  saveRequiredTemplate: vi.fn(),
  syncRequiredTemplates: vi.fn(),
}));
vi.mock('@/features/channels/required-templates-actions', () => templateActions);
const channelActions = vi.hoisted(() => ({ connectWebChat: vi.fn() }));
vi.mock('@/features/channels/actions', () => channelActions);
const handoverActions = vi.hoisted(() => ({ setChannelHandover: vi.fn() }));
vi.mock('@/features/channels/handover-actions', () => handoverActions);
// The existing install (10 / 00g), tested where it lives: here, only that it is the one used.
vi.mock('@/features/capabilities/ShopifyConnect', () => ({
  ShopifyConnect: ({ mode }: { mode: string | null }) => (
    <button type="button" data-testid="shopify-connect" data-mode={mode ?? 'unread'}>
      Connect Shopify
    </button>
  ),
}));

import type { WebchatTab } from '@/api/contracts/webchat';

import { brandInitial, brandMark, initials, inkOn, logoFit } from '@/lib/brand-mark';

import type { ShopifyData } from './load-website-widget';
import type { WebchatHandover } from './load-webchat-handover';
import { SAVE_AFTER_MS, WebchatSettings } from './WebchatSettings';
import { previewWidget } from './WidgetFrame';
import type * as Frame from './WidgetFrame';

/** A stage B body's WhatsApp block (the stage A body has none). */
const whatsappOf = (ux: object) => ('whatsapp' in ux ? ux.whatsapp : undefined);

const config: WebchatConfig = webchatSettingsSchema.parse({
  data: {
    displayName: '',
    appearance: {
      primaryColor: '#C96A4B',
      logoUrl: null,
      language: 'auto',
      showPoweredBy: true,
    },
    ux: {
      welcome: { assistantName: 'Aviv assistant', suggestedQuestions: ['Where is my order?'] },
      launcher: { position: 'right' },
      hero: { mediaType: 'none', mediaUrl: null },
      proactive: { enabled: true, trigger: 'time_on_page', delaySeconds: 5, message: 'Hi' },
    },
  },
}).data;

const SNIPPET = '<script>window.__chatcenter = { widgetId: "widget_1" };</script>';

const install = (over: Record<string, unknown> = {}): WidgetInstall =>
  widgetInstallSchema.parse({
    data: {
      code: {
        widgetId: 'widget_1',
        snippet: SNIPPET,
        status: 'not_seen',
        firstSeenAt: null,
        lastSeenAt: null,
        lastHost: null,
      },
      shopify: [],
      woocommerce: { status: 'use_code' },
      ...over,
    },
  }).data;

const shop = (over: Record<string, unknown> = {}) => ({
  channelId: 'sc1',
  shopDomain: 'lumiere.myshopify.com',
  status: 'active',
  embedLive: true,
  lastHeartbeatAt: null,
  themeEditorUrl: 'https://admin.shopify.com/store/lumiere/themes/current/editor',
  ...over,
});

const show = (
  tab: WebchatTab,
  {
    read = install(),
    data = 'ok',
    assigned = null,
    numbers = null,
    initial = config,
    answering = null,
    handover = null,
  }: {
    /** The web chat account's hand-over, as Channels holds it. */
    handover?: WebchatHandover | null;
    read?: WidgetInstall | null;
    data?: ShopifyData | null;
    assigned?: WebsiteWidget['assignedEmployee'];
    /** Stage B's numbers; `null` is a stage A service. */
    numbers?: readonly HandoffNumber[] | null;
    initial?: WebchatConfig;
    answering?: WebsiteWidget['answering'];
  } = {},
) =>
  render(
    <NextIntlClientProvider locale="en" messages={{ channels: channelsMessages }}>
      <WebchatSettings
        initial={initial}
        assigned={assigned}
        install={read}
        shopifyData={data}
        shopifyAvailability={{ mode: 'listing', helpUrl: null }}
        business="Aviv & Co."
        tab={tab}
        handoffNumbers={numbers}
        answering={answering}
        handover={handover}
      />
    </NextIntlClientProvider>,
  );

const sentAt = (i = 0) => actions.saveWebsiteWidget.mock.calls[i]?.[0] as WidgetSettings;

beforeEach(() => {
  vi.useFakeTimers();
  actions.saveWebsiteWidget.mockReset();
  actions.saveWebsiteWidget.mockImplementation((settings: WidgetSettings) =>
    Promise.resolve({ ok: true, settings }),
  );
  channelActions.connectWebChat.mockReset();
  handoverActions.setChannelHandover.mockReset();
  browser.post.mockReset();
  router.refresh.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

const pause = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(SAVE_AFTER_MS);
  });

describe('★★ no Save button: a change is saved after a pause, the last one winning', () => {
  it('two quick changes are one save, of the last, to the one widget; the preview shows it at once', async () => {
    show('appearance');
    fireEvent.click(screen.getByTestId('webchat-swatch-4F7A2E'));
    fireEvent.click(screen.getByTestId('webchat-position-left'));
    expect(screen.getByTestId('webchat-preview-launcher')).toHaveStyle({
      backgroundColor: '#4F7A2E',
    });
    expect(actions.saveWebsiteWidget).not.toHaveBeenCalled();
    await pause();
    expect(actions.saveWebsiteWidget).toHaveBeenCalledTimes(1);
    expect(sentAt().appearance.primaryColor).toBe('#4F7A2E');
    expect(sentAt().ux.launcher.position).toBe('left');
    // The account's name is not a widget setting: never sent.
    expect(sentAt()).not.toHaveProperty('displayName');
    expect(screen.getByTestId('webchat-saving')).toHaveTextContent('Saved');
  });

  it('★ the launcher\u2019s place: side and bottom, computer and phone, all four saved; unset is 22', async () => {
    show('appearance');
    for (const id of [
      'webchat-place-side-desktop',
      'webchat-place-side-mobile',
      'webchat-place-bottom-desktop',
      'webchat-place-bottom-mobile',
    ]) {
      expect(screen.getByTestId(id)).toHaveValue('22');
    }
    fireEvent.change(screen.getByTestId('webchat-place-bottom-desktop'), {
      target: { value: '80' },
    });
    fireEvent.change(screen.getByTestId('webchat-place-bottom-mobile'), {
      target: { value: '160' },
    });
    fireEvent.change(screen.getByTestId('webchat-place-side-mobile'), { target: { value: '0' } });
    await pause();
    expect(actions.saveWebsiteWidget).toHaveBeenCalledTimes(1);
    expect(sentAt().ux.launcher).toMatchObject({
      offsetSide: 22,
      offsetBottom: 80,
      mobileOffsetSide: 0,
      mobileOffsetBottom: 160,
    });
    // The side itself is not lost by moving it.
    expect(sentAt().ux.launcher.position).toBe('right');
    // And the route's body carries all four.
    expect(bodyOfWidget(sentAt()).ux.launcher).toMatchObject({
      offsetSide: 22,
      offsetBottom: 80,
      mobileOffsetSide: 0,
      mobileOffsetBottom: 160,
    });
  });

  it.each(['', '-4', '2.5', '201', 'abc'])(
    'the launcher\u2019s place "%s": stays typed, says why, and is not saved',
    async (typed) => {
      show('appearance');
      fireEvent.change(screen.getByTestId('webchat-place-bottom-desktop'), {
        target: { value: typed },
      });
      expect(screen.getByTestId('webchat-place-bottom-desktop')).toHaveValue(typed);
      expect(screen.getByTestId('webchat-place-bottom-desktop-bad')).toHaveTextContent('0 to 200');
      await pause();
      expect(actions.saveWebsiteWidget).not.toHaveBeenCalled();
    },
  );

  it('moving the side after the place keeps the place', async () => {
    show('appearance');
    fireEvent.change(screen.getByTestId('webchat-place-side-desktop'), { target: { value: '40' } });
    fireEvent.click(screen.getByTestId('webchat-position-left'));
    await pause();
    expect(sentAt().ux.launcher).toMatchObject({ position: 'left', offsetSide: 40 });
  });

  it('a failed save says so - never "Saved"', async () => {
    actions.saveWebsiteWidget.mockResolvedValue({ ok: false, reason: 'failed' });
    show('behaviour');
    fireEvent.click(screen.getByTestId('webchat-popup-switch'));
    await pause();
    expect(screen.getByTestId('webchat-saving')).toHaveTextContent('Not saved');
    expect(screen.getByTestId('webchat-saving')).not.toHaveTextContent(/^Saved$/);
  });

  it('★ installed nowhere yet (409 WIDGET_NOT_CREATED): says to get the code first, not "try again"', async () => {
    actions.saveWebsiteWidget.mockResolvedValue({ ok: false, reason: 'nowhere' });
    show('behaviour', { read: install({ code: null }) });
    fireEvent.click(screen.getByTestId('webchat-popup-switch'));
    await pause();
    expect(screen.getByTestId('webchat-saving')).toHaveTextContent('Get the code under Install');
    expect(screen.getByTestId('webchat-saving')).not.toHaveTextContent('Change it again');
  });

  it.each([
    ['nowhere', 'Get the code under Install'],
    ['nowhereLimit', 'your plan has no room for another one'],
    ['nowhereForbidden', 'Ask a workspace admin'],
    ['failed', 'Not saved'],
    ['number', 'Not saved'],
    ['kindNumber', 'Not saved'],
    ['couponPersonal', 'Not saved'],
  ] as const)(
    '★★ a refused save (%s) says so in words, in the urgent tone',
    async (reason, words) => {
      actions.saveWebsiteWidget.mockResolvedValue({ ok: false, reason });
      show('behaviour', { read: install({ code: null }) });
      fireEvent.click(screen.getByTestId('webchat-popup-switch'));
      await pause();
      const line = screen.getByTestId('webchat-saving');
      expect(line).toHaveTextContent(words);
      expect(line).toHaveTextContent(/^Not saved: |^Not saved\. /);
      expect(line).toHaveAttribute('data-failed');
    },
  );

  it('saved: not in the urgent tone', async () => {
    show('behaviour');
    fireEvent.click(screen.getByTestId('webchat-popup-switch'));
    await pause();
    expect(screen.getByTestId('webchat-saving')).toHaveTextContent('Saved');
    expect(screen.getByTestId('webchat-saving')).not.toHaveAttribute('data-failed');
  });

  it('a half-typed colour is never saved; a whole one is', async () => {
    show('appearance');
    fireEvent.click(screen.getByTestId('webchat-swatch-custom'));
    fireEvent.change(screen.getByTestId('webchat-hex'), { target: { value: '#12' } });
    await pause();
    expect(actions.saveWebsiteWidget).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('webchat-hex'), { target: { value: '#123456' } });
    await pause();
    expect(sentAt().appearance.primaryColor).toBe('#123456');
  });

  it('★★ W4: an image by link (Drive too) is re-hosted, and its new address saved', async () => {
    browser.post.mockResolvedValue({ url: 'https://cdn.gotcha.test/w/cover.png' });
    show('appearance');
    fireEvent.click(screen.getByTestId('webchat-cover-replace'));
    fireEvent.change(screen.getByTestId('webchat-cover-url'), {
      target: { value: 'https://drive.google.com/file/d/abc/view' },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('webchat-cover-add'));
    });
    expect(browser.post.mock.calls[0]![0]).toMatchObject({
      endpoint: { path: '/api/uploads/widget-image' },
      body: { slot: 'cover', url: 'https://drive.google.com/file/d/abc/view' },
    });
    await pause();
    expect(bodyOfWidget(sentAt()).ux.hero).toEqual({
      mediaType: 'image',
      mediaUrl: 'https://cdn.gotcha.test/w/cover.png',
    });
  });

  it('a link that is not https: refused in words, nothing sent', async () => {
    show('appearance');
    fireEvent.click(screen.getByTestId('webchat-cover-replace'));
    const field = screen.getByTestId('webchat-cover-url');
    fireEvent.change(field, { target: { value: 'http://x.co/a.png' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('webchat-cover-add'));
    });
    expect(screen.getByTestId('webchat-cover-problem')).toHaveTextContent('start with https://');
    expect(browser.post).not.toHaveBeenCalled();
    await pause();
    expect(actions.saveWebsiteWidget).not.toHaveBeenCalled();
  });

  it('the opening questions: typed into the preview, saved as three', async () => {
    show('conversation');
    fireEvent.change(screen.getByTestId('webchat-question-1'), {
      target: { value: 'Can I exchange?' },
    });
    expect(booted().welcome.suggestedQuestions).toContain('Can I exchange?');
    await pause();
    expect(bodyOfWidget(sentAt()).ux.welcome.suggestedQuestions).toEqual([
      'Where is my order?',
      'Can I exchange?',
    ]);
  });

  it('★★ four opening questions (Omer, 02.12): a fourth field, saved with the others', async () => {
    show('conversation');
    expect(screen.getAllByTestId(/^webchat-question-\d$/)).toHaveLength(MAX_STARTERS);
    fireEvent.change(screen.getByTestId('webchat-question-3'), {
      target: { value: 'מה שעות הפתיחה?' },
    });
    await pause();
    expect(bodyOfWidget(sentAt()).ux.welcome.suggestedQuestions).toEqual([
      'Where is my order?',
      'מה שעות הפתיחה?',
    ]);
  });

  it('★★ four stored are four shown, and a save that does not touch them keeps all four', async () => {
    const four = [
      'איזה זוחל מתאים למתחילים?',
      'יש לכם ערכת גידול מלאה עם טרריום?',
      'אפשר לבוא לראות את החיות בחנות?',
      'מה שעות הפתיחה?',
    ];
    show('conversation', {
      initial: {
        ...config,
        ux: { ...config.ux, welcome: { ...config.ux.welcome, suggestedQuestions: four } },
      },
    });
    expect(
      screen
        .getAllByTestId(/^webchat-question-\d$/)
        .map((el) => (el.querySelector('input') ?? (el as HTMLInputElement)).value),
    ).toEqual(four);
  });

  it('★ each question is cut where the server cuts it', () => {
    show('conversation');
    const field = screen.getByTestId('webchat-question-0');
    expect((field.querySelector('input') ?? field).getAttribute('maxlength')).toBe(
      String(MAX_STARTER_CHARS),
    );
  });

  it("★ the body is the web chat body without the account name, plus the widget's commerce (W9)", () => {
    const { displayName: _name, ...settings } = config;
    const { displayName: _sent, ...expected } = bodyOfConfig(config);
    expect(bodyOfWidget(settings)).toEqual({
      ...expected,
      nameSource: 'custom',
      // A widget that never set commerce: product cards on (Omer, 2026-11-24).
      commerce: {
        productMessagingEnabled: true,
        addToCartEnabled: false,
        suggestComplementary: false,
        promotions: { couponIds: [] },
      },
    });
    expect(bodyOfWidget(settings)).not.toHaveProperty('displayName');
    // No product cards, no cart - whatever state reached the body.
    const odd = {
      ...settings,
      commerce: {
        productMessagingEnabled: false,
        addToCartEnabled: true,
        suggestComplementary: false,
        promotions: { couponIds: [] },
      },
    };
    expect(bodyOfWidget(odd).commerce.addToCartEnabled).toBe(false);
    // Add-ons are product cards too (Backend f7c36959).
    const addOns = { ...odd, commerce: { ...odd.commerce, suggestComplementary: true } };
    expect(bodyOfWidget(addOns).commerce.suggestComplementary).toBe(false);
  });
});

describe('★★ night item 5 - the cart nudge switch on Behaviour (Omer, 09.12)', () => {
  it('★ off by default, with the stores it works on; on is saved', async () => {
    show('behaviour');
    const row = screen.getByTestId('webchat-cart-nudge');
    expect(row).toHaveTextContent('A message when something is added to the cart');
    expect(row).toHaveTextContent('Shopify and WooCommerce stores only.');
    expect(screen.getByTestId('webchat-cart-nudge-switch')).not.toBeChecked();
    fireEvent.click(screen.getByTestId('webchat-cart-nudge-switch'));
    await pause();
    expect(sentAt().ux.cartNudge).toEqual({ enabled: true });
  });
});

describe('★★ continue on WhatsApp is back on the widget screen (Omer, 09.12)', () => {
  const stored = (over: Record<string, unknown> = {}): WebchatConfig =>
    webchatSettingsSchema.parse({
      data: {
        ...config,
        handoff: { allowHumanHandoff: true },
        ux: {
          ...config.ux,
          whatsapp: {
            enabled: true,
            channelAccountId: 'wa9',
            phone: null,
            phoneHandoff: true,
            mode: null,
            nudgeAfterTurns: null,
          },
        },
        ...over,
      },
    }).data;
  const NUMBERS: readonly HandoffNumber[] = [
    { channelId: 'wa1', name: 'Lumière', phone: '+972 54 000 0000', available: true },
  ];

  const TWO: readonly HandoffNumber[] = [
    { channelId: 'wa1', name: 'Lumière', phone: '+972 54 000 0000', available: true },
    { channelId: 'wa2', name: 'Store line', phone: '+972 54 111 1111', available: true },
    { channelId: 'wa3', name: 'Old line', phone: null, available: false, reason: 'number_unknown' },
  ];
  const off = (numbersOn = false) => {
    const o = stored();
    return {
      ...o,
      ux: { ...o.ux, whatsapp: { ...o.ux.whatsapp, enabled: numbersOn, channelAccountId: null } },
    };
  };

  it('★★ stage A: the switch is there and says why it cannot be used yet', () => {
    show('behaviour', { initial: stored(), numbers: null });
    expect(screen.getByTestId('webchat-whatsapp-unavailable')).toHaveTextContent(
      'Not available yet: it comes with the next widget update',
    );
    expect(screen.queryByTestId('webchat-handover-moved')).toBeNull();
  });

  it('★★ off: one switch, no numbers; on with one number that can take it, that number is chosen and saved', async () => {
    show('behaviour', { initial: off(), numbers: NUMBERS });
    expect(screen.queryByTestId('webchat-wa-numbers')).toBeNull();
    expect(screen.queryByTestId('webchat-continuation')).toBeNull();
    fireEvent.click(screen.getByTestId('webchat-whatsapp-switch'));
    await pause();
    expect(sentAt().ux.whatsapp).toMatchObject({ enabled: true, channelAccountId: 'wa1' });
    expect(screen.getByTestId('webchat-wa-numbers')).toBeTruthy();
  });

  it('★★ several numbers: none is chosen for the owner; the one picked is saved; one that cannot take it is off and says why', async () => {
    show('behaviour', { initial: off(true), numbers: TWO });
    expect(screen.getByTestId('webchat-wa-hidden')).toHaveTextContent(
      "The button won't show on your site until a number that can take it is chosen.",
    );
    const unknown = within(screen.getByTestId('webchat-wa-wa3')).getByRole('radio');
    expect(unknown).toBeDisabled();
    expect(screen.getByTestId('webchat-wa-wa3-why')).toHaveTextContent(
      "We don't know this number's phone yet",
    );
    fireEvent.click(within(screen.getByTestId('webchat-wa-wa2')).getByRole('radio'));
    await pause();
    expect(sentAt().ux.whatsapp).toMatchObject({ enabled: true, channelAccountId: 'wa2' });
    expect(screen.queryByTestId('webchat-wa-hidden')).toBeNull();
  });

  it('★★ switched on with several numbers that can take it: none is picked for the owner', async () => {
    show('behaviour', { initial: off(), numbers: TWO });
    fireEvent.click(screen.getByTestId('webchat-whatsapp-switch'));
    await pause();
    expect(sentAt().ux.whatsapp).toMatchObject({ enabled: true, channelAccountId: null });
  });

  it('★★ on with no WhatsApp number at all: says so, with the way to connect one', () => {
    show('behaviour', { initial: off(true), numbers: [] });
    const none = screen.getByTestId('webchat-wa-none');
    expect(none).toHaveTextContent('No WhatsApp number is connected yet.');
    expect(within(none).getByRole('link')).toHaveAttribute('href', '/settings/channels');
  });

  it('★★ switched off: sent off, and the chosen number is kept for switching it back on', async () => {
    show('behaviour', { initial: stored(), numbers: NUMBERS });
    fireEvent.click(screen.getByTestId('webchat-whatsapp-switch'));
    await pause();
    expect(sentAt().ux.whatsapp).toMatchObject({ enabled: false, channelAccountId: 'wa9' });
  });

  it('★ a WhatsApp widget: no switch (it IS the hand-off)', () => {
    const w = stored();
    show('behaviour', {
      initial: { ...w, ux: { ...w.ux, kind: 'whatsapp', look: 'whatsapp' } },
      numbers: NUMBERS,
    });
    expect(screen.queryByTestId('webchat-whatsapp')).toBeNull();
  });

  it('★★ a save of something else sends both back exactly as read (the account’s setting writes them)', async () => {
    show('behaviour', { initial: stored(), numbers: NUMBERS });
    fireEvent.click(screen.getByTestId('webchat-popup-switch'));
    await pause();
    expect(sentAt().handoff).toEqual({ allowHumanHandoff: true });
    expect(sentAt().ux.whatsapp).toEqual({
      enabled: true,
      channelAccountId: 'wa9',
      phone: null,
      phoneHandoff: true,
      mode: null,
      nudgeAfterTurns: null,
    });
  });

  const READY: readonly HandoffNumber[] = [
    {
      channelId: 'wa9',
      name: 'Lumière',
      phone: '+972 54 000 0000',
      available: true,
      phoneHandoff: {
        template: 'missing',
        templateReason: null,
        paymentBlocked: false,
        ready: false,
      },
    },
  ];

  it('★★ under the switch, once it is on: how it continues and the nudge (Omer, 02.12)', () => {
    show('behaviour', { initial: stored(), numbers: READY });
    const block = screen.getByTestId('webchat-continuation');
    expect(screen.getByTestId('webchat-whatsapp').nextElementSibling).toBe(block);
    expect(within(block).getByTestId('webchat-cont-mode-phone')).toBeTruthy();
    expect(within(block).getByTestId('webchat-cont-nudge')).toBeTruthy();
  });

  it.each([
    ['stage A', () => show('behaviour', { initial: stored(), numbers: null })],
    [
      'the continuation off',
      () => {
        const off = stored();
        show('behaviour', {
          initial: { ...off, ux: { ...off.ux, whatsapp: { ...off.ux.whatsapp, enabled: false } } },
          numbers: READY,
        });
      },
    ],
    [
      'a WhatsApp widget',
      () => {
        const w = stored();
        show('behaviour', {
          initial: { ...w, ux: { ...w.ux, kind: 'whatsapp', look: 'whatsapp' } },
          numbers: READY,
        });
      },
    ],
  ] as const)('★ %s: not there', (_name, draw) => {
    draw();
    expect(screen.queryByTestId('webchat-continuation')).toBeNull();
  });

  it('★★ a choice is saved: the mode alone, and the nudge', async () => {
    show('behaviour', { initial: stored(), numbers: READY });
    fireEvent.click(screen.getByTestId('webchat-cont-mode-both'));
    fireEvent.change(screen.getByTestId('webchat-cont-nudge-select'), { target: { value: '5' } });
    await pause();
    const body = whatsappOf(bodyOfWidget(sentAt(), { stageB: true }).ux);
    expect(body).toEqual({
      enabled: true,
      channelAccountId: 'wa9',
      phone: null,
      mode: 'both',
      nudgeAfterTurns: 5,
    });
    expect(templateActions.saveRequiredTemplate).not.toHaveBeenCalled();
  });

  it('★ absent stays absent: a save sends no default for it', async () => {
    show('behaviour', { initial: stored({ handoff: undefined }) });
    fireEvent.click(screen.getByTestId('webchat-popup-switch'));
    await pause();
    expect(bodyOfWidget(sentAt())).not.toHaveProperty('handoff');
  });

  it('the preview still follows the stored value: a link to a person only when it is on', () => {
    show('behaviour', { initial: stored() });
    expect(booted().features.humanHandoff).toBe(true);
  });

  it('★ a WhatsApp widget is the hand-off itself: nothing said about it', () => {
    const whatsapp = stored();
    show('behaviour', {
      initial: { ...whatsapp, ux: { ...whatsapp.ux, kind: 'whatsapp', look: 'whatsapp' } },
      numbers: [],
    });
    expect(screen.queryByTestId('webchat-handover-moved')).toBeNull();
    expect(screen.queryByTestId('webchat-human')).toBeNull();
    // Its preview is not the chat; the chat's boot would carry no link either.
    const opts = { language: 'en', employeeName: null, handoff: false } as const;
    const boot = previewWidget({ ...whatsapp, ux: { ...whatsapp.ux, kind: 'whatsapp' } }, opts);
    expect(boot.features.humanHandoff).toBe(false);
    expect(previewWidget(whatsapp, opts).features.humanHandoff).toBe(true);
  });

  it('★ in Hebrew: the pre-30.11 words, and no line sending the owner to Channels', () => {
    const b = heChannelsMessages.webchat.behaviour as Record<string, unknown>;
    expect(b.whatsapp).toBe('המשך בוואטסאפ');
    expect(b.whatsappNumber).toBe('מספר הוואטסאפ שבו ממשיכים');
    expect(b.handoverMoved).toBeUndefined();
  });
});

describe("★★ the header name: the answering employee's, or one you choose (Backend 330b0461)", () => {
  const employee = { employee: { id: 'e1', name: 'Noa' }, automation: null };

  it('an existing widget reads as "custom": the typed name, in its field and in the preview', () => {
    show('conversation', { answering: employee });
    expect(screen.getByTestId('webchat-name-custom')).toBeChecked();
    expect(screen.getByTestId('webchat-name-input')).toHaveValue(config.ux.welcome.assistantName);
  });

  it('★ "the employee\'s name": the field goes, the name shows, the choice is saved, the typed one kept', async () => {
    show('conversation', { answering: employee });
    fireEvent.click(screen.getByTestId('webchat-name-employee'));
    expect(screen.queryByTestId('webchat-name-input')).toBeNull();
    expect(screen.getByTestId('webchat-name')).toHaveTextContent('Noa');
    expect(screen.getByTestId('webchat-preview')).toHaveTextContent('Noa');
    await pause();
    expect(bodyOfWidget(sentAt()).nameSource).toBe('employee');
    // Kept while unused, so switching back restores it.
    expect(bodyOfWidget(sentAt()).ux.welcome.assistantName).toBe(config.ux.welcome.assistantName);
  });

  it('no employee yet: says so, never a guessed name', () => {
    show('conversation', { initial: { ...config, nameSource: 'employee' } });
    expect(screen.getByTestId('webchat-name-employee')).toBeChecked();
    expect(screen.getByTestId('webchat-name')).toHaveTextContent(
      'No AI employee is set for the web chat yet.',
    );
  });

  it('★ "set by automation <name>", a link to that automation', () => {
    show('conversation', {
      answering: {
        employee: null,
        automation: { id: 'au 1', name: 'Website triage', dedicated: true, everyChannel: false },
      },
    });
    const line = screen.getByTestId('webchat-employee-automation');
    expect(line).toHaveTextContent('Set by the automation Website triage.');
    expect(screen.getByTestId('webchat-employee-automation-link')).toHaveAttribute(
      'href',
      '/studio/automations/au%201',
    );
  });

  it('an automation for every channel says so', () => {
    show('conversation', {
      answering: {
        employee: { id: 'e1', name: 'Noa' },
        automation: { id: 'a2', name: 'All channels', dedicated: false, everyChannel: true },
      },
    });
    expect(screen.getByTestId('webchat-employee-automation')).toHaveTextContent(
      'which covers every channel',
    );
  });

  it('no automation read: nothing is said about one', () => {
    show('conversation', { answering: employee });
    expect(screen.queryByTestId('webchat-employee-automation')).toBeNull();
  });
});

describe("★★ who answers is the playbook's - read here, never chosen", () => {
  it('★★ the onboarding route (no automation): names the employee as answering here - never sends to Automations', () => {
    const maya = { id: 'a1', name: 'Maya' };
    show('conversation', { assigned: maya, answering: { employee: maya, automation: null } });
    expect(screen.getByTestId('webchat-employee-who')).toHaveTextContent('Maya');
    // The avatar is the name's first letter, never two letters of one word ("נו" read as one glyph).
    expect(screen.getByTestId('webchat-employee-who').querySelector('span')).toHaveTextContent(
      /^M$/,
    );
    expect(screen.getByTestId('webchat-employee-via-route')).toHaveTextContent(
      'Maya answers website conversations: the route set up at onboarding sends every channel to this employee. There is nothing more to set up.',
    );
    expect(screen.queryByTestId('webchat-employee-where')).toBeNull();
    expect(
      screen.getByTestId('webchat-employee').querySelector('a[href="/studio/automations"]'),
    ).toBeNull();
    expect(screen.getByTestId('webchat-employee').querySelector('button, input')).toBeNull();
  });

  it('an older service (no answering read): never claims the onboarding route', () => {
    show('conversation', { assigned: { id: 'a1', name: 'Maya' } });
    expect(screen.queryByTestId('webchat-employee-via-route')).toBeNull();
    expect(screen.getByTestId('webchat-employee-where')).toBeInTheDocument();
  });

  it('routes to no one employee: says so, never a name, and where it is decided', () => {
    show('conversation');
    expect(screen.getByTestId('webchat-employee-who')).toHaveTextContent(
      "The playbook doesn't send website conversations to one employee",
    );
    expect(screen.queryByTestId('webchat-employee-via-route')).toBeNull();
    const where = screen.getByTestId('webchat-employee-where');
    expect(where).toHaveTextContent('Studio · Automations');
    expect(where.querySelector('a')).toHaveAttribute('href', '/studio/automations');
  });
});

describe('★★ products and cart are on by WHERE it runs - a Shopify shop whose catalogue answers', () => {
  it('no shop: products, cart and deals are statuses with a reason, no switch', () => {
    show('behaviour');
    for (const k of ['products', 'cart', 'deals']) {
      expect(screen.queryByTestId(`webchat-${k}-switch`)).toBeNull();
      expect(screen.getByTestId(`webchat-${k}-unavailable`)).toHaveAttribute(
        'aria-disabled',
        'true',
      );
    }
    expect(screen.getByTestId('webchat-products')).toHaveTextContent(
      'it needs a store connected to GOTCHA (Shopify or WooCommerce)',
    );
    expect(screen.getByTestId('webchat-popup-switch')).toBeEnabled();
  });

  it('★ an active shop whose catalogue answers: "On in your Shopify store", and not from the code', () => {
    show('behaviour', { read: install({ shopify: [shop()] }) });
    for (const k of ['products', 'cart']) {
      expect(screen.getByTestId(`webchat-${k}-on`)).toHaveTextContent('On in your Shopify store');
      expect(screen.getByTestId(`webchat-${k}`)).toHaveTextContent(
        'Not on sites that use the code',
      );
      expect(screen.queryByTestId(`webchat-${k}-switch`)).toBeNull();
    }
    // Deals have no source anywhere.
    expect(screen.getByTestId('webchat-deals-unavailable')).toBeInTheDocument();
  });

  it('⚠ dev: the shop runs the chat but the integration is failing - unavailable, never "On"', () => {
    show('behaviour', { read: install({ shopify: [shop()] }), data: 'failing' });
    expect(screen.queryByTestId('webchat-products-on')).toBeNull();
    expect(screen.getByTestId('webchat-products-unavailable')).toBeInTheDocument();
  });

  it('a shop the app was removed from does not turn them on', () => {
    show('behaviour', { read: install({ shopify: [shop({ status: 'uninstalled' })] }) });
    expect(screen.queryByTestId('webchat-products-on')).toBeNull();
  });
});

describe('★★ install: Shopify by the existing install, WooCommerce coming, any site by the code', () => {
  it('no shop: "Connect Shopify" is the existing install, with its availability', () => {
    show('install');
    expect(screen.getByTestId('webchat-shopify')).toContainElement(
      screen.getByTestId('shopify-connect'),
    );
    expect(screen.getByTestId('shopify-connect')).toHaveAttribute('data-mode', 'listing');
  });

  it('WooCommerce: Coming soon, with why - a status, not a button', () => {
    show('install');
    const woo = screen.getByTestId('webchat-woo-action');
    expect(woo).toHaveAttribute('aria-disabled', 'true');
    expect(woo).toHaveTextContent('Coming soon');
    expect(screen.getByTestId('webchat-woo')).toHaveTextContent(
      'There is no WooCommerce plugin yet',
    );
  });

  it("the snippet is the route's, verbatim; Copy copies exactly it", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    show('install');
    expect(screen.getByTestId('webchat-snippet-code').textContent).toBe(SNIPPET);
    await act(async () => {
      fireEvent.click(screen.getByTestId('webchat-copy'));
    });
    expect(writeText).toHaveBeenCalledWith(SNIPPET);
  });

  it('★ no code yet: "Get the code" makes it by the web chat create, then reads again', async () => {
    channelActions.connectWebChat.mockResolvedValue({ ok: true, data: {} });
    show('install', { read: install({ code: null }) });
    expect(screen.queryByTestId('webchat-snippet-code')).toBeNull();
    expect(screen.queryByTestId('webchat-copy')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByTestId('webchat-get-code'));
    });
    expect(channelActions.connectWebChat).toHaveBeenCalledTimes(1);
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it('the plan has no room: said, and nothing refreshed', async () => {
    channelActions.connectWebChat.mockResolvedValue({ ok: false, reason: 'limit' });
    show('install', { read: install({ code: null }) });
    await act(async () => {
      fireEvent.click(screen.getByTestId('webchat-get-code'));
    });
    expect(screen.getByTestId('webchat-get-code-problem')).toHaveTextContent(
      'Your plan has no room for another channel',
    );
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it('the installs could not be read: said, never an empty Install', () => {
    show('install', { read: null });
    expect(screen.getByTestId('webchat-install-unread')).toHaveTextContent(
      "Couldn't read where the widget is installed",
    );
    expect(screen.queryByTestId('webchat-woo')).toBeNull();
    // And no status in the header: unknown is not "Not live yet".
    expect(screen.queryByTestId('webchat-status')).toBeNull();
    expect(screen.queryByTestId('webchat-go-live')).toBeNull();
  });
});

describe('★★ a shop says which Shopify it means: the chat in the theme, then stock and orders', () => {
  it('active and loading, catalogue connected: Active, and connected to stock and orders', () => {
    show('install', { read: install({ shopify: [shop()] }) });
    expect(screen.getByTestId('webchat-shop-domain')).toHaveTextContent(
      /^lumiere\.myshopify\.com$/,
    );
    expect(screen.getByTestId('webchat-shop-line')).toHaveTextContent(
      /^Installed, the chat shows in your theme$/,
    );
    expect(screen.getByTestId('webchat-shop-status')).toHaveTextContent(/^Active$/);
    expect(screen.getByTestId('webchat-shop-data')).toHaveTextContent(
      'Connected to stock and orders',
    );
    // Nothing to do: no button on either line.
    expect(screen.queryByTestId('webchat-shop-data-action')).toBeNull();
    expect(screen.queryByTestId('webchat-shop-theme')).toBeNull();
    expect(screen.queryByTestId('shopify-connect')).toBeNull();
  });

  it('★★ dev: the chat active, the integration failing - says it is failing, never "connected"', () => {
    show('install', { read: install({ shopify: [shop()] }), data: 'failing' });
    const data = screen.getByTestId('webchat-shop-data');
    expect(data).toHaveTextContent("Stock and orders aren't connected: the connection is failing");
    expect(data).not.toHaveTextContent('Connected to stock and orders');
    // Its way forward is a button on its own line, not a link inside the sentence.
    const fix = screen.getByTestId('webchat-shop-data-action');
    expect(fix).toHaveTextContent(/^Fix the connection$/);
    expect(fix).toHaveAttribute('href', '/studio/capabilities');
    expect(fix.className).toMatch(/secondary/);
    expect(screen.getByTestId('webchat-shop-line')).not.toHaveTextContent(/stock|orders/i);
  });

  it('not connected / unread: each said as itself', () => {
    const { unmount } = show('install', { read: install({ shopify: [shop()] }), data: 'none' });
    expect(screen.getByTestId('webchat-shop-data')).toHaveTextContent(
      "Stock and orders aren't connected",
    );
    expect(screen.getByTestId('webchat-shop-data-action')).toHaveTextContent(/^Connect$/);
    unmount();
    show('install', { read: install({ shopify: [shop()] }), data: null });
    expect(screen.getByTestId('webchat-shop-data')).toHaveTextContent(
      "Couldn't check the stock and orders connection",
    );
    expect(screen.queryByTestId('webchat-shop-data-action')).toBeNull();
  });

  it('installed but the theme has not loaded it this week: Not showing, with the theme editor', () => {
    show('install', { read: install({ shopify: [shop({ embedLive: false })] }) });
    expect(screen.getByTestId('webchat-shop-status')).toHaveTextContent('Not showing');
    expect(screen.getByTestId('webchat-shop-line')).toHaveTextContent(
      "Installed, but the store's theme hasn't loaded the chat in the last week",
    );
    const theme = screen.getByTestId('webchat-shop-theme');
    expect(theme).toHaveAttribute(
      'href',
      'https://admin.shopify.com/store/lumiere/themes/current/editor',
    );
    // A quiet button beside the badge, not a link in the text.
    expect(theme.className).toMatch(/secondary/);
    expect(screen.getByTestId('webchat-shop-line')).not.toContainElement(theme);
    // ★ The button and the badge share the name's row; the shop and its status
    //   are below it, so neither squeezes them (dev: the domain cut in four lines).
    const nameRow = theme.parentElement!;
    expect(nameRow).toContainElement(screen.getByTestId('webchat-shop-status'));
    expect(nameRow).not.toContainElement(screen.getByTestId('webchat-shop-domain'));
    expect(nameRow).not.toContainElement(screen.getByTestId('webchat-shop-line'));
  });

  it('switched off in the theme: Off, with the theme editor, and no stock line', () => {
    show('install', { read: install({ shopify: [shop({ status: 'not_enabled' })] }) });
    expect(screen.getByTestId('webchat-shop-status')).toHaveTextContent(/^Off$/);
    expect(screen.getByTestId('webchat-shop-theme')).toBeInTheDocument();
    expect(screen.queryByTestId('webchat-shop-data')).toBeNull();
  });

  it('★ the app was removed: said, and the way back is the install, not a chip', () => {
    show('install', { read: install({ shopify: [shop({ status: 'uninstalled' })] }) });
    expect(screen.getByTestId('webchat-shop-sc1')).toHaveTextContent(
      'The GOTCHA app was removed from this store',
    );
    expect(screen.queryByTestId('webchat-shop-status')).toBeNull();
    expect(screen.getByTestId('webchat-shop-sc1')).toContainElement(
      screen.getByTestId('shopify-connect'),
    );
  });

  it('an unknown shop status fails the read - never guessed into "Active"', () => {
    expect(() => install({ shopify: [shop({ status: 'paused' })] })).toThrow();
  });
});

describe("★ live is the installs' to say: the code seen on a page, or a shop whose theme loads it", () => {
  it('not live: Go live opens Install, and the strip waits for the first visit', () => {
    show('install');
    expect(screen.getByTestId('webchat-status')).toHaveTextContent('Not live yet');
    expect(screen.getByTestId('webchat-go-live').getAttribute('href')).toContain('"tab":"install"');
    expect(screen.getByTestId('webchat-install-status')).toHaveTextContent(
      'Waiting for the first visit',
    );
  });

  it('the code seen on a page: Live, where it was last seen, and no Go live', () => {
    show('install', {
      read: install({
        code: {
          widgetId: 'widget_1',
          snippet: SNIPPET,
          status: 'live',
          lastHost: 'avivco.il',
        },
      }),
    });
    expect(screen.getByTestId('webchat-status')).toHaveTextContent('Live');
    expect(screen.queryByTestId('webchat-go-live')).toBeNull();
    expect(screen.getByTestId('webchat-install-status')).toHaveTextContent(
      'Live. Last seen on avivco.il',
    );
  });

  it('a shop whose theme loads it is live; one that is only installed is not', () => {
    const { unmount } = show('appearance', { read: install({ code: null, shopify: [shop()] }) });
    expect(screen.getByTestId('webchat-status')).toHaveTextContent(/^Live$/);
    unmount();
    show('appearance', { read: install({ code: null, shopify: [shop({ embedLive: false })] }) });
    expect(screen.getByTestId('webchat-status')).toHaveTextContent('Not live yet');
  });
});

describe("★ the preview's marks come from one name - the business's", () => {
  it('logo "AVIV & CO.", launcher its first word "AVIV" (dev: "STOR" beside "ST")', () => {
    expect(brandMark('Aviv & Co.')).toEqual({ logo: 'AVIV & CO.', launcher: 'AVIV' });
    // dev: "Urban Supply - GOTCHA..." drew "URBAN SUPPLY -".
    expect(brandMark('Urban Supply - GOTCHA demo store')).toEqual({
      logo: 'URBAN SUPPLY',
      launcher: 'URBAN',
    });
    expect(brandMark('Urban Supply | Shop').logo).toBe('URBAN SUPPLY');
    expect(brandMark('Urban Supply · Tel Aviv').logo).toBe('URBAN SUPPLY');
    expect(brandMark('Shop,').launcher).toBe('SHOP');
    show('appearance');
    // The launcher carries the initial now (design 7; supervisor, 2026-10-14).
    expect(screen.getByTestId('webchat-preview-launcher')).toHaveTextContent(/^A$/);
    // The widget draws its own wordmark from the brand it is booted with.
    expect(booted().brand).toEqual({ name: 'Aviv & Co.', initial: 'A' });
  });

  it('★★ the logo is sized by its longest word, never broken in one; initials when none fits', () => {
    // dev: "URBAN SUPPL / Y" across three lines in the circle. The rules the
    // drawn launcher and pop-up still use; the widget's own logo is the widget's.
    expect(logoFit('AVIV & CO.')).toBe('l');
    expect(logoFit('URBAN SUPPLY')).toBe('m');
    expect(logoFit('LUMIÈRE')).toBe('s');
    expect(logoFit('LUMIÈREPARIS')).toBe('initials');
    expect(initials('Urban Supply - GOTCHA demo store')).toBe('US');
    expect(initials('Aviv & Co.')).toBe('AC');
    expect(initials('Lumièreparis')).toBe('LU');
  });

  it('★ the mark sits ABOVE the cover it overlaps (dev: "URBAN" was under the cover, 4cbbcc0)', () => {
    // jsdom does no layout; Chromium measured it - this holds the rule that fixed it.
    const css = readFileSync(join(__dirname, 'Webchat.module.css'), 'utf8');
    // W2: the disc's row carries it now (the disc is inside it).
    const row = /\n {2}\.logoRow \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(row).toMatch(/position: relative/);
    expect(row).toMatch(/z-index: [1-9]/);
  });

  it('★ a status where a switch would be fills its row (dev: "Show active deals" was narrower)', () => {
    const css = readFileSync(join(__dirname, 'Webchat.module.css'), 'utf8');
    expect(css).toMatch(/\.toggleRow > \[data-unavailable\] \{\s*flex: 1 1 100%;/);
  });

  it('★ the mark’s CSS lets no word break - the sizes above are what keep it inside', () => {
    const css = readFileSync(join(__dirname, 'Webchat.module.css'), 'utf8');
    const logo = /\n {2}\.logo \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(logo).toMatch(/word-break: keep-all/);
    expect(logo).not.toMatch(/anywhere|break-all|break-word/);
  });
});

describe('★★ stage B - the look and "Continue on WhatsApp" (website-widget-v1 §1)', () => {
  const NUMBERS: readonly HandoffNumber[] = [
    { channelId: 'wa1', name: 'Lumière', phone: '+972 54 000 0000', available: true },
    {
      channelId: 'wa2',
      name: 'Old line',
      phone: null,
      available: false,
      reason: 'number_unknown',
    },
    {
      channelId: 'wa3',
      name: 'Off line',
      phone: '+972 3 555 0000',
      available: false,
      reason: 'not_connected',
    },
  ];
  const lastStageB = () => actions.saveWebsiteWidget.mock.calls.at(-1)?.[1];

  it('★ a stage A service: both are drawn unavailable, with why - and never sent', async () => {
    show('appearance');
    // No kind to choose on a service that cannot keep it (W1).
    expect(screen.queryByTestId('webchat-kind')).toBeNull();
    fireEvent.click(screen.getByTestId('webchat-position-left'));
    await pause();
    expect(lastStageB()).toBe(false);
    expect(bodyOfWidget(sentAt())).not.toHaveProperty('ux.look');
    expect(bodyOfWidget(sentAt())).not.toHaveProperty('ux.kind');
    expect(bodyOfWidget(sentAt())).not.toHaveProperty('ux.whatsapp');
  });

  it('★★ W1: the WhatsApp widget, chosen above the tabs - its look, its one usable number, saved together', async () => {
    show('appearance', { numbers: NUMBERS });
    expect(screen.getByTestId('webchat-kind-chat')).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByTestId('webchat-preview-wa')).toBeNull();
    // The Look segment is gone: the kind decides it.
    expect(screen.queryByTestId('webchat-look-whatsapp')).toBeNull();
    fireEvent.click(screen.getByTestId('webchat-kind-whatsapp'));
    // A live change on the customer's site: asked first.
    expect(screen.getByTestId('webchat-kind-ask')).toHaveTextContent(
      'Switch the widget on your site to a WhatsApp widget?',
    );
    fireEvent.click(screen.getByTestId('webchat-kind-ask-yes'));
    const panel = screen.getByTestId('webchat-preview-wa');
    expect(panel).toHaveTextContent('Chat with us');
    expect(panel).toHaveTextContent("Write here and we'll continue on WhatsApp.");
    // W2: the panel holds only the greeting the business wrote (none here) - its
    // pop-up line is the teaser above the green button, never inside the panel.
    expect(panel).not.toHaveTextContent('Hi');
    expect(screen.getByTestId('webchat-preview-bubble')).toHaveTextContent('Hi');
    expect(screen.getByTestId('webchat-preview-launcher')).toHaveAttribute('data-look', 'whatsapp');
    await pause();
    expect(lastStageB()).toBe(true);
    expect(bodyOfWidget(sentAt(), { stageB: true }).ux).toMatchObject({
      kind: 'whatsapp',
      look: 'whatsapp',
      // The only number that can take it: chosen with the kind.
      whatsapp: { enabled: true, channelAccountId: 'wa1', phone: null, phoneHandoff: false },
    });
    expect(screen.getByTestId('webchat-kind-number')).toHaveTextContent('Lumière');
  });

  it('★★ W1: two usable numbers - picked in place; one that cannot be used says why and cannot be picked', async () => {
    const two = [
      ...NUMBERS,
      { channelId: 'wa4', name: 'Second', phone: '+972 50 1', available: true },
    ];
    show('behaviour', { numbers: two });
    fireEvent.click(screen.getByTestId('webchat-kind-whatsapp'));
    // Not saved yet: a WhatsApp widget is never saved without its number.
    await pause();
    expect(actions.saveWebsiteWidget).not.toHaveBeenCalled();
    expect(screen.getByTestId('webchat-kind-number-wa2')).toBeDisabled();
    expect(screen.getByTestId('webchat-kind-numbers')).toHaveTextContent(
      "Its phone number isn't known yet",
    );
    fireEvent.click(screen.getByTestId('webchat-kind-number-wa4'));
    fireEvent.click(screen.getByTestId('webchat-kind-ask-yes'));
    await pause();
    expect(bodyOfWidget(sentAt(), { stageB: true }).ux).toMatchObject({
      kind: 'whatsapp',
      whatsapp: { enabled: true, channelAccountId: 'wa4', phone: null, phoneHandoff: false },
    });
  });

  it('W1: no number that can take it - said, with where to connect one, and the field to type one; nothing saved', async () => {
    show('appearance', { numbers: NUMBERS.filter((n) => !n.available) });
    fireEvent.click(screen.getByTestId('webchat-kind-whatsapp'));
    expect(screen.getByTestId('webchat-kind-no-number')).toHaveTextContent(
      'No WhatsApp number is connected. Type the number customers should write to',
    );
    expect(screen.getByTestId('webchat-kind-phone')).toBeInTheDocument();
    await pause();
    expect(actions.saveWebsiteWidget).not.toHaveBeenCalled();
  });

  it('★★ typed: asked first, then saved as typed - no channel, the number as the route will normalise it', async () => {
    show('appearance', { numbers: [] });
    fireEvent.click(screen.getByTestId('webchat-kind-whatsapp'));
    fireEvent.change(screen.getByTestId('webchat-kind-phone'), {
      target: { value: ' 054-123 4567 ' },
    });
    fireEvent.click(screen.getByTestId('webchat-kind-phone-use'));
    expect(screen.getByTestId('webchat-kind-ask')).toBeInTheDocument();
    await pause();
    expect(actions.saveWebsiteWidget).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('webchat-kind-ask-yes'));
    await pause();
    expect(sentAt().ux.kind).toBe('whatsapp');
    expect(sentAt().ux.whatsapp).toEqual({
      enabled: true,
      channelAccountId: null,
      phone: '054-123 4567',
      phoneHandoff: false,
      mode: null,
      nudgeAfterTurns: null,
    });
  });

  it('★ typed, not a number: said here, nothing asked, nothing saved', async () => {
    show('appearance', { numbers: [] });
    fireEvent.click(screen.getByTestId('webchat-kind-whatsapp'));
    for (const value of ['', 'call me', '12345', '+1 234 567 890 123 456']) {
      fireEvent.change(screen.getByTestId('webchat-kind-phone'), { target: { value } });
      fireEvent.click(screen.getByTestId('webchat-kind-phone-use'));
      expect(screen.getByTestId('webchat-kind-phone-bad')).toHaveTextContent(
        "That isn't a phone number",
      );
      expect(screen.queryByTestId('webchat-kind-ask')).toBeNull();
    }
    await pause();
    expect(actions.saveWebsiteWidget).not.toHaveBeenCalled();
  });

  it('★ with connected numbers, "Another number" is one more choice - and opens the field', () => {
    show('appearance', {
      numbers: [...NUMBERS, { ...NUMBERS[0]!, channelId: 'wa9', name: 'Second' }],
    });
    fireEvent.click(screen.getByTestId('webchat-kind-whatsapp'));
    expect(screen.queryByTestId('webchat-kind-phone')).toBeNull();
    fireEvent.click(screen.getByTestId('webchat-kind-number-typed'));
    expect(screen.getByTestId('webchat-kind-phone')).toBeInTheDocument();
  });

  it('★ a typed number kept: said as the number; a connected one, when there is one, wins', () => {
    const typed = (channelAccountId: string | null) => ({
      ...config,
      ux: {
        ...config.ux,
        kind: 'whatsapp' as const,
        look: 'whatsapp' as const,
        whatsapp: {
          enabled: true,
          channelAccountId,
          phone: '+972541234567',
          phoneHandoff: false,
          mode: null,
          nudgeAfterTurns: null,
        },
      },
    });
    const { unmount } = show('appearance', { numbers: NUMBERS, initial: typed(null) });
    expect(screen.getByTestId('webchat-kind-number')).toHaveTextContent(
      'On WhatsApp with +972541234567',
    );
    unmount();
    show('appearance', { numbers: NUMBERS, initial: typed('wa1') });
    expect(screen.getByTestId('webchat-kind-number')).toHaveTextContent('Lumière');
    expect(screen.getByTestId('webchat-kind-number')).not.toHaveTextContent('+972541234567');
  });

  it('★★ "Another number" over a connected one: sent without the channel - else the connected one would win', async () => {
    const wa = {
      ...config,
      ux: {
        ...config.ux,
        kind: 'whatsapp' as const,
        look: 'whatsapp' as const,
        whatsapp: {
          enabled: true,
          channelAccountId: 'wa1',
          phone: null,
          phoneHandoff: false,
          mode: null,
          nudgeAfterTurns: null,
        },
      },
    };
    show('appearance', { numbers: NUMBERS, initial: wa });
    fireEvent.click(screen.getByTestId('webchat-kind-change-number'));
    fireEvent.click(screen.getByTestId('webchat-kind-number-typed'));
    fireEvent.change(screen.getByTestId('webchat-kind-phone'), {
      target: { value: '052-123 4567' },
    });
    fireEvent.click(screen.getByTestId('webchat-kind-phone-use'));
    fireEvent.click(screen.getByTestId('webchat-kind-ask-yes'));
    await pause();
    expect(sentAt().ux.whatsapp).toEqual({
      enabled: true,
      channelAccountId: null,
      phone: '052-123 4567',
      phoneHandoff: false,
      mode: null,
      nudgeAfterTurns: null,
    });
  });

  it('★ back to WhatsApp with a typed number kept: asked straight away, nothing to pick', () => {
    const chat = {
      ...config,
      ux: {
        ...config.ux,
        kind: 'chat' as const,
        whatsapp: {
          enabled: true,
          channelAccountId: null,
          phone: '+972541234567',
          phoneHandoff: false,
          mode: null,
          nudgeAfterTurns: null,
        },
      },
    };
    show('appearance', { numbers: [], initial: chat });
    fireEvent.click(screen.getByTestId('webchat-kind-whatsapp'));
    expect(screen.getByTestId('webchat-kind-ask')).toBeInTheDocument();
    expect(screen.queryByTestId('webchat-kind-phone')).toBeNull();
  });

  it('★ the route refusing the typed number says so in words', async () => {
    actions.saveWebsiteWidget.mockResolvedValue({ ok: false, reason: 'phone' });
    show('appearance', { numbers: [] });
    fireEvent.click(screen.getByTestId('webchat-kind-whatsapp'));
    fireEvent.change(screen.getByTestId('webchat-kind-phone'), {
      target: { value: '+999 1234 5678' },
    });
    fireEvent.click(screen.getByTestId('webchat-kind-phone-use'));
    fireEvent.click(screen.getByTestId('webchat-kind-ask-yes'));
    await pause();
    expect(screen.getByTestId('webchat-saving')).toHaveTextContent(
      "Not saved: that isn't a phone number WhatsApp can open",
    );
  });

  it('★★ W1: a WhatsApp widget shows only its own settings, in every tab', () => {
    const wa = {
      ...config,
      ux: {
        ...config.ux,
        kind: 'whatsapp' as const,
        look: 'whatsapp' as const,
        whatsapp: {
          enabled: true,
          channelAccountId: 'wa1',
          phone: null,
          phoneHandoff: false,
          mode: null,
          nudgeAfterTurns: null,
        },
      },
    };
    const appearance = show('appearance', { numbers: NUMBERS, initial: wa });
    expect(screen.getByTestId('webchat-wa-look-note')).toBeInTheDocument();
    expect(screen.queryByTestId('webchat-colour')).toBeNull();
    expect(screen.getByTestId('webchat-position')).toBeInTheDocument();
    appearance.unmount();
    const conversation = show('conversation', { numbers: NUMBERS, initial: wa });
    expect(screen.getByTestId('webchat-greeting')).toBeInTheDocument();
    expect(screen.getByTestId('webchat-popup-text')).toHaveTextContent('Line above the button');
    expect(screen.queryByTestId('webchat-name')).toBeNull();
    expect(screen.queryByTestId('webchat-questions')).toBeNull();
    expect(screen.queryByTestId('webchat-employee')).toBeNull();
    expect(screen.queryByTestId('webchat-language')).toBeNull();
    conversation.unmount();
    show('behaviour', { numbers: NUMBERS, initial: wa });
    expect(screen.getByTestId('webchat-popup')).toBeInTheDocument();
    expect(screen.getByTestId('webchat-powered')).toBeInTheDocument();
    expect(screen.queryByTestId('webchat-whatsapp')).toBeNull();
    expect(screen.queryByTestId('webchat-products')).toBeNull();
    expect(screen.queryByTestId('webchat-deals')).toBeNull();
  });

  it('W1: the WhatsApp greeting is saved as the welcome title', async () => {
    const wa = {
      ...config,
      ux: { ...config.ux, kind: 'whatsapp' as const, look: 'whatsapp' as const },
    };
    show('conversation', { numbers: NUMBERS, initial: wa });
    fireEvent.change(screen.getByTestId('webchat-greeting-input'), {
      target: { value: 'Hi there' },
    });
    await pause();
    expect(bodyOfWidget(sentAt(), { stageB: true }).ux.welcome).toMatchObject({
      title: 'Hi there',
    });
  });

  it('W1: the server refusing a WhatsApp widget without a number says so in words', async () => {
    actions.saveWebsiteWidget.mockResolvedValue({ ok: false, reason: 'kindNumber' });
    show('appearance', { numbers: NUMBERS });
    fireEvent.click(screen.getByTestId('webchat-kind-whatsapp'));
    fireEvent.click(screen.getByTestId('webchat-kind-ask-yes'));
    await pause();
    expect(screen.getByTestId('webchat-saving')).toHaveTextContent(
      'a WhatsApp widget needs a number. Choose a connected one or type one.',
    );
  });

  it('★ in the WhatsApp look the main colour and the cover say they are not used - no picker that changes nothing', () => {
    const wa = { ...config, ux: { ...config.ux, look: 'whatsapp' as const } };
    const { unmount } = show('appearance', { numbers: NUMBERS, initial: wa });
    expect(screen.getByTestId('webchat-colour-wa-look')).toHaveTextContent(
      "The WhatsApp look uses WhatsApp's colours",
    );
    expect(screen.getByTestId('webchat-colour-wa-look')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByTestId('webchat-hex')).toBeNull();
    expect(screen.queryAllByRole('radio', { name: /^#/ })).toHaveLength(0);
    expect(screen.getByTestId('webchat-cover-wa-look')).toHaveTextContent(
      'The WhatsApp look shows no cover image',
    );
    unmount();
    // Back in GOTCHA's look, both are what they were.
    show('appearance', { numbers: NUMBERS });
    expect(screen.getByTestId('webchat-swatch-custom')).toBeInTheDocument();
    expect(screen.getByTestId('webchat-cover-replace')).toBeInTheDocument();
  });

  it('the contract: an unknown or absent look is GOTCHA’s; an absent handoff is off', () => {
    const parse = (ux: Record<string, unknown>) =>
      webchatSettingsSchema.parse({
        data: { ...config, ux: { ...config.ux, ...ux } },
      }).data.ux;
    expect(parse({ look: 'neon' }).look).toBe('gotcha');
    const { look: _l, whatsapp: _w, ...stageA } = config.ux;
    expect(webchatSettingsSchema.parse({ data: { ...config, ux: stageA } }).data.ux).toMatchObject({
      look: 'gotcha',
      whatsapp: { enabled: false, channelAccountId: null, phone: null, phoneHandoff: false },
    });
  });
});

describe('★★ W8 (2026-10-14) - "Powered by GOTCHA" is always on, with our logo', () => {
  it('a locked row with the logo - never a switch to turn it off', () => {
    show('behaviour');
    const row = screen.getByTestId('webchat-powered');
    expect(row).toHaveTextContent('Always shown, in both widgets.');
    expect(row.querySelector('input')).toBeNull();
    expect(screen.queryByTestId('webchat-powered-switch')).toBeNull();
    expect(row.querySelector('img')).toHaveAttribute('alt', 'GOTCHA');
    expect(row.querySelector('img')?.getAttribute('src')).toMatch(
      /\/brand\/gotcha-line-dark\.png$/,
    );
  });

  it('★ the body a save sends never carries showPoweredBy - the route refuses false', () => {
    expect(bodyOfConfig(config).appearance).not.toHaveProperty('showPoweredBy');
    expect(
      bodyOfConfig({ ...config, appearance: { ...config.appearance, showPoweredBy: false } })
        .appearance,
    ).not.toHaveProperty('showPoweredBy');
  });

  it('★ the preview shows it with the logo - even if the server ever said false', () => {
    show('appearance', {
      initial: { ...config, appearance: { ...config.appearance, showPoweredBy: false } },
    });
    // The real widget is booted with it on (W8), whatever the server once said.
    expect(booted().appearance.showPoweredBy).toBe(true);
  });
});

describe('★★ W5 (2026-10-14) - the colour: the custom swatch opens the picker; the screen’s eyedropper where there is one', () => {
  it('★ the custom swatch is a control: it opens the square, the hue and the code; a palette colour closes them', () => {
    show('appearance');
    expect(screen.queryByTestId('webchat-picker')).toBeNull();
    fireEvent.click(screen.getByTestId('webchat-swatch-custom'));
    expect(screen.getByTestId('webchat-swatch-custom')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('webchat-hex')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('webchat-swatch-4F7A2E'));
    expect(screen.queryByTestId('webchat-picker')).toBeNull();
  });

  it('a custom colour opens with its picker open', () => {
    show('appearance', {
      initial: { ...config, appearance: { ...config.appearance, primaryColor: '#123456' } },
    });
    expect(screen.getByTestId('webchat-picker')).toBeInTheDocument();
    expect(screen.getByTestId('webchat-swatch-custom')).toHaveAttribute('aria-pressed', 'true');
  });

  it('★★ #RGB is written out to six digits - the route keeps only those', async () => {
    show('appearance');
    fireEvent.click(screen.getByTestId('webchat-swatch-custom'));
    fireEvent.change(screen.getByTestId('webchat-hex'), { target: { value: '#a1c' } });
    await pause();
    expect(sentAt().appearance.primaryColor).toBe('#AA11CC');
  });

  it('★ no eyedropper in a browser without one (Firefox, Safari): never a dead button', () => {
    show('appearance');
    fireEvent.click(screen.getByTestId('webchat-swatch-custom'));
    expect(screen.queryByTestId('webchat-eyedropper')).toBeNull();
  });

  it('★★ where the browser has one: it picks from the screen, and the colour is saved', async () => {
    const open = vi.fn().mockResolvedValue({ sRGBHex: '#3e5c99' });
    vi.stubGlobal(
      'EyeDropper',
      class {
        open = open;
      },
    );
    show('appearance');
    fireEvent.click(screen.getByTestId('webchat-swatch-custom'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('webchat-eyedropper'));
    });
    expect(open).toHaveBeenCalled();
    await pause();
    expect(sentAt().appearance.primaryColor).toBe('#3E5C99');
    vi.unstubAllGlobals();
  });

  it('Esc in the eyedropper (it rejects): nothing changes, nothing said', async () => {
    vi.stubGlobal(
      'EyeDropper',
      class {
        open = () => Promise.reject(new DOMException('cancelled', 'AbortError'));
      },
    );
    show('appearance');
    fireEvent.click(screen.getByTestId('webchat-swatch-custom'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('webchat-eyedropper'));
    });
    await pause();
    expect(actions.saveWebsiteWidget).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe('★★ W1, measured on dev - asked first both ways, and "Continue on WhatsApp" put back', () => {
  const NUMS: readonly HandoffNumber[] = [
    { channelId: 'wa1', name: 'Lumière', phone: '+972 54 000 0000', available: true },
  ];

  it('★★ Cancel: nothing saved, nothing changed', async () => {
    show('appearance', { numbers: NUMS });
    fireEvent.click(screen.getByTestId('webchat-kind-whatsapp'));
    fireEvent.click(screen.getByTestId('webchat-kind-ask-no'));
    await pause();
    expect(actions.saveWebsiteWidget).not.toHaveBeenCalled();
    expect(screen.getByTestId('webchat-kind-chat')).toHaveAttribute('aria-checked', 'true');
  });

  it('★★ back to chat is asked too, and puts back the hand-off as it was before - never the widget’s number', async () => {
    const off = {
      ...config,
      ux: {
        ...config.ux,
        whatsapp: {
          enabled: true,
          channelAccountId: null,
          phone: null,
          phoneHandoff: false,
          mode: null,
          nudgeAfterTurns: null,
        },
      },
    };
    show('appearance', { numbers: NUMS, initial: off });
    fireEvent.click(screen.getByTestId('webchat-kind-whatsapp'));
    fireEvent.click(screen.getByTestId('webchat-kind-ask-yes'));
    await pause();
    fireEvent.click(screen.getByTestId('webchat-kind-chat'));
    expect(screen.getByTestId('webchat-kind-ask')).toHaveTextContent(
      'Switch the widget on your site to a chat widget',
    );
    fireEvent.click(screen.getByTestId('webchat-kind-ask-yes'));
    await pause();
    const last = actions.saveWebsiteWidget.mock.calls.at(-1)![0] as WidgetSettings;
    expect(bodyOfWidget(last, { stageB: true }).ux).toMatchObject({
      kind: 'chat',
      look: 'gotcha',
      whatsapp: { enabled: true, channelAccountId: null, phone: null, phoneHandoff: false },
    });
  });

  it('★ opened on a WhatsApp widget, back to chat: the hand-off is off - no number nobody chose', async () => {
    const wa = {
      ...config,
      ux: {
        ...config.ux,
        kind: 'whatsapp' as const,
        look: 'whatsapp' as const,
        whatsapp: {
          enabled: true,
          channelAccountId: 'wa1',
          phone: null,
          phoneHandoff: false,
          mode: null,
          nudgeAfterTurns: null,
        },
      },
    };
    show('appearance', { numbers: NUMS, initial: wa });
    fireEvent.click(screen.getByTestId('webchat-kind-chat'));
    fireEvent.click(screen.getByTestId('webchat-kind-ask-yes'));
    await pause();
    expect(bodyOfWidget(sentAt(), { stageB: true }).ux).toMatchObject({
      kind: 'chat',
      whatsapp: { enabled: false, channelAccountId: null, phone: null, phoneHandoff: false },
    });
  });

  it('★ "needs a number" is said only while WhatsApp is being chosen - chat clears it', () => {
    show('appearance', { numbers: [] });
    fireEvent.click(screen.getByTestId('webchat-kind-whatsapp'));
    expect(screen.getByTestId('webchat-kind-no-number')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('webchat-kind-chat'));
    expect(screen.queryByTestId('webchat-kind-no-number')).toBeNull();
    expect(screen.queryByTestId('webchat-kind-ask')).toBeNull();
  });
});

describe('W6 (2026-10-14) - the header says what is true at every width and on every workspace', () => {
  it('no platform it may not have, and no side the preview may not be on', () => {
    for (const messages of [channelsMessages, heChannelsMessages]) {
      const line = messages.webchat.subtitle;
      expect(line).not.toMatch(/Shopify/);
      expect(line).not.toMatch(/right|left|מימין|משמאל/i);
    }
  });
});

describe('★★ W3 (2026-10-14) - each image slot says its limits, and refuses what breaks them in words', () => {
  const pick = (testid: string, file: File) =>
    act(async () => {
      fireEvent.change(screen.getByTestId(`${testid}-file`), { target: { files: [file] } });
    });

  it('the logo says its limits; the cover its own', () => {
    show('appearance');
    fireEvent.click(screen.getByTestId('webchat-logo-replace'));
    expect(screen.getByTestId('webchat-logo-limits')).toHaveTextContent(
      'up to 1 MB and 1024×1024 pixels',
    );
    fireEvent.click(screen.getByTestId('webchat-cover-replace'));
    expect(screen.getByTestId('webchat-cover-limits')).toHaveTextContent(
      'up to 3 MB and 2400×1600 pixels',
    );
  });

  it('★★ a file is uploaded as itself, with its slot; its new address is the logo', async () => {
    browser.post.mockResolvedValue({ url: 'https://cdn.gotcha.test/w/logo.png' });
    show('appearance');
    fireEvent.click(screen.getByTestId('webchat-logo-replace'));
    await pick('webchat-logo', new File(['x'], 'logo.png', { type: 'image/png' }));
    const body = browser.post.mock.calls[0]![0].body as FormData;
    expect(body).toBeInstanceOf(FormData);
    expect(body.get('slot')).toBe('logo');
    expect((body.get('file') as File).name).toBe('logo.png');
    await pause();
    expect(sentAt().appearance.logoUrl).toBe('https://cdn.gotcha.test/w/logo.png');
  });

  it('★ not an image, or too heavy: refused before anything is sent', async () => {
    show('appearance');
    fireEvent.click(screen.getByTestId('webchat-logo-replace'));
    await pick('webchat-logo', new File(['<svg/>'], 'a.svg', { type: 'image/svg+xml' }));
    expect(screen.getByTestId('webchat-logo-problem')).toHaveTextContent(
      "That isn't an image we can use",
    );
    await pick(
      'webchat-logo',
      new File([new Uint8Array(1_000_001)], 'big.png', { type: 'image/png' }),
    );
    expect(screen.getByTestId('webchat-logo-problem')).toHaveTextContent(
      'The file is too big: up to 1 MB.',
    );
    expect(browser.post).not.toHaveBeenCalled();
  });

  it('★★ the server’s refusals in words - the pixel size, a Drive file not shared', async () => {
    const { ApiError } = await import('@/api/client/api-error');
    browser.post.mockRejectedValueOnce(
      new ApiError({
        kind: 'validation',
        status: 422,
        code: 'IMAGE_DIMENSIONS_TOO_LARGE',
        maxWidth: 1024,
        maxHeight: 1024,
        width: 1200,
        height: 1200,
      }),
    );
    show('appearance');
    fireEvent.click(screen.getByTestId('webchat-logo-replace'));
    await pick('webchat-logo', new File(['x'], 'l.png', { type: 'image/png' }));
    expect(screen.getByTestId('webchat-logo-problem')).toHaveTextContent(
      'The image is 1200×1200 pixels; this place takes up to 1024×1024.',
    );
    browser.post.mockRejectedValueOnce(
      new ApiError({ kind: 'validation', status: 422, code: 'NOT_AN_IMAGE' }),
    );
    fireEvent.change(screen.getByTestId('webchat-logo-url'), {
      target: { value: 'https://drive.google.com/file/d/x/view' },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('webchat-logo-add'));
    });
    expect(screen.getByTestId('webchat-logo-problem')).toHaveTextContent(
      'must be shared with anyone with the link',
    );
    await pause();
    expect(actions.saveWebsiteWidget).not.toHaveBeenCalled();
  });

  it('Remove clears the image', async () => {
    show('appearance', {
      initial: {
        ...config,
        appearance: { ...config.appearance, logoUrl: 'https://cdn.gotcha.test/l.png' },
      },
    });
    // On the row itself, without opening anything, and named for its slot.
    expect(screen.getByTestId('webchat-logo-remove')).toHaveAccessibleName('Remove the logo');
    fireEvent.click(screen.getByTestId('webchat-logo-remove'));
    await pause();
    expect(sentAt().appearance.logoUrl).toBeNull();
  });
});

describe('★★ W11 (2026-10-14) - Install offers only the platforms connected to GOTCHA', () => {
  const platforms = (shopify: string, woocommerce: string) => [
    { platform: 'shopify', data: shopify, dataErrorCode: null, chat: 'none', stores: [] },
    { platform: 'woocommerce', data: woocommerce, dataErrorCode: null, chat: 'plugin', stores: [] },
  ];

  it('★★ dev’s case: Shopify in error says it needs reconnecting, WooCommerce is offered, the code always', () => {
    show('install', { read: install({ platforms: platforms('error', 'connected') }) });
    expect(screen.getByTestId('webchat-shopify-reconnect')).toHaveTextContent(
      'The connection to Shopify needs reconnecting.',
    );
    expect(screen.queryByTestId('webchat-shopify')).toBeNull();
    expect(screen.getByTestId('webchat-woo')).toBeInTheDocument();
    expect(screen.getByTestId('webchat-snippet')).toBeInTheDocument();
  });

  it('★ not connected, or still connecting: not shown at all', () => {
    show('install', { read: install({ platforms: platforms('not_connected', 'connecting') }) });
    expect(screen.queryByTestId('webchat-shopify')).toBeNull();
    expect(screen.queryByTestId('webchat-shopify-reconnect')).toBeNull();
    expect(screen.queryByTestId('webchat-woo')).toBeNull();
    expect(screen.getByTestId('webchat-snippet')).toBeInTheDocument();
  });

  it('a state it does not know is not offered; an older server (no platforms) offers what it did', () => {
    const { unmount } = show('install', {
      read: install({ platforms: platforms('weird', 'connected') }),
    });
    expect(screen.queryByTestId('webchat-shopify')).toBeNull();
    unmount();
    show('install');
    expect(screen.getByTestId('webchat-shopify')).toBeInTheDocument();
    expect(screen.getByTestId('webchat-woo')).toBeInTheDocument();
  });

  it('Hebrew: the reconnect line', () => {
    const { container } = render(
      <NextIntlClientProvider locale="he" messages={{ channels: heChannelsMessages }}>
        <p>{heChannelsMessages.webchat.install.reconnect}</p>
      </NextIntlClientProvider>,
    );
    expect(container).toHaveTextContent('צריך חיבור מחדש');
  });
});

describe('★ "Right away" is one second (design 7; Omer, 2026-10-14)', () => {
  it('it sends 1, and a stored 0 reads as "right away"', async () => {
    const zero = {
      ...config,
      ux: { ...config.ux, proactive: { ...config.ux.proactive, enabled: true, delaySeconds: 0 } },
    };
    show('behaviour', { initial: zero });
    expect(screen.getByTestId('webchat-when-1')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('webchat-when-1')).toHaveTextContent('Right away');
    fireEvent.click(screen.getByTestId('webchat-when-15'));
    fireEvent.click(screen.getByTestId('webchat-when-1'));
    await pause();
    expect(bodyOfWidget(sentAt()).ux.proactive.delaySeconds).toBe(1);
  });
});

describe('★ dev, 2026-10-14: after an upload, Remove is still there - and the link field has a name', () => {
  it('uploaded: the area closes, the row keeps its own Remove, which clears and saves', async () => {
    browser.post.mockResolvedValue({ url: 'https://cdn.gotcha.test/w/logo.png' });
    show('appearance');
    fireEvent.click(screen.getByTestId('webchat-logo-replace'));
    await act(async () => {
      fireEvent.change(screen.getByTestId('webchat-logo-file'), {
        target: { files: [new File(['x'], 'l.png', { type: 'image/png' })] },
      });
    });
    await pause();
    expect(screen.queryByTestId('webchat-logo-file')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove the logo' }));
    await pause();
    expect(sentAt(1).appearance.logoUrl).toBeNull();
  });

  it('the link field is found by its name', () => {
    show('appearance');
    fireEvent.click(screen.getByTestId('webchat-cover-replace'));
    expect(screen.getByRole('textbox', { name: 'Link to the image' })).toBe(
      screen.getByTestId('webchat-cover-url'),
    );
  });
});

describe('★★ W2 (2026-10-14) - the preview is design 7’s', () => {
  it('★★ the chat widget is the real one, booted on the draft; the pop-up and the button stay on the stage', () => {
    show('appearance');
    const widget = screen.getByTestId('webchat-preview-widget');
    expect(booted().welcome.assistantName).toBe(config.ux.welcome.assistantName);
    expect(booted().welcome.suggestedQuestions).toHaveLength(1);
    // The pop-up and the button sit on the stage, outside the widget.
    expect(widget).not.toContainElement(screen.getByTestId('webchat-preview-bubble'));
    expect(widget).not.toContainElement(screen.getByTestId('webchat-preview-launcher'));
  });

  it('★★ the WhatsApp widget: its greeting in the panel, its line above the green button', () => {
    const wa = {
      ...config,
      ux: {
        ...config.ux,
        kind: 'whatsapp' as const,
        look: 'whatsapp' as const,
        welcome: { ...config.ux.welcome, title: 'Hi! How can we help?' },
      },
    };
    show('conversation', { numbers: [], initial: wa });
    expect(screen.getByTestId('webchat-preview-greeting')).toHaveTextContent(
      'Hi! How can we help?',
    );
    expect(screen.getByTestId('webchat-preview-wa')).toHaveTextContent('Type a message');
    expect(screen.getByTestId('webchat-preview-bubble')).toHaveTextContent(/^Hi✕?$/);
    expect(screen.getByTestId('webchat-preview-launcher')).toHaveAttribute('data-look', 'whatsapp');
  });

  it('a pop-up switched off draws no teaser', () => {
    show('appearance', {
      initial: {
        ...config,
        ux: { ...config.ux, proactive: { ...config.ux.proactive, enabled: false } },
      },
    });
    expect(screen.queryByTestId('webchat-preview-bubble')).toBeNull();
  });
});

describe('★★ the bubble and the pop-up carry the brand, as the live widget does (supervisor, 2026-10-14)', () => {
  it("the brand's initial: a whole grapheme, its first letter or digit (Backend's rule)", () => {
    expect(brandInitial('Urban Supply - GOTCHA Demo')).toBe('U');
    expect(brandInitial('  שָׁלוֹם')).toBe('שָׁ');
    expect(brandInitial('élan')).toBe('É');
    expect(brandInitial('"Urban" Supply')).toBe('U');
    expect(brandInitial('🌿 Leaf & Co')).toBe('L');
    expect(brandInitial('123 Shoes')).toBe('1');
    expect(brandInitial('   ')).toBe('');
  });

  it('text on the main colour: cream on a dark one, ink on a pale one', () => {
    expect(inkOn('#2B2622')).toBe('#FBF8F3');
    expect(inkOn('#f5e6c8')).toBe('#2B2622');
    expect(inkOn('#C96A4B')).toBe('#2B2622');
    expect(inkOn('#3E5C99')).toBe('#FBF8F3');
  });

  it('★ the launcher: the initial, in the ink that reads on the colour, and the online dot', () => {
    show('appearance', {
      initial: { ...config, appearance: { ...config.appearance, primaryColor: '#f5e6c8' } },
    });
    const launcher = screen.getByTestId('webchat-preview-launcher');
    expect(launcher).toHaveTextContent(/^A$/);
    expect(launcher).toHaveStyle({ backgroundColor: '#f5e6c8', color: '#2B2622' });
    expect(launcher.querySelector('span[aria-hidden="true"]')).not.toBeNull();
  });

  it('★ the pop-up: who is writing and that they answer right away, a ✕, then the message', () => {
    show('appearance');
    const bubble = screen.getByTestId('webchat-preview-bubble');
    expect(bubble).toHaveTextContent(/^AAviv assistantreplies right away✕Hi$/);
    expect(screen.getByTestId('webchat-preview-popup-message')).toHaveTextContent(/^Hi$/);
  });

  it('★ one logo (Omer, 2026-10-25): the bubble and the pop-up draw it on white, the initial without one', () => {
    const logo = 'https://dev.gotcha.co.il/api/uploads/widget/logo.png';
    show('appearance', {
      initial: { ...config, appearance: { ...config.appearance, logoUrl: logo } },
    });
    for (const id of ['webchat-preview-launcher', 'webchat-preview-bubble']) {
      const img = screen.getByTestId(id).querySelector('img')!;
      expect(img).toHaveAttribute('src', logo);
      expect(img.parentElement).toHaveAttribute('data-logo');
    }
    expect(screen.getByTestId('webchat-preview-launcher')).not.toHaveTextContent('A');
    // And the real widget is booted with it, for its header and disc.
    expect(
      JSON.parse(screen.getByTestId('webchat-preview-widget').textContent!).appearance.logoUrl,
    ).toBe(logo);
  });

  it('★ "in the customer\'s language": the merchant picks which language to preview, and is told the page decides', () => {
    show('appearance');
    const pick = screen.getByTestId('webchat-preview-language');
    expect(pick).toHaveTextContent('follows the language of the page the customer is on');
    // This screen's language first.
    expect(screen.getByTestId('webchat-preview-language-en')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(booted().appearance).toMatchObject({ language: 'en' });
    fireEvent.click(screen.getByTestId('webchat-preview-language-he'));
    expect(booted().appearance).toMatchObject({ language: 'he' });
  });

  it('a fixed language previews in it, with no choice to make', () => {
    show('appearance', {
      initial: { ...config, appearance: { ...config.appearance, language: 'he' } },
    });
    expect(screen.queryByTestId('webchat-preview-language')).toBeNull();
    expect(booted().appearance).toMatchObject({ language: 'he' });
  });
});

describe("★ our logo at design 7's visible size (dev, 2026-10-14)", () => {
  it('the cropped mark is set at the share of the padded image the mark fills (303 of 768)', () => {
    const css = readFileSync(join(__dirname, 'Webchat.module.css'), 'utf8');
    const rule = (selector: string) =>
      new RegExp(`\\n {2}${selector.replace(/\./g, '\\.')} \\{([^}]*)\\}`).exec(css)?.[1] ?? '';
    const visible = (designPx: number) => `block-size: ${Math.round((designPx * 303) / 768)}px;`;
    expect(rule('.powered .poweredLogo')).toContain(visible(22));
    expect(rule('.waWidget .powered .poweredLogo')).toContain(visible(28));
    expect(rule('.poweredLogo')).toContain(visible(30));
    // The padded image's negative margins have nothing to cancel on a cropped mark.
    expect(css).not.toMatch(/poweredLogo \{[^}]*margin/);
  });
});

describe('★★ W9: products, cart and deals from a WooCommerce store connected to GOTCHA', () => {
  const woo = () =>
    install({
      platforms: [
        { platform: 'woocommerce', data: 'connected', stores: ['https://demo-store.example/'] },
      ],
    });
  const coupon = (over: Record<string, unknown> = {}) => ({
    id: '11',
    code: 'SPRING15',
    amount: '15.00',
    discountType: 'percent',
    expiresAt: null,
    minimumAmount: null,
    status: 'publish',
    usageCount: 0,
    usageLimit: null,
    live: true,
    ...over,
  });
  const openPicker = async () => {
    await act(async () => {
      fireEvent.click(screen.getByTestId('webchat-deals-choose'));
      await vi.advanceTimersByTimeAsync(0);
    });
  };
  beforeEach(() => {
    actions.loadWidgetPromotions.mockReset();
  });
  /** A widget whose merchant turned product cards off. */
  const cardsOff: WebchatConfig = {
    ...config,
    commerce: {
      productMessagingEnabled: false,
      addToCartEnabled: false,
      suggestComplementary: false,
      promotions: { couponIds: [] },
    },
  };

  it('★ a widget that never set product cards shows them on (Omer, 2026-11-24)', () => {
    show('behaviour', { read: woo() });
    expect(screen.getByTestId('webchat-products-switch')).toBeChecked();
    expect(screen.queryByTestId('webchat-cart-unavailable')).toBeNull();
  });

  it("★ the switches are the merchant's: products on is saved; cart waits for products, then saves", async () => {
    show('behaviour', { read: woo(), initial: cardsOff });
    expect(screen.getByTestId('webchat-cart-unavailable')).toHaveTextContent(
      'Turn on Recommend products first',
    );
    fireEvent.click(screen.getByTestId('webchat-products-switch'));
    fireEvent.click(screen.getByTestId('webchat-cart-switch'));
    await pause();
    expect(sentAt().commerce).toEqual({
      productMessagingEnabled: true,
      addToCartEnabled: true,
      suggestComplementary: false,
      promotions: { couponIds: [] },
    });
  });

  it('★ complementary products wait for product cards, then save (Backend f7c36959)', async () => {
    show('behaviour', { read: woo(), initial: cardsOff });
    expect(screen.getByTestId('webchat-complementary-unavailable')).toHaveTextContent(
      'add-ons show as product cards',
    );
    fireEvent.click(screen.getByTestId('webchat-products-switch'));
    fireEvent.click(screen.getByTestId('webchat-complementary-switch'));
    await pause();
    expect(sentAt().commerce).toMatchObject({
      productMessagingEnabled: true,
      suggestComplementary: true,
    });
  });

  it('products off takes the cart with it', async () => {
    const on = {
      ...config,
      commerce: {
        productMessagingEnabled: true,
        addToCartEnabled: true,
        suggestComplementary: false,
        promotions: { couponIds: [] },
      },
    };
    show('behaviour', { read: woo(), initial: on });
    fireEvent.click(screen.getByTestId('webchat-products-switch'));
    await pause();
    expect(sentAt().commerce.productMessagingEnabled).toBe(false);
    expect(sentAt().commerce.addToCartEnabled).toBe(false);
  });

  it("★ deals: the store's coupons, live or why not, chosen in order and saved", async () => {
    actions.loadWidgetPromotions.mockResolvedValue({
      ok: true,
      connected: true,
      coupons: [
        coupon(),
        coupon({
          id: '12',
          code: 'TWENTY',
          amount: '20',
          discountType: 'fixed_cart',
          live: false,
          expiresAt: '2026-01-01T00:00:00.000Z',
        }),
      ],
    });
    show('behaviour', { read: woo() });
    expect(screen.getByTestId('webchat-deals-count')).toHaveTextContent('None chosen');
    await openPicker();
    expect(actions.loadWidgetPromotions).toHaveBeenCalledTimes(1);
    const picker = screen.getByTestId('webchat-deals-picker');
    expect(picker).toHaveTextContent('SPRING15');
    expect(picker).toHaveTextContent('15% off');
    expect(picker).toHaveTextContent('20 off the cart');
    expect(screen.getByTestId('webchat-deal-11-state')).toHaveTextContent(/^Shows now$/);
    expect(screen.getByTestId('webchat-deal-12-state')).toHaveTextContent(/^Not shown: expired$/);
    fireEvent.click(screen.getByTestId('webchat-deal-12'));
    fireEvent.click(screen.getByTestId('webchat-deal-11'));
    await pause();
    expect(sentAt().commerce.promotions.couponIds).toEqual(['12', '11']);
    expect(screen.getByTestId('webchat-deals-count')).toHaveTextContent('2 chosen');
  });

  it('five chosen: no sixth', async () => {
    const five = {
      ...config,
      commerce: {
        productMessagingEnabled: false,
        addToCartEnabled: false,
        suggestComplementary: false,
        promotions: { couponIds: ['1', '2', '3', '4', '5'] },
      },
    };
    actions.loadWidgetPromotions.mockResolvedValue({
      ok: true,
      connected: true,
      coupons: [coupon({ id: '1' }), coupon({ id: '6', code: 'SIX' })],
    });
    show('behaviour', { read: woo(), initial: five });
    await openPicker();
    expect(screen.getByTestId('webchat-deal-1')).toBeEnabled();
    expect(screen.getByTestId('webchat-deal-6')).toBeDisabled();
  });

  it("the store didn't answer: said, with a way to ask again", async () => {
    actions.loadWidgetPromotions.mockResolvedValue({ ok: false, reason: 'unreachable' });
    show('behaviour', { read: woo() });
    await openPicker();
    expect(screen.getByTestId('webchat-deals-problem')).toHaveTextContent(
      "Your store didn't answer.",
    );
    actions.loadWidgetPromotions.mockResolvedValue({
      ok: true,
      connected: true,
      coupons: [coupon()],
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId('webchat-deals-picker')).toHaveTextContent('SPRING15');
  });

  it('a Shopify shop that sells keeps its "On in Shopify"; the deals are still Woo\'s', () => {
    show('behaviour', {
      read: install({
        shopify: [shop()],
        platforms: [{ platform: 'woocommerce', data: 'connected', stores: [] }],
      }),
    });
    expect(screen.getByTestId('webchat-products-on')).toBeInTheDocument();
    expect(screen.getByTestId('webchat-deals-choose')).toBeInTheDocument();
  });

  it('★ supervisor on dev: free shipping in words, a fixed amount in the store currency', async () => {
    actions.loadWidgetPromotions.mockResolvedValue({
      ok: true,
      connected: true,
      currency: 'ILS',
      coupons: [
        coupon({
          id: '21',
          code: 'freeship',
          amount: '0',
          discountType: 'fixed_cart',
          freeShipping: true,
        }),
        coupon({ id: '22', code: 'TWENTY', amount: '20', discountType: 'fixed_cart' }),
        coupon({
          id: '23',
          code: 'TENSHIP',
          amount: '10',
          discountType: 'percent',
          freeShipping: true,
        }),
      ],
    });
    show('behaviour', { read: woo() });
    await openPicker();
    const picker = screen.getByTestId('webchat-deals-picker');
    expect(picker).toHaveTextContent('freeship');
    // No "0 off the cart": free shipping alone.
    const freeship = screen.getByTestId('webchat-deal-21').closest('label');
    expect(freeship).toHaveTextContent('Free shipping');
    expect(freeship).not.toHaveTextContent('off');
    expect(screen.getByTestId('webchat-deal-22').closest('label')).toHaveTextContent(
      '₪20.00 off the cart',
    );
    expect(screen.getByTestId('webchat-deal-23').closest('label')).toHaveTextContent(
      '10% off · Free shipping',
    );
  });

  it("★ a customer's personal coupon: never offered, said why; one chosen before can be unchosen", async () => {
    const chosen = {
      ...config,
      commerce: {
        productMessagingEnabled: false,
        addToCartEnabled: false,
        suggestComplementary: false,
        promotions: { couponIds: ['31'] },
      },
    };
    actions.loadWidgetPromotions.mockResolvedValue({
      ok: true,
      connected: true,
      currency: 'ILS',
      coupons: [
        coupon({ id: '30', code: 'credit575', personal: true, live: false }),
        coupon({ id: '31', code: 'old-credit', personal: true, live: false }),
      ],
    });
    show('behaviour', { read: woo(), initial: chosen });
    await openPicker();
    expect(screen.getByTestId('webchat-deal-30')).toBeDisabled();
    expect(screen.getByTestId('webchat-deal-30-state')).toHaveTextContent(
      "A customer's personal coupon, not shown as a deal",
    );
    expect(screen.getByTestId('webchat-deal-31')).toBeEnabled();
    fireEvent.click(screen.getByTestId('webchat-deal-31'));
    await pause();
    expect(sentAt().commerce.promotions.couponIds).toEqual([]);
  });

  it('a save the server refuses for a personal coupon says so', async () => {
    actions.saveWebsiteWidget.mockResolvedValue({ ok: false, reason: 'couponPersonal' });
    show('behaviour', { read: woo() });
    fireEvent.click(screen.getByTestId('webchat-products-switch'));
    await pause();
    expect(screen.getByTestId('webchat-saving')).toHaveTextContent(
      "Not saved: a customer's personal coupon can't be a deal. Uncheck it.",
    );
  });

  it('no store connected: no switch, no picker', () => {
    show('behaviour', {
      read: install({ platforms: [{ platform: 'woocommerce', data: 'error', stores: [] }] }),
    });
    expect(screen.queryByTestId('webchat-products-switch')).toBeNull();
    expect(screen.queryByTestId('webchat-deals-choose')).toBeNull();
    expect(screen.getByTestId('webchat-deals-unavailable')).toBeInTheDocument();
  });
});

describe('★★ the launcher placed by hand keeps its place (08.12)', () => {
  // A widget whose launcher was set by hand in its stored settings: its own phone side and distances.
  const placed = webchatSettingsSchema.parse({
    data: {
      ...config,
      ux: {
        ...config.ux,
        launcher: {
          position: 'right',
          mobilePosition: 'left',
          offsetSide: 40,
          offsetBottom: 90,
          mobileOffsetSide: 10,
          mobileOffsetBottom: 120,
        },
      },
    },
  }).data;

  it('★★ an unrelated change saves the hand-set side and distances as they were', async () => {
    show('appearance', { initial: placed });
    fireEvent.click(screen.getByTestId('webchat-swatch-4F7A2E'));
    await pause();
    expect(sentAt().ux.launcher).toMatchObject({
      position: 'right',
      mobilePosition: 'left',
      offsetSide: 40,
      offsetBottom: 90,
      mobileOffsetSide: 10,
      mobileOffsetBottom: 120,
    });
    expect(bodyOfWidget(sentAt()).ux.launcher).toMatchObject({
      position: 'right',
      mobilePosition: 'left',
      offsetSide: 40,
      offsetBottom: 90,
      mobileOffsetSide: 10,
      mobileOffsetBottom: 120,
    });
  });

  it('★ the phone has its own side: pressing it moves only the phone', async () => {
    show('appearance');
    expect(screen.getByTestId('webchat-mobile-position-right')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    fireEvent.click(screen.getByTestId('webchat-mobile-position-left'));
    await pause();
    expect(sentAt().ux.launcher).toMatchObject({ position: 'right', mobilePosition: 'left' });
  });

  it('★ never set: the phone follows the computer, as before', async () => {
    show('appearance');
    fireEvent.click(screen.getByTestId('webchat-position-left'));
    expect(screen.getByTestId('webchat-mobile-position-left')).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await pause();
    // Unset stays unset in the settings; the body sent says the computer's side, as it always did.
    expect(sentAt().ux.launcher.mobilePosition).toBeUndefined();
    expect(bodyOfWidget(sentAt()).ux.launcher).toMatchObject({
      position: 'left',
      mobilePosition: 'left',
    });
  });

  it('★ set: moving the computer does not move the phone', async () => {
    show('appearance', { initial: placed });
    fireEvent.click(screen.getByTestId('webchat-position-left'));
    await pause();
    expect(sentAt().ux.launcher).toMatchObject({ position: 'left', mobilePosition: 'left' });
    fireEvent.click(screen.getByTestId('webchat-position-right'));
    await pause();
    expect(sentAt(1).ux.launcher).toMatchObject({ position: 'right', mobilePosition: 'left' });
  });

  it('★★ the preview places the launcher as set, on a computer and on a phone, live', () => {
    show('appearance', { initial: placed });
    const stage = screen.getByTestId('webchat-preview-stage');
    expect(stage).toHaveAttribute('data-side', 'right');
    expect(stage.style.getPropertyValue('--place-side')).toBe('40px');
    expect(stage.style.getPropertyValue('--place-bottom')).toBe('90px');
    fireEvent.click(screen.getByTestId('webchat-preview-device-mobile'));
    expect(stage).toHaveAttribute('data-side', 'left');
    expect(stage.style.getPropertyValue('--place-side')).toBe('10px');
    expect(stage.style.getPropertyValue('--place-bottom')).toBe('120px');
    // A distance typed moves it at once, before the save.
    fireEvent.change(screen.getByTestId('webchat-place-bottom-mobile'), {
      target: { value: '60' },
    });
    expect(stage.style.getPropertyValue('--place-bottom')).toBe('60px');
  });
});

describe('★★ the launcher size (Omer, 08.12)', () => {
  const sized = (size: unknown) =>
    webchatSettingsSchema.parse({
      data: { ...config, ux: { ...config.ux, launcher: { position: 'right', size } } },
    }).data;
  const checked = () =>
    ['small', 'medium', 'large'].filter(
      (n) => screen.getByTestId(`webchat-size-${n}`).getAttribute('aria-checked') === 'true',
    );

  it.each([
    ['never chosen (null)', null, ['medium']],
    ['the old default 48', 48, ['medium']],
    ['small', 50, ['small']],
    ['a stored 56', 56, ['medium']],
    ['large', 64, ['large']],
    ['a stored 60', 60, []],
  ])('★ %s: %s reads as %o', (_, size, names) => {
    show('appearance', { initial: sized(size) });
    expect(checked()).toEqual(names);
  });

  it('★ a size from the old editor says what it is, and an unrelated save keeps it', async () => {
    show('appearance', { initial: sized(67) });
    expect(screen.getByTestId('webchat-size-own')).toHaveTextContent('Set earlier: 67px');
    fireEvent.click(screen.getByTestId('webchat-swatch-4F7A2E'));
    await pause();
    expect(bodyOfWidget(sentAt()).ux.launcher.size).toBe(67);
  });

  it('★ one of the three: no note', () => {
    show('appearance', { initial: sized(null) });
    expect(screen.queryByTestId('webchat-size-own')).toBeNull();
  });

  it('★★ an older server sends no size: a save sends none (the stored value is kept)', async () => {
    show('appearance');
    fireEvent.click(screen.getByTestId('webchat-swatch-4F7A2E'));
    await pause();
    expect(bodyOfWidget(sentAt()).ux.launcher).not.toHaveProperty('size');
  });

  it.each([
    ['small', 50],
    ['medium', null],
    ['large', 64],
  ])('★★ %s saves %s', async (name, size) => {
    show('appearance', { initial: sized(60) });
    fireEvent.click(screen.getByTestId(`webchat-size-${name}`));
    await pause();
    expect(bodyOfWidget(sentAt()).ux.launcher.size).toBe(size);
    expect(checked()).toEqual([name]);
  });

  it('★ the preview draws the chosen size to its own scale (56 at 46)', () => {
    show('appearance', { initial: sized(null) });
    const stage = screen.getByTestId('webchat-preview-stage');
    expect(stage.style.getPropertyValue('--place-size')).toBe('46px');
    fireEvent.click(screen.getByTestId('webchat-size-large'));
    expect(stage.style.getPropertyValue('--place-size')).toBe('53px');
  });
});

describe('★★ "Talk to a person" is back, and it is Channels\' own hand-over (Omer, 09.12)', () => {
  const handover = (mode: 'inbox' | 'message' | 'none', withNone = false): WebchatHandover => ({
    accountId: 'web1',
    handover: {
      mode,
      message: null,
      whatsappAvailable: false,
      availableModes: withNone ? ['inbox', 'message', 'none'] : ['inbox', 'message'],
    },
  });
  const switchOf = () => screen.getByTestId('webchat-human-switch') as HTMLInputElement;
  const flip = async () => {
    fireEvent.click(switchOf());
    await pause();
  };

  it('no hand-over read: no switch, never a value nobody sent', () => {
    show('behaviour', { handover: null });
    expect(screen.queryByTestId('webchat-human')).toBeNull();
  });

  it.each([
    ['inbox', true],
    ['message', true],
    ['none', false],
  ] as const)('Channels says %s: the switch reads %s', (mode, on) => {
    show('behaviour', { handover: handover(mode) });
    expect(switchOf().checked).toBe(on);
  });

  it('on: Channels\' hand-over is saved first ("inbox"), then the widget sends it to every shop', async () => {
    handoverActions.setChannelHandover.mockResolvedValue({
      ok: true,
      handover: handover('inbox').handover,
    });
    show('behaviour', { handover: handover('none') });
    await flip();
    expect(handoverActions.setChannelHandover).toHaveBeenCalledWith('web1', 'inbox');
    expect(sentAt().handoff).toEqual({ allowHumanHandoff: true });
    expect(switchOf().checked).toBe(true);
  });

  it('off where the server offers "none": saved as "none", and the widget follows', async () => {
    handoverActions.setChannelHandover.mockResolvedValue({
      ok: true,
      handover: handover('none', true).handover,
    });
    show('behaviour', { handover: handover('inbox', true) });
    await flip();
    expect(handoverActions.setChannelHandover).toHaveBeenCalledWith('web1', 'none');
    expect(sentAt().handoff).toEqual({ allowHumanHandoff: false });
    expect(switchOf().checked).toBe(false);
  });

  it('off while "none" is not live: refused in Channels\' words, nothing sent anywhere, the switch stays on', async () => {
    show('behaviour', { handover: handover('inbox') });
    await flip();
    expect(handoverActions.setChannelHandover).not.toHaveBeenCalled();
    expect(actions.saveWebsiteWidget).not.toHaveBeenCalled();
    expect(screen.getByTestId('webchat-human-problem')).toHaveTextContent(
      'This option isn’t available for this channel yet.',
    );
    expect(switchOf().checked).toBe(true);
  });

  it('Channels refuses (not an admin): said, the widget is not saved, the switch is unchanged', async () => {
    handoverActions.setChannelHandover.mockResolvedValue({ ok: false, reason: 'forbidden' });
    show('behaviour', { handover: handover('none') });
    await flip();
    expect(screen.getByTestId('webchat-human-problem')).toHaveTextContent(
      'Only admins can change this.',
    );
    expect(actions.saveWebsiteWidget).not.toHaveBeenCalled();
    expect(switchOf().checked).toBe(false);
  });

  it('a WhatsApp widget: no switch', () => {
    show('behaviour', {
      handover: handover('inbox'),
      initial: { ...config, ux: { ...config.ux, kind: 'whatsapp', look: 'whatsapp' } },
    });
    expect(screen.queryByTestId('webchat-human')).toBeNull();
  });
});
