'use server';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import { phoneTokenSchema } from '@/api/contracts/voice-routing';
import { callEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

export type PhoneTokenResult =
  | { readonly ok: true; readonly token: string; readonly identity: string }
  | {
      readonly ok: false;
      /**
       * `no_active_voice_channel`: no line to call from.
       * `twilio_not_configured`: the line lacks the API key or TwiML app a
       *   browser phone needs.
       * `forbidden`, `failed`: as everywhere.
       */
      readonly reason: string;
    };

/**
 * The browser phone's access token, minted for the person signed in
 * (`agent_<userId>`), from a press of Call and nothing else.
 *
 * ★ The token is this person's to dial with for an hour. It goes to their
 * browser in the answer and is never logged, here or in the failure path.
 */
export async function phoneToken(platform?: 'ios' | 'android'): Promise<PhoneTokenResult> {
  try {
    const answer = await serverApi().post({
      endpoint: callEndpoints.phoneToken(),
      payload: phoneTokenSchema,
      // ★ The app's native dialer (13.12): its token is minted for the app's
      //   identity (mobile_<userId>), the one its Voice SDK registered with.
      body: platform === 'ios' || platform === 'android' ? { platform } : {},
      raw: true,
    });
    return { ok: true, token: answer.token, identity: answer.identity };
  } catch (cause) {
    await signInIfSignedOut(cause);
    const status = isApiError(cause) ? cause.status : undefined;
    logger.warn('calls.phone_token_failed', { status });
    if (isApiError(cause)) {
      if (cause.status === 403) return { ok: false, reason: 'forbidden' };
      const code = cause.developerMessage;
      if (code === 'no_active_voice_channel' || code === 'twilio_not_configured') {
        return { ok: false, reason: code };
      }
    }
    return { ok: false, reason: 'failed' };
  }
}
