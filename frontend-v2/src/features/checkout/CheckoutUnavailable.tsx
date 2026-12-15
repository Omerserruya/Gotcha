import { useTranslations } from 'next-intl';

import { WorkspaceSwitchList } from '@/tenant/WorkspaceSwitchList';
import type { WorkspaceChoice } from '@/tenant/workspaces';

import { CheckoutFrame, SUPPORT_MAILTO } from './CheckoutFrame';
import styles from './Checkout.module.css';

/**
 * A link that is wrong, spent, or not this visitor's - one state whatever the
 * cause, because billing answers all three with the same 404 so that nobody
 * learns whether a reference exists.
 */
export function CheckoutUnavailable({
  workspaces = [],
}: {
  /** ★★ The person's other workspaces - a way out of a checkout that has none (dev 14.12). */
  readonly workspaces?: readonly WorkspaceChoice[];
} = {}) {
  const t = useTranslations('checkout');
  return (
    <CheckoutFrame
      title={t('unavailable.title')}
      lead={t('unavailable.lead')}
      testid="checkout-unavailable"
    >
      <p className={styles.actions}>
        <a className={styles.secondary} href={SUPPORT_MAILTO}>
          {t('support')}
        </a>
      </p>
      <WorkspaceSwitchList workspaces={workspaces} />
    </CheckoutFrame>
  );
}
