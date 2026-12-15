import { describe, expect, it } from 'vitest';

import enCustomers from '@/i18n/messages/en/customers.json';
import heCustomers from '@/i18n/messages/he/customers.json';

import { unnamedFor } from './CustomerWho';

/** The real catalogue, read by key path - so a renamed key fails here, not on screen. */
const translator =
  (messages: Record<string, unknown>) =>
  (key: string): string => {
    const value = key
      .split('.')
      .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], messages);
    if (typeof value !== 'string') throw new Error(`missing ${key}`);
    return value;
  };

describe('★★ a nameless website visitor reads "Website visitor" - the list’s own word (14.12)', () => {
  it('★★ WEBCHAT, in both languages', () => {
    expect(unnamedFor('WEBCHAT', 'Someone', translator(enCustomers))).toBe('Website visitor');
    expect(unnamedFor('WEBCHAT', 'מישהו', translator(heCustomers))).toBe('מבקר/ת באתר');
  });

  it('★ Shopify live chat has its own word', () => {
    expect(unnamedFor('SHOPIFY_LIVE_CHAT', 'Someone', translator(heCustomers))).toBe(
      heCustomers.list.generic.SHOPIFY_LIVE_CHAT,
    );
  });

  it('★ anyone else is the caller’s "Someone"', () => {
    expect(unnamedFor('WHATSAPP', 'Someone', translator(enCustomers))).toBe('Someone');
    expect(unnamedFor(null, 'Someone', translator(enCustomers))).toBe('Someone');
  });
});
