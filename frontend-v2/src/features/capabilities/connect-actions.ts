'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { isApiError } from '@/api/client/api-error';
import { isNotConfigured } from '@/api/client/not-configured';
import { serverApi } from '@/api/client/server-api';
import { integrationsSchema } from '@/api/contracts/integrations';
import { CONNECT_FLOWS, integrationEndpoints, type ConnectFlow } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

import { configFor, credentialsFor } from './connect-form';
import { OAUTH_HERE, SALESFORCE_HOSTS, storeAddressOf } from './oauth';
import { signInIfSignedOut } from '@/api/client/signed-out';

export type ConnectResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /**
       * `missing` - a required field is empty or a choice is not one offered;
       * `not_here` - this system connects at its provider (OAuth) or not by a
       * form at all; `entitlement` · `forbidden` · `failed`.
       */
      readonly reason:
        'missing' | 'not_here' | 'entitlement' | 'forbidden' | 'unavailable' | 'failed';
    }
  /**
   * 422: the keys did not work; nothing was written. `code` says which way
   * (ai 36739bcc): the provider refused them, or never answered. Without one
   * the sentence is the backend's, for the merchant.
   */
  | {
      readonly ok: false;
      readonly reason: 'validation';
      readonly code: ValidationCode | null;
      readonly message: string | null;
    };

/** The 422 codes POST /api/integrations/:slug/connect sends, as the form says them. */
const VALIDATION_CODES = {
  CREDENTIALS_INVALID: 'credentials_invalid',
  CONNECTION_FAILED: 'connection_failed',
} as const;
export type ValidationCode = (typeof VALIDATION_CODES)[keyof typeof VALIDATION_CODES];

/**
 * The backend's sentence for the merchant, never a code. An adapter's own
 * refusal can reach the 422 as `invalid_token` or `baldar_400: ...`
 * (e6e18f94); those read as the form's own "didn't accept those details".
 */
function merchantSentence(text: string | undefined): string | null {
  const t = text?.trim() ?? '';
  if (t === '' || /^[a-z][a-z0-9]*(_[a-z0-9]+)+(:|$)/.test(t)) return null;
  return t;
}

function validationCodeOf(code: string | undefined): ValidationCode | null {
  return code && Object.hasOwn(VALIDATION_CODES, code)
    ? VALIDATION_CODES[code as keyof typeof VALIDATION_CODES]
    : null;
}

/**
 * 10's Connect - live (Omer, 2026-10-04): `POST /api/integrations/:slug/connect`.
 *
 * The form's fields are read again HERE, from the catalogue, rather than
 * taken from the browser: what is sent is what the catalogue asks for and
 * nothing else a request could add.
 */
export async function connectIntegration(
  slug: string,
  values: Readonly<Record<string, string>>,
  /** The catalogue's `configFields`, typed (Konimbo's store address). */
  configValues: Readonly<Record<string, string>> = {},
): Promise<ConnectResult> {
  const api = serverApi();
  try {
    const catalogue = await api.get({
      endpoint: integrationEndpoints.list(),
      payload: integrationsSchema,
    });
    const entry = catalogue.find((e) => e.slug === slug);
    if (!entry) return { ok: false, reason: 'failed' };
    if (entry.authSchema.oauth || entry.authSchema.fields.length === 0) {
      return { ok: false, reason: 'not_here' };
    }
    const credentials = credentialsFor(entry.authSchema.fields, values);
    if (credentials === null) return { ok: false, reason: 'missing' };
    // `?? []`: an entry read without the contract (or before configFields) has none.
    const config = configFor(entry.authSchema.configFields ?? [], configValues);
    if (config === null) return { ok: false, reason: 'missing' };

    await api.post({
      endpoint: integrationEndpoints.connect(slug),
      payload: z.object({ id: z.string() }),
      body: Object.keys(config).length > 0 ? { credentials, config } : { credentials },
    });
    revalidatePath('/[locale]/(app)/studio/capabilities', 'page');
    revalidatePath('/[locale]/(app)/settings/systems', 'page');
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('capabilities.connect_failed', { slug, cause });
    if (isApiError(cause)) {
      // Baldar and Konimbo (Backend 2026-11-27): a refused token or an
      // unreachable server is 400 invalid_credentials; its `detail` is a code, never shown.
      if (cause.status === 400 && cause.developerMessage === 'invalid_credentials') {
        return { ok: false, reason: 'validation', code: 'credentials_invalid', message: null };
      }
      if (cause.status === 400) return { ok: false, reason: 'missing' };
      // Ours, not the merchant's (KONIMBO_WEBHOOK_BASE_MISSING): "not right now, we're on it".
      if (cause.status === 503) return { ok: false, reason: 'unavailable' };
      if (cause.status === 422) {
        return {
          ok: false,
          reason: 'validation',
          code: validationCodeOf(cause.code),
          message: merchantSentence(cause.userMessage),
        };
      }
      if (cause.status === 402) return { ok: false, reason: 'entitlement' };
      if (cause.status === 403) return { ok: false, reason: 'forbidden' };
    }
    return { ok: false, reason: 'failed' };
  }
}

export type OAuthStart =
  | { readonly ok: true; readonly url: string }
  | {
      readonly ok: false;
      /**
       * `not_here` - this system does not come back here; `not_configured`
       * - the provider's app is not set up in this environment (`isNotConfigured`);
       * `needs_store` - Shopify with no store connected yet (409);
       * `forbidden` · `failed`.
       */
      readonly reason: 'not_here' | 'not_configured' | 'needs_store' | 'forbidden' | 'failed';
    };

/**
 * 10's Connect for an OAuth system (Omer, 2026-10-04; backend 381a5d1b):
 * `GET /api/connectors/:slug/oauth/init?flow=redesign_studio` - server-side,
 * with the session - then the browser goes to the provider's page. Nothing
 * is connected until the person approves there; the way back lands on this
 * system's screen with `connected=1` or `error=<code>`.
 */
export async function startOAuth(
  slug: string,
  loginHost?: string,
  /** Where the way back lands: Studio (default) or onboarding's step 2. */
  flow: ConnectFlow = 'redesign_studio',
): Promise<OAuthStart> {
  if (!OAUTH_HERE[slug]) return { ok: false, reason: 'not_here' };
  // A server action's arguments are the browser's to send: only a flow we name.
  if (!isConnectFlow(flow)) return { ok: false, reason: 'failed' };
  if (loginHost !== undefined && (slug !== 'salesforce' || !SALESFORCE_HOSTS.includes(loginHost))) {
    return { ok: false, reason: 'failed' };
  }
  try {
    const { url } = await serverApi().get({
      endpoint: integrationEndpoints.oauthInit(slug, loginHost, flow),
      payload: z.object({ url: z.string().url() }),
      raw: true,
    });
    // The provider's page, and only over https.
    if (new URL(url).protocol !== 'https:') return { ok: false, reason: 'failed' };
    return { ok: true, url };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('capabilities.oauth_start_failed', { slug, cause });
    // The code first: NOT_CONFIGURED is said as itself, whatever status carries it.
    if (isNotConfigured(cause)) return { ok: false, reason: 'not_configured' };
    if (isApiError(cause)) {
      if (cause.status === 409) return { ok: false, reason: 'needs_store' };
      if (cause.status === 403) return { ok: false, reason: 'forbidden' };
    }
    return { ok: false, reason: 'failed' };
  }
}

export type DisconnectResult =
  /** `chatDisabled`: Shopify's storefront chat was on, and is off now. */
  | { readonly ok: true; readonly chatDisabled: boolean }
  | {
      readonly ok: false;
      /** `forbidden` (403) · `inactive` (402, the tenant gate) · `failed`. */
      readonly reason: 'forbidden' | 'inactive' | 'failed';
    };

/**
 * Disconnect a connected system: `POST /api/connectors/:slug/disconnect`. Its
 * actions stop (the AI's tools are read only from CONNECTED rows) and its
 * credentials are emptied; its action settings are kept. Shopify's answer
 * also says whether its storefront chat was turned off (`chatDisabled`,
 * ai 9d583f03); billing is never touched by it.
 */
export async function disconnectSystem(slug: string): Promise<DisconnectResult> {
  try {
    const answer = await serverApi().post({
      endpoint: integrationEndpoints.disconnect(slug),
      payload: z.object({
        ok: z.literal(true),
        chatDisabled: z.boolean().catch(false).default(false),
      }),
      raw: true,
    });
    // No revalidate (AU2): its tree would abort the screen's navigation after this; the screen navigates or refreshes.
    return { ok: true, chatDisabled: answer.chatDisabled };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('capabilities.disconnect_failed', { slug, cause });
    if (isApiError(cause)) {
      if (cause.status === 403) return { ok: false, reason: 'forbidden' };
      if (cause.status === 402) return { ok: false, reason: 'inactive' };
    }
    return { ok: false, reason: 'failed' };
  }
}

export type WooStart =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: 'invalid_store' | 'forbidden' | 'failed' };

/** B: WooCommerce through the store's own approval page. Nothing is connected before it. */
export async function startWooOAuth(
  raw: string,
  flow: ConnectFlow = 'redesign_studio',
): Promise<WooStart> {
  if (!isConnectFlow(flow)) return { ok: false, reason: 'failed' };
  const storeUrl = storeAddressOf(raw, process.env.NODE_ENV === 'production');
  if (!storeUrl) return { ok: false, reason: 'invalid_store' };
  try {
    const { url } = await serverApi().get({
      endpoint: integrationEndpoints.wooOAuthInit(storeUrl, flow),
      payload: z.object({ url: z.string().url() }),
      raw: true,
    });
    // The store's own approval page: https, or the store's own scheme outside production.
    const target = new URL(url);
    if (target.protocol !== 'https:' && target.protocol !== new URL(storeUrl).protocol) {
      return { ok: false, reason: 'failed' };
    }
    return { ok: true, url };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('capabilities.woo_start_failed', { cause });
    if (isApiError(cause)) {
      if (cause.status === 400) return { ok: false, reason: 'invalid_store' };
      if (cause.status === 403) return { ok: false, reason: 'forbidden' };
    }
    return { ok: false, reason: 'failed' };
  }
}

function isConnectFlow(flow: unknown): flow is ConnectFlow {
  return (CONNECT_FLOWS as readonly unknown[]).includes(flow);
}
