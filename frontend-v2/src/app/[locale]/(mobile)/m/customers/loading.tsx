import { useTranslations } from 'next-intl';

import { PageLoader } from '@/design-system/primitives/loader/Loader';
import ui from '@/features/mobile/mobile-ui.module.css';
import { MobileBarStill } from '@/shell/mobile/MobileBarStill';

/** The customers while they load: the title for real, the search, the two chips, the people. */
export default function Loading() {
  const t = useTranslations('mobile');
  return (
    <div className={ui.screen} data-testid="mobile-customers-loading">
      <MobileBarStill title={t('customers.title')} />
      <PageLoader label={t('loading.customers')} />
    </div>
  );
}
