'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';

import { Button } from '@/design-system/primitives/button/Button';
import { StateDisplay } from '@/design-system/patterns/StateDisplay';
import { reportError } from '@/observability/logger';
import {
  isStaleActionError,
  reloadForStaleAction,
  willReloadForStaleAction,
} from '@/lib/stale-action';

/**
 * Route-level error boundary.
 *
 * Catches anything a page throws while rendering. The shell around it survives,
 * so the user keeps their navigation and can leave rather than being stranded
 * on a blank page.
 *
 * The error's own message is reported, never rendered. It is English, written
 * for engineers, and in this product it can quote customer data.
 */
export default function RouteError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const t = useTranslations('errors');
  /*
   * ★★ A server action from the build before this deploy (dev 14.12): one
   * reload of this URL instead of the error screen - see `stale-action.ts`.
   * Nothing is drawn while it reloads.
   */
  const [reloading] = useState(() => willReloadForStaleAction(error));

  useEffect(() => {
    if (reloadForStaleAction(error)) return;
    reportError(error, {
      region: 'route',
      digest: error.digest,
      ...(isStaleActionError(error) ? { staleAction: 'after_reload' } : {}),
    });
  }, [error]);

  if (reloading) return null;

  return (
    <StateDisplay
      tone="danger"
      title={t('page.title')}
      description={t('kind.unknown.body')}
      reference={error.digest ? t('referenceId', { requestId: error.digest }) : undefined}
      actions={
        <Button variant="primary" onClick={reset}>
          {t('boundary.recover')}
        </Button>
      }
    />
  );
}
