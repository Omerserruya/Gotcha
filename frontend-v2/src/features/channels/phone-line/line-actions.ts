'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { isApiError } from '@/api/client/api-error';
import { loadMe } from '@/api/client/load-me';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import {
  routingBody,
  voiceRoutingSchema,
  type VoiceRouting,
} from '@/api/contracts/voice-routing';
import {
  memberEndpoints,
  securityEndpoints,
  voiceChannelEndpoints,
} from '@/api/endpoints/registry';
import { dialable } from '@/features/calls/dial';
import { logger } from '@/observability/logger';

const PATH = '/[locale]/(app)/settings/channels/phone/[id]';

export type LineSaveResult =
  | { readonly ok: true; readonly routing: VoiceRouting }
  | {
      readonly ok: false;
      /**
       * `invalid_default_agent` / `invalid_agent_first_agent` /
       * `invalid_fallback_department`: someone or a team no longer here.
       * `gone`, `forbidden`, `failed`: as everywhere.
       */
      readonly reason: string;
    };

function reasonOf(cause: unknown): string {
  if (isApiError(cause)) {
    if (cause.status === 404) return 'gone';
    if (cause.status === 403) return 'forbidden';
    const code = cause.developerMessage;
    if (typeof code === 'string' && /^invalid_[a-z_]+$/.test(code)) return code;
  }
  return 'failed';
}

/** The whole routing, as the route writes it. A press of Save and nothing else. */
export async function saveLineRouting(id: string, routing: VoiceRouting): Promise<LineSaveResult> {
  try {
    const saved = await serverApi().put({
      endpoint: voiceChannelEndpoints.routing(id),
      payload: voiceRoutingSchema,
      body: routingBody(routing),
    });
    revalidatePath(PATH, 'page');
    return { ok: true, routing: saved };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('channels.phone_line_save_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    return { ok: false, reason: reasonOf(cause) };
  }
}

export type PhoneSaveResult =
  | { readonly ok: true; readonly phone: string | null }
  | {
      readonly ok: false;
      /**
       * `invalid`: not a number in international form.
       * `notHere`: an Owner who is not you - only they can set theirs.
       * `forbidden`, `failed`.
       */
      readonly reason: 'invalid' | 'notHere' | 'forbidden' | 'failed';
    };

/**
 * A member's own mobile - what a forwarded or agent-first call rings.
 *
 * Yours goes through your account (`PATCH /api/account`); anyone else's
 * through the member route, which finds only agents (`role: "AGENT"`), so an
 * Owner other than you answers 404 and is named as such. Empty clears it.
 */
export async function saveMemberPhone(memberId: string, input: string): Promise<PhoneSaveResult> {
  const typed = input.trim();
  const phone = typed ? dialable(typed) : null;
  if (typed && !phone) return { ok: false, reason: 'invalid' };
  try {
    const me = await loadMe().catch(() => null);
    const self = me?.user.id === memberId;
    await serverApi().patch({
      endpoint: self ? securityEndpoints.me() : memberEndpoints.update(memberId),
      payload: z.unknown(),
      body: { phoneNumber: phone },
      raw: true,
    });
    revalidatePath(PATH, 'page');
    return { ok: true, phone };
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('channels.member_phone_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
    if (isApiError(cause) && cause.status === 404) return { ok: false, reason: 'notHere' };
    if (isApiError(cause) && cause.status === 403) return { ok: false, reason: 'forbidden' };
    return { ok: false, reason: 'failed' };
  }
}
