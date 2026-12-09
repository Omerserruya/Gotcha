import { beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.hoisted(() => vi.fn());
const post = vi.hoisted(() => vi.fn());
vi.mock('server-only', () => ({}));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ get, post }) }));

import { loadCustomers } from './load-customers';

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  post.mockImplementation(async ({ payload }: { payload: { parse: (v: unknown) => unknown } }) =>
    payload.parse({ data: [], total: 0 }),
  );
});

describe('★★ 04 reads the day; the dialer’s search does not', () => {
  it('the newest 100 conversations, every status, and who went quiet', async () => {
    get.mockImplementation(
      async ({
        endpoint,
        query,
        payload,
      }: {
        endpoint: { path: string };
        query?: Record<string, unknown>;
        payload: { parse: (v: unknown) => unknown };
      }) => {
        if (endpoint.path === '/api/conversations') {
          expect(query).toStrictEqual({ limit: 100, cursor: '' });
          return payload.parse({
            data: [
              {
                customerExternalId: 'wa-1',
                status: 'OPEN',
                lastMessageBody: '[Image]',
                lastMessageType: 'image',
              },
              {
                customerExternalId: 'wa-3',
                status: 'OPEN',
                lastMessageBody: null,
                lastMessageType: 'text',
                lastMessageDeleted: true,
              },
            ],
          });
        }
        if (endpoint.path.startsWith('/api/analytics/dormant-customers')) {
          return payload.parse({ data: [{ customerId: 'wa-2' }, { customerId: null }] });
        }
        throw new Error(endpoint.path);
      },
    );
    const data = await loadCustomers('', { today: true });
    expect(data.conversations?.map((c) => c.customerExternalId)).toEqual(['wa-1', 'wa-3']);
    // The last message's type is kept (conversation 33e6216a): the row says "Photo" by it.
    expect(data.conversations?.[0]?.lastMessageType).toBe('image');
    // Deleted since (Backend f51556d75): kept, so the row says so.
    expect(data.conversations?.[1]?.lastMessageDeleted).toBe(true);
    expect(data.quiet).toEqual({ ids: new Set(['wa-2']), count: 2, capped: false });
  });

  it('either read failing is unknown - never "nobody"', async () => {
    get.mockImplementation(async () => {
      throw new Error('down');
    });
    const data = await loadCustomers('', { today: true });
    expect(data.conversations).toBeNull();
    expect(data.quiet).toBeNull();
  });

  it('without `today` (the dialer): no extra reads at all', async () => {
    const data = await loadCustomers('dana');
    expect(get).not.toHaveBeenCalled();
    expect(data.conversations).toBeNull();
  });
});

describe('★★ 04’s search: an order number finds its customer too - added, never instead', () => {
  it('the phone match stays; the order’s customer joins it, once', async () => {
    get.mockImplementation(
      async ({
        endpoint,
        payload,
      }: {
        endpoint: { path: string };
        payload: { parse: (v: unknown) => unknown };
      }) => {
        if (endpoint.path.includes('by-order')) {
          return payload.parse({ source: 'woocommerce', contactId: 'k9' });
        }
        if (endpoint.path === '/api/contacts/k9') {
          return payload.parse({ data: { id: 'k9', displayName: 'Dana' } });
        }
        return payload.parse({ data: [] });
      },
    );
    post.mockImplementation(async ({ payload }: { payload: { parse: (v: unknown) => unknown } }) =>
      payload.parse({ data: [{ id: 'k1', phone: '0501842' }], total: 1 }),
    );
    const data = await loadCustomers('1842', { today: true });
    expect(data.rows?.map((r) => r.id)).toEqual(['k9', 'k1']);
    expect(data.orderSearched).toBe(true);
  });

  it('the dialer’s search never asks the store', async () => {
    get.mockImplementation(async () => {
      throw new Error('asked');
    });
    const data = await loadCustomers('1842');
    expect(data.orderSearched).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });
});

describe('★★ the phone leaves out anonymous website visitors; the website does not', () => {
  const sent = () => (post.mock.calls[0]![0] as { body: { rules: unknown[] } }).body.rules;

  it('`identified`: the segment rule beside the query’s own', async () => {
    await loadCustomers('dana', { identified: true });
    expect(sent()).toEqual([
      { field: 'name', operator: 'contains', value: 'dana' },
      { field: 'identified', operator: 'equals', value: 'true' },
    ]);
  });

  it('with no query, the rule alone', async () => {
    await loadCustomers('', { identified: true });
    expect(sent()).toEqual([{ field: 'identified', operator: 'equals', value: 'true' }]);
  });

  it('without it (the website), the rules exactly as before', async () => {
    await loadCustomers('dana');
    expect(sent()).toEqual([{ field: 'name', operator: 'contains', value: 'dana' }]);
  });
});
