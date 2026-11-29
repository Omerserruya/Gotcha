import { render as rtlRender, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';

import common from '@/i18n/messages/en/common.json';

import Loading from './loading';

const render = (node: ReactElement) =>
  rtlRender(
    <NextIntlClientProvider locale="en" messages={{ common }}>
      {node}
    </NextIntlClientProvider>,
  );

/*
 * ★★ OMER, 29.11: a whole page on its way draws the GOTCHA loader. The inbox
 *    before its first read is one; its placeholders stay for the queue
 *    refreshing in place, not here.
 */
describe('★★ the inbox before its first read', () => {
  it('draws the GOTCHA loader, busy and said', () => {
    render(<Loading />);
    const area = screen.getByTestId('inbox-loading');
    expect(area).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTestId('loader')).toHaveAttribute('aria-label', common.loading);
  });

  it('draws no placeholders', () => {
    render(<Loading />);
    expect(screen.queryByTestId('queue-skeleton')).toBeNull();
    expect(screen.queryByTestId('stream-skeleton')).toBeNull();
  });
});
