'use client';

import { useTranslations } from 'next-intl';
import { useState, useTransition } from 'react';

import { Button } from '@/design-system/primitives/button/Button';

import { decideMatch, type MatchDecision, type MatchRefusal } from './instagram-actions';
import styles from './Products.module.css';

/**
 * "Right" and "Wrong" on one product matched to an Instagram post. Both are
 * off while the answer is on its way; a refusal says why under them. On
 * success the page is re-read and the row shows the decision instead.
 */
export function MatchButtons({
  contentId,
  productId,
}: {
  readonly contentId: string;
  readonly productId: string;
}) {
  const t = useTranslations('knowledge.products.instagram');
  const [pending, start] = useTransition();
  const [refused, setRefused] = useState<MatchRefusal | null>(null);
  const decide = (action: MatchDecision) => {
    setRefused(null);
    start(async () => {
      const result = await decideMatch(contentId, productId, action);
      if (!result.ok) setRefused(result.reason);
    });
  };
  const id = `${contentId}-${productId}`;
  return (
    <div className={styles.igDecide}>
      <Button
        size="sm"
        variant="primary"
        disabled={pending}
        onClick={() => decide('confirm')}
        data-testid={`ig-confirm-${id}`}
      >
        {t('confirm')}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={pending}
        onClick={() => decide('reject')}
        data-testid={`ig-reject-${id}`}
      >
        {t('reject')}
      </Button>
      {refused ? (
        <p role="alert" className={styles.igRefused} data-testid={`ig-refused-${id}`}>
          {t(`refused.${refused}`)}
        </p>
      ) : null}
    </div>
  );
}
