'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import type { GuideState, Guides } from '@/api/contracts/guides';
import { Button } from '@/design-system/primitives/button/Button';
import { useSheetFocus } from '@/design-system/primitives/overlay/use-sheet-focus';
import { usePathname } from '@/i18n/navigation';
import { useSupport } from '@/support/support-context';

import styles from './Tour.module.css';
import { markTour, readTours, restartTours } from './tour-actions';
import { TOUR_RESTART_EVENT } from './tour-events';
import {
  hiddenHere,
  placeCard,
  presentSteps,
  tourFor,
  type Box,
  type Placement,
} from './tour-model';
import type { Tour, TourStep } from './tour-registry';

export { TOUR_RESTART_EVENT };

/** The tours a person put off this visit ("Later"). */
const LATER_STORE = 'gotcha.tours.later';
/** How long a page may take to draw its anchors, and how often we look. */
const SETTLE_MS = 600;
const LOOK_MS = 250;
const GIVE_UP_MS = 5000;
/** Under this width the card is a sheet at the screen's foot. */
const SHEET_BELOW = 640;

function readLater(): ReadonlySet<string> {
  try {
    return new Set(JSON.parse(window.sessionStorage.getItem(LATER_STORE) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
}

function keepLater(later: ReadonlySet<string>) {
  try {
    window.sessionStorage.setItem(LATER_STORE, JSON.stringify([...later]));
  } catch {
    // A browser that keeps nothing asks again on the next page: harmless.
  }
}

const anchor = (target: string) =>
  document.querySelector<HTMLElement>(`[data-tour="${CSS.escape(target)}"]`);

/**
 * Drawn, not merely in the page: on a phone the rail is in the document but hidden, and a step
 * pointing at it would point at nothing.
 */
const drawn = (target: string) => (anchor(target)?.getClientRects().length ?? 0) > 0;

/** A Radix dialog or sheet is open: a tour never draws over one. */
const dialogOpen = () =>
  document.querySelector('[role="dialog"]:not([data-tour-card]), [role="alertdialog"]') !== null;

/**
 * The guided tours (`tour-registry.ts`): which one this page shows, and its seen state in the
 * person's own guides.
 *
 * ★ Nothing until the state is read; a failed read shows no tour at all.
 * ★ Never in support mode: the tour is the person's, not the admin looking at their workspace.
 * ★ One tour per page: a tour that ends here leaves the page alone until the next one.
 */
export function TourHost() {
  const pathname = usePathname();
  const { active: support } = useSupport();
  const [guides, setGuides] = useState<Guides | null>(null);
  const [later, setLater] = useState<ReadonlySet<string>>(() =>
    typeof window === 'undefined' ? new Set() : readLater(),
  );
  const [endedOn, setEndedOn] = useState<string | null>(null);
  /** Tours this screen could not draw, this visit: never marked, never in the way. */
  const [unshown, setUnshown] = useState<ReadonlySet<string>>(() => new Set());
  const writes = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    if (support) return;
    let live = true;
    void readTours().then((read) => {
      if (live && read.ok) setGuides(read.guides);
    });
    return () => {
      live = false;
    };
  }, [support]);

  useEffect(() => {
    if (support) return;
    function restart() {
      const none = new Set<string>();
      keepLater(none);
      setLater(none);
      setEndedOn(null);
      setUnshown(new Set());
      setGuides({});
      // After any write still on its way, so the last word is "unseen".
      writes.current = writes.current.then(() => restartTours());
    }
    window.addEventListener(TOUR_RESTART_EVENT, restart);
    return () => window.removeEventListener(TOUR_RESTART_EVENT, restart);
  }, [support]);

  const tour =
    guides === null || support || endedOn === pathname
      ? null
      : tourFor(pathname, guides, later, unshown);

  function end(ended: Tour, state: Extract<GuideState, 'snoozed' | 'done'>) {
    setGuides((now) => ({ ...now, [ended.key]: state }));
    setEndedOn(pathname);
    if (state === 'snoozed') {
      const next = new Set(later).add(ended.key);
      keepLater(next);
      setLater(next);
    }
    // One after another: the route reads, merges and writes the whole map.
    writes.current = writes.current.then(() => markTour(ended.key, state));
  }

  return tour ? (
    <TourRun
      key={`${tour.key} ${pathname}`}
      tour={tour}
      onEnd={(state) => end(tour, state)}
      onUnshown={() => setUnshown((now) => new Set(now).add(tour.key))}
    />
  ) : null;
}

/** Waits for the page's anchors, then walks the steps that are here. */
function TourRun({
  tour,
  onEnd,
  onUnshown,
}: {
  readonly tour: Tour;
  readonly onEnd: (state: 'snoozed' | 'done') => void;
  /** This screen cannot draw it: hidden by the layout, or no anchor came at all. */
  readonly onUnshown: () => void;
}) {
  const [steps, setSteps] = useState<readonly TourStep[] | null>(null);
  const onUnshownRef = useRef(onUnshown);
  useEffect(() => {
    onUnshownRef.current = onUnshown;
  });

  useEffect(() => {
    const started = Date.now();
    let timer = window.setTimeout(function look() {
      const here = dialogOpen() ? null : presentSteps(tour, drawn);
      if (here) {
        setSteps(here);
        return;
      }
      // Hidden by the layout (the rail on a phone): it will not draw here, so it steps aside now.
      if (!dialogOpen() && hiddenHere(tour, (target) => anchor(target) !== null, drawn)) {
        onUnshownRef.current();
        return;
      }
      if (Date.now() - started < GIVE_UP_MS) {
        timer = window.setTimeout(look, LOOK_MS);
        return;
      }
      // No anchor came, or a dialog stayed open: not marked seen; it steps aside for this visit.
      onUnshownRef.current();
    }, SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [tour]);

  return steps ? <TourCard tour={tour} steps={steps} onEnd={onEnd} /> : null;
}

function TourCard({
  tour,
  steps,
  onEnd,
}: {
  readonly tour: Tour;
  readonly steps: readonly TourStep[];
  readonly onEnd: (state: 'snoozed' | 'done') => void;
}) {
  const t = useTranslations('tours');
  const titleId = useId();
  const bodyId = useId();
  const card = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  const [frame, setFrame] = useState<{
    spot: Box | null;
    top: number;
    left: number;
    placement: Placement;
    sheet: boolean;
  } | null>(null);

  const step = steps[index]!;
  const anchored = steps.filter((each) => each.target !== null);
  const position = step.target === null ? null : anchored.indexOf(step) + 1;
  const welcome = step.target === null && index === 0;
  const last = index === steps.length - 1;

  useSheetFocus(card, { onEscape: () => onEnd('done') });

  useEffect(() => {
    if (step.target) anchor(step.target)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    card.current?.querySelector<HTMLElement>('[data-tour-primary]')?.focus();
  }, [step]);

  useLayoutEffect(() => {
    let raf = 0;
    function measure() {
      const node = card.current;
      if (!node) return;
      const target = step.target ? anchor(step.target) : null;
      const rect = target?.getBoundingClientRect();
      const spot =
        rect && rect.width > 0
          ? { top: rect.top, left: rect.left, width: rect.width, height: rect.height }
          : null;
      const screen = { width: window.innerWidth, height: window.innerHeight };
      const sheet = screen.width < SHEET_BELOW;
      const dir = document.documentElement.dir === 'rtl' ? 'rtl' : 'ltr';
      const placed = placeCard(
        spot,
        { width: node.offsetWidth, height: node.offsetHeight },
        screen,
        dir,
      );
      setFrame({ spot, ...placed, sheet });
    }
    function later() {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    }
    measure();
    window.addEventListener('resize', later);
    window.addEventListener('scroll', later, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', later);
      window.removeEventListener('scroll', later, true);
    };
  }, [step]);

  const copy = `${tour.id}.${step.id}`;

  return createPortal(
    <div className={styles.layer} data-tour-layer="" data-tour-id={tour.id}>
      {frame?.spot ? (
        <div
          className={styles.spot}
          aria-hidden="true"
          style={{
            top: frame.spot.top,
            left: frame.spot.left,
            width: frame.spot.width,
            height: frame.spot.height,
          }}
        />
      ) : (
        <div className={styles.scrim} aria-hidden="true" />
      )}
      <div
        ref={card}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        tabIndex={-1}
        className={styles.card}
        data-tour-card=""
        data-sheet={frame?.sheet ? '' : undefined}
        data-placement={frame?.placement}
        style={
          frame && !frame.sheet
            ? { top: frame.top, left: frame.left }
            : { visibility: frame ? undefined : 'hidden' }
        }
      >
        <div aria-live="polite">
          {position !== null ? (
            <p className={styles.count}>
              {t('controls.stepOf', { step: position, total: anchored.length })}
            </p>
          ) : null}
          <h2 id={titleId} className={styles.title}>
            {t(`${copy}.title`)}
          </h2>
          <p id={bodyId} className={styles.body}>
            {t(`${copy}.body`)}
          </p>
        </div>
        <div className={styles.actions}>
          {welcome ? (
            <>
              <Button variant="primary" size="sm" data-tour-primary="" onClick={() => setIndex(1)}>
                {t('controls.start')}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => onEnd('snoozed')}>
                {t('controls.later')}
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="primary"
                size="sm"
                data-tour-primary=""
                onClick={() => (last ? onEnd('done') : setIndex(index + 1))}
              >
                {last ? t('controls.done') : t('controls.next')}
              </Button>
              {index > 0 && steps[index - 1]!.target !== null ? (
                <Button variant="ghost" size="sm" onClick={() => setIndex(index - 1)}>
                  {t('controls.back')}
                </Button>
              ) : null}
            </>
          )}
          <button
            type="button"
            className={styles.skip}
            onClick={() => onEnd('done')}
            data-testid="tour-skip"
          >
            {t('controls.skip')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
