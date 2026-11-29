import { connection } from 'next/server';
import { getTranslations } from 'next-intl/server';

import { isLearningDate } from '@/api/contracts/learning';
import { LearningScreen } from '@/features/learning/LearningScreen';
import { loadLearning } from '@/features/learning/load-learning';
import { PageContainer } from '@/shell/PageContainer';
import { pageMetadata } from '@/shell/page-metadata';

export const generateMetadata = pageMetadata('studio.learning');

/**
 * Studio · Daily learning (Omer, 29.11; Backend's 2b): what GOTCHA learned
 * each night from the team's replies, a day at a time, with undo. `?date=` a
 * day; anything that is not one reads as the latest.
 */
export default async function Page({
  searchParams,
}: {
  readonly searchParams?: Promise<{ readonly date?: string }>;
}) {
  await connection();
  const t = await getTranslations('knowledge.learning');
  const params = (await searchParams) ?? {};
  const date = isLearningDate(params.date) ? params.date : null;
  const data = await loadLearning(date);
  return (
    <PageContainer layout="screen" title={t('title')} description={t('description')}>
      <LearningScreen {...data} selected={date} />
    </PageContainer>
  );
}
