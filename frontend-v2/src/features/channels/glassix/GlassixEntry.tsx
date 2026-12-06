import { getTranslations } from 'next-intl/server';

import { Link } from '@/i18n/navigation';

import styles from './Glassix.module.css';

/** Under the channel list: a business moving from Glassix brings its history (`?panel=glassix`). */
export async function GlassixEntry() {
  const t = await getTranslations('channels.glassix.entry');
  return (
    <section className={styles.entry} data-testid="glassix-entry">
      <span className={styles.entryText}>
        <span className={styles.entryTitle}>{t('title')}</span>
        <span className={styles.note}>{t('body')}</span>
      </span>
      <Link
        href={{ pathname: '/settings/channels', query: { panel: 'glassix' } }}
        prefetch={false}
        className={styles.link}
        data-testid="glassix-open"
      >
        {t('open')}
      </Link>
    </section>
  );
}
