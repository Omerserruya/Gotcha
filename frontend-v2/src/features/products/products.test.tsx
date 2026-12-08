import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { productIndexSchema } from '@/api/contracts/products';
import en from '@/i18n/messages/en/knowledge.json';
import he from '@/i18n/messages/he/knowledge.json';
import { PermissionsProvider } from '@/permissions/permissions-context';

const { syncProducts, refresh } = vi.hoisted(() => ({
  syncProducts: vi.fn(async (): Promise<unknown> => {
    throw new Error('a test must never start a real update');
  }),
  refresh: vi.fn(),
}));
const router = vi.hoisted(() => ({ refresh: (...a: unknown[]) => refresh(...a) }));
vi.mock('./products-actions', () => ({ syncProducts }));
vi.mock('server-only', () => ({}));
vi.mock('@/i18n/navigation', () => ({
  // One router, as next-intl's is: a new object per render would restart the timer.
  useRouter: () => router,
  Link: ({
    href,
    children,
    ...rest
  }: {
    href: string | { pathname: string; query?: Record<string, string> };
    children: ReactNode;
  }) => (
    <a
      href={
        typeof href === 'string'
          ? href
          : `${href.pathname}${href.query && Object.keys(href.query).length ? `?${new URLSearchParams(href.query)}` : ''}`
      }
      {...rest}
    >
      {children}
    </a>
  ),
}));

import { ProductsScreen } from './ProductsScreen';
import { SYNC_POLL_MS } from './ProductsSync';

const ADMIN = ['ai:knowledge:read', 'ai:knowledge:write'];
const wrap = (node: ReactNode, permissions = ADMIN, locale: 'en' | 'he' = 'en') =>
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ knowledge: locale === 'en' ? en : he }}
      timeZone="UTC"
    >
      <PermissionsProvider permissions={permissions as never} tenantId="t1">
        {node}
      </PermissionsProvider>
    </NextIntlClientProvider>,
  );

const index = (over: Record<string, unknown> = {}) =>
  productIndexSchema.parse({
    total: 2,
    lastSyncedAt: '2026-12-07T10:00:00.000Z',
    store: { slug: 'shopify' },
    sync: { state: 'idle', startedAt: null, finishedAt: '2026-12-07T10:00:00.000Z' },
    items: [
      {
        id: 'p1',
        title: 'Bugaboo Fox 5',
        price: '4290',
        currency: 'ILS',
        inStock: true,
        categories: ['Strollers'],
        updatedAt: null,
      },
      {
        id: 'p2',
        title: 'Rain cover',
        price: '129.90',
        currency: null,
        inStock: null,
        categories: [],
        updatedAt: null,
      },
    ],
    nextCursor: null,
    ...over,
  });

const show = (
  props: Partial<Parameters<typeof ProductsScreen>[0]> = {},
  permissions = ADMIN,
  locale: 'en' | 'he' = 'en',
) =>
  wrap(
    <ProductsScreen
      read={{ ok: true, index: index() }}
      q=""
      cursor={null}
      updated="7.12.2026, 10:00"
      {...props}
    />,
    permissions,
    locale,
  );

beforeEach(() => {
  syncProducts.mockReset();
  refresh.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('★★ the products screen (Omer 07.12)', () => {
  it('how many, from which store, when, and that the copy follows the store and GOTCHA answers from it', () => {
    show();
    expect(screen.getByTestId('products-count')).toHaveTextContent('2 products from Shopify');
    expect(screen.getByTestId('products-updated')).toHaveTextContent(
      'Last updated 7.12.2026, 10:00',
    );
    expect(screen.getByTestId('products-live-note')).toHaveTextContent(
      'Price and stock update from the store as soon as something changes, and GOTCHA answers customers from here.',
    );
  });

  it('★ a row is name, price and stock: no image anywhere', () => {
    const { container } = show();
    const row = screen.getByTestId('product-p1');
    expect(row).toHaveTextContent('Bugaboo Fox 5');
    expect(row).toHaveTextContent('Strollers');
    expect(row.querySelector('[data-testid="product-price"]')!.textContent).toBe('⁦₪4,290⁩');
    expect(row.querySelector('[data-testid="product-stock"]')).toHaveTextContent('In stock');
    expect(container.querySelector('img')).toBeNull();
  });

  it('★ no currency: the price as written, no symbol guessed; unknown stock is never "in stock"', () => {
    show();
    const row = screen.getByTestId('product-p2');
    expect(row.querySelector('[data-testid="product-price"]')!.textContent).toBe('129.90');
    const stock = row.querySelector('[data-testid="product-stock"]')!;
    expect(stock.textContent).toBe('Stock unknown');
    expect(stock.getAttribute('data-state')).toBe('unknown');
  });

  it('out of stock; no price', () => {
    show({
      read: {
        ok: true,
        index: index({
          items: [
            { id: 'p3', title: 'X', price: null, currency: 'ILS', inStock: false, categories: [] },
          ],
        }),
      },
    });
    expect(screen.getByTestId('product-p3')).toHaveTextContent('No price');
    expect(screen.getByTestId('product-p3')).toHaveTextContent('Out of stock');
  });

  it('★ searching: the matches are counted, not called the copy size; the clear link drops the words', () => {
    show({ q: 'fox', read: { ok: true, index: index({ total: 1 }) } });
    expect(screen.getByTestId('products-results')).toHaveTextContent('One product matches fox.');
    expect(screen.getByTestId('products-count')).toHaveTextContent('The copy from Shopify');
    expect(screen.getByTestId('products-count')).not.toHaveTextContent('1');
    expect(screen.getByTestId('products-search-clear').getAttribute('href')).toBe(
      '/studio/products',
    );
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('fox');
  });

  it('a search with nothing found says so, and no "copy is empty"', () => {
    show({ q: 'zzz', read: { ok: true, index: index({ total: 0, items: [] }) } });
    expect(screen.getByTestId('products-results')).toHaveTextContent('No products match zzz.');
    expect(screen.queryByTestId('products-none')).toBeNull();
  });

  it('the next page keeps the search; a later page offers the start', () => {
    show({ q: 'fox', cursor: 'c1', read: { ok: true, index: index({ nextCursor: 'c2' }) } });
    expect(screen.getByTestId('products-next').getAttribute('href')).toBe(
      '/studio/products?q=fox&cursor=c2',
    );
    expect(screen.getByTestId('products-first').getAttribute('href')).toBe(
      '/studio/products?q=fox',
    );
  });

  it('★ no store: its own state with the way to connect, no count or list', () => {
    show({ read: { ok: true, index: index({ store: null, total: 0, items: [] }) } });
    expect(screen.getByTestId('products-no-store')).toBeInTheDocument();
    expect(screen.getByTestId('products-connect').getAttribute('href')).toBe(
      '/studio/capabilities',
    );
    expect(screen.queryByTestId('products-count')).toBeNull();
  });

  it('★ a failed read is said, never "no products"', () => {
    show({ read: { ok: false, reason: 'failed' } });
    expect(screen.getByTestId('products-unread')).toHaveTextContent(
      "We couldn't read the products",
    );
    expect(screen.queryByTestId('products-none')).toBeNull();
    expect(screen.queryByTestId('products-no-store')).toBeNull();
  });

  it('never updated, and an empty copy', () => {
    show({
      updated: null,
      read: { ok: true, index: index({ total: 0, items: [], lastSyncedAt: null }) },
    });
    expect(screen.getByTestId('products-updated')).toHaveTextContent(
      "The copy hasn't been updated yet.",
    );
    expect(screen.getByTestId('products-none')).toBeInTheDocument();
  });

  it('Hebrew: the count and the store joined with a non-breaking hyphen', () => {
    show({}, ADMIN, 'he');
    expect(screen.getByTestId('products-live-note').textContent).toBe(
      'המחיר והמלאי מתעדכנים מהחנות מיד כשמשהו משתנה, ומכאן GOTCHA עונה ללקוחות.',
    );
    expect(screen.getByTestId('products-count').textContent).toBe('2 מוצרים מ‑Shopify');
  });
});

const item = (over: Record<string, unknown>) => ({
  id: 'p9',
  title: 'Bugaboo Fox 5',
  price: '4290',
  currency: 'ILS',
  inStock: true,
  categories: [],
  updatedAt: null,
  ...over,
});
const showItems = (items: Record<string, unknown>[], locale: 'en' | 'he' = 'en') =>
  show({ read: { ok: true, index: index({ items }) } }, ADMIN, locale);
const priceOf = (id: string) =>
  screen.getByTestId(`product-${id}`).querySelector('[data-testid="product-price"]')!;

describe("★★ the copy's fields (Supervisor 08.12, Backend 4d42a76f2)", () => {
  it('★ a sale: the sale price strong, the regular one struck through beside it', () => {
    showItems([item({ price: '3990', regularPrice: '4290', salePrice: '3990' })]);
    const price = priceOf('p9');
    expect(price.getAttribute('data-sale')).toBe('yes');
    expect(price.querySelector('strong')!.textContent).toBe('⁦₪3,990⁩');
    expect(price.querySelector('s')!.textContent).toBe('⁦₪4,290⁩');
    // Said, not only drawn: a struck line is silent to a screen reader.
    expect(price.textContent).toBe('Sale price ⁦₪3,990⁩ instead of ⁦₪4,290⁩');
  });

  it("no sale: the regular price, nothing struck; it wins over the store's current price string", () => {
    showItems([item({ price: '4100', regularPrice: '4290', salePrice: null })]);
    expect(priceOf('p9').textContent).toBe('⁦₪4,290⁩');
    expect(priceOf('p9').querySelector('s')).toBeNull();
  });

  it('a sale with no regular price known: the sale price alone, nothing struck', () => {
    showItems([item({ price: '3990', regularPrice: null, salePrice: '3990' })]);
    expect(priceOf('p9').querySelector('strong')).not.toBeNull();
    expect(priceOf('p9').querySelector('s')).toBeNull();
  });

  it('★ an image: small, decorative (the name beside it says it), https only', () => {
    showItems([
      item({ id: 'a', imageUrl: 'https://cdn.shopify.com/a.jpg' }),
      item({ id: 'b', imageUrl: 'http://shop.example/b.jpg' }),
      item({ id: 'c', imageUrl: 'javascript:alert(1)' }),
    ]);
    const images = screen.getAllByTestId('product-image');
    expect(images).toHaveLength(1);
    expect(images[0]!.getAttribute('src')).toBe('https://cdn.shopify.com/a.jpg');
    expect(images[0]!.getAttribute('alt')).toBe('');
    expect(images[0]!.getAttribute('referrerpolicy')).toBe('no-referrer');
    // The rows without one keep the column, so the names line up.
    expect(
      screen.getByTestId('product-b').querySelector('span[aria-hidden="true"]'),
    ).not.toBeNull();
  });

  it('★ variants: "3 variants", opening each one\'s name, price and stock', () => {
    showItems([
      item({
        variants: [
          { title: 'S', price: '4290', salePrice: '3990', inStock: true, qty: 2 },
          { title: 'M', price: '4290', salePrice: null, inStock: false, qty: 0 },
          { title: null, price: null, salePrice: null, inStock: null, qty: null },
        ],
      }),
    ]);
    const details = screen.getByTestId('product-variants');
    expect(details.tagName).toBe('DETAILS');
    expect(details.querySelector('summary')!.textContent).toBe('3 variants');
    const rows = screen.getAllByTestId('product-variant');
    expect(rows.map((r) => r.textContent)).toStrictEqual([
      'SSale price ⁦₪3,990⁩ instead of ⁦₪4,290⁩In stock',
      'M⁦₪4,290⁩Out of stock',
      'Unnamed variantNo priceStock unknown',
    ]);
  });

  it('★ one variant (Shopify\'s "Default Title") or none: no variants control', () => {
    showItems([
      item({
        id: 'one',
        variants: [{ title: 'Default Title', price: '10', salePrice: null, inStock: true, qty: 1 }],
      }),
      item({ id: 'none', variants: [] }),
    ]);
    expect(screen.queryByTestId('product-variants')).toBeNull();
  });

  it('Hebrew: the count', () => {
    showItems(
      [
        item({
          variants: [
            { title: 'S', price: '1', salePrice: null, inStock: true, qty: 1 },
            { title: 'M', price: '1', salePrice: null, inStock: true, qty: 1 },
          ],
        }),
      ],
      'he',
    );
    expect(screen.getByTestId('product-variants').querySelector('summary')!.textContent).toBe(
      '2 וריאציות',
    );
  });
});

describe('★★ "Update now"', () => {
  it('★ pressed: started, the button waits, and the page is read again until it settles', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    syncProducts.mockResolvedValue({ ok: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const { rerender } = show();
    await user.click(screen.getByTestId('products-sync'));
    expect(syncProducts).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('products-sync')).toBeDisabled();
    expect(screen.getByTestId('products-sync-running')).toBeInTheDocument();
    // The timer starts once the press's answer commits: two periods, not one.
    await act(async () => {
      vi.advanceTimersByTime(SYNC_POLL_MS + 10);
    });
    await act(async () => {
      vi.advanceTimersByTime(SYNC_POLL_MS + 10);
    });
    expect(refresh).toHaveBeenCalled();
    // The server's answer: done, a new end time. The button is back, the polling stops.
    rerender(
      <NextIntlClientProvider locale="en" messages={{ knowledge: en }} timeZone="UTC">
        <PermissionsProvider permissions={ADMIN as never} tenantId="t1">
          <ProductsScreen
            read={{
              ok: true,
              index: index({
                sync: { state: 'idle', startedAt: null, finishedAt: '2026-12-07T10:05:00.000Z' },
              }),
            }}
            q=""
            cursor={null}
            updated="7.12.2026, 10:05"
          />
        </PermissionsProvider>
      </NextIntlClientProvider>,
    );
    expect(screen.getByTestId('products-sync')).toBeEnabled();
    refresh.mockClear();
    await act(async () => {
      vi.advanceTimersByTime(SYNC_POLL_MS * 2);
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('★ already running on the server: no button press possible, followed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show({
      read: {
        ok: true,
        index: index({ sync: { state: 'running', startedAt: null, finishedAt: null } }),
      },
    });
    expect(screen.getByTestId('products-sync')).toBeDisabled();
    await act(async () => {
      vi.advanceTimersByTime(SYNC_POLL_MS + 10);
    });
    expect(refresh).toHaveBeenCalled();
  });

  it('★ 429 running (someone else started it): followed like a start, no refusal said', async () => {
    syncProducts.mockResolvedValue({ ok: false, reason: 'running' });
    show();
    await userEvent.click(screen.getByTestId('products-sync'));
    expect(screen.getByTestId('products-sync-running')).toBeInTheDocument();
    expect(screen.queryByTestId('products-sync-refused')).toBeNull();
  });

  it.each([
    ['too_soon', 'You can update it again in a few minutes.'],
    ['no_store', 'No store is connected'],
    ['failed', "The update didn't start."],
  ] as const)('refused %s: said, nothing followed', async (reason, text) => {
    syncProducts.mockResolvedValue({ ok: false, reason });
    show();
    await userEvent.click(screen.getByTestId('products-sync'));
    expect(screen.getByTestId('products-sync-refused')).toHaveTextContent(text);
    expect(screen.getByTestId('products-sync')).toBeEnabled();
    expect(screen.queryByTestId('products-sync-running')).toBeNull();
  });

  it('★ the last update failed: said under the button', () => {
    show({
      read: {
        ok: true,
        index: index({ sync: { state: 'failed', startedAt: null, finishedAt: null } }),
      },
    });
    expect(screen.getByTestId('products-sync-failed')).toBeInTheDocument();
  });

  it('★ without ai:knowledge:write: no button, one line why', () => {
    show({}, ['ai:knowledge:read']);
    expect(screen.queryByTestId('products-sync')).toBeNull();
    expect(screen.getByTestId('products-sync-read-only')).toBeInTheDocument();
  });
});
