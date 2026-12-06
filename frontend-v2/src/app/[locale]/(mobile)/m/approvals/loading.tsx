import { useTranslations } from 'next-intl';

import { PageLoader } from '@/design-system/primitives/loader/Loader';
import ui from '@/features/mobile/mobile-ui.module.css';
import { MobileBarStill } from '@/shell/mobile/MobileBarStill';

/** The approvals while they load: the title for real, the lead line, the two chips, request cards. */
export default function Loading() {
  const t = useTranslations('mobile');
  return (
    <div className={ui.screen} data-testid="mobile-approvals-loading">
      <MobileBarStill title={t('approvals.title')} />
      <PageLoader label={t('loading.approvals')} />
    </div>
  );
}
