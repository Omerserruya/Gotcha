import { serverEnv } from '@/config/env.server';
import { HomeScreen } from '@/features/home/HomeScreen';
import { isKind } from '@/features/notifications/notification-kind';
import { NotificationsPanel } from '@/features/notifications/NotificationsPanel';
import { PermissionSet } from '@/permissions/permission-set';
import { PERMISSIONS } from '@/permissions/catalogue';
import { loadPermissions } from '@/shell/load-permissions';
import { pageMetadata } from '@/shell/page-metadata';

export default async function Page({
  searchParams,
}: {
  readonly searchParams?: Promise<{
    /** 01d: the notifications panel over Home, and its filter. */
    readonly notifications?: string;
    readonly kind?: string;
    /** 19's ASK: fills the command box. */
    readonly ask?: string;
  }>;
} = {}) {
  const [params, { permissions, roleKey, status }] = await Promise.all([
    searchParams ?? Promise.resolve(undefined),
    loadPermissions(),
  ]);
  /*
   * Home's integration alerts go to whoever can fix them. Unknown permissions
   * (not loaded) show them: a missed alert is the failure this guards against,
   * and the page it links to enforces its own permission.
   */
  const canFixSystems =
    status !== 'loaded' ||
    new PermissionSet(permissions, roleKey).has(PERMISSIONS.integrations.connections.connect);
  return (
    <>
      <HomeScreen
        ask={(params?.ask ?? '').slice(0, 500)}
        setupCallUrl={serverEnv().SETUP_CALL_URL ?? null}
        canFixSystems={canFixSystems}
      />
      {params?.notifications === '1' ? (
        <NotificationsPanel kind={isKind(params?.kind) ? params.kind : null} />
      ) : null}
    </>
  );
}

export const generateMetadata = pageMetadata('primary.home');
