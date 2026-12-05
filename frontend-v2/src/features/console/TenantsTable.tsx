import { useFormatter, useTranslations } from 'next-intl';

import {
  StatusIndicator,
  type StatusTone,
} from '@/design-system/primitives/status/StatusIndicator';

import type { ProvisioningStatus, TenantBilling, TenantRow } from '@/api/contracts/console';
import { Button } from '@/design-system/primitives/button/Button';
import { Input } from '@/design-system/primitives/input/Input';
import { UserText } from '@/design-system/primitives/text/UserText';
import { Link } from '@/i18n/navigation';

import { TenantStatusBadge } from './badges';
import { billingBadge } from './billing-badge';
import { tenantBillingState } from './billing-state';
import styles from './Console.module.css';

/**
 * Search, as legacy has it: name or slug, the route's own `contains` match
 * (system.ts:107). A GET form - the search is in the address, so a filtered
 * list is a link an operator can send.
 */
export function TenantSearch({ search }: { readonly search: string }) {
  const t = useTranslations('console.tenants.search');
  return (
    <form role="search" method="get" className={styles.search}>
      <Input
        label={t('label')}
        labelHidden
        name="q"
        type="search"
        defaultValue={search}
        placeholder={t('placeholder')}
      />
      <Button type="submit" variant="secondary" size="sm">
        {t('submit')}
      </Button>
    </form>
  );
}

/** A count the route did not send is a cell with nothing to say, never a 0. */

/**
 * The tenants (legacy `system/tenants/page.tsx`): who, how many people and
 * conversations, the plan they hold, and the state they are in - with the
 * billing state a PENDING_PAYMENT tenant's own request decides. The name
 * opens the tenant's own page, where its actions are.
 */
export function TenantsTable({
  tenants,
  total,
  provisioning,
  search,
}: {
  readonly tenants: readonly TenantRow[];
  readonly total: number;
  readonly provisioning: Readonly<Record<string, ProvisioningStatus>>;
  readonly search: string;
}) {
  const t = useTranslations('console.tenants');
  /** A count in words, or "-" for one the route did not send. */
  const count = (key: 'users' | 'conversations' | 'channels', value: number | null) =>
    value === null ? '-' : t(`usage.${key}`, { count: value });

  if (tenants.length === 0) {
    return (
      <p className={styles.quiet} data-testid="tenants-empty">
        {search ? t('noMatch', { search }) : t('empty')}
      </p>
    );
  }

  return (
    <>
      {/* Ten columns: on a narrow screen the table scrolls inside its frame, never the page. */}
      <div className={styles.tableScroll}>
        <div className={`${styles.table} ${styles.tableWide}`} role="table" aria-label={t('title')}>
          <div className={styles.head} role="row">
            <span className={styles.colName} role="columnheader">
              {t('columns.organization')}
            </span>
            {/* Billing first after the name (Omer 05.12): what is set one tenant at a time is in view. */}
            <span className={styles.colBilling} role="columnheader">
              {t('columns.mode')}
            </span>
            <span className={styles.colBilling} role="columnheader">
              {t('columns.credits')}
            </span>
            <span className={styles.colCard} role="columnheader">
              {t('columns.card')}
            </span>
            <span className={styles.colBilling} role="columnheader">
              {t('columns.firstCharge')}
            </span>
            <span className={styles.colUsage} role="columnheader">
              {t('columns.usage')}
            </span>
            <span className={styles.colState} role="columnheader">
              {t('columns.state')}
            </span>
          </div>
          {tenants.map((tenant) => {
            const billing = tenantBillingState(
              tenant.status,
              Object.hasOwn(provisioning, tenant.id) ? provisioning[tenant.id] : undefined,
            );
            return (
              <div
                key={tenant.id}
                className={styles.row}
                role="row"
                data-testid={`tenant-${tenant.id}`}
              >
                <span className={styles.colName} role="cell">
                  <Link
                    href={`/system/tenants/${tenant.id}`}
                    className={`${styles.colName} ${styles.rowLink}`}
                  >
                    <UserText className={styles.name}>{tenant.name}</UserText>
                    <span className={styles.slug} dir="ltr">
                      {tenant.slug}
                    </span>
                  </Link>
                </span>
                <BillingCells billing={tenant.billing} />
                {/* Merged (Supervisor 05.12): the row fits the card at 1440 with billing in view. */}
                <span className={styles.colUsage} role="cell" data-testid="tenant-usage">
                  <span>{count('users', tenant._count.users)}</span>
                  <span className={styles.slug}>
                    {/* Each count kept whole: "2 ערוצים" never splits across lines. */}
                    <span className={styles.nowrap}>
                      {count('conversations', tenant._count.conversations)}
                    </span>
                    {' · '}
                    <span className={styles.nowrap}>
                      {count('channels', tenant._count.channelAccounts)}
                    </span>
                  </span>
                </span>
                {/* The plan's access and the tenant's state, stacked in one column (Supervisor 05.12). */}
                <span className={styles.colState} role="cell">
                  <span data-testid="tenant-plan">
                    <BillingBadgeView billing={tenant.billing} />
                  </span>
                  <span data-testid="tenant-status">
                    <TenantStatusBadge
                      status={tenant.status}
                      isActive={tenant.isActive}
                      billing={billing}
                    />
                  </span>
                </span>
              </div>
            );
          })}
        </div>
      </div>
      {total > tenants.length ? (
        <p className={styles.quiet} data-testid="tenants-shown">
          {t('shown', { shown: tenants.length, total })}
        </p>
      ) : null}
    </>
  );
}

/**
 * A row's billing (PLAN.md 3.7), for setting first charge dates one by one
 * (Omer 05.12): the mode, credits a month and left, a card, and the date the
 * console set. Unread billing is "-" in every cell, never "none" or "no".
 */
function BillingCells({ billing }: { readonly billing: TenantBilling | null }) {
  const t = useTranslations('console.tenants.billing');
  const format = useFormatter();
  if (!billing) {
    return (
      <>
        {(['mode', 'credits', 'card', 'firstCharge'] as const).map((key) => (
          <span
            key={key}
            className={key === 'card' ? styles.colCard : styles.colBilling}
            role="cell"
            title={t('unread')}
            data-testid={`tenant-${key}`}
          >
            -
          </span>
        ))}
      </>
    );
  }
  const mode = (['POC', 'PLAN', 'NONE'] as const).find((each) => each === billing.mode);
  const day = (date: string) =>
    format.dateTime(new Date(`${date.slice(0, 10)}T00:00:00Z`), {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
  return (
    <>
      <span className={styles.colBilling} role="cell" data-testid="tenant-mode">
        <span>{mode ? t(`mode.${mode}`) : billing.mode}</span>
        {billing.planName && mode !== 'NONE' && billing.planName !== billing.mode ? (
          <span className={styles.slug}>{billing.planName}</span>
        ) : null}
      </span>
      <span className={styles.colBilling} role="cell" data-testid="tenant-credits">
        <span>
          {billing.monthlyCredits === null
            ? '-'
            : t('perMonth', { credits: billing.monthlyCredits })}
        </span>
        {billing.creditsLeft !== null ? (
          <span className={styles.slug}>
            {t('left', { credits: Math.round(billing.creditsLeft) })}
          </span>
        ) : null}
      </span>
      <span className={styles.colCard} role="cell" data-testid="tenant-card">
        {billing.hasCard === null ? '-' : billing.hasCard ? t('card.yes') : t('card.no')}
      </span>
      <span className={styles.colBilling} role="cell" data-testid="tenant-firstCharge">
        <span>
          {billing.chargeDateSet && billing.firstChargeAt
            ? day(billing.firstChargeAt)
            : t('notSet')}
        </span>
        {billing.aiStopped ? <span className={styles.refused}>{t('aiStopped')}</span> : null}
      </span>
    </>
  );
}

const BADGE_TONE: Record<string, StatusTone> = {
  paying: 'done',
  trial: 'waiting',
  stopped: 'waiting',
  dunning: 'waiting',
  poc: 'neutral',
  none: 'neutral',
  canceled: 'neutral',
  other: 'neutral',
};

/** The row's billing as one badge (billing-badge.ts); "-" when billing was not read. */
function BillingBadgeView({ billing }: { readonly billing: TenantBilling | null }) {
  const t = useTranslations('console.tenants.billing.badge');
  const format = useFormatter();
  if (!billing) return <span title={t('unread')}>-</span>;
  const badge = billingBadge(billing);
  const text =
    badge.kind === 'trial'
      ? badge.until
        ? t('trialUntil', {
            date: format.dateTime(new Date(`${badge.until.slice(0, 10)}T00:00:00Z`), {
              day: 'numeric',
              month: 'short',
              timeZone: 'UTC',
            }),
          })
        : t('trial')
      : t(badge.kind);
  return <StatusIndicator tone={BADGE_TONE[badge.kind] ?? 'neutral'}>{text}</StatusIndicator>;
}
