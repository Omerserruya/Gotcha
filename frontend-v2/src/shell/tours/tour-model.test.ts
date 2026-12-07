import { describe, expect, it } from 'vitest';

import { GAP, hiddenHere, placeCard, presentSteps, tourFor } from './tour-model';
import { GENERAL_TOUR, PAGE_TOURS } from './tour-registry';

const home = PAGE_TOURS.find((tour) => tour.id === 'home')!;
const inbox = PAGE_TOURS.find((tour) => tour.id === 'inbox')!;
const none = new Set<string>();
const generalDone = { [GENERAL_TOUR.key]: 'done' } as const;

describe('★★ which tour a page shows', () => {
  it('★ the general tour first, on any page, while it is not done', () => {
    expect(tourFor('/inbox', {}, none)).toBe(GENERAL_TOUR);
    expect(tourFor('/customers', { [GENERAL_TOUR.key]: 'unseen' }, none)).toBe(GENERAL_TOUR);
    expect(tourFor('/home', { [GENERAL_TOUR.key]: 'snoozed' }, none)).toBe(GENERAL_TOUR);
  });

  it('★★ "Later" holds it for this visit, and no page tour runs before it is done', () => {
    expect(tourFor('/inbox', {}, new Set([GENERAL_TOUR.key]))).toBeNull();
  });

  it('★ then the page’s own, on the page and the pages under it', () => {
    expect(tourFor('/home', generalDone, none)).toBe(home);
    expect(tourFor('/inbox', generalDone, none)).toBe(inbox);
    expect(tourFor('/inbox/c1', generalDone, none)).toBe(inbox);
    expect(tourFor('/inboxes', generalDone, none)).toBeNull();
    expect(tourFor('/customers', generalDone, none)).toBeNull();
  });

  it.each([
    ['/studio/employees', 'employees'],
    ['/studio/employees/e1', 'employees'],
    ['/studio/knowledge', 'knowledge'],
    ['/settings/channels', 'channels'],
    ['/settings/channels/whatsapp', 'channels'],
    ['/settings/billing', 'billing'],
    ['/settings/billing/plan', 'billing'],
  ])('★ %s has %s’s tour', (pathname, id) => {
    expect(tourFor(pathname, generalDone, none)?.id).toBe(id);
  });

  it('a page tour done, or put off this visit, is not shown', () => {
    expect(tourFor('/home', { ...generalDone, [home.key]: 'done' }, none)).toBeNull();
    expect(tourFor('/home', generalDone, new Set([home.key]))).toBeNull();
    expect(tourFor('/home', { ...generalDone, [home.key]: 'snoozed' }, none)).toBe(home);
  });
});

describe('★★ a tour this screen cannot draw never blocks the rest', () => {
  const none = new Set<string>();
  const home = PAGE_TOURS.find((tour) => tour.id === 'home')!;

  it('the general tour unshown: the page’s own, the general tour left unseen', () => {
    expect(tourFor('/home', {}, none, new Set([GENERAL_TOUR.key]))).toBe(home);
    expect(tourFor('/customers', {}, none, new Set([GENERAL_TOUR.key]))).toBeNull();
    expect(tourFor('/home', {}, none, new Set())).toBe(GENERAL_TOUR);
  });

  it('a page tour unshown: nothing on that page', () => {
    const generalDone = { [GENERAL_TOUR.key]: 'done' } as const;
    expect(tourFor('/home', generalDone, none, new Set([home.key]))).toBeNull();
  });

  it('hidden here: every anchor in the page and none drawn; a missing anchor may still come', () => {
    const rail = GENERAL_TOUR.steps.flatMap((step) => (step.target ? [step.target] : []));
    const inPage = (targets: readonly string[]) => (target: string) => targets.includes(target);
    expect(hiddenHere(GENERAL_TOUR, inPage(rail), () => false)).toBe(true);
    expect(hiddenHere(GENERAL_TOUR, inPage(rail), (target) => target === 'nav-settings')).toBe(
      false,
    );
    expect(hiddenHere(GENERAL_TOUR, inPage(rail.slice(1)), () => false)).toBe(false);
    expect(
      hiddenHere(
        { ...GENERAL_TOUR, steps: [{ id: 'welcome', target: null }] },
        () => true,
        () => false,
      ),
    ).toBe(false);
  });
});

describe('★★ the steps a page can show', () => {
  it('★ skips a step whose anchor is not here, keeps the middle card', () => {
    const steps = presentSteps(GENERAL_TOUR, (target) => target !== 'nav-approvals');
    expect(steps?.map((step) => step.id)).toEqual([
      'welcome',
      'home',
      'inbox',
      'studio',
      'settings',
      'search',
    ]);
  });

  it('★★ a tour with no anchor here is not shown (null), not a welcome card alone', () => {
    expect(presentSteps(GENERAL_TOUR, () => false)).toBeNull();
    expect(presentSteps(inbox, () => false)).toBeNull();
    expect(presentSteps(inbox, (target) => target === 'inbox-list')?.map((s) => s.id)).toEqual([
      'list',
    ]);
  });
});

describe('★★ where the card goes', () => {
  const card = { width: 300, height: 160 };
  const screen = { width: 1280, height: 800 };

  it('★ after the target in the reading direction: right in English, left in Hebrew', () => {
    const target = { top: 100, left: 500, width: 100, height: 40 };
    expect(placeCard(target, card, screen, 'ltr')).toEqual({
      top: 40,
      left: 600 + GAP,
      placement: 'end',
    });
    expect(placeCard(target, card, screen, 'rtl')).toEqual({
      top: 40,
      left: 500 - GAP - 300,
      placement: 'end',
    });
  });

  it('★ the rail in Hebrew is on the right: its card goes to its left', () => {
    const rail = { top: 200, left: 1060, width: 200, height: 32 };
    expect(placeCard(rail, card, screen, 'rtl')).toMatchObject({
      placement: 'end',
      left: 1060 - GAP - 300,
    });
  });

  it('a wide target: below, else above, aligned to its start edge', () => {
    const wide = { top: 100, left: 20, width: 1240, height: 80 };
    expect(placeCard(wide, card, screen, 'ltr')).toEqual({
      top: 180 + GAP,
      left: 20,
      placement: 'below',
    });
    expect(placeCard(wide, card, screen, 'rtl')).toEqual({
      top: 180 + GAP,
      left: 1260 - 300,
      placement: 'below',
    });
    const low = { top: 600, left: 20, width: 1240, height: 150 };
    expect(placeCard(low, card, screen, 'ltr')).toEqual({
      top: 600 - GAP - 160,
      left: 20,
      placement: 'above',
    });
  });

  it('before the target when only that side has room', () => {
    const tall = { top: 0, left: 1000, width: 280, height: 800 };
    expect(placeCard(tall, card, screen, 'ltr')).toMatchObject({
      placement: 'start',
      left: 1000 - GAP - 300,
    });
  });

  it('★ the middle when nothing fits, or with no target', () => {
    const full = { top: 0, left: 0, width: 1280, height: 800 };
    expect(placeCard(full, card, screen, 'ltr')).toEqual({
      top: 320,
      left: 490,
      placement: 'middle',
    });
    expect(placeCard(null, card, screen, 'rtl')).toEqual({
      top: 320,
      left: 490,
      placement: 'middle',
    });
  });

  it('★ never off the screen: beside a target at the top, the card starts at the edge gap', () => {
    const top = { top: 0, left: 100, width: 100, height: 20 };
    expect(placeCard(top, card, screen, 'ltr')).toMatchObject({ top: GAP, placement: 'end' });
  });
});
