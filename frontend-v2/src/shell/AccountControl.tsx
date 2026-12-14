'use client';

import { useTranslations } from 'next-intl';

import { signOut } from '@/auth/sign-out';
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
} from '@/design-system/primitives/overlay/Menu';
import { useSupport } from '@/support/support-context';
import { useTenant } from '@/tenant/tenant-context';
import { useSwitchWorkspace } from '@/tenant/use-switch-workspace';
import type { WorkspaceChoice } from '@/tenant/workspaces';

import styles from './AppShell.module.css';
import { LocaleMenuItems } from './LocaleMenuItems';
import { TOUR_RESTART_EVENT } from './tours/tour-events';

/**
 * Person and workspace, at the foot of the rail.
 *
 * The design puts identity here rather than in a top-right corner, because
 * there is no top bar to put it in - the frame is the chrome.
 *
 * Initials rather than a photo: the platform exposes no avatar contract, and
 * a broken image is worse than none. See docs/api-gaps.md.
 */
export function AccountControl({
  name,
  workspace,
  workspaces = [],
  tours = false,
}: {
  /** The person, from `/auth/me`; `null` when unread. */
  readonly name: string | null;
  /** The business's own name. */
  readonly workspace: string | null;
  /**
   * ★★ The person's OTHER workspaces (dev 14.12: Omer could not leave a trial
   * waiting for a card for the org he was invited to). One item each; none
   * in support mode, where the workspace is the support session's.
   */
  readonly workspaces?: readonly WorkspaceChoice[];
  /** The guided tours run here (not the console alone): offer to take them again. */
  readonly tours?: boolean;
}) {
  const t = useTranslations('navigation');
  const tour = useTranslations('tours');
  const { active: support } = useSupport();
  const { tenantId } = useTenant();
  const switching = useSwitchWorkspace();
  const switchable = support ? [] : workspaces;
  const initials = name
    ? name
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((w) => w[0]!.toUpperCase())
        .join('')
    : null;

  return (
    <Menu>
      <MenuTrigger asChild>
        <button type="button" className={styles.account}>
          <span className={styles.avatar} aria-hidden="true">
            {initials ?? '··'}
          </span>
          <span className={styles.accountText}>
            <span className={styles.accountName}>{name ?? t('account.label')}</span>
            <span className={styles.accountWorkspace}>
              {/* The business's name; never its id - an id is not a name anybody knows. */}
              {workspace ?? (tenantId ? t('workspace.unnamed') : t('workspace.noneSelected'))}
            </span>
          </span>
        </button>
      </MenuTrigger>
      <MenuContent align="start" side="top">
        {switchable.length > 0 ? (
          <>
            <MenuLabel>{t('workspace.switch')}</MenuLabel>
            {switchable.map((choice) => (
              <MenuItem
                key={choice.tenantId}
                disabled={switching.pending !== null}
                // Kept open: the reload follows, or the failure is said here.
                onSelect={(event) => {
                  event.preventDefault();
                  switching.choose(choice.tenantId);
                }}
                data-testid={`account-workspace-${choice.tenantId}`}
              >
                <bdi dir="auto">{choice.name ?? t('workspace.unnamed')}</bdi>
              </MenuItem>
            ))}
            {switching.failed ? (
              <MenuLabel>
                <span role="alert" data-testid="account-workspace-failed">
                  {t('workspace.switchFailed')}
                </span>
              </MenuLabel>
            ) : null}
            <MenuSeparator />
          </>
        ) : null}
        <LocaleMenuItems />
        {tours && !support ? (
          <MenuItem onSelect={() => window.dispatchEvent(new Event(TOUR_RESTART_EVENT))}>
            {tour('controls.restart')}
          </MenuItem>
        ) : null}
        <MenuSeparator />
        <MenuItem tone="danger" onSelect={() => void signOut()}>
          {t('account.signOut')}
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
