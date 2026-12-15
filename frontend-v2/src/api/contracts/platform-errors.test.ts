import { describe, expect, it } from 'vitest';

import {
  NOT_RECEIVING_REASONS,
  platformErrorReason,
  stripErrorCode,
  voiceErrorReason,
} from './platform-errors';

describe('★★ a connection’s last error as a reason - code first, then the prefix, then the old sentence', () => {
  it('lastErrorCode wins', () => {
    expect(platformErrorReason('anything at all', 'SHOPIFY_CHAT_UNINSTALLED')).toBe(
      'shopify_chat_uninstalled',
    );
    expect(platformErrorReason('x', 'SHOPIFY_APP_UNINSTALLED')).toBe('shopify_app_uninstalled');
  });

  it('a "[CODE] " still on the sentence (a service not yet rebuilt) is read, and stripped', () => {
    const raw = '[SHOPIFY_CHAT_UNINSTALLED] Shopify Chat app was uninstalled from the store.';
    expect(platformErrorReason(raw, null)).toBe('shopify_chat_uninstalled');
    expect(stripErrorCode(raw)).toBe('Shopify Chat app was uninstalled from the store.');
    // The prefix's code is what is read - not the sentence, which may be reworded.
    expect(platformErrorReason('[SHOPIFY_APP_UNINSTALLED] Reworded since.', null)).toBe(
      'shopify_app_uninstalled',
    );
  });

  it('old rows: the exact sentences each writer stored', () => {
    expect(platformErrorReason('Shopify Chat app was uninstalled from the store.')).toBe(
      'shopify_chat_uninstalled',
    );
    expect(platformErrorReason('The GOTCHA Shopify app was uninstalled from this store.')).toBe(
      'shopify_app_uninstalled',
    );
  });

  it('anything else is unknown - an unknown code included; nothing at all is null', () => {
    expect(platformErrorReason('No payment method on the account.')).toBe('unknown');
    expect(platformErrorReason('[SOMETHING_NEW] words', null)).toBe('unknown');
    expect(platformErrorReason('words', 'SOMETHING_NEW')).toBe('unknown');
    expect(platformErrorReason(null, null)).toBeNull();
    expect(platformErrorReason('  ', undefined)).toBeNull();
    expect(stripErrorCode('[X] ')).toBeNull();
  });
});

describe('★★ voice’s health as a reason - healthStatus first, then the outbound flag', () => {
  it('each value /validate writes', () => {
    expect(voiceErrorReason('decryption_failed', false)).toBe('voice_credentials_unreadable');
    expect(voiceErrorReason('twilio_api_401: {"code":20003}', false)).toBe(
      'voice_credentials_rejected',
    );
    expect(voiceErrorReason('twilio_api_403: Forbidden', false)).toBe('voice_credentials_rejected');
    expect(voiceErrorReason('account_unreachable', false)).toBe('voice_twilio_unreachable');
    expect(voiceErrorReason('failed', false)).toBe('voice_twilio_unreachable');
  });

  it('any other health text is unknown - Twilio’s 500 body, a fetch error - never printed', () => {
    expect(voiceErrorReason('twilio_api_500: upstream', false)).toBe('unknown');
    expect(voiceErrorReason('fetch failed', true)).toBe('unknown');
  });

  it('healthy, or never checked: the outbound flag decides', () => {
    expect(voiceErrorReason('ok', true)).toBe('voice_outbound_not_set_up');
    expect(voiceErrorReason(null, true)).toBe('voice_outbound_not_set_up');
    expect(voiceErrorReason('ok', false)).toBeNull();
    expect(voiceErrorReason(undefined, false)).toBeNull();
    expect(voiceErrorReason('  ', false)).toBeNull();
  });

  it('a failed check outranks the outbound flag', () => {
    expect(voiceErrorReason('decryption_failed', true)).toBe('voice_credentials_unreadable');
  });

  it('★★ lastErrorCode (conversation 538c0218): each code voice-channels.ts writes, in words', () => {
    const coded = (code: string) => voiceErrorReason(null, false, 'any sentence', code);
    expect(coded('TWILIO_CREDENTIALS_INVALID')).toBe('voice_credentials_rejected');
    expect(coded('TWILIO_ACCOUNT_UNREACHABLE')).toBe('voice_twilio_unreachable');
    expect(coded('TWILIO_NUMBER_NOT_FOUND')).toBe('voice_number_not_found');
    expect(coded('TWILIO_WEBHOOK_UPDATE_FAILED')).toBe('voice_webhook_not_updated');
    expect(coded('VOICE_PUBLIC_URL_MISSING')).toBe('voice_public_url_missing');
  });

  it('a known code outranks the health text and the outbound flag - it names the step that failed', () => {
    // validate passed (ok) but the last activation could not set the call address.
    expect(voiceErrorReason('ok', true, 'x', 'TWILIO_WEBHOOK_UPDATE_FAILED')).toBe(
      'voice_webhook_not_updated',
    );
    expect(voiceErrorReason('decryption_failed', false, 'x', 'TWILIO_NUMBER_NOT_FOUND')).toBe(
      'voice_number_not_found',
    );
  });

  it('an unknown code or an uncoded error: the health text if it says more, else unknown - never null', () => {
    expect(voiceErrorReason('decryption_failed', false, 'x', 'SOMETHING_NEW')).toBe(
      'voice_credentials_unreadable',
    );
    expect(voiceErrorReason('ok', true, 'x', 'SOMETHING_NEW')).toBe('unknown');
    expect(voiceErrorReason(null, false, 'Some Twilio text', null)).toBe('unknown');
    expect(voiceErrorReason(null, false, null, 'toString')).toBe('unknown');
    expect(voiceErrorReason(null, false, null, null)).toBeNull();
    expect(voiceErrorReason(null, false, '  ', '  ')).toBeNull();
  });
});

describe('★★ connected, but nothing arrives (auth 4061f669) - the subscription codes', () => {
  it('each code, served split or still on the sentence', () => {
    expect(platformErrorReason('x', 'SUBSCRIBE_FAILED')).toBe('subscribe_failed');
    expect(platformErrorReason('x', 'WATCH_FAILED')).toBe('gmail_watch_failed');
    expect(platformErrorReason('x', 'OUTLOOK_SUBSCRIPTION_FAILED')).toBe(
      'outlook_subscription_failed',
    );
    expect(platformErrorReason('[SUBSCRIBE_FAILED] (#200) provider text', null)).toBe(
      'subscribe_failed',
    );
  });

  it('they, and only they, are the reasons a Reconnect retries', () => {
    expect([...NOT_RECEIVING_REASONS].sort()).toEqual([
      'gmail_watch_failed',
      'outlook_subscription_failed',
      'subscribe_failed',
    ]);
  });
});

describe('★ a WhatsApp account’s health codes (Backend a47c3aca, 2026-11-22)', () => {
  it.each([
    ['WHATSAPP_ACCESS_REMOVED', 'whatsapp_access_removed'],
    ['WHATSAPP_NUMBER_UNREADABLE', 'whatsapp_number_unreadable'],
  ])('%s reads as %s, by code or by prefix', (code, reason) => {
    expect(platformErrorReason('anything', code)).toBe(reason);
    expect(platformErrorReason(`[${code}] Meta said no.`, null)).toBe(reason);
  });

  it('★ connecting again is the answer, not "connected but not receiving"', () => {
    expect(NOT_RECEIVING_REASONS).not.toContain('whatsapp_access_removed');
    expect(NOT_RECEIVING_REASONS).not.toContain('whatsapp_number_unreadable');
  });
});

describe('★ CHANNEL_TAKEN_OVER (auth b79cb0352, 14.12)', () => {
  it('by its code, or by the prefix on the stored sentence', () => {
    expect(platformErrorReason(null, 'CHANNEL_TAKEN_OVER')).toBe('channel_taken_over');
    expect(platformErrorReason('[CHANNEL_TAKEN_OVER] taken over')).toBe('channel_taken_over');
  });
});
