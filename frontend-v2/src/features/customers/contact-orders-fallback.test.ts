import { describe, expect, it } from 'vitest';

import type { CommerceContextResponse, CustomerOrders } from '@/api/contracts/customer-orders';

import { withContactOrders } from './contact-orders-fallback';

const card = { orderNumber: '#3414' } as unknown as CustomerOrders['orders'][number];
const contact = (over: Partial<CustomerOrders>): CustomerOrders => ({
  source: 'woocommerce',
  state: null,
  reason: null,
  orders: [card],
  ...over,
});
const panel = (state: CommerceContextResponse['state']): CommerceContextResponse => ({
  state,
  missing: [],
  summary: null,
  data: null,
});

describe('withContactOrders', () => {
  it('★ the panel answered `ok`: kept, whatever the contact read says', () => {
    const ok = panel('ok');
    expect(withContactOrders(ok, contact({}))).toBe(ok);
  });

  it('★★ a store read with orders: those orders, `ok`', () => {
    const got = withContactOrders(panel('not_connected'), contact({}));
    expect(got?.state).toBe('ok');
    expect(got?.data?.recentOrders).toEqual([card]);
  });

  it('★ a store read with none: `no_orders`, not "no store"', () => {
    expect(withContactOrders(panel('not_connected'), contact({ orders: [] }))?.state).toBe(
      'no_orders',
    );
  });

  it('no store read: the panel answer; with no panel, the contact read own state; else null', () => {
    const unhealthy = panel('connection_unhealthy');
    expect(
      withContactOrders(unhealthy, contact({ source: null, orders: [], state: 'not_connected' })),
    ).toBe(unhealthy);
    expect(
      withContactOrders(null, contact({ source: null, orders: [], state: 'not_connected' }))?.state,
    ).toBe('not_connected');
    expect(withContactOrders(null, contact({ source: null, orders: [] }))).toBeNull();
    expect(withContactOrders(unhealthy, null)).toBe(unhealthy);
  });
});
