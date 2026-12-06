import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import { consoleRequestSchema } from '@/api/contracts/shopify-private-apps';
import messages from '@/i18n/messages/en/console.json';

/** Every action is mocked: nothing is sent, revoked or granted. */
vi.mock('./shopify-private-actions', () => ({
  saveShopifyPrivateAppsSettings: vi.fn(),
  sendShopifyCustomAppLink: vi.fn(),
  sendShopifyCustomAppNewLink: vi.fn(),
  shopifyCustomAppStep: vi.fn(),
}));

import { TenantShopifyApp } from './TenantShopifyApp';

/** As the list route serves a row (Backend 06.12: origin and linkEmailedAt added). */
const row = (tenantId: string, shopDomain: string) =>
  consoleRequestSchema.parse({
    tenantId,
    tenantName: tenantId,
    status: 'link_sent',
    shopDomain,
    requestedAt: '2026-12-06T10:00:00.000Z',
    linkExpiresAt: '2099-12-13T10:00:00.000Z',
    clientId: 'cid12345',
    origin: 'console',
    linkEmailedAt: null,
  });

const draw = (requests: ReturnType<typeof row>[] | null) =>
  render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ console: messages }}>
      <TenantShopifyApp
        tenantId="t1"
        read={{ settings: { enabled: true, entitlement: 'included' }, requests }}
      />
    </NextIntlClientProvider>,
  );

describe('★ the organization page shows its own private app (Supervisor 06.12)', () => {
  it('only this tenant’s row, with its status, date and new link', () => {
    draw([row('t2', 'other.myshopify.com'), row('t1', 'acme.myshopify.com')]);
    expect(screen.getByTestId('shopify-app-t1')).toHaveTextContent('acme.myshopify.com');
    expect(screen.queryByTestId('shopify-app-t2')).toBeNull();
    expect(screen.getByTestId('shopify-app-t1-status')).toHaveTextContent(
      'Link sent · asked 12/6/2026 · link valid until 12/13/2099 · Client ID cid12345',
    );
    expect(screen.getByTestId('shopify-app-t1-waiting')).toBeInTheDocument();
    expect(screen.getByTestId('shopify-app-t1-newLink')).toBeInTheDocument();
  });

  it('no row for this tenant is said', () => {
    draw([row('t2', 'other.myshopify.com')]);
    expect(screen.getByTestId('tenant-shopify-app-none')).toHaveTextContent(
      'This organization has no private Shopify app.',
    );
  });

  it('an unread list is said, never "no app"', () => {
    draw(null);
    expect(screen.getByTestId('tenant-shopify-app-unread')).toBeInTheDocument();
    expect(screen.queryByTestId('tenant-shopify-app-none')).toBeNull();
  });

  it('the row parses origin and linkEmailedAt; an unknown origin is null, never a guess', () => {
    expect(consoleRequestSchema.parse({ tenantId: 't', origin: 'partner' }).origin).toBeNull();
    expect(consoleRequestSchema.parse({ tenantId: 't' })).toMatchObject({
      origin: null,
      linkEmailedAt: null,
    });
  });
});
