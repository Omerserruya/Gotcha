import { useTranslations } from 'next-intl';

import styles from './Customers.module.css';

/**
 * 04's header actions as `loading.tsx` draws them: the same search and "Add a customer", still.
 *
 * ★ SERVER ONLY, ON PURPOSE. The live ones are client components, and a loading segment's client
 * chunks go out as `<script async>` with no CSP nonce: /customers logged three refused scripts on
 * every visit (smovee walk, 2026-12-07; loading-no-client.test.ts). These draw the same classes and
 * words, and do nothing until the page replaces them a moment later.
 */
export function CustomersActionsStill() {
  const t = useTranslations('customers');
  return (
    <div className={styles.headActions} data-testid="customers-actions-still">
      <div className={styles.search} role="search" aria-label={t('search.label')}>
        <span className={styles.searchField}>
          <input
            type="search"
            className={styles.searchInput}
            placeholder={t('search.placeholder')}
            aria-label={t('search.label')}
            disabled
          />
        </span>
      </div>
      <div className={styles.addWrap}>
        <button type="button" className={styles.addCustomer} disabled>
          {t('add.label')}
        </button>
      </div>
    </div>
  );
}
