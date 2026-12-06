import { useTranslations } from 'next-intl';

import { PageLoader } from '@/design-system/primitives/loader/Loader';

/**
 * Home the moment a navigation starts. Everything on it is read - the
 * greeting is the viewer's name and the hour, the line is the day's
 * figures - so it is the GOTCHA loader until it answers (Omer, 29.11: a
 * whole page on its way draws the loader).
 */
export default function Loading() {
  const common = useTranslations('common');
  return <PageLoader label={common('loading')} testid="home-loading" />;
}
