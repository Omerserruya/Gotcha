import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import en from '@/i18n/messages/en/errors.json';

const place = vi.hoisted(() => ({ pathname: '/settings/channels' }));
vi.mock('@/i18n/navigation', () => ({ usePathname: () => place.pathname }));
const held = vi.hoisted(() => ({ keys: new Set<string>(), unread: false }));
vi.mock('@/permissions/permissions-context', () => ({
  usePermissions: () => ({
    canSee: (key?: string) => !key || held.unread || held.keys.has(key),
  }),
}));

import { PermittedPage } from './PermittedPage';

const show = (pathname: string) => {
  place.pathname = pathname;
  return render(
    <NextIntlClientProvider locale="en" messages={{ errors: en }}>
      <PermittedPage>
        <p data-testid="the-page">page</p>
      </PermittedPage>
    </NextIntlClientProvider>,
  );
};

describe('★★ a page opened by URL without its key (dev 06.12, AGENT)', () => {
  it('★ /settings/channels without channels:manage:read: said plainly, the page not drawn', () => {
    held.keys = new Set();
    show('/settings/channels');
    expect(screen.queryByTestId('the-page')).toBeNull();
    expect(screen.getByTestId('page-not-permitted')).toHaveTextContent(
      'Only owners and admins can see this.',
    );
  });

  it('with the key: the page', () => {
    held.keys = new Set(['channels:manage:read']);
    show('/settings/channels');
    expect(screen.getByTestId('the-page')).toBeInTheDocument();
  });

  it('★ unread permissions gate nothing, as in the rail', () => {
    held.keys = new Set();
    held.unread = true;
    show('/studio/knowledge');
    expect(screen.getByTestId('the-page')).toBeInTheDocument();
    held.unread = false;
  });

  it('Home needs no key', () => {
    held.keys = new Set();
    show('/home');
    expect(screen.getByTestId('the-page')).toBeInTheDocument();
  });
});
