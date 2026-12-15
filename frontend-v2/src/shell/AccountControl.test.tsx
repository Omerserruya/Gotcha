import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import navigation from '@/i18n/messages/en/navigation.json';

vi.mock('@/auth/sign-out', () => ({ signOut: vi.fn() }));
vi.mock('@/tenant/tenant-context', () => ({ useTenant: () => ({ tenantId: 't-1234' }) }));
vi.mock('./LocaleMenuItems', () => ({ LocaleMenuItems: () => null }));
const switchWorkspace = vi.fn<(tenantId: string) => Promise<boolean>>();
vi.mock('@/tenant/switch-workspace-action', () => ({
  switchWorkspace: (tenantId: string) => switchWorkspace(tenantId),
}));
const support = { active: false };
vi.mock('@/support/support-context', () => ({ useSupport: () => support }));

import { AccountControl } from './AccountControl';

const show = (name: string | null, workspace: string | null) =>
  render(
    <NextIntlClientProvider locale="en" messages={{ navigation }}>
      <AccountControl name={name} workspace={workspace} />
    </NextIntlClientProvider>,
  );

describe('★ the rail’s foot: the person and the business, as 02 shows them', () => {
  it('"Maya Levi / Aviv & Co.", with her initials', () => {
    show('Maya Levi', 'Aviv & Co.');
    const button = screen.getByRole('button');
    expect(button).toHaveTextContent('ML');
    expect(button).toHaveTextContent('Maya Levi');
    expect(button).toHaveTextContent('Aviv & Co.');
  });

  it('★ never the workspace’s id, and never "Choose a workspace" inside one (dev)', () => {
    show(null, null);
    const button = screen.getByRole('button');
    expect(button).not.toHaveTextContent('t-1234');
    expect(button).not.toHaveTextContent('Choose a workspace');
    expect(button).toHaveTextContent('Your workspace');
  });
});

describe('★★ the menu switches workspace (dev 14.12)', () => {
  const open = async (workspaces: { tenantId: string; name: string | null }[]) => {
    render(
      <NextIntlClientProvider locale="en" messages={{ navigation }}>
        <AccountControl name="Omer" workspace="GOTCHA" workspaces={workspaces} />
      </NextIntlClientProvider>,
    );
    await userEvent.click(screen.getByRole('button'));
  };

  it('★★ each other workspace, under "Switch workspace"; choosing one switches to it', async () => {
    support.active = false;
    switchWorkspace.mockReset();
    switchWorkspace.mockResolvedValue(false);
    await open([{ tenantId: 't-test', name: 'Test org' }]);
    expect(await screen.findByText('Switch workspace')).toBeInTheDocument();
    await act(async () => {
      await userEvent.click(screen.getByTestId('account-workspace-t-test'));
    });
    expect(switchWorkspace).toHaveBeenCalledWith('t-test');
    // Refused: said in the menu, which stayed open.
    expect(await screen.findByTestId('account-workspace-failed')).toHaveTextContent(
      "Couldn't switch workspace. Try again.",
    );
  });

  it('★ one workspace only, or support mode: no switch in the menu', async () => {
    support.active = false;
    await open([]);
    expect(await screen.findByText('Sign out')).toBeInTheDocument();
    expect(screen.queryByText('Switch workspace')).toBeNull();
  });

  it('★ support mode: the workspace is the support session’s - none offered', async () => {
    support.active = true;
    await open([{ tenantId: 't-test', name: 'Test org' }]);
    expect(await screen.findByText('Sign out')).toBeInTheDocument();
    expect(screen.queryByTestId('account-workspace-t-test')).toBeNull();
    support.active = false;
  });
});
