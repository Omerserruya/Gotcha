import { useTranslations } from 'next-intl';

import { PageLoader } from '@/design-system/primitives/loader/Loader';
import ui from '@/features/mobile/mobile-ui.module.css';
import { MobileBarStill } from '@/shell/mobile/MobileBarStill';

/** Outreach while it loads: the title for real, the four chips, a section, the campaigns. */
export default function Loading() {
  const t = useTranslations('mobile');
  return (
    <div className={ui.screen} data-testid="mobile-outreach-loading">
      <MobileBarStill title={t('outreach.title')} />
      <PageLoader label={t('loading.outreach')} />
    </div>
  );
}
