import { AlertTriangle } from 'lucide-react';
import { getTranslations } from 'next-intl/server';

import styles from './Home.module.css';

/**
 * ★ A connection paused at its provider's plan limit (Omer, 30.11): one line
 * each, at the top of Home, in Omer's words with the catalogue's name. The
 * provider's own English (`lastError`) is never shown. Nothing when none is.
 */
export async function QuotaAlerts({
  paused,
}: {
  readonly paused: readonly { readonly slug: string; readonly name: string }[];
}) {
  if (paused.length === 0) return null;
  const t = await getTranslations('common.integrationQuota');
  return (
    <div className={styles.quotaAlerts} data-testid="home-quota-alerts">
      {paused.map((entry) => (
        <p
          key={entry.slug}
          className={styles.quotaAlert}
          role="alert"
          data-testid={`home-quota-${entry.slug}`}
        >
          <AlertTriangle className={styles.quotaIcon} size={15} strokeWidth={1.8} aria-hidden />
          <span>{t('paused', { name: entry.name })}</span>
        </p>
      ))}
    </div>
  );
}
