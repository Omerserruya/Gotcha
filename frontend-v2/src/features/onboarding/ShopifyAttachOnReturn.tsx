'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';

import type { PendingInstall } from '@/api/contracts/shopify-install';
import { claimShopifyInstall } from '@/features/capabilities/shopify-actions';
import { ShopifyClaimPrompt, type Refusal } from '@/features/capabilities/ShopifyClaimPrompt';
import { useRouter } from '@/i18n/navigation';
import { useSupport } from '@/support/support-context';

import { stepHref } from './preview';
import { saveStep } from './step-actions';
import styles from './SystemsStep.module.css';

/**
 * ★★ A CUSTOM-APP STORE BACK FROM SHOPIFY IS ATTACHED BY ITSELF, THEN THE
 * STEP MOVES ON (Omer 07.12).
 *
 * The owner installed this workspace's own app from its install link, so
 * the store can only be this workspace's: asking "Connect <shop>?" under a
 * second "Install" read as two ways to do one thing. On arrival the claim is
 * sent once, the step saved as channels, and the channels step opens.
 *
 * - Shopify's plan page owed: the browser goes there, as a press would.
 * - Refused: the claim prompt's own sentence and actions (retry, close, the
 *   plan page, or Omer's replace question), never a Connect button.
 * - Support mode: nothing is claimed (a store is the merchant's own), as the
 *   prompt draws nothing there.
 */
export function ShopifyAttachOnReturn({ pending }: { readonly pending: PendingInstall }) {
  const t = useTranslations('onboarding.systems.attach');
  const router = useRouter();
  const supported = useSupport().refuses('billing');
  const [refused, setRefused] = useState<Refusal | null>(null);
  const [attached, setAttached] = useState(false);
  // Once per arrival: React's dev double effect must not send a second claim.
  const sent = useRef(false);

  useEffect(() => {
    if (supported || sent.current) return;
    sent.current = true;
    void (async () => {
      const done = await claimShopifyInstall(false).catch(
        () => ({ ok: false, reason: 'failed' }) as const,
      );
      if (!done.ok) {
        setRefused(done.reason);
        return;
      }
      setAttached(true);
      if (done.planSelectionUrl) {
        window.location.assign(done.planSelectionUrl);
        return;
      }
      await saveStep('channels').catch(() => false);
      router.push(stepHref('/onboarding/channels', false));
    })();
  }, [supported, router]);

  if (supported) return null;
  if (refused) return <ShopifyClaimPrompt pending={pending} refused={refused} />;
  return (
    <p
      className={styles.attaching}
      role="status"
      data-testid={attached ? 'shopify-attached' : 'shopify-attaching'}
    >
      {attached
        ? t('done', { shop: pending.shopDomain })
        : t('working', { shop: pending.shopDomain })}
    </p>
  );
}
