import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n/navigation', () => ({
  Link: ({
    href,
    children,
    ...rest
  }: {
    href: { pathname: string; query?: Record<string, string> };
    children: ReactNode;
  }) => (
    <a href={`${href.pathname}?${new URLSearchParams(href.query ?? {})}`} {...rest}>
      {children}
    </a>
  ),
}));

import { clearPendingOpen, usePendingOpen } from './pending-open';
import { currentSelection, setSelecting, toggleSelected } from './queue-selection';
import { QueueRowLink } from './QueueRowLink';

function Pending() {
  return <span data-testid="pending">{usePendingOpen()?.id ?? ''}</span>;
}
const row = () =>
  render(
    <>
      <QueueRowLink
        href={{ pathname: '/inbox', query: { c: 'c1' } }}
        data-testid="row-c1"
        open={false}
        pending={{ id: 'c1', name: 'Yael', channelLabel: 'WhatsApp', channel: 'WHATSAPP' }}
      >
        Yael
      </QueueRowLink>
      <Pending />
    </>,
  );

afterEach(() => {
  act(() => setSelecting(false));
  act(() => clearPendingOpen());
});

describe('★ select mode (tags): a plain click picks and opens nothing', () => {
  it('off: a click opens', () => {
    row();
    expect(screen.queryByTestId('pick-c1')).toBeNull();
    fireEvent.click(screen.getByTestId('row-c1'));
    expect(screen.getByTestId('pending')).toHaveTextContent('c1');
    expect(currentSelection()).toEqual([]);
  });

  it('on: a click picks, a second unpicks; turning it off lets the selection go', () => {
    row();
    act(() => setSelecting(true));
    fireEvent.click(screen.getByTestId('row-c1'));
    expect(currentSelection()).toEqual(['c1']);
    expect(screen.getByTestId('row-c1')).toHaveAttribute('data-selected');
    // The round box, checked, only in select mode.
    expect(screen.getByTestId('pick-c1')).toHaveAttribute('data-checked');
    expect(screen.getByTestId('pending')).toHaveTextContent('');
    fireEvent.click(screen.getByTestId('row-c1'));
    expect(currentSelection()).toEqual([]);
    act(() => toggleSelected('c1'));
    act(() => setSelecting(false));
    expect(currentSelection()).toEqual([]);
  });
});
