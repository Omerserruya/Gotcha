import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createTranslator } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import common from '@/i18n/messages/en/common.json';

/**
 * ★★ Home names every connection paused at its plan limit (Omer, 30.11;
 * Backend: `lastErrorCode` QUOTA_EXCEEDED on /api/integrations), one line
 * each, by the catalogue's name. A failed read draws nothing.
 */

const get = vi.hoisted(() => vi.fn());
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ get }) }));
vi.mock('server-only', () => ({}));
vi.mock('@/api/client/inbox-relevance', () => ({ inboxRelevanceOn: () => false }));
vi.mock('@/i18n/navigation', () => ({
  Link: ({
    href,
    children,
    ...rest
  }: {
    href: { pathname: string; query?: Record<string, string> };
    children: ReactNode;
  }) => (
    <a href={`${href.pathname}?${new URLSearchParams(href.query).toString()}`} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: 'common') =>
    createTranslator({ locale: 'en', messages: { common }, namespace }),
}));

import { loadHomeData } from './load-home-data';
import { QuotaAlerts } from './QuotaAlerts';

const connection = (slug: string, name: string, over: Record<string, unknown> = {}) => ({
  id: `i-${slug}`,
  slug,
  name,
  tenantConnection: {
    id: `c-${slug}`,
    status: 'CONNECTED',
    lastError: "The system's plan usage limit is used up.",
    lastErrorCode: 'QUOTA_EXCEEDED',
    ...over,
  },
});

const answer = (integrations: unknown[] | 'fails') =>
  get.mockImplementation(async (request?: { endpoint?: { path: string } }) => {
    const path = request?.endpoint?.path;
    if (path === '/api/integrations') {
      if (integrations === 'fails') throw new Error('integrations down');
      return integrations;
    }
    throw new Error(`not this test's: ${path}`);
  });

beforeEach(() => {
  get.mockReset();
});

describe('★★ the loader', () => {
  it('★★ every paused connection, by name; not a disconnected one, not another error', async () => {
    answer([
      connection('airtable', 'Airtable'),
      connection('openai', 'OpenAI', { status: 'ERROR' }),
      connection('monday', 'monday.com', { status: 'DISCONNECTED' }),
      connection('shopify', 'Shopify', { lastErrorCode: 'SHOPIFY_APP_UNINSTALLED' }),
      { id: 'i-x', slug: 'stripe', name: 'Stripe', tenantConnection: null },
    ]);
    expect((await loadHomeData()).quotaPaused).toEqual([
      { slug: 'airtable', name: 'Airtable' },
      { slug: 'openai', name: 'OpenAI' },
    ]);
  });

  it('★ a failed read: no alert', async () => {
    answer('fails');
    expect((await loadHomeData()).quotaPaused).toEqual([]);
  });
});

describe('★★ the alert', () => {
  it('★★ one line each, in Omer’s words', async () => {
    render(
      (await QuotaAlerts({
        paused: [
          { slug: 'airtable', name: 'Airtable' },
          { slug: 'openai', name: 'OpenAI' },
        ],
      }))!,
    );
    expect(screen.getAllByRole('alert')).toHaveLength(2);
    expect(screen.getByTestId('home-quota-airtable')).toHaveTextContent(
      'Airtable has reached your plan’s usage limit, so it’s paused. You can upgrade the plan with Airtable.',
    );
  });

  it("★★ never a dead end: a heading, and a link to the system's own page", async () => {
    render((await QuotaAlerts({ paused: [{ slug: 'airtable', name: 'Airtable' }] }))!);
    expect(screen.getByText('Airtable is paused')).toBeInTheDocument();
    const fix = screen.getByTestId('home-quota-fix-airtable');
    expect(fix).toHaveTextContent('Fix it');
    expect(fix.getAttribute('href')).toBe('/studio/capabilities?system=airtable');
  });

  it('★ someone who cannot fix it: nothing drawn', async () => {
    expect(
      await QuotaAlerts({ paused: [{ slug: 'airtable', name: 'Airtable' }], canFix: false }),
    ).toBeNull();
  });

  it('none: nothing drawn', async () => {
    expect(await QuotaAlerts({ paused: [] })).toBeNull();
  });
});
