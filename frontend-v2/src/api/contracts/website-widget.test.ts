import { describe, expect, it } from 'vitest';

import {
  bodyOfWidget,
  previewSite,
  widgetInstallSchema,
  widgetSettingsSchema,
} from './website-widget';

/** The settings as the route keeps them, the least of them. */
const read = (ux: Record<string, unknown> = {}) =>
  widgetSettingsSchema.parse({
    appearance: { primaryColor: '#121212', logoUrl: null, language: 'auto', showPoweredBy: true },
    ux: {
      welcome: { assistantName: 'Noa', suggestedQuestions: [] },
      launcher: { position: 'right' },
      hero: { mediaType: 'none', mediaUrl: null },
      proactive: { enabled: false, trigger: 'time_on_page', delaySeconds: 5, message: '' },
      ...ux,
    },
  });

describe('★★ W1 - the widget’s kind, and the WhatsApp greeting (Backend 2a2ab2af)', () => {
  it('kind read as sent; absent or unknown is chat', () => {
    expect(read({ kind: 'whatsapp' }).ux.kind).toBe('whatsapp');
    expect(read().ux.kind).toBe('chat');
    expect(read({ kind: 'sms' }).ux.kind).toBe('chat');
  });

  it('the welcome title (the WhatsApp greeting) is read, and absent is empty', () => {
    expect(
      read({ welcome: { title: 'Hi!', assistantName: 'Noa', suggestedQuestions: [] } }).ux.welcome
        .title,
    ).toBe('Hi!');
    expect(read().ux.welcome.title).toBe('');
  });

  it('★ the kind is sent only to a service that keeps it (stage B); the title always', () => {
    const settings = read({ kind: 'whatsapp' });
    expect(bodyOfWidget(settings, { stageB: true }).ux).toMatchObject({ kind: 'whatsapp' });
    expect(bodyOfWidget(settings).ux).not.toHaveProperty('kind');
    expect(bodyOfWidget(settings).ux.welcome).toHaveProperty('title', '');
  });
});

describe("★ the preview's address: a connected store, else the website, else where the code was seen (supervisor, dev 2026-10-14)", () => {
  const install = (platforms: unknown, lastHost: string | null = 'seen.example') =>
    widgetInstallSchema.parse({
      data: {
        code: {
          widgetId: 'w',
          snippet: '',
          status: 'live',
          firstSeenAt: null,
          lastSeenAt: null,
          lastHost,
        },
        shopify: [
          {
            channelId: 'c',
            shopDomain: 'urban-supply-gotcha-demo.myshopify.com',
            status: 'active',
            embedLive: false,
            lastHeartbeatAt: null,
          },
        ],
        platforms,
      },
    }).data;

  it("dev's case: Shopify in error is not the address; the connected Woo store is", () => {
    const read = install([
      { platform: 'shopify', data: 'error', stores: ['urban-supply-gotcha-demo.myshopify.com'] },
      { platform: 'woocommerce', data: 'connected', stores: ['https://demo-store.28042000.xyz/'] },
    ]);
    expect(previewSite(read, 'urban.example')).toBe('demo-store.28042000.xyz');
  });

  it('no store connected: the workspace website, as a host', () => {
    const read = install([{ platform: 'shopify', data: 'not_connected', stores: [] }]);
    expect(previewSite(read, ' https://www.urban.example/shop ')).toBe('www.urban.example');
    expect(previewSite(read, 'urban.example')).toBe('urban.example');
  });

  it('neither: where the code was last seen; nothing at all: nothing', () => {
    expect(previewSite(install([]), null)).toBe('seen.example');
    expect(previewSite(install([], null), null)).toBeNull();
    expect(previewSite(null, null)).toBeNull();
  });

  it('a connected platform whose store list is missing or empty falls through', () => {
    const read = install([{ platform: 'woocommerce', data: 'connected' }]);
    expect(read.platforms![0]!.stores).toEqual([]);
    expect(previewSite(read, 'urban.example')).toBe('urban.example');
  });
});

describe('★★ the WhatsApp number: connected, or typed (Omer, 2026-11-02)', () => {
  it('a typed number is read as kept; a service without it reads none', () => {
    const typed = read({
      whatsapp: { enabled: true, channelAccountId: null, phone: '+972541234567' },
    });
    expect(typed.ux.whatsapp).toEqual({
      enabled: true,
      channelAccountId: null,
      phone: '+972541234567',
      phoneHandoff: false,
      mode: null,
      nudgeAfterTurns: null,
    });
    expect(
      read({ whatsapp: { enabled: true, channelAccountId: 'wa1' } }).ux.whatsapp.phone,
    ).toBeNull();
    expect(read().ux.whatsapp.phone).toBeNull();
  });

  it('★ sent with the channel to a stage B service, the typed number beside it', () => {
    const settings = read({
      kind: 'whatsapp',
      whatsapp: { enabled: true, channelAccountId: 'wa1', phone: '+972541234567' },
    });
    expect(bodyOfWidget(settings, { stageB: true }).ux).toMatchObject({
      whatsapp: { enabled: true, channelAccountId: 'wa1', phone: '+972541234567' },
    });
  });
});

describe('★ product cards are on unless the widget turned them off (Omer, 2026-11-24)', () => {
  it('no commerce block: cards on, add to cart and add-ons off', () => {
    expect(read().commerce).toMatchObject({
      productMessagingEnabled: true,
      addToCartEnabled: false,
      suggestComplementary: false,
    });
  });

  it('a block whose cards value is missing or not a yes/no: on', () => {
    const base = { addToCartEnabled: false, promotions: { couponIds: [] } };
    for (const productMessagingEnabled of [undefined, null, 'yes', 1]) {
      const parsed = widgetSettingsSchema.parse({
        ...read(),
        commerce: { ...base, productMessagingEnabled },
      });
      expect(parsed.commerce.productMessagingEnabled).toBe(true);
    }
  });

  it('an explicit off stays off', () => {
    const parsed = widgetSettingsSchema.parse({
      ...read(),
      commerce: {
        productMessagingEnabled: false,
        addToCartEnabled: false,
        promotions: { couponIds: [] },
      },
    });
    expect(parsed.commerce.productMessagingEnabled).toBe(false);
  });
});

describe('★★ night item 5 - a word when something is added to the cart (Backend 9f8cea75e)', () => {
  it('★ absent, malformed or not a boolean: off', () => {
    expect(read().ux.cartNudge).toEqual({ enabled: false });
    expect(read({ cartNudge: 'yes' }).ux.cartNudge).toEqual({ enabled: false });
    expect(read({ cartNudge: { enabled: 'true' } }).ux.cartNudge).toEqual({ enabled: false });
  });
  it('read as stored', () => {
    expect(read({ cartNudge: { enabled: true } }).ux.cartNudge).toEqual({ enabled: true });
  });
  it('★ always sent, on or off, to either service: an older one drops it', () => {
    expect(bodyOfWidget(read({ cartNudge: { enabled: true } })).ux.cartNudge).toEqual({
      enabled: true,
    });
    expect(bodyOfWidget(read(), { stageB: true }).ux.cartNudge).toEqual({ enabled: false });
  });
});
