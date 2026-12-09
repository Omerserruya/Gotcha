import { connection } from 'next/server';
import { getTranslations } from 'next-intl/server';

import { Text } from '@/design-system/primitives/text/Text';
import { readDeletionStatus } from '@/features/data-deletion/read-status';

import { LinkFrame } from '../_link-frame/LinkFrame';
import styles from '../recover/Recover.module.css';

/**
 * `/data-deletion?code=` - where Facebook or Instagram sends a person who asked for their data to
 * be deleted from GOTCHA (Meta's data deletion callback, services/webhook meta-deletion.ts). They
 * have no account: signed out (`SIGNED_OUT_ROUTES`). One public read, no side effect.
 *
 * ★ Rendered per request (`connection()`): a prerendered page has no CSP nonce.
 * ★ Server-drawn and without client code: nothing here needs a script.
 */
export default async function DataDeletionPage({
  searchParams,
}: {
  searchParams: Promise<{ code?: string | string[] }>;
}) {
  await connection();
  const { code } = await searchParams;
  const read = await readDeletionStatus(code);
  const t = await getTranslations('auth.dataDeletion');
  return (
    <LinkFrame
      editorial={{
        eyebrow: t('editorial.eyebrow'),
        headline: t('editorial.headline'),
        support: t('editorial.support'),
        status: t('editorial.status'),
      }}
    >
      <div className={styles.done} data-testid="data-deletion">
        <Text role="title" as="h1">
          {t('title')}
        </Text>
        <Text role="body" tone="muted" as="p">
          <span
            data-testid="data-deletion-status"
            data-status={read.kind === 'found' ? read.status : read.kind}
          >
            {read.kind === 'found'
              ? t(`status.${read.status}`)
              : read.kind === 'not_found'
                ? t('notFound')
                : t('unavailable')}
          </span>
        </Text>
        {read.kind === 'not_found' ? null : (
          <Text role="body" tone="muted" as="p">
            <span data-testid="data-deletion-code">
              {t.rich('code', { code: read.code, c: (chunks) => <bdi dir="ltr">{chunks}</bdi> })}
            </span>
          </Text>
        )}
      </div>
    </LinkFrame>
  );
}
