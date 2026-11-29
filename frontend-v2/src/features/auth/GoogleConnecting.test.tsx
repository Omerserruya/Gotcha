import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import he from '@/i18n/messages/he/auth.json';
import en from '@/i18n/messages/en/auth.json';

import { GoogleConnecting } from './GoogleConnecting';

const show = (locale: 'he' | 'en', messages: typeof he) =>
  render(
    <NextIntlClientProvider locale={locale} messages={{ auth: messages }}>
      <GoogleConnecting />
    </NextIntlClientProvider>,
  );

describe('★★ "מתחברים עם Google…" (2026-11-29)', () => {
  it('★★ says it in Hebrew, with the mark as its status', () => {
    show('he', he);
    const view = screen.getByTestId('google-connecting');
    expect(view.textContent).toContain('מתחברים עם Google…');
    expect(screen.getByRole('status', { name: 'מתחברים עם Google…' })).toBeInTheDocument();
  });

  it('★ and in English', () => {
    show('en', en as typeof he);
    expect(screen.getByTestId('google-connecting').textContent).toContain('Connecting with Google…');
  });

  it('⚠ is not the form: no field, no button', () => {
    show('he', he);
    const view = screen.getByTestId('google-connecting');
    expect(view.querySelector('input, button, a')).toBeNull();
  });
});
