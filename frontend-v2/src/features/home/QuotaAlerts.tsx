import { AlertTriangle } from 'lucide-react';
import { getTranslations } from 'next-intl/server';

import { Link } from '@/i18n/navigation';

import styles from './Home.module.css';

/**
 * ★ A connection paused at its provider's plan limit (Omer, 30.11): one card
 * each, at the top of Home, in Omer's words with the catalogue's name. The
 * provider's own English (`lastError`) is never shown. Nothing when none is.
 *
 * ★★ NEVER A DEAD END (Supervisor, 2026-12-15). On prod the GOTCHA tenant's
 *   Airtable sat on QUOTA_EXCEEDED from 12-13, this line was drawn, and nobody
 *   acted: it was one quiet sentence with nowhere to go. So each card names
 *   the system as a heading and carries the way to it - the system's own page
 *   (`/studio/capabilities?system=<slug>`), which already holds its Reconnect,
 *   Disconnect and plan state.
 *
 * ★ Only for someone who can act on it (`canFix`, from
 *   integrations:connections:connect, read by the page). A line nobody in
 *   the room can act on is the same dead end.
 */
export async function QuotaAlerts({
  paused,
  canFix = true,
}: {
  readonly paused: readonly { readonly slug: string; readonly name: string }[];
  readonly canFix?: boolean;
}) {
  if (paused.length === 0 || !canFix) return null;
  const t = await getTranslations('common.integrationQuota');
  return (
    <div className={styles.quotaAlerts} data-testid="home-quota-alerts">
      {paused.map((entry) => (
        <div
          key={entry.slug}
          className={styles.quotaAlert}
          role="alert"
          data-testid={`home-quota-${entry.slug}`}
        >
          <AlertTriangle className={styles.quotaIcon} size={18} strokeWidth={1.8} aria-hidden />
          <div className={styles.quotaBody}>
            <p className={styles.quotaTitle}>{t('title', { name: entry.name })}</p>
            <p className={styles.quotaText}>{t('paused', { name: entry.name })}</p>
          </div>
          <Link
            href={{ pathname: '/studio/capabilities', query: { system: entry.slug } }}
            className={styles.quotaFix}
            data-testid={`home-quota-fix-${entry.slug}`}
          >
            {t('fix')}
          </Link>
        </div>
      ))}
    </div>
  );
}
