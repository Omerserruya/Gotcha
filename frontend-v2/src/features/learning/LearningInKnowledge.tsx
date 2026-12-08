import { useTranslations } from 'next-intl';

import { Link } from '@/i18n/navigation';

import { LearningSwitch } from './LearningControls';
import styles from './Learning.module.css';

/**
 * Daily learning on Knowledge (Omer 08.12): no area of its own in Studio, a
 * row here. Its name and what it does, the switch (ADMIN changes it, everyone
 * else sees it), and "What was learned": the day screen, where undo lives.
 * An unread setting is said, never drawn as off.
 */
export function LearningInKnowledge({ enabled }: { readonly enabled: boolean | null }) {
  const t = useTranslations('knowledge.learning');
  return (
    <section
      className={styles.inKnowledge}
      aria-label={t('title')}
      data-testid="knowledge-learning"
      data-tour="knowledge-learning"
    >
      {enabled === null ? (
        <>
          <p className={styles.inKnowledgeTitle}>{t('title')}</p>
          <p className={styles.problem} role="alert" data-testid="learning-settings-failed">
            {t('settingsFailed')}
          </p>
        </>
      ) : (
        <LearningSwitch enabled={enabled} label={t('title')} className={styles.inKnowledgeSwitch} />
      )}
      <p className={styles.quiet}>{t('inKnowledge.line')}</p>
      <Link href="/studio/learning" className={styles.link} data-testid="knowledge-learning-days">
        {t('inKnowledge.days')}
      </Link>
    </section>
  );
}
