import {
  isClientId,
  isClientSecret,
  isShopifyInstallLink,
  myshopifyOf,
} from '@/api/contracts/shopify-private-apps';

import type { NewCustomApp } from './create-actions';

/**
 * The route's refusals of the block (Backend 06.12): 400 `{ code }`, nothing
 * created. Here, not in create-actions: a 'use server' file exports only async
 * functions.
 */
export const CUSTOM_APP_REFUSALS = [
  'invalid_shop_domain',
  'invalid_client_id',
  'invalid_client_secret',
  'invalid_install_link',
  'client_id_in_use',
  'shop_in_use',
] as const;
export type CustomAppRefusal = (typeof CUSTOM_APP_REFUSALS)[number];

/** The create form's private Shopify app, as typed (Supervisor 06.12). */
export interface CustomAppDraft {
  /** Collapsed by default; closing it clears every field. */
  readonly open: boolean;
  readonly shop: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly installLink: string;
  /** The secret was cleared after a send: say so on the empty field. */
  readonly secretCleared: boolean;
}

export const NO_CUSTOM_APP: CustomAppDraft = {
  open: false,
  shop: '',
  clientId: '',
  clientSecret: '',
  installLink: '',
  secretCleared: false,
};

export type CustomAppOf =
  | { readonly state: 'none' }
  | { readonly state: 'invalid' }
  | { readonly state: 'ok'; readonly value: NewCustomApp };

/**
 * What the create sends: nothing while the block is closed or every field is
 * empty; the app when all four pass the route's own checks; otherwise
 * `invalid` - and the form does not submit half an app.
 */
export function customAppOf(draft: CustomAppDraft): CustomAppOf {
  if (!draft.open) return { state: 'none' };
  const typed = [draft.shop, draft.clientId, draft.clientSecret, draft.installLink];
  if (typed.every((value) => value.trim() === '')) return { state: 'none' };
  const shopDomain = myshopifyOf(draft.shop);
  if (
    !shopDomain ||
    !isClientId(draft.clientId) ||
    !isClientSecret(draft.clientSecret) ||
    !isShopifyInstallLink(draft.installLink)
  ) {
    return { state: 'invalid' };
  }
  return {
    state: 'ok',
    value: {
      shopDomain,
      clientId: draft.clientId.trim(),
      clientSecret: draft.clientSecret.trim(),
      installLink: draft.installLink.trim(),
    },
  };
}
