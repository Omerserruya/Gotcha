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
  code:
    (isApiError(cause) && cause.code) ||
    // A 403 carries no code ("Insufficient permissions"): named, so the screen can say who may.
    (isApiError(cause) && cause.kind === 'authorization' ? 'FORBIDDEN' : 'FAILED'),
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

/** Renames, recolours, archives or restores a tag (ADMIN). The answer is the tag as it now is. */
export async function updateTag(
  tagId: string,
  patch: { readonly name?: string; readonly color?: string; readonly archived?: boolean },
): Promise<
  { readonly ok: true; readonly tag: MobileTag } | { readonly ok: false; readonly code: string }
> {
  try {
    const body = await browserApi.patch({
      endpoint: inboxEndpoints.tag(tagId),
      payload: z.unknown(),
      body: patch,
    });
    const tag = tagsOf([body])[0];
    return tag ? { ok: true, tag } : { ok: false, code: 'FAILED' };
  } catch (cause) {
    return failed(cause);
  }
}

/** How many at once when one tag goes on many conversations: the route takes one per call. */
const BULK_AT_ONCE = 4;

/**
 * One tag on many conversations (the inbox's select mode). There is no bulk route, so it is one POST per
 * conversation, a few at a time; each conversation's answer is kept, and the ones that failed are named.
 */
export async function tagConversations(
  conversationIds: readonly string[],
  tagId: string,
): Promise<{ readonly done: readonly string[]; readonly failed: readonly string[] }> {
  const done: string[] = [];
  const failedIds: string[] = [];
  const queue = [...conversationIds];
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      const result = await setConversationTag(id, tagId, true);
      (result.ok ? done : failedIds).push(id);
    }
  };
  await Promise.all(Array.from({ length: Math.min(BULK_AT_ONCE, queue.length) }, worker));
  return { done, failed: failedIds };
}
