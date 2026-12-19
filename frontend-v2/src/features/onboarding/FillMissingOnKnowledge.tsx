'use client';

import type { JobGap } from '@/api/contracts/onboarding-v2';
import { useRouter } from '@/i18n/navigation';

import { FillMissing } from './FillMissing';

/**
 * Home's to-do after a PARTIAL scan (complete_business_details) opens
 * Knowledge with `?fill=business`: the same form the scan showed. Saved, it
 * goes back to Home, where the server's step says whether anything is left.
 */
export function FillMissingOnKnowledge({ gaps }: { readonly gaps: readonly JobGap[] }) {
  const router = useRouter();
  return <FillMissing gaps={gaps} onFinished={() => router.push('/home')} />;
}
