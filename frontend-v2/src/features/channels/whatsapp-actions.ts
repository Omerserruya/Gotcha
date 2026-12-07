'use server';

/**
 * Connecting a WhatsApp number - the three server actions behind 13c/13d.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ★ TWO OF THESE MUTATE A REAL MESSAGING ACCOUNT. NOTHING AUTOMATED MAY FIRE
 *   THEM - NOT A TEST, NOT A CAPTURE, NOT ONCE TO SEE.
 * ════════════════════════════════════════════════════════════════════════════
 *   inspect   reads Meta · SPENDS a single-use authorization code ·
 *             REPLACES the tenant's signup session
 *   connect   subscribeApp(wabaId) + client.register(...) - writes at Meta,
 *             creates a WhatsAppNumber and a ChannelAccount
 *   resume    the register step with the customer's PIN - writes at Meta
 *
 * Dev points at a real Meta business account and sends real traffic. Component
 * tests mock this module; the live path is exercised by a person, on purpose,
 * with Omer's say-so.
 *
 * ── THE TOKEN NEVER PASSES THROUGH HERE ──
 * `inspect` exchanges the code server-side and keeps the customer's access
 * token in Redis, tenant-scoped, under an opaque `sessionId`. The browser
 * holds the id and nothing else, and `connect` takes the id rather than a
 * credential. Passing the token through the client is the obvious shape and
 * is exactly what the platform built this session store to prevent.
 */

import { z } from 'zod';

import { inspectResponseSchema, type InspectResponse } from '@/api/contracts/whatsapp-connect';
import { channelEndpoints } from '@/api/endpoints/registry';
import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { logger } from '@/observability/logger';
import { signInIfSignedOut } from '@/api/client/signed-out';

/**
 * Neither verb returns anything the screen renders - the list is re-read
 * afterwards. Parsed anyway rather than left untyped, so a response shape
 * that changes is a parse failure here and not a silent success.
 */
const ackSchema = z.object({}).loose();

export type ConnectResult =
  | {
      ok: true;
      /**
       * What Meta still needs from the customer, when anything (a PIN, a
       * code…) - a `WhatsAppPendingAction` code. The route's `message` beside
       * it is English and is not carried: the screen words the code.
       */
      pendingAction?: string | null;
    }
  | { ok: false; message: string };

const connectedSchema = z
  .object({
    pendingAction: z.string().nullable().catch(null).default(null),
  })
  .loose();

/** Read the numbers on the account the customer just authorised. */
export async function inspectNumbers(
  code: string,
  /** What the popup told us (business portfolio, WABA ids) - the server uses them. */
  assets: { readonly businessPortfolioId?: string; readonly wabaIds?: readonly string[] } = {},
  /** The route's `path` (default `new`): `business-app` for a number on the Business app. */
  path: 'business-app' | 'new' = 'new',
): Promise<InspectResponse | null> {
  try {
    return await serverApi().post({
      endpoint: channelEndpoints.whatsappInspect(),
      body: {
        code,
        path,
        ...(assets.businessPortfolioId ? { businessPortfolioId: assets.businessPortfolioId } : {}),
        ...(assets.wabaIds?.length ? { wabaIds: [...assets.wabaIds] } : {}),
      },
      // The route answers `{ data: { sessionId, candidates, ... } }` with no
      // sibling of `data`, so it is unwrapped like any other; `raw` parsed the
      // envelope itself, found no `sessionId`, and every inspect failed.
      payload: inspectResponseSchema,
    });
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('whatsapp.inspect_failed', { cause });
    return null;
  }
}

/**
 * Where the person left off (Omer 07.12): the numbers their live signup
 * session found, so a closed connect window opens at number selection again.
 * Read-only - it spends no code and writes nothing. `null` when there is
 * nothing to resume (404, the 15 minutes passed or a relaunch replaced it)
 * or Meta could not be read (502): the normal start, which connects again.
 */
export async function resumeInspection(): Promise<InspectResponse | null> {
  try {
    return await serverApi().get({
      endpoint: channelEndpoints.whatsappInspectCurrent(),
      payload: inspectResponseSchema,
    });
  } catch (cause) {
    await signInIfSignedOut(cause);
    if (!(isApiError(cause) && cause.status === 404)) {
      logger.warn('whatsapp.resume_inspection_failed', { cause });
    }
    return null;
  }
}

/** Connect ONE number. Writes at Meta. */
export async function connectNumber(
  sessionId: string,
  phoneNumberId: string,
  /** 13d: a number registered with two-step verification needs its 6-digit PIN. */
  twoStepPin?: string,
): Promise<ConnectResult> {
  if (twoStepPin !== undefined && !/^\d{6}$/.test(twoStepPin)) {
    return { ok: false, message: 'pin' };
  }
  try {
    const done = await serverApi().post({
      endpoint: channelEndpoints.whatsappConnect(),
      body: { sessionId, phoneNumberId, ...(twoStepPin ? { twoStepPin } : {}) },
      payload: connectedSchema,
    });
    return { ok: true, pendingAction: done.pendingAction };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('whatsapp.connect_failed', { cause });
    // 410 SESSION_EXPIRED: the 15 minutes passed; only Meta's window starts it again.
    if (isApiError(cause) && cause.status === 410) return { ok: false, message: 'expired' };
    return { ok: false, message: (cause as Error)?.message ?? 'connect_failed' };
  }
}

/** Supply what the customer was asked for - the PIN. Writes at Meta. */
export async function resumeNumber(id: string, pin: string): Promise<ConnectResult> {
  try {
    await serverApi().post({
      endpoint: channelEndpoints.whatsappResume(id),
      // The route reads `twoStepPin` (resumeSchema); `pin` was silently stripped.
      body: { twoStepPin: pin },
      payload: ackSchema,
      raw: true,
    });
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('whatsapp.resume_failed', { cause });
    return { ok: false, message: (cause as Error)?.message ?? 'resume_failed' };
  }
}
