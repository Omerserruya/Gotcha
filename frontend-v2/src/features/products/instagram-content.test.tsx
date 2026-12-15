import { render, screen, within } from '@testing-library/react';
import { createTranslator } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import { igContentPageSchema } from '@/api/contracts/products';
import heKnowledge from '@/i18n/messages/he/knowledge.json';
import knowledge from '@/i18n/messages/en/knowledge.json';

vi.mock('server-only', () => ({}));
vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: string) =>
    createTranslator({
      locale: 'en',
      messages: { knowledge },
      namespace: namespace as 'knowledge',
    }),
}));
vi.mock('@/i18n/navigation', () => ({
  Link: ({
    href,
    children,
    ...rest
  }: {
    href: { pathname: string; query?: Record<string, string> };
    children: React.ReactNode;
  }) => {
    const query = new URLSearchParams(href.query ?? {}).toString();
    return (
      <a href={query ? `${href.pathname}?${query}` : href.pathname} {...rest}>
        {children}
      </a>
    );
  },
}));
vi.mock('./MatchButtons', () => ({
  MatchButtons: ({ contentId, productId }: { contentId: string; productId: string }) => (
    <span data-testid={`buttons-${contentId}-${productId}`} />
  ),
}));

import { InstagramContentScreen } from './InstagramContentScreen';
import type { IgContentRead } from './load-instagram-content';

/** The route's own shape (itemView), parsed by the real contract. */
const PAGE = igContentPageSchema.parse({
  items: [
    {
      id: 'c1',
      mediaId: '1789',
      kind: 'post',
      mediaType: 'image',
      thumbnailUrl: '/api/uploads/ig/c1.jpg',
      permalink: 'https://www.instagram.com/p/abc/',
      caption: 'שמלת קיץ חדשה',
      publishedAt: null,
      expiresAt: null,
      matches: [
        {
          productId: 'p1',
          title: 'Summer dress',
          imageUrl: 'https://cdn.shop/p1.jpg',
          confidence: 'high',
          status: 'proposed',
        },
        {
          productId: 'p2',
          title: 'Belt',
          imageUrl: null,
          confidence: 'medium',
          status: 'confirmed',
        },
        { productId: 'p3', title: null, imageUrl: null, confidence: 'medium', status: 'rejected' },
        { productId: 'p4', title: 'Hat', imageUrl: null, confidence: 'low', status: 'archived' },
      ],
    },
    {
      id: 'c2',
      mediaId: '1790',
      kind: 'mention',
      mediaType: 'video',
      thumbnailUrl: null,
      permalink: 'https://evil.example/p/x',
      caption: null,
      publishedAt: null,
      expiresAt: null,
      matches: [],
    },
  ],
  nextCursor: 'c2',
});

const draw = async (props: Partial<Parameters<typeof InstagramContentScreen>[0]> = {}) =>
  render(
    await InstagramContentScreen({
      read: { ok: true, page: PAGE },
      kind: null,
      cursor: null,
      canDecide: true,
      ...props,
    }),
  );

describe('★★ F2.1 - Instagram content and the products in it (14.12)', () => {
  it('★ the contract keeps a page whose values the UI never named', () => {
    expect(PAGE.items).toHaveLength(2);
    expect(PAGE.items[0]!.matches[3]!.status).toBe('archived');
  });

  it('★★ an owner or admin gets Right and Wrong on a proposed match only', async () => {
    await draw();
    expect(screen.getByTestId('buttons-c1-p1')).toBeInTheDocument();
    expect(screen.queryByTestId('buttons-c1-p2')).toBeNull();
    expect(screen.getByTestId('ig-decided-c1-p2')).toHaveTextContent('Confirmed');
    expect(screen.getByTestId('ig-decided-c1-p3')).toHaveTextContent('Marked wrong');
    // A status we do not know: neither buttons nor a word for it.
    expect(screen.queryByTestId('buttons-c1-p4')).toBeNull();
    expect(screen.queryByTestId('ig-decided-c1-p4')).toBeNull();
    expect(screen.queryByTestId('ig-read-only')).toBeNull();
  });

  it('★★ anyone else reads it: no buttons, and told why', async () => {
    await draw({ canDecide: false });
    expect(screen.queryByTestId('buttons-c1-p1')).toBeNull();
    expect(screen.getByTestId('ig-read-only')).toHaveTextContent(
      'Only an owner or admin can confirm matches.',
    );
  });

  it('★ the card: our own picture, what it is, the caption, the way to Instagram', async () => {
    await draw();
    const card = screen.getByTestId('ig-content-c1');
    expect(card.querySelector('img')?.getAttribute('src')).toMatch(
      /\/api\/bff\/api\/uploads\/ig\/c1\.jpg$/,
    );
    expect(card).toHaveTextContent('Post');
    expect(card).toHaveTextContent('שמלת קיץ חדשה');
    expect(screen.getByTestId('ig-open-c1')).toHaveAttribute(
      'href',
      'https://www.instagram.com/p/abc/',
    );
    expect(
      within(screen.getByTestId('ig-match-c1-p1')).getByText('Strong match'),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId('ig-match-c1-p3')).getByText('Unnamed product'),
    ).toBeInTheDocument();
  });

  it('⚠ no picture: a placeholder; a link off Instagram: no link; no matches: said', async () => {
    await draw();
    expect(screen.getByTestId('ig-no-picture-c2')).toHaveTextContent('No picture');
    expect(screen.queryByTestId('ig-open-c2')).toBeNull();
    expect(screen.getByTestId('ig-content-c2')).toHaveTextContent('Mention');
    expect(screen.getByTestId('ig-content-c2')).toHaveTextContent('No products matched yet.');
  });

  it('★ the filter: all four kinds and All; the chosen one is marked; each keeps no cursor', async () => {
    await draw({ kind: 'reel' });
    const links = within(screen.getByTestId('ig-filter')).getAllByRole('link');
    expect(links.map((a) => a.getAttribute('href'))).toStrictEqual([
      '/studio/products/instagram',
      '/studio/products/instagram?kind=story',
      '/studio/products/instagram?kind=post',
      '/studio/products/instagram?kind=reel',
      '/studio/products/instagram?kind=mention',
    ]);
    expect(screen.getByTestId('ig-filter-reel')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('ig-filter-all')).not.toHaveAttribute('aria-current');
  });

  it('★ More keeps the kind; on a later page, the way back to the first', async () => {
    await draw({ kind: 'post', cursor: 'c0' });
    expect(screen.getByTestId('ig-more')).toHaveAttribute(
      'href',
      '/studio/products/instagram?kind=post&cursor=c2',
    );
    expect(screen.getByTestId('ig-first')).toHaveAttribute(
      'href',
      '/studio/products/instagram?kind=post',
    );
  });

  it('empty: said in words - one sentence for nothing at all, another for a filter', async () => {
    const empty: IgContentRead = { ok: true, page: { items: [], nextCursor: null } };
    const { unmount } = await draw({ read: empty });
    expect(screen.getByTestId('ig-empty')).toHaveTextContent(/Nothing from Instagram yet/);
    unmount();
    await draw({ read: empty, kind: 'story' });
    expect(screen.getByTestId('ig-empty')).toHaveTextContent('Nothing of this kind here yet.');
  });

  it.each([
    ['failed', /Couldn't read the Instagram content/],
    ['forbidden', /You don't have access to this page/],
  ] as const)('a read that %s: said, and no grid', async (reason, words) => {
    await draw({ read: { ok: false, reason } });
    expect(screen.getByTestId('ig-unavailable')).toHaveTextContent(words);
    expect(screen.queryByTestId('ig-grid')).toBeNull();
  });

  it('★ every key the screen uses exists in Hebrew too', () => {
    const he = heKnowledge.products.instagram;
    const en = knowledge.products.instagram;
    const keys = (o: object, p = ''): string[] =>
      Object.entries(o).flatMap(([k, v]) =>
        typeof v === 'object' && v ? keys(v, `${p}${k}.`) : [`${p}${k}`],
      );
    expect(keys(he).sort()).toStrictEqual(keys(en).sort());
    expect(heKnowledge.products.fromInstagram).toBeTruthy();
  });
});
