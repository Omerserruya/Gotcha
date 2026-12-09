import type { RealtimeEvent, RealtimeEventType } from './events';

/**
 * `stopped`: the tickets were refused for a reason no retry fixes (signed out, or the route failing
 * again after the page was renewed). Nothing more is tried; the screen says so and offers a reload.
 */
export type ConnectionState =
  'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed' | 'stopped';

export type RealtimeListener = (event: RealtimeEvent) => void;

/**
 * What a realtime transport must do, expressed without reference to any
 * particular protocol. The React layer and every feature depend on this
 * interface; only one file depends on Socket.IO.
 */
export interface RealtimeTransport {
  connect(): void;
  disconnect(): void;
  readonly state: ConnectionState;
  /** Subscribes to one event type. Returns an unsubscribe function. */
  on(type: RealtimeEventType, listener: RealtimeListener): () => void;
  /** Subscribes to connection-state changes. Returns an unsubscribe function. */
  onStateChange(listener: (state: ConnectionState) => void): () => void;
  /**
   * Ask for one conversation's room (`conv:{id}`), where events scoped to it
   * are sent - the tenant room never carries them. Returns the leave.
   */
  joinConversation(conversationId: string): () => void;
}

/**
 * How the socket authenticates its handshake.
 *
 * The access token lives in an HttpOnly cookie precisely so that scripts
 * cannot read it - which equally means the browser cannot put it in a
 * handshake. `POST /api/session/ticket` resolves that: it mints a
 * short-lived, single-use credential the page may safely hold.
 *
 * Returning null keeps the transport dormant, which is what should happen if
 * the ticket cannot be obtained - a socket is not worth degrading the token's
 * confinement for.
 */
export interface RealtimeCredentialProvider {
  (): Promise<Record<string, string> | CredentialRefusal | null>;
}

/**
 * Why no ticket, when the route answered. `null` (no answer at all: offline, a blip) is retried as
 * before; these count toward a renewal and then a stop (`SocketTransport`).
 *   signed_out   the route's 401: the session is over, or the platform refused the renewed token
 *   unavailable  any other refusal (502 ticket_unavailable)
 */
export type CredentialRefusal = { readonly refused: 'signed_out' | 'unavailable' };

export const isRefusal = (value: object | null): value is CredentialRefusal =>
  value !== null && 'refused' in value;
