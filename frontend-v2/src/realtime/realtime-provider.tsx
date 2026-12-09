'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react';

import { useRouter } from 'next/navigation';

import { clientEnv } from '@/config/env.client';
import { logger } from '@/observability/logger';

import type { RealtimeEventType } from './events';
import { SocketTransport } from './socket-transport';
import type {
  ConnectionState,
  RealtimeCredentialProvider,
  RealtimeListener,
  RealtimeTransport,
} from './transport';
import { appPath } from '@/lib/base-path';
import { isSupportEnded, SUPPORT_ENDED_EVENT } from '@/support/support-codes';

/** Support mode ended under the socket: the one listener (the banner) sends the admin to the console. */
const supportEnded = () => window.dispatchEvent(new CustomEvent(SUPPORT_ENDED_EVENT));

/** The socket's tickets keep being refused: the page renews the session (its refresh) or goes to sign in. */
const RENEW_EVENT = 'gotcha:realtime-renew';

const RealtimeContext = createContext<RealtimeTransport | null>(null);

export function RealtimeProvider({
  tenantId,
  children,
}: {
  tenantId: string | null;
  children: ReactNode;
}) {
  /*
   * The renewal is the page's refresh, heard as an event like support-ended: the socket is built
   * once per tenant, and the router is not a reason to rebuild it.
   */
  const router = useRouter();
  useEffect(() => {
    const renew = () => router.refresh();
    window.addEventListener(RENEW_EVENT, renew);
    return () => window.removeEventListener(RENEW_EVENT, renew);
  }, [router]);

  // Recreated per tenant: a transport carries tenant-scoped subscriptions, so
  // reusing one across a switch would mean re-filtering someone else's stream.
  const transport = useMemo<RealtimeTransport | null>(() => {
    if (!tenantId || !clientEnv.REALTIME_URL) return null;
    return new SocketTransport({
      url: clientEnv.REALTIME_URL,
      tenantId,
      /*
       * A fresh ticket per connection attempt. Tickets are single-use and
       * expire in 60 seconds, so one cannot be cached or reused across a
       * reconnect - every attempt mints its own.
       */
      credentials: async (): ReturnType<RealtimeCredentialProvider> => {
        try {
          // Prefixed: `fetch` has no knowledge of where the app is mounted.
          const response = await fetch(appPath('/api/session/ticket'), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
          });
          if (response.status === 401) {
            const { code } = (await response.json().catch(() => ({}))) as { code?: string };
            if (isSupportEnded(code)) {
              supportEnded();
              return null;
            }
            // ★★ Signed out (prod, 09.12): counted, not retried for ever (`SocketTransport.take`).
            return { refused: 'signed_out' } as const;
          }
          if (!response.ok) return { refused: 'unavailable' } as const;
          const { ticket } = (await response.json()) as { ticket?: string };
          return ticket ? { ticket, tenantId } : null;
        } catch (cause) {
          logger.warn('realtime.ticket_request_failed', { cause });
          return null;
        }
      },
      onSupportEnded: supportEnded,
      // One renewal per episode: the page's refresh renews the session, or sends the person to sign in.
      onRenew: () => window.dispatchEvent(new CustomEvent(RENEW_EVENT)),
    });
  }, [tenantId]);

  useEffect(() => {
    transport?.connect();
    return () => transport?.disconnect();
  }, [transport]);

  return <RealtimeContext.Provider value={transport}>{children}</RealtimeContext.Provider>;
}

/**
 * Subscribes to one realtime event type for the lifetime of the component.
 *
 * The listener is held in a ref-free closure deliberately: callers pass a
 * stable callback (usually a query invalidation), and re-subscribing on every
 * render would churn the transport.
 */
export function useRealtimeEvent(type: RealtimeEventType, listener: RealtimeListener): void {
  const transport = useContext(RealtimeContext);
  useEffect(() => transport?.on(type, listener), [transport, type, listener]);
}

/**
 * The transport's connection state.
 *
 * `useSyncExternalStore` rather than an effect plus `setState`: the socket is
 * an external store, and this is the primitive for reading one. It also gets
 * the server render right for free - there is no socket during SSR, so the
 * server snapshot is always `idle`.
 */
/** Be in this conversation's room while mounted - where its own events are sent. */
export function useConversationRoom(conversationId: string | null): void {
  const transport = useContext(RealtimeContext);
  useEffect(
    () => (conversationId === null ? undefined : transport?.joinConversation(conversationId)),
    [transport, conversationId],
  );
}

export function useRealtimeConnectionState(): ConnectionState {
  const transport = useContext(RealtimeContext);

  const subscribe = useCallback(
    (onChange: () => void) => transport?.onStateChange(onChange) ?? (() => {}),
    [transport],
  );
  const getSnapshot = useCallback(() => transport?.state ?? 'idle', [transport]);

  return useSyncExternalStore(subscribe, getSnapshot, () => 'idle' as const);
}
