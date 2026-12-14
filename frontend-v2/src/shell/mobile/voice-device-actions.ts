'use server';

import { z } from 'zod';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import { callEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

import type { PushPlatform } from './push-actions';

const unchecked = z.unknown();

const incomingTokenSchema = z.looseObject({
  token: z.string().min(1),
  /** True only when this line rings phones: IN_PLATFORM, with this platform's push credential. */
  incoming: z.boolean().catch(false).default(false),
});

export interface IncomingToken {
  readonly token: string;
  readonly incoming: boolean;
}

/**
 * ★ A Twilio token for THIS phone (13.12): with `platform`, voice-copilot mints
 *   it for identity `mobile_<userId>` and says whether calls can reach it.
 *   The app hands it to the Voice SDK to register for push; it is used for
 *   that and nothing else, and never logged.
 *
 * `null` when there is no line to ring (503 no_active_voice_channel - every
 * workspace without voice), a signed-out session, or any failure: the phone
 * then simply is not rung, and the next start asks again.
 */
export async function mintIncomingToken(platform: PushPlatform): Promise<IncomingToken | null> {
  try {
    const answer = await serverApi().post({
      endpoint: callEndpoints.phoneToken(),
      payload: incomingTokenSchema,
      body: { platform },
      raw: true,
    });
    return { token: answer.token, incoming: answer.incoming };
  } catch (cause) {
    await signInIfSignedOut(cause);
    const status = isApiError(cause) ? cause.status : undefined;
    if (status !== 503) logger.warn('mobile.voice_token_failed', { status, platform });
    return null;
  }
}

/** This phone rings for this person's calls (an upsert by deviceId on the platform). */
export async function registerVoiceDevice(
  platform: PushPlatform,
  deviceId: string,
): Promise<boolean> {
  if (deviceId.length === 0 || deviceId.length > 200) return false;
  try {
    await serverApi().post({
      endpoint: callEndpoints.mobileVoiceDevices(),
      body: { platform, deviceId },
      payload: unchecked,
      raw: true,
    });
    return true;
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('mobile.voice_register_failed', {
      status: isApiError(cause) ? cause.status : undefined,
      platform,
    });
    return false;
  }
}

/** Before sign-out: this phone stops ringing for this person. Never throws. */
export async function forgetVoiceDevice(deviceId: string): Promise<void> {
  if (deviceId.length === 0 || deviceId.length > 200) return;
  try {
    await serverApi().delete({
      endpoint: callEndpoints.mobileVoiceDevice(deviceId),
      payload: unchecked,
      raw: true,
    });
  } catch (cause) {
    await signInIfSignedOut(cause);
    logger.warn('mobile.voice_forget_failed', {
      status: isApiError(cause) ? cause.status : undefined,
    });
  }
}
