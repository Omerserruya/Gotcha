import { useTranslations } from 'next-intl';

import { PageLoader } from '@/design-system/primitives/loader/Loader';
import { PageContainer } from '@/shell/PageContainer';

/** The AI's failed actions before their first read, the console's sidebar still on screen. */
export default function Loading() {
  const t = useTranslations('common');
  return (
    <PageContainer layout="screen">
      <PageLoader label={t('loading')} testid="route-skeleton" />
    </PageContainer>
  );
}
