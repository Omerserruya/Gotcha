/**
 * The language a signed-in person works in, put into the URL at sign-in.
 *
 * ★★ WHY (Alea, 2026-11-25). The locale lives in the URL and next-intl picks
 *   it from the browser on a first visit. A person's own interface language
 *   (`PUT /me/locale`) and the workspace's (`Tenant.defaultLocale`) were
 *   stored and never read for it, so a Hebrew account on an English browser
 *   worked in /en/ on every screen. The sign-in record now answers `locale`
 *   (the language the person chose, else null) and the landing follows it.
 *   `null` is today's behaviour exactly: browser detection.
 *
 * ⚠ NOT THE WORKSPACE'S, YET. Tenant.defaultLocale defaults to "en", so a
 *   workspace that never chose would answer "en" and push a Hebrew owner on
 *   a Hebrew browser out of /he/. It joins the rule after a backfill Omer
 *   approves (Supervisior, 2026-11-25).
 */

/**
 * The languages a landing may name. `auth` may not import `i18n`, so the list
 * is written here; `src/sign-in-locales.test.ts` fails the moment it differs
 * from `i18n/locales`' LOCALE_CODES.
 */
export const SIGN_IN_LOCALES = ['en', 'he'] as const;
export type SignInLocale = (typeof SIGN_IN_LOCALES)[number];

function isServed(value: unknown): value is SignInLocale {
  return typeof value === 'string' && (SIGN_IN_LOCALES as readonly string[]).includes(value);
}

/** next-intl's own cookie: same name and attributes, so the two never disagree. */
export const LOCALE_COOKIE = 'NEXT_LOCALE';
export const localeCookieOptions = { path: '/', sameSite: 'lax' as const };

/** The record's answer, or null for anything that is not a language we serve. */
export function servedLocale(value: unknown): SignInLocale | null {
  return isServed(value) ? value : null;
}

/**
 * The in-app path in `locale`: its own locale prefix swapped, or the prefix
 * added to a path that has none (`/settings/security`, `/`). The query and
 * the hash ride along. `null` leaves the path exactly as it was.
 */
export function inLocale(path: string, locale: SignInLocale | null): `/${string}` {
  if (!locale) return path as `/${string}`;
  const cut = path.search(/[?#]/);
  const pathname = cut === -1 ? path : path.slice(0, cut);
  const rest = cut === -1 ? '' : path.slice(cut);
  const first = /^\/([^/]+)(\/.*)?$/.exec(pathname);
  if (first && isServed(first[1])) return `/${locale}${first[2] ?? ''}${rest}`;
  return `/${locale}${pathname === '/' ? '' : pathname}${rest}`;
}
