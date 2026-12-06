import { useTranslations } from 'next-intl';

import { PageLoader } from '@/design-system/primitives/loader/Loader';

import { SkillsFrame } from './frame';

/** 09 the moment a navigation starts: its own frame, the GOTCHA loader where the library will be (Omer, 29.11). */
export default function Loading() {
  const t = useTranslations('common');
  return (
    <SkillsFrame archived={false}>
      <PageLoader label={t('loading')} />
    </SkillsFrame>
  );
}
