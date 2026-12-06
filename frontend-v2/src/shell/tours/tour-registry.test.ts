import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import en from '@/i18n/messages/en/tours.json';
import he from '@/i18n/messages/he/tours.json';
import { PRIMARY_NAVIGATION } from '@/shell/navigation';

import { ALL_TOURS, TOUR_KEYS } from './tour-registry';

/**
 * Every step of every tour (enumerated from the registry, not from the pages) has an anchor in the
 * source and its copy in both languages. A renamed anchor would otherwise skip its step silently.
 */
const SRC = join(__dirname, '..', '..');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [readFileSync(path, 'utf8')] : [];
  });
}

const code = sources(SRC).join('\n');
/** The rail writes `data-tour={`nav-${item.id}`}` and `nav-${active.id}-children`. */
const railAnchors = new Set(
  PRIMARY_NAVIGATION.flatMap((item) => [
    `nav-${item.id}`,
    ...(item.children?.length ? [`nav-${item.id}-children`] : []),
    ...(item.children ?? []).map((child) => `nav-child-${child.id}`),
  ]),
);

const at = (catalogue: unknown, path: string) =>
  path
    .split('.')
    .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], catalogue);

describe('★★ the tours registry', () => {
  it('keys are unique, versioned and fit the store (64)', () => {
    expect(new Set(TOUR_KEYS).size).toBe(TOUR_KEYS.length);
    for (const key of TOUR_KEYS) {
      expect(key).toMatch(/^tour:[a-z]+:v\d+$/);
      expect(key.length).toBeLessThanOrEqual(64);
    }
  });

  it.each(ALL_TOURS.flatMap((tour) => tour.steps.map((step) => [tour.id, step.id, step.target])))(
    '★ %s.%s: its anchor is in the source',
    (_tour, _step, target) => {
      if (target === null) return;
      const anchor = target as string;
      const template = anchor.endsWith('-children')
        ? 'data-tour={`nav-${active.id}-children`}'
        : anchor.startsWith('nav-child-')
          ? 'data-tour={`nav-child-${child.id}`}'
          : 'data-tour={`nav-${item.id}`}';
      expect(
        code.includes(`data-tour="${anchor}"`) ||
          (railAnchors.has(anchor) && code.includes(template)),
      ).toBe(true);
    },
  );

  it.each(
    ALL_TOURS.flatMap((tour) =>
      tour.steps.flatMap((step) => [`${tour.id}.${step.id}.title`, `${tour.id}.${step.id}.body`]),
    ),
  )('★ %s is written in English and Hebrew', (key) => {
    expect(at(en, key)).toEqual(expect.any(String));
    expect(at(he, key)).toEqual(expect.any(String));
  });

  it('a step with no anchor is only ever the first (the welcome card)', () => {
    for (const tour of ALL_TOURS) {
      tour.steps.forEach((step, index) => {
        if (step.target === null) expect(index).toBe(0);
      });
    }
  });
});
