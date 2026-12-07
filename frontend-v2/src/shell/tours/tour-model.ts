import type { Guides } from '@/api/contracts/guides';

import { GENERAL_TOUR, PAGE_TOURS, type Tour, type TourStep } from './tour-registry';

/**
 * Which tour, if any, this page shows now. Pure.
 *
 * - The general tour comes first, and no page tour runs until it is done (finished or skipped).
 * - "Later" (`snoozed`) holds a tour for the rest of this visit (`later`); the next visit asks again.
 * - A page tour belongs to its page and the pages under it (`/inbox` and `/inbox/…`).
 * - A key the server does not have is `unseen`.
 * - ★ A tour this screen cannot draw (`unshown`: the general tour points at the side rail, and a
 *   phone has no rail) steps aside for this visit WITHOUT being marked: the page tours run, and a
 *   computer still shows it later. It never blocks the rest (smovee walk, 2026-12-07).
 */
export function tourFor(
  pathname: string,
  guides: Guides,
  later: ReadonlySet<string>,
  unshown: ReadonlySet<string> = new Set(),
): Tour | null {
  if ((guides[GENERAL_TOUR.key] ?? 'unseen') !== 'done' && !unshown.has(GENERAL_TOUR.key)) {
    return later.has(GENERAL_TOUR.key) ? null : GENERAL_TOUR;
  }
  const page = PAGE_TOURS.find(
    (tour) =>
      tour.page !== null && (pathname === tour.page || pathname.startsWith(`${tour.page}/`)),
  );
  if (
    !page ||
    later.has(page.key) ||
    unshown.has(page.key) ||
    (guides[page.key] ?? 'unseen') === 'done'
  ) {
    return null;
  }
  return page;
}

/**
 * The steps this page can show: each whose anchor is here, and the middle cards. Null when not one
 * anchored step is here - a tour of nothing is not shown, and not marked seen either.
 */
export function presentSteps(
  tour: Tour,
  isHere: (target: string) => boolean,
): readonly TourStep[] | null {
  const steps = tour.steps.filter((step) => step.target === null || isHere(step.target));
  return steps.some((step) => step.target !== null) ? steps : null;
}

/**
 * Can this screen never draw the tour? Every anchored step's anchor is in the page and not one is
 * drawn: hidden by the layout (the rail on a phone), not still loading. A missing anchor may yet
 * come, so it is not this.
 */
export function hiddenHere(
  tour: Tour,
  exists: (target: string) => boolean,
  isDrawn: (target: string) => boolean,
): boolean {
  const anchored = tour.steps.flatMap((step) => (step.target === null ? [] : [step.target]));
  return anchored.length > 0 && anchored.every((target) => exists(target) && !isDrawn(target));
}

export interface Box {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
}

export type Placement = 'end' | 'below' | 'above' | 'start' | 'middle';

/** Space between the spotlight and the card, and the card and the screen's edge. */
export const GAP = 12;

/**
 * Where the card goes beside a target, in screen pixels. Tried in order: after the target in the
 * reading direction (to its left in Hebrew), below, above, before it; the middle when none fits.
 * Pure.
 */
export function placeCard(
  target: Box | null,
  card: { readonly width: number; readonly height: number },
  screen: { readonly width: number; readonly height: number },
  dir: 'ltr' | 'rtl',
): { readonly top: number; readonly left: number; readonly placement: Placement } {
  const middle = {
    top: Math.max(GAP, (screen.height - card.height) / 2),
    left: Math.max(GAP, (screen.width - card.width) / 2),
    placement: 'middle' as const,
  };
  if (!target) return middle;

  const clamp = (value: number, size: number, room: number) =>
    Math.min(Math.max(value, GAP), Math.max(GAP, room - size - GAP));
  const besideTop = clamp(
    target.top + target.height / 2 - card.height / 2,
    card.height,
    screen.height,
  );
  const alignedLeft = clamp(
    dir === 'rtl' ? target.left + target.width - card.width : target.left,
    card.width,
    screen.width,
  );
  const right = target.left + target.width + GAP;
  const left = target.left - GAP - card.width;
  const below = target.top + target.height + GAP;
  const above = target.top - GAP - card.height;

  const fitsRight = right + card.width + GAP <= screen.width;
  const fitsLeft = left >= GAP;
  const fitsBelow = below + card.height + GAP <= screen.height;
  const fitsAbove = above >= GAP;

  const end = dir === 'rtl' ? { fits: fitsLeft, left } : { fits: fitsRight, left: right };
  const start = dir === 'rtl' ? { fits: fitsRight, left: right } : { fits: fitsLeft, left };

  if (end.fits) return { top: besideTop, left: end.left, placement: 'end' };
  if (fitsBelow) return { top: below, left: alignedLeft, placement: 'below' };
  if (fitsAbove) return { top: above, left: alignedLeft, placement: 'above' };
  if (start.fits) return { top: besideTop, left: start.left, placement: 'start' };
  return middle;
}
