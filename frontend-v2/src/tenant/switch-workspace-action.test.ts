import { beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.fn();
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ post }) }));
const signInIfSignedOut = vi.fn(async (_cause: unknown) => {});
vi.mock('@/api/client/signed-out', () => ({
  signInIfSignedOut: (cause: unknown) => signInIfSignedOut(cause),
}));

import { switchWorkspace } from './switch-workspace-action';

beforeEach(() => {
  post.mockReset();
  signInIfSignedOut.mockClear();
});

describe('★★ switchWorkspace: POST /api/auth/me/switch-tenant, never throws', () => {
  it('★ posts the tenant id to the switch route; true on the platform’s yes', async () => {
    post.mockResolvedValue({ userId: 'u2', tenant: { id: 't-test' } });
    await expect(switchWorkspace('t-test')).resolves.toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
    const request = post.mock.calls[0]![0] as { endpoint: { path: string }; body: unknown };
    expect(request.endpoint.path).toBe('/api/auth/me/switch-tenant');
    expect(request.body).toEqual({ tenantId: 't-test' });
  });

  it('★ a refusal (403 tenant_denied) or any failure: false', async () => {
    post.mockRejectedValue(Object.assign(new Error('denied'), { status: 403 }));
    await expect(switchWorkspace('t-other')).resolves.toBe(false);
    // Every action's catch: a 401 would be sign-in, not this false.
    expect(signInIfSignedOut).toHaveBeenCalledTimes(1);
  });

  it('an empty or oversized id is not sent', async () => {
    await expect(switchWorkspace('')).resolves.toBe(false);
    await expect(switchWorkspace('x'.repeat(65))).resolves.toBe(false);
    expect(post).not.toHaveBeenCalled();
  });
});
