import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import toursEn from '@/i18n/messages/en/tours.json';

/** The guided tours. The store is mocked: nothing is read or written on any workspace. */
const { actions, place } = vi.hoisted(() => ({
  actions: { readTours: vi.fn(), markTour: vi.fn(), restartTours: vi.fn() },
  place: { pathname: '/home', support: false },
}));
vi.mock('./tour-actions', () => actions);
vi.mock('@/i18n/navigation', () => ({ usePathname: () => place.pathname }));
vi.mock('@/support/support-context', () => ({
  useSupport: () => ({ active: place.support, session: null, refuses: () => place.support }),
}));

import { TOUR_RESTART_EVENT, TourHost } from './TourHost';

const GENERAL = 'tour:general:v1';
const SLOW = { timeout: 3000 };

beforeEach(() => {
  actions.readTours.mockReset();
  actions.markTour.mockReset();
  actions.markTour.mockResolvedValue({ ok: true });
  actions.restartTours.mockReset();
  actions.restartTours.mockResolvedValue({ ok: true });
  place.pathname = '/home';
  place.support = false;
  window.sessionStorage.clear();
});
afterEach(() => {
  cleanup();
});

/*
 * jsdom draws nothing: every anchor has no box. Here an anchor is drawn unless it is marked
 * `data-hidden` (the rail on a phone: in the page, not on the screen).
 */
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
    const list = this.hasAttribute('data-hidden') ? [] : [new DOMRect(0, 0, 10, 10)];
    return Object.assign(list, { item: (i: number) => list[i] ?? null }) as unknown as DOMRectList;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** The page around the host: the rail's anchors, and Home's. */
function Page({
  anchors,
  hidden = [],
}: {
  readonly anchors: readonly string[];
  readonly hidden?: readonly string[];
}) {
  return (
    <NextIntlClientProvider locale="en" messages={{ tours: toursEn }}>
      {anchors.map((target) => (
        <a
          key={target}
          href="#x"
          data-tour={target}
          data-hidden={hidden.includes(target) ? '' : undefined}
        >
          {target}
        </a>
      ))}
      <TourHost />
    </NextIntlClientProvider>
  );
}

const RAIL = [
  'nav-home',
  'nav-inbox',
  'nav-approvals',
  'nav-studio',
  'nav-settings',
  'command-hint',
];
const HOME = ['home-ask', 'home-figures', 'home-needs-you', 'home-activity'];

describe('★★ the general tour', () => {
  it('★★ unseen: welcome, each rail step in order, then done - and Home’s tour waits for the next page', async () => {
    actions.readTours.mockResolvedValue({ ok: true, guides: {} });
    const user = userEvent.setup();
    render(<Page anchors={[...RAIL, ...HOME]} />);
    expect(await screen.findByText('Welcome to GOTCHA', {}, SLOW)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'true');

    await user.click(screen.getByRole('button', { name: 'Show me around' }));
    expect(screen.getByText('1 of 6')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Home' })).toBeInTheDocument();
    for (const title of ['Inbox', 'Approvals', 'Studio', 'Settings']) {
      await user.click(screen.getByRole('button', { name: 'Next' }));
      expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
    }
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('6 of 6')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Done' }));

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(actions.markTour).toHaveBeenCalledWith(GENERAL, 'done');
    // One tour per page: Home's own does not follow on the same page.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Back returns a step; never back onto the welcome card', async () => {
    actions.readTours.mockResolvedValue({ ok: true, guides: {} });
    const user = userEvent.setup();
    render(<Page anchors={RAIL} />);
    await user.click(await screen.findByRole('button', { name: 'Show me around' }, SLOW));
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('heading', { name: 'Home' })).toBeInTheDocument();
  });

  it('★ a step whose anchor is not here is skipped, and not counted', async () => {
    actions.readTours.mockResolvedValue({ ok: true, guides: {} });
    const user = userEvent.setup();
    render(<Page anchors={RAIL.filter((target) => target !== 'nav-approvals')} />);
    await user.click(await screen.findByRole('button', { name: 'Show me around' }, SLOW));
    expect(screen.getByText('1 of 5')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('heading', { name: 'Studio' })).toBeInTheDocument();
  });

  it('★★ an anchor in the page but not drawn (the rail on a phone) is skipped too', async () => {
    actions.readTours.mockResolvedValue({ ok: true, guides: {} });
    const user = userEvent.setup();
    render(<Page anchors={RAIL} hidden={['nav-home', 'nav-inbox']} />);
    await user.click(await screen.findByRole('button', { name: 'Show me around' }, SLOW));
    expect(screen.getByText('1 of 4')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Approvals' })).toBeInTheDocument();
  });

  it('★★ a phone (the whole rail hidden): the general tour steps aside unmarked, and Home’s tour runs', async () => {
    actions.readTours.mockResolvedValue({ ok: true, guides: {} });
    const user = userEvent.setup();
    render(<Page anchors={[...RAIL, ...HOME]} hidden={RAIL} />);
    expect(await screen.findByRole('heading', { name: 'Ask GOTCHA' }, SLOW)).toBeInTheDocument();
    expect(screen.queryByText('Welcome to GOTCHA')).toBeNull();
    for (let step = 1; step < 4; step++) {
      await user.click(screen.getByRole('button', { name: 'Next' }));
    }
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(actions.markTour).toHaveBeenCalledWith('tour:home:v1', 'done');
    // A computer still shows the general tour: it was never drawn, so never marked.
    expect(actions.markTour).not.toHaveBeenCalledWith(GENERAL, expect.anything());
  });

  it('★ no rail anchor ever comes: after the wait, the general tour still never blocks the page’s own', async () => {
    actions.readTours.mockResolvedValue({ ok: true, guides: {} });
    render(<Page anchors={HOME} />);
    expect(
      await screen.findByRole('heading', { name: 'Ask GOTCHA' }, { timeout: 8000 }),
    ).toBeInTheDocument();
    expect(actions.markTour).not.toHaveBeenCalled();
  }, 10000);

  it('★★ "Later": snoozed on the server, and not again this visit', async () => {
    actions.readTours.mockResolvedValue({ ok: true, guides: {} });
    const user = userEvent.setup();
    render(<Page anchors={RAIL} />);
    await user.click(await screen.findByRole('button', { name: 'Later' }, SLOW));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(actions.markTour).toHaveBeenCalledWith(GENERAL, 'snoozed');
    expect(JSON.parse(window.sessionStorage.getItem('gotcha.tours.later')!)).toEqual([GENERAL]);

    cleanup();
    place.pathname = '/inbox';
    render(<Page anchors={RAIL} />);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([
    [
      'Skip the tour',
      async (user: ReturnType<typeof userEvent.setup>) => {
        await user.click(screen.getByRole('button', { name: 'Skip the tour' }));
      },
    ],
    [
      'Escape',
      async (user: ReturnType<typeof userEvent.setup>) => {
        await user.keyboard('{Escape}');
      },
    ],
  ])('★ %s ends it as done', async (_name, leave) => {
    actions.readTours.mockResolvedValue({ ok: true, guides: {} });
    const user = userEvent.setup();
    render(<Page anchors={RAIL} />);
    await user.click(await screen.findByRole('button', { name: 'Show me around' }, SLOW));
    await leave(user);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(actions.markTour).toHaveBeenCalledWith(GENERAL, 'done');
  });
});

describe('★★ when no tour is shown', () => {
  it('★★ a failed read: nothing, never every tour again', async () => {
    actions.readTours.mockResolvedValue({ ok: false });
    render(<Page anchors={RAIL} />);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('★ support mode: the store is not even read', async () => {
    place.support = true;
    render(<Page anchors={RAIL} />);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(actions.readTours).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('★ no anchor on the page: not shown, and not marked seen', async () => {
    actions.readTours.mockResolvedValue({ ok: true, guides: {} });
    render(<Page anchors={[]} />);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(actions.markTour).not.toHaveBeenCalled();
  });

  it('★ never over an open dialog', async () => {
    actions.readTours.mockResolvedValue({ ok: true, guides: {} });
    render(
      <>
        <div role="dialog">A sheet</div>
        <Page anchors={RAIL} />
      </>,
    );
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(screen.queryByText('Welcome to GOTCHA')).toBeNull();
  });
});

describe('★★ page tours, and again', () => {
  it('★ the general tour done: this page’s own', async () => {
    actions.readTours.mockResolvedValue({ ok: true, guides: { [GENERAL]: 'done' } });
    render(<Page anchors={[...RAIL, ...HOME]} />);
    expect(await screen.findByRole('heading', { name: 'Ask GOTCHA' }, SLOW)).toBeInTheDocument();
    expect(screen.getByText('1 of 4')).toBeInTheDocument();
  });

  it('★★ "Guided tour" in the menu: every tour unseen on the server, and the general one now', async () => {
    actions.readTours.mockResolvedValue({
      ok: true,
      guides: { [GENERAL]: 'done', 'tour:home:v1': 'done' },
    });
    render(<Page anchors={[...RAIL, ...HOME]} />);
    await waitFor(() => expect(actions.readTours).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(screen.queryByRole('dialog')).toBeNull();

    act(() => {
      window.dispatchEvent(new Event(TOUR_RESTART_EVENT));
    });
    expect(await screen.findByText('Welcome to GOTCHA', {}, SLOW)).toBeInTheDocument();
    await waitFor(() => expect(actions.restartTours).toHaveBeenCalledTimes(1));
  });
});
