import { connection } from 'next/server';
import { getFormatter, getTranslations } from 'next-intl/server';

import { SEARCH_MAX } from '@/api/contracts/products';
import { loadProducts } from '@/features/products/load-products';
import { ProductsScreen } from '@/features/products/ProductsScreen';
import { Link } from '@/i18n/navigation';
import { PageContainer } from '@/shell/PageContainer';
import { pageMetadata } from '@/shell/page-metadata';

import styles from '@/features/products/Products.module.css';

export const generateMetadata = pageMetadata('studio.products');

/**
 * Studio · Products (Omer 07.12; Backend 2779a61dd): the product copy GOTCHA
 * keeps from the store. `?q=` a search by name, `?cursor=` the next page.
 */
export default async function Page({
  searchParams,
}: {
  readonly searchParams?: Promise<{ readonly q?: string; readonly cursor?: string }>;
}) {
  await connection();
  const t = await getTranslations('knowledge.products');
  const format = await getFormatter();
  const params = (await searchParams) ?? {};
  const q = typeof params.q === 'string' ? params.q.trim().slice(0, SEARCH_MAX) : '';
  const cursor = typeof params.cursor === 'string' && params.cursor ? params.cursor : null;
  const read = await loadProducts(q, cursor);
  const at = read.ok && read.index.lastSyncedAt ? new Date(read.index.lastSyncedAt) : null;
  // Written here, once: the same text on the server and in the browser; 24-hour in every language.
  const updated =
    at && !Number.isNaN(at.getTime())
      ? format.dateTime(at, {
          day: 'numeric',
          month: 'numeric',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23',
        })
      : null;
  return (
    <PageContainer
      layout="screen"
      title={t('title')}
      description={t('description')}
      actions={
        // F2.1: the posts customers wrote about, and the products matched to them.
        <Link
          href="/studio/products/instagram"
          className={styles.igBack}
          data-testid="products-instagram"
        >
          {t('fromInstagram')}
        </Link>
      }
    >
      <ProductsScreen read={read} q={q} cursor={cursor} updated={updated} />
    </PageContainer>
  );
}
