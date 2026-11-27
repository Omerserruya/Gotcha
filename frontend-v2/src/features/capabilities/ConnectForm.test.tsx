import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import type { CredentialField } from '@/api/contracts/integrations';
import capabilitiesEn from '@/i18n/messages/en/capabilities.json';
import capabilitiesHe from '@/i18n/messages/he/capabilities.json';

vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('./connect-actions', () => ({ connectIntegration: vi.fn() }));

import { ConnectForm } from './ConnectForm';

const show = (slug: string, fields: CredentialField[], locale: 'en' | 'he' = 'en') =>
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ capabilities: locale === 'he' ? capabilitiesHe : capabilitiesEn }}
    >
      <ConnectForm slug={slug} name={slug} fields={fields} />
    </NextIntlClientProvider>,
  );

const field = (key: string, label: string, type: CredentialField['type']): CredentialField => ({
  key,
  label,
  type,
  required: true,
});

describe('★ Baldar and Konimbo connect with the existing form (Omer, 2026-11-27)', () => {
  it('★★ Konimbo: the token field, and where to create it', () => {
    show('konimbo', [field('apiToken', 'API token', 'password')], 'he');
    expect(screen.getByText('מפתח גישה')).toBeInTheDocument();
    expect(screen.getByTestId('connect-apiToken')).toHaveAttribute('type', 'password');
    expect(screen.getByTestId('connect-help')).toHaveTextContent(
      'את מפתח הגישה יוצרים בממשק הניהול של קונימבו, תחת משתמשי API',
    );
  });

  it('Baldar: the server address and the customer code, in the screen’s words; no help line', () => {
    show(
      'baldar',
      [field('serverUrl', 'Server URL', 'url'), field('customerCode', 'Customer code', 'text')],
      'he',
    );
    expect(screen.getByText('כתובת השרת')).toBeInTheDocument();
    expect(screen.getByText('קוד לקוח')).toBeInTheDocument();
    expect(screen.getByTestId('connect-serverUrl')).toHaveAttribute('type', 'url');
    expect(screen.queryByTestId('connect-help')).toBeNull();
  });

  it('a system with no help line of ours: none drawn, its labels as the catalogue wrote them', () => {
    show('some-crm', [field('tenantKey', 'Tenant key', 'text')]);
    expect(screen.queryByTestId('connect-help')).toBeNull();
    expect(screen.getByText('Tenant key')).toBeInTheDocument();
  });
});
