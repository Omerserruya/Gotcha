import { useTranslations } from 'next-intl';

import { PageLoader } from '@/design-system/primitives/loader/Loader';

import { AutomationsFrame } from './frame';

/** 09c the moment a navigation starts: its own frame and templates, the GOTCHA loader where the list will be (Omer, 29.11). */
export default function Loading() {
  const t = useTranslations('common');
  return (
    <AutomationsFrame deleted={false}>
      <PageLoader label={t('loading')} />
    </AutomationsFrame>
  );
}
