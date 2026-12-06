import { useTranslations } from 'next-intl';

import { PageLoader } from '@/design-system/primitives/loader/Loader';
import ui from '@/features/mobile/mobile-ui.module.css';
import { MobileBarStill } from '@/shell/mobile/MobileBarStill';

/** One customer while it loads: the way back for real, the face, the tiles, the history card. */
export default function Loading() {
  const t = useTranslations('mobile');
  return (
    <div className={ui.screen} data-testid="mobile-customer-loading">
      <MobileBarStill back={{ href: '/m/customers', label: t('customers.back') }} />
      <PageLoader label={t('loading.customer')} />
    </div>
  );
}
