'use client';

import { Phone } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState, useTransition } from 'react';

import { startCall } from './actions';
import styles from './Calls.module.css';
import { useBrowserPhone } from './phone/BrowserPhone';

/** What the button says after a press: the server's answer, or the browser phone's. */
type Outcome =
  | { readonly kind: 'agentFirst' }
  | { readonly kind: 'browser' }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'phoneFailed'; readonly reason: string };

/**
 * 05d's "Call {name}" - live (Omer, 2026-10-04): `POST /api/voice-sessions/
 * start-outbound`, from a click and nothing else.
 *
 * The line decides how the call is made:
 *   AGENT_FIRST  the server rings the line's agent; once they answer, the
 *                customer is bridged in. The screen says so.
 *   IN_PLATFORM  this browser dials (Omer, 13.12): the browser phone asks for
 *                the microphone, mints a token and connects through the
 *                line's TwiML app. Its bar, at the foot of the screen, shows
 *                the call from there on.
 */
export function CallButton({
  to,
  label,
  name = null,
  conversationId,
  blocked,
}: {
  /** The number to call; `null` when the chosen person has none. */
  readonly to: string | null;
  readonly label: string;
  /** Who it is, for the phone's bar; the number stands in when null. */
  readonly name?: string | null;
  readonly conversationId?: string;
  /** Why no call can go out from this workspace at all - said on the button, before the click. */
  readonly blocked?: string;
}) {
  const t = useTranslations('calls');
  const phone = useBrowserPhone();
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [isPending, startTransition] = useTransition();
  const onCall =
    phone !== null &&
    (phone.state.phase === 'connecting' ||
      phone.state.phase === 'ringing' ||
      phone.state.phase === 'active');

  const note =
    outcome === null
      ? null
      : outcome.kind === 'agentFirst'
        ? t('dialer.ringing')
        : outcome.kind === 'browser'
          ? null
          : outcome.kind === 'refused'
            ? t.has(`dialer.error.${outcome.reason}`)
              ? t(`dialer.error.${outcome.reason}` as 'dialer.error.failed')
              : t('dialer.error.failed')
            : t.has(`phone.error.${outcome.reason}`)
              ? t(`phone.error.${outcome.reason}` as 'phone.error.failed')
              : t('phone.error.failed');

  return (
    <>
      <button
        type="button"
        className={styles.dialerCall}
        disabled={blocked !== undefined || to === null || isPending || onCall}
        title={blocked ?? (to === null ? t('dialer.noNumber') : undefined)}
        data-testid="dialer-call"
        onClick={() => {
          if (blocked !== undefined || to === null || onCall) return;
          setOutcome(null);
          startTransition(async () => {
            const answer = await startCall(to, conversationId);
            if (!answer.ok) {
              setOutcome({ kind: 'refused', reason: answer.reason });
              return;
            }
            if (answer.mode === 'AGENT_FIRST') {
              setOutcome({ kind: 'agentFirst' });
              return;
            }
            if (!phone) {
              setOutcome({ kind: 'phoneFailed', reason: 'failed' });
              return;
            }
            const placed = await phone.place(to, { name });
            setOutcome(
              placed.ok ? { kind: 'browser' } : { kind: 'phoneFailed', reason: placed.reason },
            );
          });
        }}
      >
        <Phone size={14} strokeWidth={2} aria-hidden="true" />
        {isPending ? t('dialer.starting') : label}
      </button>
      {note ? (
        <p
          className={styles.dialerNote}
          role="status"
          data-testid="dialer-note"
          data-kind={outcome?.kind === 'agentFirst' ? 'ok' : 'problem'}
        >
          {note}
        </p>
      ) : null}
    </>
  );
}
