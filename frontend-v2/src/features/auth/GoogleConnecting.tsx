'use client';

import { useTranslations } from 'next-intl';

import { Loader } from '@/design-system/primitives/loader/Loader';

import styles from './GoogleConnecting.module.css';

/**
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ "מתחברים עם Google…" - EVERY IN-BETWEEN OF A GOOGLE SIGN-IN (2026-11-29)
 * ════════════════════════════════════════════════════════════════════════════
 * Omer on the Android walk: the sign-in FORM flashed while nothing was asked
 * of him - before Google (?google=start), after it (the source flow's
 * resume), and in the app between the return and the inbox - and he took it
 * for a failure. Each of those states draws this one screen instead.
 *
 * ★ Full frame, fixed over everything on the page (the editorial aside too),
 *   in the frame's own ground: it may be rendered from inside the form's
 *   column (SignInPanel) or the screen (SignInScreen) and covers the same.
 * ★ No props: one sentence, one mark, the same everywhere. The form comes
 *   back only when a step needs the person, or one failed.
 */
/**
 * How long the screen may stay up with nothing having navigated before it
 * gives up (Supervisor, 29.11): sign-in is the only way in, so a leg that
 * never answers must never spin forever. Shared by the panel's two web legs
 * and the app's overlay, so both give up at the same moment.
 */
export const GOOGLE_CONNECTING_TIMEOUT_MS = 15_000;

export function GoogleConnecting() {
  const t = useTranslations('auth.google');
  const word = t('connecting');
  return (
    <div className={styles.connecting} data-testid="google-connecting">
      {/* The mark is the status a screen reader announces; the line is for the eye only. */}
      <Loader size={64} label={word} />
      <p className={styles.word} aria-hidden="true">
        {word}
      </p>
    </div>
  );
}
