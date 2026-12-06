import { useTranslations } from 'next-intl';

import { PageLoader } from '@/design-system/primitives/loader/Loader';
import { PageContainer } from '@/shell/PageContainer';

/** 05 the moment a navigation starts: its title and line, the GOTCHA loader under them (Omer, 29.11). */
export default function Loading() {
  const t = useTranslations('approvals');
  const common = useTranslations('common');
  return (
    <PageContainer layout="screen" title={t('title')} description={t('description')}>
      <PageLoader label={common('loading')} testid="approvals-loading" />
    </PageContainer>
  );
}
