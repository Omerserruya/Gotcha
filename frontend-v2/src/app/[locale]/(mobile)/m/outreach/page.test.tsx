import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * ★★ The phone's Outreach for someone campaigns are not for (Supervisor,
 * 14.12): /api/broadcasts is admins only, the tab is for anyone who may call.
 * An agent is never sent to ask, and never told the read failed.
 */
vi.mock('server-only', () => ({}));
vi.mock('next-intl/server', () => ({
  getTranslations: async (ns: string) => (key: string) => `${ns}.${key}`,
}));
const perms = vi.hoisted(() => ({ roleKey: undefined as string | undefined }));
vi.mock('@/shell/load-permissions', () => ({
  loadPermissions: async () => ({ permissions: [], roleKey: perms.roleKey, status: 'loaded' }),
}));
const loadOutreach = vi.hoisted(() => vi.fn());
vi.mock('@/features/outreach/load-outreach', () => ({ loadOutreach }));
vi.mock('@/shell/mobile/MobileBar', () => ({
  MobileBar: ({ title }: { title: string }) => <h1>{title}</h1>,
}));
vi.mock('@/features/mobile/outreach/MobileNewOutreach', () => ({
  MobileNewOutreach: () => <button type="button" data-testid="new-outreach" />,
}));
vi.mock('@/features/mobile/outreach/MobileCampaigns', () => ({
  MobileCampaignChips: () => null,
  MobileCampaignList: () => <ul data-testid="campaigns" />,
}));
vi.mock('@/features/mobile/OnWebsite', () => ({
  OnWebsite: () => <a data-testid="on-website" href="/outreach" />,
}));
vi.mock('@/shell/page-metadata', () => ({ pageMetadata: () => async () => ({}) }));

const { default: Page } = await import('./page');
const show = async () => render(await Page({ searchParams: Promise.resolve({}) }));

beforeEach(() => {
  loadOutreach.mockReset();
  perms.roleKey = undefined;
});

describe('★★ campaigns are admins’ - the phone asks only when the route would answer', () => {
  it('★★ an agent who may call: no request, no error, the sheet only', async () => {
    perms.roleKey = 'agent';
    await show();
    expect(loadOutreach).not.toHaveBeenCalled();
    expect(screen.getByTestId('mobile-outreach')).toHaveAttribute('data-campaigns', 'none');
    expect(screen.getByTestId('new-outreach')).toBeInTheDocument();
    expect(screen.queryByTestId('mobile-outreach-unavailable')).toBeNull();
    expect(screen.queryByTestId('on-website')).toBeNull();
  });

  it('★★ an admin: campaigns are read and drawn', async () => {
    perms.roleKey = 'admin';
    loadOutreach.mockResolvedValue({ inFlight: [], finished: [], unavailable: false });
    await show();
    expect(loadOutreach).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('mobile-outreach-empty')).toBeInTheDocument();
    expect(screen.getByTestId('mobile-outreach')).not.toHaveAttribute('data-campaigns');
  });

  it('★★ a role we cannot name asks; a 403 is "not yours", never "could not read"', async () => {
    perms.roleKey = 'night_shift_lead';
    loadOutreach.mockResolvedValue({
      inFlight: null,
      finished: null,
      unavailable: false,
      forbidden: true,
    });
    await show();
    expect(loadOutreach).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('mobile-outreach')).toHaveAttribute('data-campaigns', 'none');
    expect(screen.queryByTestId('mobile-outreach-unavailable')).toBeNull();
  });

  it('★ an admin whose read really failed is still told so', async () => {
    perms.roleKey = 'owner';
    loadOutreach.mockResolvedValue({ inFlight: null, finished: null, unavailable: true });
    await show();
    expect(screen.getByTestId('mobile-outreach-unavailable')).toBeInTheDocument();
  });
});
