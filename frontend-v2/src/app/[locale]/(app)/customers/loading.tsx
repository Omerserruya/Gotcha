import { useTranslations } from 'next-intl';

import { PageLoader } from '@/design-system/primitives/loader/Loader';
import { PageContainer } from '@/shell/PageContainer';

import { CustomersActions } from '@/features/customers/CustomersActions';

/**
 * 04 the moment a navigation starts: its title, line, search and Add - the
 * page's own - and the GOTCHA loader where the people will be (Omer, 29.11).
 */
export default function Loading() {
  const t = useTranslations('customers');
  const common = useTranslations('common');
  return (
    <PageContainer
      layout="screen"
      fill
      title={t('title')}
      description={t('subline')}
      actions={<CustomersActions query="" />}
    >
      <PageLoader label={common('loading')} testid="customers-loading" />
    </PageContainer>
  );
}
