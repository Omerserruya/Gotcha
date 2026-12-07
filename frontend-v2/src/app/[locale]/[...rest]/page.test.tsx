import { describe, expect, it, vi } from 'vitest';

const order = vi.hoisted(() => [] as string[]);
vi.mock('next/server', () => ({
  connection: async () => {
    order.push('connection');
  },
}));
vi.mock('next/navigation', () => ({
  notFound: () => {
    order.push('notFound');
    throw new Error('NEXT_NOT_FOUND');
  },
}));

import Unmatched from './page';

describe('★★ a URL no route matches (dev 06.12: a nonce-less built-in 404)', () => {
  it('is never prerendered: per request first, then the locale 404', async () => {
    await expect(Unmatched()).rejects.toThrow('NEXT_NOT_FOUND');
    expect(order).toEqual(['connection', 'notFound']);
  });
});
