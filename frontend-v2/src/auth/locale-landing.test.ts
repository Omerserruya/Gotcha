import { describe, expect, it } from 'vitest';

import { inLocale, servedLocale } from './locale-landing';

describe('★★ the landing in the person’s language (Alea, 2026-11-25)', () => {
  it.each([
    ['/en/inbox', 'he', '/he/inbox'],
    ['/he/inbox', 'he', '/he/inbox'],
    [
      '/en/studio/employees/abc?tab=readiness#gaps',
      'he',
      '/he/studio/employees/abc?tab=readiness#gaps',
    ],
    ['/en', 'he', '/he'],
    ['/inbox', 'he', '/he/inbox'],
    ['/settings/security?google=connected', 'he', '/he/settings/security?google=connected'],
    ['/', 'he', '/he'],
    ['/he/m/inbox', 'en', '/en/m/inbox'],
    // A segment that only looks like a locale is a path, not a prefix.
    ['/enroll/x', 'he', '/he/enroll/x'],
  ] as const)('%s in %s is %s', (path, locale, want) => {
    expect(inLocale(path, locale)).toBe(want);
  });

  it('null leaves the path exactly as it was', () => {
    expect(inLocale('/en/inbox?x=1', null)).toBe('/en/inbox?x=1');
  });

  it.each([
    ['he', 'he'],
    ['en', 'en'],
    ['fr', null],
    [null, null],
    [7, null],
  ])('a served language only: %s', (raw, want) => {
    expect(servedLocale(raw)).toBe(want);
  });
});
