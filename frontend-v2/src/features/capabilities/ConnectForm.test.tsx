import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import type { CredentialField } from '@/api/contracts/integrations';
import capabilitiesEn from '@/i18n/messages/en/capabilities.json';
import capabilitiesHe from '@/i18n/messages/he/capabilities.json';

vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
const connect = vi.hoisted(() => vi.fn());
vi.mock('./connect-actions', () => ({ connectIntegration: connect }));

import { ConnectForm } from './ConnectForm';

const show = (
  slug: string,
  fields: CredentialField[],
  locale: 'en' | 'he' = 'en',
  configFields: CredentialField[] = [],
) =>
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ capabilities: locale === 'he' ? capabilitiesHe : capabilitiesEn }}
    >
      <ConnectForm slug={slug} name={slug} fields={fields} configFields={configFields} />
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

describe('★ Konimbo’s store address: optional, sent beside the token (Backend, 2026-11-27)', () => {
  const token = field('apiToken', 'API token', 'password');
  const store: CredentialField = {
    key: 'storeUrl',
    label: 'Store URL',
    type: 'url',
    required: false,
  };

  it('drawn as optional, in the screen’s words; the token alone is enough to connect', async () => {
    connect.mockResolvedValue({ ok: true });
    show('konimbo', [token], 'he', [store]);
    expect(screen.getByText('כתובת החנות (לא חובה)')).toBeInTheDocument();
    await userEvent.type(screen.getByTestId('connect-apiToken'), 't');
    expect(screen.getByTestId('connect-submit')).toBeEnabled();
    await userEvent.type(screen.getByTestId('connect-config-storeUrl'), 'https://shop.example');
    await userEvent.click(screen.getByTestId('connect-submit'));
    expect(connect).toHaveBeenCalledWith(
      'konimbo',
      { apiToken: 't' },
      { storeUrl: 'https://shop.example' },
    );
  });

  it('503: "not right now, the problem is ours"', async () => {
    connect.mockResolvedValue({ ok: false, reason: 'unavailable' });
    show('konimbo', [token]);
    await userEvent.type(screen.getByTestId('connect-apiToken'), 't');
    await userEvent.click(screen.getByTestId('connect-submit'));
    expect(await screen.findByTestId('connect-problem')).toHaveTextContent(
      'The problem is on our side and we’re on it.',
    );
  });
});
