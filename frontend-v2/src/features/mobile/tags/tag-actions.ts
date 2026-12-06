import { z } from 'zod';

import { isApiError } from '@/api/client/api-error';
import { browserApi } from '@/api/client/browser-api';
import { inboxEndpoints } from '@/api/endpoints/registry';

import { tagsOf, type MobileTag } from './tag';

export type TagWrite =
  | { readonly ok: true; readonly tags: readonly MobileTag[] }
  | { readonly ok: false; readonly code: string };

const failed = (cause: unknown): { readonly ok: false; readonly code: string } => ({
  ok: false,
  code: (isApiError(cause) && cause.code) || 'FAILED',
});

/** Puts a tag on a conversation, or takes it off; the answer is the conversation's tags after it. */
export async function setConversationTag(
  conversationId: string,
  tagId: string,
  on: boolean,
): Promise<TagWrite> {
  try {
    const request = {
      endpoint: inboxEndpoints.conversationTag(conversationId, tagId),
      payload: z.object({ tags: z.unknown() }),
    };
    const body = on
      ? await browserApi.post({ ...request, body: {} })
      : await browserApi.delete(request);
    return { ok: true, tags: tagsOf(body.tags) };
  } catch (cause) {
    return failed(cause);
  }
}

/** Makes a tag (the server picks its colour). A name already taken answers with that tag, which is used. */
export async function createTag(
  name: string,
): Promise<
  { readonly ok: true; readonly tag: MobileTag } | { readonly ok: false; readonly code: string }
> {
  try {
    const body = await browserApi.post({
      endpoint: inboxEndpoints.createTag(),
      payload: z.unknown(),
      body: { name },
    });
    const tag = tagsOf([body])[0];
    return tag ? { ok: true, tag } : { ok: false, code: 'FAILED' };
  } catch (cause) {
    if (isApiError(cause) && cause.code === 'TAG_EXISTS') {
      const existing = tagsOf([cause.errorData])[0];
      if (existing) return { ok: true, tag: existing };
    }
    return failed(cause);
  }
}
