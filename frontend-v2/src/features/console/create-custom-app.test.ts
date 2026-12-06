import { describe, expect, it } from 'vitest';

import { customAppOf, NO_CUSTOM_APP, type CustomAppDraft } from './create-custom-app';

const LINK = 'https://admin.shopify.com/oauth/install_custom_app?client_id=cid_12345';
const good: CustomAppDraft = {
  ...NO_CUSTOM_APP,
  open: true,
  shop: ' Acme ',
  clientId: ' cid_12345 ',
  clientSecret: ' secret-123 ',
  installLink: ` ${LINK} `,
};

describe('★ customAppOf: the route’s own checks (ai shopify-custom-app.ts /link)', () => {
  it('closed, or open and empty: no app', () => {
    expect(customAppOf(NO_CUSTOM_APP)).toEqual({ state: 'none' });
    expect(customAppOf({ ...NO_CUSTOM_APP, open: true, shop: '  ' })).toEqual({ state: 'none' });
    // Closed with values left behind still sends nothing.
    expect(customAppOf({ ...good, open: false })).toEqual({ state: 'none' });
  });

  it('all four good: trimmed, the bare name made a store address', () => {
    expect(customAppOf(good)).toEqual({
      state: 'ok',
      value: {
        shopDomain: 'acme.myshopify.com',
        clientId: 'cid_12345',
        clientSecret: 'secret-123',
        installLink: LINK,
      },
    });
  });

  it.each([
    ['a shop that is not a store address', { shop: 'acme.com' }],
    ['a client id of 7', { clientId: 'cid_123' }],
    ['a client id of 129', { clientId: 'a'.repeat(129) }],
    ['a client id with a dot', { clientId: 'cid.12345' }],
    ['a secret of 7', { clientSecret: '1234567' }],
    ['a secret of 257', { clientSecret: 'a'.repeat(257) }],
    ['a link off admin.shopify.com', { installLink: 'https://evil.example/admin.shopify.com' }],
    ['an http link', { installLink: LINK.replace('https', 'http') }],
    ['one field missing', { clientSecret: '' }],
  ])('%s: invalid, never half an app', (_, patch) => {
    expect(customAppOf({ ...good, ...patch })).toEqual({ state: 'invalid' });
  });

  it('the edges the route takes: 8 and 128, 8 and 256', () => {
    for (const patch of [
      { clientId: 'a'.repeat(8) },
      { clientId: 'a'.repeat(128) },
      { clientSecret: 'a'.repeat(8) },
      { clientSecret: 'a'.repeat(256) },
    ]) {
      expect(customAppOf({ ...good, ...patch }).state).toBe('ok');
    }
  });
});
