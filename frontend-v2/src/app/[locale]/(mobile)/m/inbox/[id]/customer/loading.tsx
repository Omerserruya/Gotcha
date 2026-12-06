import { useTranslations } from 'next-intl';

import { PageLoader } from '@/design-system/primitives/loader/Loader';
import ui from '@/features/mobile/mobile-ui.module.css';
import { MobileBarStill } from '@/shell/mobile/MobileBarStill';

/**
 * The customer screen while it loads: the bar, then the GOTCHA loader
 * (Omer, 29.11).
 *
 * ⚠⚠ A SERVER COMPONENT, LIKE EVERY OTHER `loading.tsx` HERE. It was a client
 *    one (to read the id for its back link), and from inside the app the
 *    screen then never left its loading state: the page arrived and was not
 *    shown (Omer, 2026-11-04). A `loading.tsx` is given no params, so while
 *    it shows, back goes to the inbox, as the thread's own loading does.
 */
export default function Loading() {
  const t = useTranslations('mobile');
  return (
    <div className={ui.screen} data-testid="mobile-customer-info-loading">
      <MobileBarStill
        back={{ href: '/m/inbox', label: t('inbox.back') }}
        title={t('customerInfo.title')}
      />
      <PageLoader label={t('customerInfo.loading')} />
    </div>
  );
}
