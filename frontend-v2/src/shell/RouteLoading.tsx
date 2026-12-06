import { getTranslations } from 'next-intl/server';

import { PageLoader } from '@/design-system/primitives/loader/Loader';

import { PageContainer } from './PageContainer';

/**
 * A route's `loading.tsx` (Omer, 2026-10-07): what Next shows the moment a
 * navigation starts - it is prefetched with the route - so the page's real
 * title is there at once and, under it, the GOTCHA loader until it streams
 * (Omer, 29.11: a whole page on its way draws the loader; placeholders stay
 * only where a list refreshes in place).
 *
 * ★ PER ROUTE, NOT ONE FOR ALL. A `loading.tsx` covers a navigation INTO its
 *   own segment; one at `(app)` sat above Studio's and Settings' shared
 *   layouts, so moving between two Studio pages had no boundary at all and
 *   the old page stayed on screen until the new one was whole (measured on
 *   dev, 7s throttle).
 *
 * The title is the route's own label - the key its page passes to
 * `pageMetadata`, so the two cannot drift.
 */
export async function RouteLoading({
  label,
}: {
  /** The page's `pageMetadata` key, in `navigation`. */
  readonly label: string;
}) {
  const nav = await getTranslations('navigation');
  const common = await getTranslations('common');
  return (
    <PageContainer layout="screen" title={nav(label)}>
      <PageLoader label={common('loading')} testid="route-loading" />
    </PageContainer>
  );
}
