import { getTranslations } from 'next-intl/server';

import { LineRouting } from '@/features/channels/phone-line/LineRouting';
import { loadPhoneLine } from '@/features/channels/phone-line/load-line';
import styles from '@/features/channels/phone-line/PhoneLine.module.css';
import { Link } from '@/i18n/navigation';
import { pageMetadata } from '@/shell/page-metadata';

/**
 * Settings · Channels · a phone line's call routing (Omer, 13.12): who
 * answers a customer's call, and how a call out is placed. The old app's
 * `/settings/voice-channels/[id]/routing`, opened from the line's row.
 */
export default async function Page({
  params,
}: {
  readonly params: Promise<{ readonly id: string }>;
}) {
  const { id } = await params;
  const t = await getTranslations('channels.phoneLine');
  const read = await loadPhoneLine(id);

  return (
    <div className={styles.form} data-testid="phone-line-page">
      <Link href="/settings/channels" className={styles.back} data-testid="phone-line-back">
        {t('back')}
      </Link>
      <header className={styles.sectionHead}>
        <h1 className={styles.sectionTitle}>{t('title')}</h1>
        <p className={styles.sectionSub}>
          {read.kind === 'ok' && read.line.identity ? (
            <>
              <bdi dir="ltr">{read.line.identity}</bdi>
              {' · '}
            </>
          ) : null}
          {t('subtitle')}
        </p>
      </header>
      {read.kind === 'ok' ? (
        <LineRouting
          lineId={read.line.id}
          initial={read.line.routing}
          members={read.line.members}
          teams={read.line.teams}
          meId={read.line.meId}
        />
      ) : (
        <p className={styles.warning} role="status" data-testid="phone-line-unread">
          {t(`unread.${read.kind}`)}
        </p>
      )}
    </div>
  );
}

export const generateMetadata = pageMetadata('settings.channels');
