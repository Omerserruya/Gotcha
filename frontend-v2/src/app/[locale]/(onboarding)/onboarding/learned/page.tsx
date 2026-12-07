import { isPreview, stepHref } from '@/features/onboarding/preview';
import { redirect } from '@/i18n/navigation';

/** The old 00f (what it learned) is step 4's questions now (Omer 06.12). Old links still land. */
export default async function Page({
  params,
  searchParams,
}: {
  readonly params: Promise<{ readonly locale: string }>;
  readonly searchParams?: Promise<{ readonly preview?: string }>;
}) {
  const [{ locale }, query] = await Promise.all([params, searchParams]);
  redirect({ href: stepHref('/onboarding/live', isPreview(query)), locale });
}
