import { describe, expect, it } from 'vitest';

import { signInRecordSchema } from './google-sign-in';

describe('★ the sign-in record’s locale (Alea, 2026-11-25)', () => {
  it.each([
    [{ locale: 'he' }, 'he'],
    [{ locale: 'fr' }, null],
    [{ locale: null }, null],
    [{}, null],
    [{ locale: 3 }, null],
  ])('the sign-in record’s locale %o reads as %s', (extra, want) => {
    expect(signInRecordSchema.parse({ method: 'password', ...extra }).locale).toBe(want);
  });
});
