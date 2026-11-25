// @vitest-environment node
import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/config/env.server', () => ({
  serverEnv: () => ({
    APP_ORIGIN: 'https://app.gotcha.co.il',
    SESSION_SECRET: 'x'.repeat(32),
    SESSION_MAX_AGE_SECONDS: 28800,
    SESSION_COOKIE_NAME: 'gotcha_session',
  }),
}));

const { POST } = await import('./route');
const { APP_HANDOFF_COOKIE, APP_TRIP_COOKIE } = await import('@/auth/app-handoff');

const cancel = (origin = 'https://app.gotcha.co.il') =>
  POST(
    new NextRequest('https://app.gotcha.co.il/api/bff/app-sign-in/cancel', {
      method: 'POST',
      headers: { origin },
    }),
  );

describe('★★ the website clears an abandoned app trip (2026-11-25)', () => {
  it('★★ clears the handoff and the marker, each on its own path', async () => {
    const response = await cancel();
    expect(response.status).toBe(204);
    const handoff = response.cookies.get(APP_HANDOFF_COOKIE);
    expect(handoff?.value).toBe('');
    expect(handoff?.path).toBe('/api/auth');
    const trip = response.cookies.get(APP_TRIP_COOKIE);
    expect(trip?.value).toBe('');
    expect(trip?.path).toBe('/');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('⚠ and touches no other cookie', async () => {
    const lines = (await cancel()).headers.getSetCookie();
    expect(lines).toHaveLength(2);
  });

  it('⚠⚠ refuses another site', async () => {
    const response = await cancel('https://evil.example');
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toHaveLength(0);
  });
});
