'use client';

import { useTranslations } from 'next-intl';
import { useEffect } from 'react';

import { Logo } from '@/design-system/brand/Logo';
import { WorkspaceSwitchList } from '@/tenant/WorkspaceSwitchList';
import type { WorkspaceChoice } from '@/tenant/workspaces';

import { BackoffRetry } from './BackoffRetry';
import { usePurchaseLinksAllowed } from './mobile/web-only';
import styles from './WorkspaceGate.module.css';

/**
 * The product's closed door (onboarding is a gate - Omer, 2026-10-07): no
 * rail, no ⌘K, one sentence and, where there is one, the way on.
 *
 *   waiting      a member of a workspace an admin is still setting up
 *   unavailable  the workspace's status could not be read: Retry, pressed by
 *                a person and resting longer after each try (`BackoffRetry`) -
 *                never the product, and never a lock-out that outlives a try
 *   payment      the checkout's payment page (`paymentPath`), in this
 *                language: the open checkout's, else the entry page
 */
export function WorkspaceGate({
  route,
  paymentPath = null,
  setupAdmin = null,
  workspaces = [],
  inApp = false,
}: {
  readonly route: 'waiting' | 'unavailable' | 'payment';
  readonly paymentPath?: string | null;
  /** Who is setting it up, when the server names them (only while it is). */
  readonly setupAdmin?: string | null;
  /** ★★ The person's other workspaces - a way out of this one (dev 14.12). */
  readonly workspaces?: readonly WorkspaceChoice[];
  /**
   * Drawn by /m, which the native app loads (App Store 3.1.1): inside the app
   * no way to the checkout - no button, no redirect - and the lead says what
   * is true there. The website and the web /m keep both.
   */
  readonly inApp?: boolean;
}) {
  const t = useTranslations('onboarding.gate');
  const purchaseLinks = usePurchaseLinksAllowed();
  const mayPay = !inApp || purchaseLinks;

  useEffect(() => {
    // The server already decided this workspace pays first; the browser obeys.
    if (route === 'payment' && paymentPath && mayPay) window.location.replace(paymentPath);
  }, [route, paymentPath, mayPay]);

  return (
    <main className={styles.gate} data-testid={`gate-${route}`}>
      <span className={styles.brand}>
        <Logo variant="framed" size={26} />
        GOTCHA
      </span>
      <div className={styles.card}>
        <h1 className={styles.title}>{t(`${route}.title`)}</h1>
        <p className={styles.lead} data-testid="gate-lead">
          {route === 'waiting' && setupAdmin
            ? t.rich('waiting.leadBy', { name: () => <bdi dir="auto">{setupAdmin}</bdi> })
            : route === 'payment' && !mayPay
              ? t('payment.leadApp')
              : t(`${route}.lead`)}
        </p>
        {route === 'unavailable' ? (
          <BackoffRetry
            className={styles.primary}
            label={t('unavailable.retry')}
            testid="gate-retry"
          />
        ) : route === 'payment' && paymentPath && mayPay ? (
          <a href={paymentPath} className={styles.primary} data-testid="gate-pay">
            {t('payment.go')}
          </a>
        ) : null}
        <WorkspaceSwitchList workspaces={workspaces} />
      </div>
    </main>
  );
}
