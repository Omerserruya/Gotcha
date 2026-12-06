import { useTranslations } from 'next-intl';

/**
 * ★ A 403 IS AN ANSWER, NOT A FAILED READ (dev 06.12, AGENT on Settings > Channels and Studio >
 *   Knowledge). "We couldn't load this right now" invites a reload that will never work; this
 *   says why, and that nothing is broken.
 */
export function NotPermitted() {
  const t = useTranslations('errors');
  return (
    <p role="status" data-testid="not-permitted">
      {t('notPermitted')}
    </p>
  );
}
