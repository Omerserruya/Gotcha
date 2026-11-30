import { render, screen } from '@testing-library/react';
import { createFormatter, createTranslator, NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { integrationSchema, isQuotaExceeded, type Integration } from '@/api/contracts/integrations';
import messages from '@/i18n/messages/en/capabilities.json';
import common from '@/i18n/messages/en/common.json';
import heMessages from '@/i18n/messages/he/capabilities.json';
import heCommon from '@/i18n/messages/he/common.json';

/**
 * ★★ A connection paused at its provider's plan limit (Omer, 30.11; Backend:
 * `lastErrorCode` QUOTA_EXCEEDED, status still CONNECTED): its card says so
 * in Omer's words, never "reconnect" and never the provider's English.
 */

const locale = vi.hoisted(() => ({ value: 'en' as 'en' | 'he' }));
const words = () =>
  locale.value === 'en'
    ? { capabilities: messages, common }
    : { capabilities: heMessages, common: heCommon };
vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: 'capabilities') =>
    createTranslator({
      locale: locale.value,
      messages: words() as { capabilities: typeof messages; common: typeof common },
      namespace,
    }),
  getFormatter: async () => createFormatter({ locale: locale.value }),
}));
vi.mock('@/i18n/navigation', () => ({
  Link: ({ children, ...rest }: { children: ReactNode; href: unknown }) => (
    <a {...rest} href="#">
      {children}
    </a>
  ),
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => '/studio/capabilities',
}));
vi.mock('./connect-actions', () => ({
  disconnectSystem: vi.fn(async () => {
    throw new Error('a test must never disconnect for real');
  }),
}));

import { IntegrationRail } from './IntegrationRail';
import { SystemHead } from './SystemHead';

const ENGLISH = "The system's plan usage limit is used up.";
const airtable = (connection: Record<string, unknown> = {}): Integration =>
  integrationSchema.parse({
    id: 'i-airtable',
    slug: 'airtable',
    name: 'Airtable',
    category: 'Productivity',
    tenantConnection: {
      id: 'c1',
      status: 'CONNECTED',
      lastError: ENGLISH,
      lastErrorCode: 'QUOTA_EXCEEDED',
      lastTestedAt: '2026-11-30T18:00:00Z',
      ...connection,
    },
  });

describe('★★ isQuotaExceeded', () => {
  it.each([
    ['the code, connected', {}, true],
    ['the code, padded', { lastErrorCode: ' QUOTA_EXCEEDED ' }, true],
    ['the code on an ERROR row', { status: 'ERROR' }, true],
    ['disconnected: not in use, no alert', { status: 'DISCONNECTED' }, false],
    ['another code', { lastErrorCode: 'SHOPIFY_APP_UNINSTALLED' }, false],
    ['cleared by a success', { lastError: null, lastErrorCode: null }, false],
    ['the English alone is no code', { lastErrorCode: undefined }, false],
  ])('%s', (_, connection, expected) => {
    expect(isQuotaExceeded(airtable(connection).tenantConnection)).toBe(expected);
  });
  it('no connection', () => {
    expect(isQuotaExceeded(null)).toBe(false);
    expect(isQuotaExceeded(undefined)).toBe(false);
  });
});

describe('★★ the system header says it is paused, and how to unpause it', () => {
  it('★★ in Omer’s words with the name; never reconnect, never the English', async () => {
    locale.value = 'en';
    render(await SystemHead({ integration: airtable(), capabilities: [], usage: null }));
    expect(screen.getByTestId('system-quota')).toHaveTextContent(
      'Airtable has reached your plan’s usage limit, so it’s paused. You can upgrade the plan with Airtable.',
    );
    expect(screen.queryByTestId('system-error')).toBeNull();
    expect(screen.getByTestId('system-head')).not.toHaveTextContent(/reconnect|used up/i);
  });

  it('★ in Hebrew', async () => {
    locale.value = 'he';
    render(await SystemHead({ integration: airtable(), capabilities: [], usage: null }));
    expect(screen.getByTestId('system-quota')).toHaveTextContent(
      'החיבור ל‑Airtable הגיע למגבלת השימוש בתוכנית שלכם, ולכן הוא לא פעיל כרגע. אפשר לשדרג את התוכנית אצל Airtable.',
    );
    locale.value = 'en';
  });

  it('cleared: no line', async () => {
    locale.value = 'en';
    render(
      await SystemHead({
        integration: airtable({ lastError: null, lastErrorCode: null }),
        capabilities: [],
        usage: null,
      }),
    );
    expect(screen.queryByTestId('system-quota')).toBeNull();
  });
});

describe('★★ the rail row', () => {
  it('★★ "Usage limit reached", the full line on hover, ahead of the action count', async () => {
    locale.value = 'en';
    render(
      <NextIntlClientProvider locale="en" messages={{ capabilities: messages, common }}>
        {await IntegrationRail({ integrations: [airtable()] })}
      </NextIntlClientProvider>,
    );
    const state = screen.getByTestId('connected-state-airtable');
    expect(state).toHaveTextContent('Usage limit reached');
    expect(state).toHaveAttribute('data-state', 'QUOTA_EXCEEDED');
    expect(state.getAttribute('title')).toMatch(/^Airtable has reached your plan’s usage limit/);
  });
});
