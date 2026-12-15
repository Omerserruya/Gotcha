import { connection } from 'next/server';
import { getTranslations } from 'next-intl/server';

import { IG_MATCH_ROLE_GATE } from '@/features/products/instagram-gate';
import { InstagramContentScreen } from '@/features/products/InstagramContentScreen';
import { kindOf, loadInstagramContent } from '@/features/products/load-instagram-content';
import { Link } from '@/i18n/navigation';
import { passesRoleGate } from '@/permissions/backend-role';
import { loadPermissions } from '@/shell/load-permissions';
import { PageContainer } from '@/shell/PageContainer';
import { pageMetadata } from '@/shell/page-metadata';

import styles from '@/features/products/Products.module.css';

export const generateMetadata = pageMetadata('studio.products');

/**
 * Instagram content matched to products (F2.1). Deciding a match is the
 * route's requireRole("OWNER", "ADMIN") (instagram-gate.ts), so a role it
 * would refuse reads the page without buttons.
 * A role we cannot name (custom) is offered them; the route answers 403 and
 * the row says so.
 */
export default async function Page({
  searchParams,
}: {
  readonly searchParams?: Promise<{ readonly kind?: string; readonly cursor?: string }>;
}) {
  await connection();
  const t = await getTranslations('knowledge.products.instagram');
  const nav = await getTranslations('navigation');
  const params = (await searchParams) ?? {};
  const kind = kindOf(params.kind);
  const cursor = typeof params.cursor === 'string' && params.cursor ? params.cursor : null;
  const [{ roleKey }, read] = await Promise.all([
    loadPermissions(),
    loadInstagramContent(kind, cursor),
  ]);
  const canDecide = passesRoleGate(IG_MATCH_ROLE_GATE, roleKey) !== false;
  return (
    <PageContainer
      layout="screen"
      title={t('title')}
      description={t('description')}
      actions={
        <Link href="/studio/products" className={styles.igBack} data-testid="ig-back">
          {nav('studio.products')}
        </Link>
      }
    >
      <InstagramContentScreen read={read} kind={kind} cursor={cursor} canDecide={canDecide} />
    </PageContainer>
  );
}
