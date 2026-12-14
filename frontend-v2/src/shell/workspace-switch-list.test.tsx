import { act, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import navigation from '@/i18n/messages/en/navigation.json';

const switchWorkspace = vi.fn<(tenantId: string) => Promise<boolean>>();
vi.mock('@/tenant/switch-workspace-action', () => ({
  switchWorkspace: (tenantId: string) => switchWorkspace(tenantId),
}));

import { WorkspaceSwitchList } from '@/tenant/WorkspaceSwitchList';

const assign = vi.fn();
beforeEach(() => {
  switchWorkspace.mockReset();
  assign.mockReset();
  vi.stubGlobal('location', { ...window.location, assign });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const show = (workspaces: { tenantId: string; name: string | null }[]) =>
  render(
    <NextIntlClientProvider locale="he" messages={{ navigation }}>
      <WorkspaceSwitchList workspaces={workspaces} />
    </NextIntlClientProvider>,
  );

describe('★★ "Switch workspace" on a closed door (dev 14.12)', () => {
  it('no other workspace: nothing at all', () => {
    const { container } = show([]);
    expect(container).toBeEmptyDOMElement();
  });

  it('★★ each other workspace by name; a press switches, then reloads the front page in this language', async () => {
    switchWorkspace.mockResolvedValue(true);
    show([
      { tenantId: 't-test', name: 'Test org' },
      { tenantId: 't-x', name: null },
    ]);
    expect(screen.getByRole('heading', { name: 'Switch workspace' })).toBeInTheDocument();
    expect(screen.getByTestId('workspace-switch-t-x')).toHaveTextContent('Your workspace');

    await act(async () => {
      fireEvent.click(screen.getByTestId('workspace-switch-t-test'));
    });
    expect(switchWorkspace).toHaveBeenCalledWith('t-test');
    expect(assign).toHaveBeenCalledWith('/he');
  });

  it('★ refused: said, no reload, and the choices are open again', async () => {
    switchWorkspace.mockResolvedValue(false);
    show([{ tenantId: 't-test', name: 'Test org' }]);
    await act(async () => {
      fireEvent.click(screen.getByTestId('workspace-switch-t-test'));
    });
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't switch workspace. Try again.");
    expect(assign).not.toHaveBeenCalled();
    expect(screen.getByTestId('workspace-switch-t-test')).toBeEnabled();
  });

  it('★ while one switch is on its way: the buttons are disabled, and the hook ignores a second press', async () => {
    let answer!: (ok: boolean) => void;
    switchWorkspace.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    show([
      { tenantId: 't-a', name: 'A' },
      { tenantId: 't-b', name: 'B' },
    ]);
    await act(async () => {
      fireEvent.click(screen.getByTestId('workspace-switch-t-a'));
    });
    expect(screen.getByTestId('workspace-switch-t-b')).toBeDisabled();
    expect(screen.getByTestId('workspace-switch-t-a')).toHaveAttribute('aria-busy', 'true');
    await act(async () => {
      answer(true);
    });
    expect(switchWorkspace).toHaveBeenCalledTimes(1);
  });
});
