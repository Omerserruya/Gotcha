'use client';

import { useTranslations } from 'next-intl';

import styles from './Outreach.module.css';

/**
 * Meta's refusal, in Meta's own words (Omer, 01.12: "show Meta's error as
 * is"). Our words say only whose answer it is; theirs are never paraphrased,
 * and run in their own direction.
 */
export function MetaSaid({
  message,
  testId,
}: {
  readonly message: string;
  readonly testId: string;
}) {
  const t = useTranslations('templates');
  return (
    <span className={styles.formProblem} role="alert" data-testid={testId}>
      {t('metaSaid')} <bdi dir="auto">{message}</bdi>
    </span>
  );
}
