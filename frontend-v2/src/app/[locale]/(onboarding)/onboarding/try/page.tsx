import { isPreview, stepHref } from '@/features/onboarding/preview';
import { redirect } from '@/i18n/navigation';

/** The old sandboxed questions to the employee (00h) are gone (Omer 06.12): step 4 asks the owner instead. Old links still land. */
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
