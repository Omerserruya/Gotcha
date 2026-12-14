'use client';

import { useLocale } from 'next-intl';
import { useRef, useState } from 'react';

import { switchWorkspace } from './switch-workspace-action';

/**
 * Choosing another workspace: one switch at a time, then a full reload of
 * the product's front page - every read, the socket and the rail belong to
 * the workspace, so nothing on this page is kept.
 */
export function useSwitchWorkspace(): {
  /** The workspace being switched to, while it is. */
  readonly pending: string | null;
  /** The last switch was refused or failed. */
  readonly failed: boolean;
  readonly choose: (tenantId: string) => void;
} {
  const locale = useLocale();
  const [pending, setPending] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  // A second press before the first answers is ignored (state alone lags a render).
  const busy = useRef(false);

  const choose = (tenantId: string) => {
    if (busy.current) return;
    busy.current = true;
    setPending(tenantId);
    setFailed(false);
    void switchWorkspace(tenantId).then((ok) => {
      if (ok) {
        window.location.assign(`/${locale}`);
        return;
      }
      busy.current = false;
      setPending(null);
      setFailed(true);
    });
  };

  return { pending, failed, choose };
}
