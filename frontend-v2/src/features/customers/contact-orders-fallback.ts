import type { CommerceContextResponse, CustomerOrders } from '@/api/contracts/customer-orders';

/**
 * ★★ THE PERSON'S ORDERS WHEN THE CONVERSATION PANEL HAS NONE (dev 14.12).
 *
 * The customer page read orders only through the conversation commerce panel
 * (`GET /api/commerce-context/:conversationId`). That route is Shopify only -
 * it asks for the "shopify" connection and answers `not_connected` without
 * one - so GOTCHA Demo, whose store is WooCommerce, read "no store connected"
 * over a contact whose order #3414 the store has. It also needs a
 * conversation, so a person without one had no orders at all.
 *
 * The per-contact read (`/api/commerce-context/customers/:contactId/orders`,
 * the one the inbox's wall and the phone already use) reads Woo and Shopify.
 * When the panel has no orders to give, its cards stand in, in the panel's
 * own `ok` shape, so the tab, its open order and F4.1's "often bought with"
 * work as they do for Shopify. The panel stays first: only it carries the
 * summary, the action eligibility and the verified Shopify id the audit uses.
 *
 * - The panel answered `ok`: it is kept, untouched.
 * - A store was read with orders: those orders, `ok`.
 * - A store was read with none: `no_orders`, never "no store".
 * - No store was read: the panel's answer, or the contact read's own state
 *   when the panel gave none.
 */
export function withContactOrders(
  panel: CommerceContextResponse | null,
  contact: CustomerOrders | null,
): CommerceContextResponse | null {
  if (panel?.state === 'ok' || !contact) return panel;
  if (contact.source !== null) {
    if (contact.orders.length === 0)
      return { state: 'no_orders', missing: [], summary: null, data: null };
    return {
      state: 'ok',
      missing: [],
      summary: null,
      data: { summary: null, recentOrders: contact.orders, fetchedAt: null, customer: null },
    };
  }
  if (panel) return panel;
  return contact.state ? { state: contact.state, missing: [], summary: null, data: null } : null;
}
