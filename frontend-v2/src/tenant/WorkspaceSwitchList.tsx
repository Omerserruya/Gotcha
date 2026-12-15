'use client';

import { useTranslations } from 'next-intl';

import { useSwitchWorkspace } from './use-switch-workspace';
import type { WorkspaceChoice } from './workspaces';
import styles from './WorkspaceSwitchList.module.css';

/**
 * "Switch workspace" on a closed door - the gate's waiting screen and the
 * checkout's - for someone this workspace keeps out who belongs to another.
 * Nothing at all when there is no other.
 */
export function WorkspaceSwitchList({
  workspaces,
}: {
  readonly workspaces: readonly WorkspaceChoice[];
}) {
  const t = useTranslations('navigation.workspace');
  const { pending, failed, choose } = useSwitchWorkspace();
  if (workspaces.length === 0) return null;

  return (
    <section className={styles.switch} data-testid="workspace-switch">
      <h2 className={styles.heading}>{t('switch')}</h2>
      <ul className={styles.list}>
        {workspaces.map((workspace) => (
          <li key={workspace.tenantId}>
            <button
              type="button"
              className={styles.choice}
              disabled={pending !== null}
              aria-busy={pending === workspace.tenantId || undefined}
              onClick={() => choose(workspace.tenantId)}
              data-testid={`workspace-switch-${workspace.tenantId}`}
            >
              <bdi dir="auto">{workspace.name ?? t('unnamed')}</bdi>
            </button>
          </li>
        ))}
      </ul>
      {failed ? (
        <p className={styles.failed} role="alert" data-testid="workspace-switch-failed">
          {t('switchFailed')}
        </p>
      ) : null}
    </section>
  );
}
