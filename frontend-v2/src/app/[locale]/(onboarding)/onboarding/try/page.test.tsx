import { beforeEach, describe, expect, it, vi } from 'vitest';

/** /try and /learned are gone (Omer 06.12): old links land on step 4. */
const { redirect } = vi.hoisted(() => ({ redirect: vi.fn() }));
vi.mock('@/i18n/navigation', () => ({ redirect }));

const pages = {
  try: (await import('./page')).default,
  learned: (await import('../learned/page')).default,
};

beforeEach(() => {
  redirect.mockReset();
});

describe.each(Object.entries(pages))('★★ /onboarding/%s', (_, Page) => {
  it('lands on /live; a preview stays one', async () => {
    await Page({ params: Promise.resolve({ locale: 'he' }), searchParams: Promise.resolve({}) });
    expect(redirect).toHaveBeenLastCalledWith({ href: '/onboarding/live', locale: 'he' });
    await Page({
      params: Promise.resolve({ locale: 'en' }),
      searchParams: Promise.resolve({ preview: '1' }),
    });
    expect(redirect.mock.calls.at(-1)?.[0]).toMatchObject({
      href: { pathname: '/onboarding/live' },
      locale: 'en',
    });
  });
});
