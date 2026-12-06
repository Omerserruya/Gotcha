'use client';

import { useTranslations } from 'next-intl';

import type { ShopifyPrivateAppsRead } from './load-shopify-private-apps';
import styles from './Console.module.css';
import { RequestRow } from './ShopifyPrivateApps';

/**
 * The organization's private Shopify app (Supervisor 06.12): its status (link
 * sent, link expired, installed, revoked), the link's date, and a new link -
 * the same row as the Shopify apps page, from the same list filtered by this
 * tenant (Backend 06.12). Unread is said; no app is said.
 */
export function TenantShopifyApp({
  tenantId,
  read,
}: {
  readonly tenantId: string;
  readonly read: ShopifyPrivateAppsRead;
}) {
  const t = useTranslations('console.detail.shopifyApp');
  const rows = read.requests?.filter((row) => row.tenantId === tenantId) ?? null;
  return (
    <section
      className={styles.card}
      aria-labelledby="tenant-shopify-app"
      data-testid="tenant-shopify-app"
    >
      <h2 id="tenant-shopify-app" className={styles.cardTitle}>
        {t('title')}
      </h2>
      {rows === null ? (
        <p className={styles.notice} data-testid="tenant-shopify-app-unread">
          {t('unread')}
        </p>
      ) : rows.length === 0 ? (
        <p className={styles.quiet} data-testid="tenant-shopify-app-none">
          {t('none')}
        </p>
      ) : (
        <ul className={styles.list}>
          {rows.map((row) => (
            <RequestRow
              key={`${row.tenantId}-${row.shopDomain ?? ''}`}
              request={row}
              manual={read.settings?.entitlement === 'manual'}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
