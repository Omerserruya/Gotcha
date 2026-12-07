'use client';

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { StateDisplay } from '@/design-system/patterns/StateDisplay';
import { usePathname } from '@/i18n/navigation';
import { usePermissions } from '@/permissions/permissions-context';

import { permissionForPath } from './navigation';

/**
 * ★★ A PAGE OPENED BY URL THAT THE RAIL WOULD NOT HAVE OFFERED (dev 06.12, AGENT on
 *   /settings/channels and /studio/knowledge). The rail hides what a role may not open; a typed
 *   URL skipped it and the page said "could not load" over the route's 403. Here the same gate -
 *   the same key, the same `canSee` (unread permissions gate nothing) - says it plainly instead.
 */
export function PermittedPage({ children }: { readonly children: ReactNode }) {
  const pathname = usePathname();
  const { canSee } = usePermissions();
  const t = useTranslations('errors');
  if (canSee(permissionForPath(pathname))) return children;
  return (
    <div data-testid="page-not-permitted">
      <StateDisplay title={t('notPermitted')} />
    </div>
  );
}
