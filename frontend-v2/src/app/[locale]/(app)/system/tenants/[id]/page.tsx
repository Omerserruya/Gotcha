import { getTranslations } from 'next-intl/server';

import { billingWritesEnabled } from '@/api/client/billing-writes';
import { UserText } from '@/design-system/primitives/text/UserText';
import { loadTenant } from '@/features/console/load-tenant';
import { loadShopifyPrivateApps } from '@/features/console/load-shopify-private-apps';
import { loadCreateOptions } from '@/features/console/load-tenants';
import { TenantControls } from '@/features/console/TenantControls';
import { TenantCoupons } from '@/features/console/TenantCoupons';
import { TenantFacts } from '@/features/console/TenantFacts';
import { TenantDelete } from '@/features/console/TenantDelete';
import { TenantMembers } from '@/features/console/TenantMembers';
import { TenantShopifyApp } from '@/features/console/TenantShopifyApp';
import { TenantTermsEdit } from '@/features/console/TenantTermsEdit';
import { SupportEnter } from '@/features/support/SupportEnter';
import { pageMetadata } from '@/shell/page-metadata';
import { requireConsole } from '@/shell/require-console';
import { SettingsSection } from '@/shell/SettingsSection';

import styles from '@/features/console/Console.module.css';

/**
 * Console · one tenant - legacy `/system/tenants/[id]`, the parts in scope:
 * its facts, one billing card (provisioning, repair, resend, its terms and a
 * credit grant) and its coupons. Features, entitlements, bot settings and the
 * AI prompt viewer are not ported. Its owners and users are edited by hand
 * (Backend's manual-edit contract), and the last card deletes it for good.
 */
export default async function Page({
  params,
  searchParams,
}: {
  readonly params: Promise<{ readonly id: string }>;
  readonly searchParams: Promise<{ readonly support?: string | string[] }>;
}) {
  // The layout draws the unread state; the page reads nothing behind it.
  if ((await requireConsole()) !== 'open') return null;
  const { id } = await params;
  const { support } = await searchParams;
  const [t, nav, data, options, shopifyApps] = await Promise.all([
    getTranslations('console.detail'),
    getTranslations('console.sections'),
    loadTenant(id),
    loadCreateOptions(),
    loadShopifyPrivateApps(),
  ]);
  const back = { href: '/system/tenants', label: nav('tenants') };

  if (!data.tenant.ok) {
    return (
      <SettingsSection title={t('unreadTitle')} back={back}>
        <p className={styles.refused} role="alert" data-testid="tenant-unread">
          {data.tenant.missing ? t('missing') : t('unread')}
        </p>
      </SettingsSection>
    );
  }

  const tenant = data.tenant.value;
  return (
    <SettingsSection title={<UserText>{tenant.name}</UserText>} back={back}>
      {billingWritesEnabled() ? null : (
        <p className={styles.notice} data-testid="billing-held">
          {t('billingHeld')}
        </p>
      )}
      <TenantFacts tenant={tenant} provisioning={data.provisioning} />
      {/* Support mode (Omer, 2026-11-01): work inside this workspace as its admin. */}
      <SupportEnter tenantId={tenant.id} ended={support === 'ended'} />
      <TenantCoupons tenantId={tenant.id} coupons={data.coupons} assignable={data.assignable} />
      <TenantControls
        tenantId={tenant.id}
        name={tenant.name}
        status={tenant.status}
        isActive={tenant.isActive}
        planActive={tenant.planAccess.active}
      />
      {/*
        One billing card (Supervisor 05.12): the setup facts, the terms (Omer 05.12, PLAN.md
        3.8: plan, credits, trial and first charge date, discount) and a one-off credit grant.
        The old plan, end date and POC edits are retired: a POC is no longer offered.
      */}
      <TenantTermsEdit
        tenantId={tenant.id}
        plans={options.plans}
        billing={{
          status: tenant.status,
          access: tenant.planAccess,
          provisioning: data.provisioning,
          plans: data.plans,
        }}
      />
      {/* The private Shopify app, pasted at create or asked by the store (Supervisor 06.12). */}
      <TenantShopifyApp tenantId={tenant.id} read={shopifyApps} />
      <TenantMembers tenantId={tenant.id} members={tenant.users} />
      <TenantDelete tenantId={tenant.id} name={tenant.name} slug={tenant.slug} />
    </SettingsSection>
  );
}

export const generateMetadata = pageMetadata('sections.tenants', 'console');
