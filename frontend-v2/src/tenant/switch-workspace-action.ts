'use server';

import { z } from 'zod';

import { serverApi } from '@/api/client/server-api';
import { signInIfSignedOut } from '@/api/client/signed-out';
import { authEndpoints } from '@/api/endpoints/registry';

/** A tenant id as the platform issues them: never empty, never long. */
const tenantIdSchema = z.string().min(1).max(64);

/**
 * ★★ SWITCH THE WORKSPACE (POST /api/auth/me/switch-tenant).
 *
 * The route checks the membership (403 `tenant_denied` otherwise) and sets
 * the identity's `lastTenantId`. Our session sends no `X-Tenant-Id` (its
 * `tid` is never set), so the platform resolves every request after this one
 * to that tenant - same token, no sign-in. The caller reloads.
 *
 * `true` only when the platform said yes. A refusal is a line on the screen,
 * not an error page; a signed-out session goes to sign-in, as in every action.
 */
export async function switchWorkspace(tenantId: string): Promise<boolean> {
  const parsed = tenantIdSchema.safeParse(tenantId);
  if (!parsed.success) return false;
  try {
    await serverApi().post({
      endpoint: authEndpoints.switchTenant(),
      body: { tenantId: parsed.data },
      payload: z.unknown(),
      raw: true,
    });
    return true;
  } catch (cause) {
    await signInIfSignedOut(cause);
    return false;
  }
}
