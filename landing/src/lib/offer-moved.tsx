import type { Metadata } from 'next';
import { pathFor, type Lang } from '@/lib/pages';

/**
 * /offer and /he/offer, now that the launch offer is over (Omer, 2026-11-30).
 *
 * The address is still linked from ads and old messages, so it stays, and sends
 * the reader to pricing in the same language, keeping the query string (utm_*,
 * fbclid) so the visit is still attributed. The way public/early-access.html
 * does it, because a static export has no redirects of its own; the gateway may
 * answer these addresses with a 301 first, and then this page is never served.
 *
 * It says nothing about the offer: no word of it is left on the site.
 */
export function offerMovedMetadata(lang: Lang): Metadata {
  return {
    robots: { index: false, follow: true },
    alternates: { canonical: pathFor('pricing', lang) },
  };
}

export function offerMovedPage(lang: Lang) {
  const to = pathFor('pricing', lang);
  return function Page() {
    return (
      <>
        <meta httpEquiv="refresh" content={`0;url=${to}`} />
        <script
          dangerouslySetInnerHTML={{
            __html: `location.replace(${JSON.stringify(to)} + location.search + location.hash);`,
          }}
        />
        <a href={to}>{lang === 'he' ? 'תמחור' : 'Pricing'}</a>
      </>
    );
  };
}
