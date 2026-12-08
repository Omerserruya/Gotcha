'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useState, useTransition } from 'react';

import type { SYNC_STATES } from '@/api/contracts/products';
import { useRouter } from '@/i18n/navigation';
import { PERMISSIONS } from '@/permissions/catalogue';
import { usePermissions } from '@/permissions/permissions-context';

import { syncProducts, type SyncRefusal } from './products-actions';
import styles from './Products.module.css';

/** How often a running update is read again. */
export const SYNC_POLL_MS = 4000;
/** A running update is followed this long at most, then left to a reload. */
export const SYNC_FOLLOW_MS = 10 * 60 * 1000;

/**
 * "Update now" (POST /api/products/index/sync, 202): the copy is read again
 * from the store. While the server says it runs, the page is read again every
 * few seconds until it does not; the list and "last updated" follow.
 *
 * - 429 running: the same as started, it is followed.
 * - 429 too soon, 409 no store, 403: said, nothing started.
 * - Without ai:knowledge:write: no button, one line why.
 */
export function ProductsSync({
  state,
  settledAt,
}: {
  readonly state: (typeof SYNC_STATES)[number];
  /** When the last update ended, as the server said; a change means it settled. */
  readonly settledAt: string | null;
}) {
  const t = useTranslations('knowledge.products.sync');
  const router = useRouter();
  const { canSee } = usePermissions();
  const canSync = canSee(PERMISSIONS.ai.knowledge.write);
  /*
   * Pressed here, against the end time the server had then: once the server
   * names another end, that update is over. No effect resets it; it is read.
   */
  const [startedFrom, setStartedFrom] = useState<{ readonly settledAt: string | null } | null>(
    null,
  );
  const [refused, setRefused] = useState<SyncRefusal | null>(null);
  const [pending, start] = useTransition();
  const running =
    state === 'running' || (startedFrom !== null && startedFrom.settledAt === settledAt);

  useEffect(() => {
    if (!running) return;
    const until = Date.now() + SYNC_FOLLOW_MS;
    const timer = window.setInterval(() => {
      if (Date.now() > until) {
        window.clearInterval(timer);
        setStartedFrom(null);
        return;
      }
      router.refresh();
    }, SYNC_POLL_MS);
    return () => window.clearInterval(timer);
  }, [running, router]);

  const press = () =>
    start(async () => {
      setRefused(null);
      const result = await syncProducts().catch(() => ({ ok: false, reason: 'failed' }) as const);
      if (result.ok || result.reason === 'running') {
        setStartedFrom({ settledAt });
        return;
      }
      setRefused(result.reason);
    });

  return (
    <div className={styles.sync}>
      {canSync ? (
        <button
          type="button"
          className={styles.primary}
          disabled={running || pending}
          onClick={press}
          data-testid="products-sync"
        >
          {running ? t('running') : t('press')}
        </button>
      ) : (
        <p className={styles.quiet} data-testid="products-sync-read-only">
          {t('readOnly')}
        </p>
      )}
      {running ? (
        <p className={styles.quiet} role="status" data-testid="products-sync-running">
          {t('runningWhy')}
        </p>
      ) : state === 'failed' && !refused ? (
        <p className={styles.problem} data-testid="products-sync-failed">
          {t('failedLast')}
        </p>
      ) : null}
      {refused ? (
        <p className={styles.problem} role="alert" data-testid="products-sync-refused">
          {t(`refused.${refused}`)}
        </p>
      ) : null}
    </div>
  );
}
