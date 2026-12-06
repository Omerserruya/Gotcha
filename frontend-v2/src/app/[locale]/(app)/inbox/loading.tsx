import { useTranslations } from 'next-intl';

import { PageLoader } from '@/design-system/primitives/loader/Loader';
import { PageContainer } from '@/shell/PageContainer';

/**
 * The inbox before its first read: the GOTCHA loader where the two panels
 * will be (Omer, 29.11: a whole page on its way draws the loader; the
 * placeholders stay for a list refreshing in place, the queue's own).
 */
export default function Loading() {
  const t = useTranslations('common');
  return (
    <PageContainer bleed>
      <PageLoader label={t('loading')} testid="inbox-loading" />
    </PageContainer>
  );
}
