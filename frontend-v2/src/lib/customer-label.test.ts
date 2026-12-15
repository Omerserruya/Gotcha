import { describe, expect, it } from 'vitest';

import { customerLabel, customerLabelText, phoneForReading } from './customer-label';

/*
 * Prod 2026-11-17: ~2,676 conversations with no `customerName` read "Someone"
 * in the list and on the phone, while the alerts showed the handle. One chain.
 */
describe('★★ a phone handle, as a person reads it', () => {
  it.each([
    ['972521234567', '052-123-4567'],
    ['+972521234567', '052-123-4567'],
    ['0521234567', '052-123-4567'],
    ['97231234567', '03-123-4567'],
    ['972771234567', '077-123-4567'],
  ])('Israel: %s → %s', (handle, read) => {
    expect(phoneForReading('WHATSAPP', handle)).toBe(read);
  });

  it('another country keeps its digits as one run, with a plus', () => {
    expect(phoneForReading('WHATSAPP', '15551234567')).toBe('+15551234567');
    expect(phoneForReading('WHATSAPP', '447911123456')).toBe('+447911123456');
  });

  it('another channel’s handle is shown as it came', () => {
    expect(phoneForReading('INSTAGRAM', '17841400000000000')).toBe('17841400000000000');
    expect(phoneForReading('MESSENGER', '972521234567')).toBe('972521234567');
    expect(phoneForReading(null, '972521234567')).toBe('972521234567');
  });

  it('a WhatsApp handle that is not a phone is not reshaped', () => {
    expect(phoneForReading('WHATSAPP', 'wa-group-1')).toBe('wa-group-1');
    expect(phoneForReading('whatsapp', '1234')).toBe('1234');
  });
});

describe('★★ the chain: name → handle → nothing', () => {
  it('a name wins', () => {
    expect(
      customerLabel({
        customerName: ' דנה ',
        customerExternalId: '972521234567',
        channel: 'WHATSAPP',
      }),
    ).toEqual({ kind: 'name', name: 'דנה' });
  });

  it('no name: the handle, formatted', () => {
    expect(
      customerLabel({
        customerName: null,
        customerExternalId: '972521234567',
        channel: 'WHATSAPP',
      }),
    ).toEqual({ kind: 'handle', handle: '052-123-4567' });
    expect(
      customerLabel({
        customerName: '   ',
        customerExternalId: '972521234567',
        channel: 'WHATSAPP',
      }),
    ).toEqual({ kind: 'handle', handle: '052-123-4567' });
  });

  it('a stored name that is only the digits is a handle', () => {
    expect(
      customerLabel({
        customerName: '972521234567',
        customerExternalId: null,
        channel: 'WHATSAPP',
      }),
    ).toEqual({ kind: 'handle', handle: '052-123-4567' });
  });

  it('a stored shopper is still a name (PersonName words it)', () => {
    const shopper = 'Shopper on demo.myshopify.com';
    expect(customerLabel({ customerName: shopper, channel: 'SHOPIFY_LIVE_CHAT' })).toEqual({
      kind: 'name',
      name: shopper,
    });
  });

  it('an Instagram handle as it came', () => {
    expect(customerLabelText({ customerExternalId: 'igsid-42', channel: 'INSTAGRAM' })).toBe(
      'igsid-42',
    );
  });

  it('neither: null, and only then the caller says "Someone"', () => {
    expect(
      customerLabel({ customerName: null, customerExternalId: null, channel: 'WHATSAPP' }),
    ).toBeNull();
    expect(
      customerLabel({ customerName: '', customerExternalId: ' ', channel: 'WHATSAPP' }),
    ).toBeNull();
    expect(customerLabelText({})).toBeNull();
  });
});

describe('★★ a website visitor with no name is unnamed - never their session id (14.12)', () => {
  it('★★ WEBCHAT: no name, a sess_ id - nothing to show, the caller says "Someone"', () => {
    const row = { customerName: null, customerExternalId: 'sess_02c83bc6f00d', channel: 'WEBCHAT' };
    expect(customerLabel(row)).toBeNull();
    expect(customerLabelText(row)).toBeNull();
  });

  it('★ Shopify live chat is the same', () => {
    expect(
      customerLabel({
        customerName: '',
        customerExternalId: 'sess_x',
        channel: 'SHOPIFY_LIVE_CHAT',
      }),
    ).toBeNull();
  });

  it('★ a visitor who gave a name is named', () => {
    expect(
      customerLabel({ customerName: 'Dana', customerExternalId: 'sess_x', channel: 'WEBCHAT' }),
    ).toEqual({ kind: 'name', name: 'Dana' });
  });

  it('★ a phone channel still falls back to its number', () => {
    expect(
      customerLabel({
        customerName: null,
        customerExternalId: '972521234567',
        channel: 'WHATSAPP',
      }),
    ).toEqual({ kind: 'handle', handle: '052-123-4567' });
  });
});

describe('★ visitorChannel: which nameless people are website visitors', () => {
  it('website and store chat, any case; nothing else', async () => {
    const { visitorChannel } = await import('./customer-label');
    expect(visitorChannel('WEBCHAT')).toBe('WEBCHAT');
    expect(visitorChannel('shopify_live_chat')).toBe('SHOPIFY_LIVE_CHAT');
    expect(visitorChannel('WHATSAPP')).toBeNull();
    expect(visitorChannel(null)).toBeNull();
  });
});

describe('★★ Backend’s old words for nobody are no name (dev walk 2, 14.12)', () => {
  it('★ "Visitor from <host>" and "Website Visitor", any case and spacing; nothing else', async () => {
    const { isPlaceholderName, realName } = await import('./customer-label');
    expect(isPlaceholderName('Visitor from 127.0.0.1')).toBe(true);
    expect(isPlaceholderName('  visitor from shop.example.com ')).toBe(true);
    expect(isPlaceholderName('Website Visitor')).toBe(true);
    expect(isPlaceholderName('Visitor')).toBe(false);
    expect(isPlaceholderName('Dana from the shop')).toBe(false);
    expect(isPlaceholderName(null)).toBe(false);
    expect(realName('Visitor from x.com')).toBeNull();
    expect(realName(' Dana ')).toBe(' Dana ');
  });

  it('★★ an external id is shown, except a website or store chat’s', async () => {
    const { shownExternalId } = await import('./customer-label');
    expect(shownExternalId('WEBCHAT', 'sess_abc')).toBeNull();
    expect(shownExternalId('shopify_live_chat', 'sess_abc')).toBeNull();
    expect(shownExternalId('WHATSAPP', '972521234567')).toBe('972521234567');
    expect(shownExternalId('INSTAGRAM', '  ')).toBeNull();
  });
});
