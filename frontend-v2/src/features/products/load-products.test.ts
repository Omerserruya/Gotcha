import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';
import { productIndexSchema } from '@/api/contracts/products';

const get = vi.hoisted(() => vi.fn());
vi.mock('server-only', () => ({}));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ get }) }));

import { loadProducts } from './load-products';

/** As the route answers: top level, no `data` envelope. */
const body = {
  total: 2,
  lastSyncedAt: '2026-12-07T10:00:00.000Z',
  store: { slug: 'shopify' },
  sync: { state: 'idle', startedAt: null, finishedAt: '2026-12-07T10:00:00.000Z' },
  items: [
    {
      id: 'p1',
      title: 'עגלת Bugaboo Fox 5',
      price: '4290.00',
      currency: 'ILS',
      inStock: true,
      categories: ['עגלות'],
      updatedAt: '2026-12-06T09:00:00.000Z',
    },
  ],
  nextCursor: 'c2',
};

beforeEach(() => {
  get.mockReset();
});

describe('★★ the products read', () => {
  it('★ the words and the page go in the path; the route keeps one name; read raw', async () => {
    get.mockImplementation(({ payload }: { payload: typeof productIndexSchema }) =>
      Promise.resolve(payload.parse(body)),
    );
    const read = await loadProducts('  עגלה  כחולה ', 'c1');
    const call = get.mock.calls[0]![0] as {
      endpoint: { path: string; route: string };
      raw: boolean;
    };
    expect(call.endpoint.path).toBe(
      `/api/products/index?q=${encodeURIComponent('עגלה  כחולה').replace(/%20/g, '+')}&cursor=c1`,
    );
    expect(call.endpoint.route).toBe('/api/products/index');
    expect(call.raw).toBe(true);
    expect(read.ok && read.index.items[0]!.title).toBe('עגלת Bugaboo Fox 5');
  });

  it('no search, first page: the bare path', async () => {
    get.mockResolvedValue(productIndexSchema.parse(body));
    await loadProducts('', null);
    expect((get.mock.calls[0]![0] as { endpoint: { path: string } }).endpoint.path).toBe(
      '/api/products/index',
    );
  });

  it.each([
    [403, 'authorization', 'forbidden'],
    [500, 'server', 'failed'],
  ] as const)('%s: %s, never "no products"', async (status, kind, reason) => {
    get.mockRejectedValue(new ApiError({ kind, status }));
    expect(await loadProducts('', null)).toStrictEqual({ ok: false, reason });
  });

  it('★ unknowns stay unknown: no currency, no stock, no image field invented', () => {
    const index = productIndexSchema.parse({
      ...body,
      items: [
        {
          id: 'p2',
          title: 'x',
          price: '10',
          currency: null,
          inStock: null,
          categories: [],
          updatedAt: null,
        },
      ],
    });
    expect(index.items[0]).toStrictEqual({
      id: 'p2',
      title: 'x',
      price: '10',
      regularPrice: null,
      salePrice: null,
      saleTo: null,
      imageUrl: null,
      variants: [],
      currency: null,
      inStock: null,
      categories: [],
      updatedAt: null,
    });
  });

  it('★ before the copy migration the new fields are absent: the row still reads', () => {
    // As the route answered before Backend 4d42a76f2: none of the copy's fields.
    const index = productIndexSchema.parse(body);
    expect(index.items[0]).toMatchObject({
      regularPrice: null,
      salePrice: null,
      imageUrl: null,
      variants: [],
    });
  });

  it('a variant without an id or a title still reads; a bad one does not take the product down', () => {
    const index = productIndexSchema.parse({
      ...body,
      items: [
        {
          ...body.items[0],
          variants: [{ title: null, price: '10', salePrice: null, inStock: true, qty: 3 }, 'junk'],
        },
      ],
    });
    expect(index.items[0]!.title).toBe('עגלת Bugaboo Fox 5');
    expect(index.items[0]!.variants).toStrictEqual([]);
  });
});
