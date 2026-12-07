import { act, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PendingInstall } from '@/api/contracts/shopify-install';
import onboardingEn from '@/i18n/messages/en/onboarding.json';
import onboardingHe from '@/i18n/messages/he/onboarding.json';

/**
 * A custom-app store back from Shopify, attached by itself (Omer 07.12).
 * Mocked: nothing is claimed, saved or opened; the prompt is a marker.
 */
const { claimShopifyInstall, saveStep, push, support, order } = vi.hoisted(() => ({
  claimShopifyInstall: vi.fn(),
  saveStep: vi.fn(),
  push: vi.fn(),
  support: { active: false },
  order: [] as string[],
}));
vi.mock('@/features/capabilities/shopify-actions', () => ({ claimShopifyInstall }));
vi.mock('./step-actions', () => ({ saveStep }));
vi.mock('@/support/support-context', () => ({
  useSupport: () => ({ active: support.active, session: null, refuses: () => support.active }),
}));
vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('@/features/capabilities/ShopifyClaimPrompt', () => ({
  ShopifyClaimPrompt: ({ refused }: { refused: string | null }) => (
    <span data-testid="shopify-claim-prompt" data-refused={refused ?? ''} />
  ),
}));

import { ShopifyAttachOnReturn } from './ShopifyAttachOnReturn';

const pending: PendingInstall = {
  shopDomain: 'aviv-boutique.myshopify.com',
  expiresAt: null,
  current: null,
  action: 'attach',
  blockedReason: null,
};
const draw = async (he = false) => {
  await act(async () => {
    render(
      <StrictMode>
        <NextIntlClientProvider
          locale={he ? 'he' : 'en'}
          messages={{ onboarding: he ? onboardingHe : onboardingEn }}
        >
          <ShopifyAttachOnReturn pending={pending} />
        </NextIntlClientProvider>
      </StrictMode>,
    );
  });
};

const assign = vi.fn();
beforeEach(() => {
  claimShopifyInstall.mockReset();
  saveStep.mockReset();
  push.mockReset();
  assign.mockReset();
  order.length = 0;
  support.active = false;
  saveStep.mockImplementation(async () => {
    await Promise.resolve();
    order.push('saved');
    return true;
  });
  push.mockImplementation(() => order.push('channels'));
  vi.stubGlobal('location', { ...window.location, assign });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('★★ attached on arrival, then the step moves on', () => {
  it('★★ one claim (never a replace, even under the dev double effect), the step saved, THEN channels', async () => {
    claimShopifyInstall.mockResolvedValue({
      ok: true,
      planSelectionUrl: null,
      awaitingGrant: false,
    });
    await draw();
    expect(claimShopifyInstall).toHaveBeenCalledTimes(1);
    expect(claimShopifyInstall).toHaveBeenCalledWith(false);
    expect(saveStep).toHaveBeenCalledWith('channels');
    expect(push).toHaveBeenCalledWith('/onboarding/channels');
    expect(order).toEqual(['saved', 'channels']);
    expect(screen.getByTestId('shopify-attached')).toHaveTextContent(
      /^aviv-boutique\.myshopify\.com is connected\. On to channels…$/,
    );
    // ★ No control at all: nothing to press twice.
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByTestId('shopify-claim-prompt')).toBeNull();
  });

  it('★ while it attaches: said, as a status', async () => {
    claimShopifyInstall.mockReturnValue(new Promise(() => {}));
    await draw(true);
    expect(screen.getByRole('status')).toHaveTextContent(
      /^מחברים את aviv-boutique\.myshopify\.com לארגון…$/,
    );
    expect(push).not.toHaveBeenCalled();
  });

  it('★ connected, the features waiting for a grant: still on to channels', async () => {
    claimShopifyInstall.mockResolvedValue({
      ok: true,
      planSelectionUrl: null,
      awaitingGrant: true,
    });
    await draw();
    expect(push).toHaveBeenCalledWith('/onboarding/channels');
  });

  it("★★ Shopify's plan page owed: the browser goes there, never on to channels", async () => {
    claimShopifyInstall.mockResolvedValue({
      ok: true,
      planSelectionUrl: 'https://admin.shopify.com/store/aviv/charges/plans',
      awaitingGrant: false,
    });
    await draw();
    expect(assign).toHaveBeenCalledWith('https://admin.shopify.com/store/aviv/charges/plans');
    expect(push).not.toHaveBeenCalled();
    expect(saveStep).not.toHaveBeenCalled();
  });
});

describe("★★ refused: the prompt's own sentence, never a Connect button", () => {
  it.each(['custom_app_for_another_workspace', 'expired', 'failed', 'replace_required'] as const)(
    '%s: handed to the prompt; nothing saved, nowhere to go',
    async (reason) => {
      claimShopifyInstall.mockResolvedValue({ ok: false, reason });
      await draw();
      expect(screen.getByTestId('shopify-claim-prompt')).toHaveAttribute('data-refused', reason);
      expect(screen.queryByTestId('shopify-attaching')).toBeNull();
      expect(saveStep).not.toHaveBeenCalled();
      expect(push).not.toHaveBeenCalled();
    },
  );

  it('★ a claim that rejects reads as failed, never hangs', async () => {
    claimShopifyInstall.mockRejectedValue(new Error('Failed to fetch'));
    await draw();
    expect(screen.getByTestId('shopify-claim-prompt')).toHaveAttribute('data-refused', 'failed');
  });
});

describe("★★ support mode: a store is the merchant's own", () => {
  it('nothing is claimed, nothing drawn', async () => {
    support.active = true;
    await draw();
    expect(claimShopifyInstall).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
  });
});
