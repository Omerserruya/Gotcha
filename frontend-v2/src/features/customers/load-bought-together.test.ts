import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ get }) }));
vi.mock('@/observability/logger', () => ({ logger: { warn: vi.fn() } }));

import { boughtTogetherSchema } from '@/api/contracts/products';

import { BOUGHT_TOGETHER_MAX_PRODUCTS, loadBoughtTogether } from './load-bought-together';

const answer = (partners: unknown[]) => boughtTogetherSchema.parse({ windowDays: 60, partners });
const partner = (productId: unknown, title = `P${String(productId)}`) => ({
  productId,
  title,
  imageUrl: null,
  confidencePct: 50,
  orderCount: 4,
});

beforeEach(() => {
  get.mockReset();
});

describe('★★ F4.1: bought together, read for the open order', () => {
  it('★★ the store’s own id in the path; partners kept only where there are some', async () => {
    get.mockImplementation(async ({ endpoint }: { endpoint: { path: string } }) =>
      endpoint.path.includes('/7001/') ? answer([partner(8001)]) : answer([]),
    );
    const map = await loadBoughtTogether(['7001', '7002', null, '7001']);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[0]![0].endpoint.path).toBe('/api/products/7001/bought-together');
    expect([...map.keys()]).toStrictEqual(['7001']);
    expect(map.get('7001')![0]).toMatchObject({ productId: '8001', title: 'P8001' });
  });

  it('★ a failed read, a 403 alike: absent, never thrown', async () => {
    get.mockRejectedValue(Object.assign(new Error('nope'), { status: 403 }));
    await expect(loadBoughtTogether(['7001'])).resolves.toStrictEqual(new Map());
  });

  it('★ no ids, no reads; past the cap, the rest go unasked', async () => {
    await loadBoughtTogether([null, undefined, '']);
    expect(get).not.toHaveBeenCalled();
    get.mockResolvedValue(answer([]));
    await loadBoughtTogether(Array.from({ length: 10 }, (_, i) => `${i + 1}`));
    expect(get).toHaveBeenCalledTimes(BOUGHT_TOGETHER_MAX_PRODUCTS);
  });

  it('★ a product is never its own partner; an untitled or malformed partner is dropped', async () => {
    get.mockResolvedValue(
      answer([partner(7001), partner(8001), partner(8002, '  '), { title: 'x' }]),
    );
    const map = await loadBoughtTogether(['7001']);
    expect(map.get('7001')!.map((p) => p.productId)).toStrictEqual(['8001']);
  });
});
