'use server';

import { z } from 'zod';

import { isApiError } from '@/api/client/api-error';
import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import { templateEndpoints } from '@/api/endpoints/registry';
import { logger } from '@/observability/logger';

/**
 * I5/I6 (Omer, 01.12): edit and delete a template (Backend, conversation
 * service). For a template already at Meta both reach Meta too; a refusal is
 * 422 `{ error: "meta_error", message }` with Meta's own words, and our copy
 * stays as it was. Meta's words are shown as they came, never paraphrased.
 */
export type TemplateWriteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'meta'; readonly message: string }
  | {
      readonly ok: false;
      readonly reason:
        | 'missing'
        | 'forbidden'
        | 'not_found'
        | 'in_review'
        | 'no_number'
        | 'unreachable'
        | 'failed';
    };

function refusal(cause: unknown, event: string): TemplateWriteResult {
  if (isApiError(cause)) {
    const said = cause.userMessage?.trim();
    if (cause.status === 422 && cause.developerMessage === 'meta_error' && said) {
      return { ok: false, reason: 'meta', message: said };
    }
    // Backend (01.12): Meta takes no edit while it reviews; no connected number reaches Meta; Meta did not answer.
    if (cause.status === 409 && cause.developerMessage === 'template_in_review') {
      return { ok: false, reason: 'in_review' };
    }
    if (cause.status === 409 && cause.developerMessage === 'no_whatsapp_channel') {
      return { ok: false, reason: 'no_number' };
    }
    if (cause.status === 502 && cause.developerMessage === 'meta_unreachable') {
      return { ok: false, reason: 'unreachable' };
    }
    if (cause.status === 400) return { ok: false, reason: 'missing' };
    if (cause.status === 403) return { ok: false, reason: 'forbidden' };
    if (cause.status === 404) return { ok: false, reason: 'not_found' };
  }
  logger.warn(event, { status: isApiError(cause) ? cause.status : undefined });
  return { ok: false, reason: 'failed' };
}

export interface TemplateEdit {
  readonly body: string;
  readonly footer: string;
  /** Only while it has never been approved: Meta does not change an approved one's category. */
  readonly category?: string;
}

export async function updateTemplate(id: string, edit: TemplateEdit): Promise<TemplateWriteResult> {
  if (!edit.body.trim()) return { ok: false, reason: 'missing' };
  try {
    await serverApi().patch({
      endpoint: templateEndpoints.detail(id),
      payload: z.unknown(),
      raw: true,
      body: {
        body: edit.body.trim(),
        // Cleared is cleared: an empty footer is sent as null, never left behind.
        footer: edit.footer.trim() || null,
        ...(edit.category ? { category: edit.category } : {}),
      },
    });
    // No revalidate (AU2): the screen navigates to the template, which reads fresh.
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    return refusal(cause, 'templates.update_failed');
  }
}

export async function deleteTemplate(id: string): Promise<TemplateWriteResult> {
  try {
    await serverApi().delete({
      endpoint: templateEndpoints.detail(id),
      payload: z.unknown(),
      raw: true,
    });
    return { ok: true };
  } catch (cause) {
    await signInIfSignedOut(cause);
    return refusal(cause, 'templates.delete_failed');
  }
}
