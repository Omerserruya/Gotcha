import { AlertTriangle } from 'lucide-react';
import { getTranslations } from 'next-intl/server';

import { Link } from '@/i18n/navigation';

import type { SystemAlert } from './load-home-data';
import styles from './Home.module.css';

/** Cards drawn before the rest collapse into one "and N more" link. */
export const SHOWN_ALERTS = 3;

/**
 * ★★ A connected system that needs someone, at the top of Home (Supervisor,
 *   2026-12-15): refused credentials (`auth`), a used-up plan (`quota`), or
 *   calls failing again and again (`failing`), worst first as `/health`
 *   orders them. Our words, never the provider's English.
 *
 * ★★ NEVER A DEAD END. On prod the GOTCHA tenant's Airtable sat on its plan
 *   limit from 12-13 with a one-line notice here, and nobody acted: nothing
 *   to press. Each card names the system and carries the way to it - the
 *   system's own page (`/studio/capabilities?system=<slug>`), which holds its
 *   Reconnect, Disconnect and plan state. Past three, one link to the list.
 *
 * ★ Only for someone who can act on it (`canFix`, from
 *   integrations:connections:connect, read by the page).
 */
export async function SystemAlerts({
  alerts,
  canFix = true,
}: {
  readonly alerts: readonly SystemAlert[];
  readonly canFix?: boolean;
}) {
  if (alerts.length === 0 || !canFix) return null;
  const t = await getTranslations('common.integrationAlert');
  const tq = await getTranslations('common.integrationQuota');
  const shown = alerts.slice(0, SHOWN_ALERTS);
  const more = alerts.length - shown.length;
  return (
    <div className={styles.quotaAlerts} data-testid="home-system-alerts">
      {shown.map((alert) => (
        <div
          key={alert.key}
          className={styles.quotaAlert}
          role="alert"
          data-testid={`home-system-${alert.kind}-${alert.slug}`}
        >
          <AlertTriangle className={styles.quotaIcon} size={18} strokeWidth={1.8} aria-hidden />
          <div className={styles.quotaBody}>
            <p className={styles.quotaTitle}>{t(`${alert.kind}.title`, { name: alert.name })}</p>
            <p className={styles.quotaText}>
              {alert.kind === 'quota'
                ? tq('paused', { name: alert.name })
                : alert.kind === 'auth'
                  ? t('auth.text', { name: alert.name })
                  : t('failing.text', { count: alert.failures, hours: alert.windowHours })}
            </p>
          </div>
          <Link
            href={{ pathname: '/studio/capabilities', query: { system: alert.slug } }}
            className={styles.quotaFix}
            data-testid={`home-system-fix-${alert.slug}`}
          >
            {t('fix')}
          </Link>
        </div>
      ))}
      {more > 0 ? (
        <Link
          href="/studio/capabilities"
          className={styles.quotaMore}
          data-testid="home-system-more"
        >
          {t('more', { count: more })}
        </Link>
      ) : null}
    </div>
  );
}
