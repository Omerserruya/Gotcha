import { describe, expect, it } from 'vitest';

import { SIGN_IN_LOCALES } from '@/auth/locale-landing';
import { LOCALE_CODES } from '@/i18n/locales';

/**
 * `auth` may not import `i18n`, so the languages a sign-in may land in are
 * written twice. This is what keeps the two lists one.
 */
describe('★★ a sign-in lands only in a language the app serves, and in every one', () => {
  it('auth’s list is i18n’s list', () => {
    expect([...SIGN_IN_LOCALES].sort()).toEqual([...LOCALE_CODES].sort());
  });
});
