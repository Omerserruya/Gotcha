import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createTranslator } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import common from '@/i18n/messages/en/common.json';
import heCommon from '@/i18n/messages/he/common.json';
import heSettings from '@/i18n/messages/he/notifications-settings.json';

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
    href: string | { pathname: string; query?: Record<string, string> };
    children: ReactNode;
  }) => (
    <a
      href={
        typeof href === 'string'
          ? href
          : `${href.pathname}?${new URLSearchParams(href.query).toString()}`
      }
      {...rest}
    >
      {children}
    </a>
  ),
}));
vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: 'common') =>
    createTranslator({ locale: 'en', messages: { common }, namespace }),
}));

import { loadHomeData, type SystemAlert } from './load-home-data';
import { SystemAlerts } from './SystemAlerts';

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

const item = (slug: string, kind: string, over: Record<string, unknown> = {}) => ({
  key: `integration:c-${slug}`,
  slug,
  name: slug[0]!.toUpperCase() + slug.slice(1),
  kind,
  since: '2026-12-13T08:00:00.000Z',
  lastAt: '2026-12-15T08:00:00.000Z',
  failures: 7,
  windowHours: 6,
  ...over,
});

const answer = ({
  health,
  integrations = [],
}: {
  health: { items: unknown } | 'fails';
  integrations?: unknown[] | 'fails';
}) =>
  get.mockImplementation(
    async (request?: {
      endpoint?: { path: string };
      payload?: { parse: (v: unknown) => unknown };
    }) => {
      // Parsed with the request's own schema, as the real client does.
      const parse = (value: unknown) => request?.payload?.parse(value) ?? value;
      const path = request?.endpoint?.path;
      if (path === '/api/integrations/health') {
        if (health === 'fails') throw new Error('health not here');
        return parse(health);
      }
      if (path === '/api/integrations') {
        if (integrations === 'fails') throw new Error('integrations down');
        return parse(integrations);
      }
      throw new Error(`not this test's: ${path}`);
    },
  );

beforeEach(() => {
  get.mockReset();
});

describe('★★ the loader', () => {
  it('★★ reads /health, in its order, by key', async () => {
    answer({
      health: { items: [item('airtable', 'auth'), item('monday', 'failing', { failures: 5 })] },
    });
    expect((await loadHomeData()).systemAlerts).toEqual([
      {
        key: 'integration:c-airtable',
        slug: 'airtable',
        name: 'Airtable',
        kind: 'auth',
        failures: 7,
        windowHours: 6,
      },
      {
        key: 'integration:c-monday',
        slug: 'monday',
        name: 'Monday',
        kind: 'failing',
        failures: 5,
        windowHours: 6,
      },
    ]);
  });

  it('★★ an item it cannot read is dropped alone; a blank name reads as the slug', async () => {
    answer({
      health: {
        items: [
          item('airtable', 'quota', { name: '  ' }),
          item('stripe', 'someday_new_kind'),
          { slug: 'nokey', kind: 'auth' },
          item('monday', 'failing'),
        ],
      },
    });
    const alerts = (await loadHomeData()).systemAlerts;
    expect(alerts.map((a) => a.slug)).toEqual(['airtable', 'monday']);
    expect(alerts[0]!.name).toBe('airtable');
  });

  it('★★ /health not there yet: the quota line Home already had, never nothing', async () => {
    answer({
      health: 'fails',
      integrations: [
        connection('airtable', 'Airtable'),
        connection('monday', 'monday.com', { status: 'DISCONNECTED' }),
        connection('shopify', 'Shopify', { lastErrorCode: 'SHOPIFY_APP_UNINSTALLED' }),
        { id: 'i-x', slug: 'stripe', name: 'Stripe', tenantConnection: null },
      ],
    });
    expect((await loadHomeData()).systemAlerts).toEqual([
      {
        key: 'integration:c-airtable',
        slug: 'airtable',
        name: 'Airtable',
        kind: 'quota',
        failures: 0,
        windowHours: 6,
      },
    ]);
  });

  it('★ neither read: no alert', async () => {
    answer({ health: 'fails', integrations: 'fails' });
    expect((await loadHomeData()).systemAlerts).toEqual([]);
  });
});

const alert = (
  slug: string,
  kind: SystemAlert['kind'],
  over: Partial<SystemAlert> = {},
): SystemAlert => ({
  key: `integration:c-${slug}`,
  slug,
  name: slug === 'airtable' ? 'Airtable' : slug,
  kind,
  failures: 7,
  windowHours: 6,
  ...over,
});

const draw = async (alerts: SystemAlert[], canFix?: boolean) =>
  render((await SystemAlerts({ alerts, ...(canFix === undefined ? {} : { canFix }) }))!);

describe('★★ the cards', () => {
  it("★★ quota: Omer's sentence, under a heading, with the way to fix it", async () => {
    await draw([alert('airtable', 'quota')]);
    const card = screen.getByTestId('home-system-quota-airtable');
    expect(card).toHaveTextContent('Airtable is paused');
    expect(card).toHaveTextContent(
      'Airtable has reached your plan’s usage limit, so it’s paused. You can upgrade the plan with Airtable.',
    );
    const fix = screen.getByTestId('home-system-fix-airtable');
    expect(fix).toHaveTextContent('Fix it');
    expect(fix.getAttribute('href')).toBe('/studio/capabilities?system=airtable');
  });

  it('★★ auth and failing say what happened, in our words', async () => {
    await draw([alert('airtable', 'auth'), alert('monday', 'failing', { failures: 5 })]);
    expect(screen.getByTestId('home-system-auth-airtable')).toHaveTextContent(
      'Airtable is disconnected',
    );
    expect(screen.getByTestId('home-system-auth-airtable')).toHaveTextContent(
      'Reconnect it to continue.',
    );
    expect(screen.getByTestId('home-system-failing-monday')).toHaveTextContent(
      'monday keeps failing5 actions failed in the last 6 hours.',
    );
    expect(screen.getAllByRole('alert')).toHaveLength(2);
  });

  it('★★ past three, one link to the list - not a wall, and not a silent cut', async () => {
    await draw(['a', 'b', 'c', 'd', 'e'].map((s) => alert(s, 'failing')));
    expect(screen.getAllByRole('alert')).toHaveLength(3);
    const more = screen.getByTestId('home-system-more');
    expect(more).toHaveTextContent('2 more systems need attention');
    expect(more.getAttribute('href')).toBe('/studio/capabilities');
  });

  it('★ exactly three: no "more"', async () => {
    await draw(['a', 'b', 'c'].map((s) => alert(s, 'quota')));
    expect(screen.queryByTestId('home-system-more')).toBeNull();
  });

  it('★ someone who cannot fix it, or nothing to say: nothing drawn', async () => {
    expect(await SystemAlerts({ alerts: [alert('airtable', 'quota')], canFix: false })).toBeNull();
    expect(await SystemAlerts({ alerts: [] })).toBeNull();
  });
});

describe('the Hebrew reads as approved (Omer, 2026-12-15)', () => {
  const H = '\u2011';
  it('the Home cards', () => {
    expect(heCommon.integrationAlert).toEqual({
      quota: { title: `החיבור ל${H}{name} מושהה` },
      auth: {
        title: `החיבור ל${H}{name} נותק`,
        text: `פרטי הגישה ל${H}{name} כבר לא תקפים, ולכן הפעולות שלו מושהות. חברו אותו מחדש כדי להמשיך.`,
      },
      failing: {
        title: `החיבור ל${H}{name} נכשל שוב ושוב`,
        text: `{count, plural, one {פעולה אחת נכשלה} other {# פעולות נכשלו}} ב${H}{hours} השעות האחרונות.`,
      },
      fix: 'לתיקון',
      more: '{count, plural, one {עוד מערכת אחת צריכה טיפול} other {עוד # מערכות צריכות טיפול}}',
    });
  });

  it('the settings row', () => {
    expect(heSettings.event.integration.alert).toBe(
      'מערכת עסקית צריכה טיפול: החיבור נותק, התוכנית נוצלה או שהפעולות נכשלות שוב ושוב',
    );
  });
});
