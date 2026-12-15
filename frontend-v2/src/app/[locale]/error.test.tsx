import { render, screen } from '@testing-library/react';
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import errors from '@/i18n/messages/en/errors.json';
import { STALE_RELOAD_MARK } from '@/lib/stale-action';

const reportError = vi.fn();
vi.mock('@/observability/logger', () => ({
  reportError: (...args: unknown[]) => reportError(...args),
}));

import RouteError from './error';

const reload = vi.fn();
beforeEach(() => {
  reload.mockReset();
  reportError.mockReset();
  document.cookie = `${STALE_RELOAD_MARK}=; Max-Age=0; Path=/`;
  vi.stubGlobal('location', { ...window.location, protocol: 'http:', reload });
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.cookie = `${STALE_RELOAD_MARK}=; Max-Age=0; Path=/`;
});

const show = (error: Error) =>
  render(
    <NextIntlClientProvider locale="en" messages={{ errors }}>
      <RouteError error={error} reset={() => {}} />
    </NextIntlClientProvider>,
  );

describe('★★ the route error screen, after a deploy (dev 14.12)', () => {
  it('★★ an action of the build before: the page reloads, and no error screen is drawn', () => {
    const { container } = show(
      new UnrecognizedActionError('Server Action "x" was not found on the server.'),
    );
    expect(reload).toHaveBeenCalledTimes(1);
    expect(container).toBeEmptyDOMElement();
    expect(reportError).not.toHaveBeenCalled();
  });

  it('★ the same right after that reload: the error screen, reported', () => {
    show(new UnrecognizedActionError('stale'));
    const second = show(new UnrecognizedActionError('stale'));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(second.getByRole('button', { name: errors.boundary.recover })).toBeInTheDocument();
    expect(reportError).toHaveBeenCalledTimes(1);
  });

  it('any other error: the error screen, reported, no reload', () => {
    show(new Error('boom'));
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByText(errors.kind.unknown.body)).toBeInTheDocument();
    expect(reportError).toHaveBeenCalledTimes(1);
  });
});
