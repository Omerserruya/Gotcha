'use client';

import { io, type Socket } from 'socket.io-client';

import { logger } from '@/observability/logger';
import { isSupportEnded } from '@/support/support-codes';

import { translate, type RealtimeEvent, type RealtimeEventType } from './events';

/** What the platform sends a support-mode socket when the session ends. */
const SUPPORT_ENDED_WIRE_EVENT = 'support:ended';
import {
  isRefusal,
  type ConnectionState,
  type CredentialRefusal,
  type RealtimeCredentialProvider,
  type RealtimeListener,
  type RealtimeTransport,
} from './transport';

/** "Unavailable" answers in a row that count as one failed episode; a signed-out answer is one at once. */
export const TICKET_TROUBLE_LIMIT = 2;
/** After asking the page to renew the session, the next attempt waits this long for it. */
export const RENEW_WAIT_MS = 5_000;

/**
 * The only module in the codebase that knows the gateway speaks Socket.IO.
 *
 * Events arriving for a tenant other than the active one are dropped rather
 * than delivered. A tenant switch and an in-flight event can otherwise race,
 * and the consequence - one workspace's activity appearing in another - is the
 * exact failure the tenancy rules exist to prevent.
 */
export class SocketTransport implements RealtimeTransport {
  private socket: Socket | null = null;
  private currentState: ConnectionState = 'idle';
  private readonly listeners = new Map<RealtimeEventType, Set<RealtimeListener>>();
  private readonly stateListeners = new Set<(state: ConnectionState) => void>();
  /** Conversation rooms asked for, counted: two screens on one conversation leave once. */
  private readonly rooms = new Map<string, number>();
  private supportEnded = false;
  /** Refused handshakes in a row, for the backoff; and the pending retry. */
  private refusals = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Refused tickets in a row; the page asked to renew in this episode; and given up for good. */
  private trouble = 0;
  private renewed = false;
  private renewWait = false;
  private stopped = false;

  constructor(
    private readonly options: {
      readonly url: string;
      readonly tenantId: string;
      readonly credentials: RealtimeCredentialProvider;
      /** Support mode ended: the handshake was refused, or the platform said so. */
      readonly onSupportEnded?: () => void;
      /**
       * The tickets keep being refused: renew the session once (the page's refresh renews it, or
       * sends the person to sign in). Called at most once per episode.
       */
      readonly onRenew?: () => void;
    },
  ) {}

  get state(): ConnectionState {
    return this.currentState;
  }

  connect(): void {
    if (this.socket) return;
    this.setState('connecting');

    void this.options.credentials().then((answer) => {
      // The first ticket refused: dormant, as before (the page was rendered with a session a moment ago).
      const auth = isRefusal(answer) ? null : answer;
      if (!auth) {
        // No handshake credential contract exists yet. Fail visibly in the
        // connection state rather than retrying forever against a closed door.
        logger.warn('realtime.credentials_unavailable');
        this.setState('failed');
        return;
      }

      /*
       * ★★ A FRESH TICKET FOR EVERY ATTEMPT (prod, 08.12). A ticket is spent by
       *   its redemption (conversation lib/socket.ts), and socket.io resends an
       *   `auth` OBJECT unchanged on its own reconnects - so after any drop the
       *   tab knocked with a dead ticket for ever, deaf until a reload. A
       *   function is called on every attempt: the first uses the ticket just
       *   fetched, each later one mints its own. A ticket that cannot be had
       *   (offline, a blip) sends none; that attempt fails and socket.io tries
       *   again, so the tab recovers when the network does.
       */
      let unused: typeof auth | null = auth;
      const socket = io(this.options.url, {
        auth: (send: (data: object) => void) => {
          if (unused) {
            const first = unused;
            unused = null;
            send(first);
            return;
          }
          void this.options
            .credentials()
            .then((next) => send(this.take(next) ?? {}))
            .catch(() => send({}));
        },
        // Skip the HTTP long-poll handshake: the gateway advertises a
        // websocket upgrade, and going straight there halves connect latency.
        transports: ['websocket'],
        withCredentials: true,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 15_000,
      });

      socket.on('connect', () => {
        this.refusals = 0;
        this.trouble = 0;
        this.renewed = false;
        this.setState('connected');
        /*
         * ★ EVERY CONNECT, NOT THE FIRST. A room is the server's memory of this
         *   socket, and a reconnect is a new socket: without asking again, a
         *   conversation open across a network blip goes quiet for good.
         */
        for (const conversationId of this.rooms.keys()) this.subscribe(conversationId);
      });
      socket.on('disconnect', () => {
        if (!this.supportEnded && !this.stopped) this.setState('reconnecting');
      });
      socket.on('connect_error', (error) => {
        logger.warn('realtime.connect_error', { message: error.message });
        /*
         * ★ SUPPORT MODE ENDED: not a network fault to retry - no ticket of
         *   this session will ever be accepted again. Stopped, and handed up.
         */
        if (isSupportEnded(error.message)) {
          this.endSupport();
          return;
        }
        if (this.stopped) {
          this.stop();
          return;
        }
        this.setState('reconnecting');
        /*
         * ★★ REFUSED BY THE SERVER, socket.io STOPS (`active` false): it retries
         *   a network fault by itself, never a refused handshake. A refusal
         *   here is a ticket that could not be had or did not redeem; the next
         *   attempt mints its own, so ask again, backing off to 30s.
         */
        if (!socket.active) this.retryRefused(socket);
      });
      /*
       * ★★ ENDED WHILE CONNECTED (Backend ae81a9de): the console's end, a
       *   logout or the expiry sweep (up to 15s late) sends this, then closes
       *   the socket from the server - which never reconnects by itself. The
       *   event's name is the news; its code is not needed to act on it.
       */
      socket.on(SUPPORT_ENDED_WIRE_EVENT, () => this.endSupport());

      socket.onAny((wireEvent: string, payload: unknown) => {
        const event = translate(wireEvent, payload);
        if (!event) {
          logger.debug('realtime.untranslated_event', { wireEvent });
          return;
        }
        if (event.tenantId !== this.options.tenantId) return;
        this.dispatch(event);
      });

      this.socket = socket;
    });
  }

  private retryRefused(socket: Socket): void {
    if (this.retryTimer !== null) return;
    const delay = this.renewWait ? RENEW_WAIT_MS : Math.min(30_000, 1000 * 2 ** this.refusals);
    if (this.renewWait) this.refusals = 0;
    this.renewWait = false;
    this.refusals += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.socket === socket && !this.supportEnded && !this.stopped && !socket.active)
        socket.connect();
    }, delay);
  }

  /**
   * ★★ A REFUSED TICKET IS NOT A BLIP FOR EVER (prod, 09.12). Signed-out tabs asked for a ticket
   *   every 30 seconds for good, deaf and saying nothing. Now a refusal counts: signed out at once,
   *   "unavailable" twice in a row. The first time, the page is asked to renew the session (its
   *   refresh renews it or sends the person to sign in) and the next attempt waits for that; the
   *   second time, nothing more is tried and the state is `stopped`. No answer at all (offline) is
   *   not counted: socket.io's own retries bring it back when the network does.
   */
  private take(
    answer: Record<string, string> | CredentialRefusal | null,
  ): Record<string, string> | null {
    if (answer === null) return null;
    if (!isRefusal(answer)) {
      this.trouble = 0;
      return answer;
    }
    this.trouble = answer.refused === 'signed_out' ? TICKET_TROUBLE_LIMIT : this.trouble + 1;
    if (this.trouble < TICKET_TROUBLE_LIMIT) return null;
    this.trouble = 0;
    if (!this.renewed) {
      this.renewed = true;
      this.renewWait = true;
      logger.info('realtime.renewing', { refused: answer.refused });
      this.options.onRenew?.();
      return null;
    }
    this.stopped = true;
    return null;
  }

  private stop(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.socket?.disconnect();
    logger.warn('realtime.stopped');
    this.setState('stopped');
  }

  /** Once: the event, the refused join and the refused handshake can all say it. */
  private endSupport(): void {
    if (this.supportEnded) return;
    this.supportEnded = true;
    this.socket?.disconnect();
    this.setState('failed');
    this.options.onSupportEnded?.();
  }

  disconnect(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.socket?.removeAllListeners();
    this.socket?.disconnect();
    this.socket = null;
    this.setState('idle');
  }

  on(type: RealtimeEventType, listener: RealtimeListener): () => void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
    return () => set.delete(listener);
  }

  joinConversation(conversationId: string): () => void {
    const count = this.rooms.get(conversationId) ?? 0;
    this.rooms.set(conversationId, count + 1);
    if (count === 0 && this.socket?.connected) this.subscribe(conversationId);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      const now = (this.rooms.get(conversationId) ?? 1) - 1;
      if (now > 0) {
        this.rooms.set(conversationId, now);
        return;
      }
      this.rooms.delete(conversationId);
      this.socket?.emit('unsubscribe:conversation', { conversationId });
    };
  }

  /**
   * The server answers with an ack, deliberately: a join that failed in
   * silence looks exactly like a conversation with nothing new. Logged, so it
   * is not silent here either.
   */
  private subscribe(conversationId: string): void {
    this.socket?.emit(
      'subscribe:conversation',
      { conversationId },
      (answer: { ok?: boolean; reason?: string } | undefined) => {
        if (answer?.ok) return;
        if (isSupportEnded(answer?.reason)) {
          this.endSupport();
          return;
        }
        logger.warn('realtime.conversation_join_refused', {
          reason: answer?.reason ?? 'no_answer',
        });
      },
    );
  }

  onStateChange(listener: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  private dispatch(event: RealtimeEvent): void {
    for (const listener of this.listeners.get(event.type) ?? []) {
      try {
        listener(event);
      } catch (cause) {
        logger.error('realtime.listener_failed', { type: event.type, cause });
      }
    }
  }

  private setState(state: ConnectionState): void {
    if (this.currentState === state) return;
    this.currentState = state;
    for (const listener of this.stateListeners) listener(state);
  }
}
