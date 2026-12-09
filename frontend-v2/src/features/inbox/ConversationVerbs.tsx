'use client';

import { useTranslations } from 'next-intl';
import { ChevronDown } from 'lucide-react';
import { useEffect, useState, useTransition } from 'react';

import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/design-system/primitives/overlay/Menu';

import { useRouter } from '@/i18n/navigation';
import { useSoleHuman } from '@/tenant/sole-human-context';

import {
  claimConversation,
  closeConversation,
  closeConversationWithSurvey,
  readCloseSurvey,
  returnToAi,
  type SurveyOutcome,
  transferConversation,
  type VerbResult,
} from './conversation-actions';
import { inboxQuery, viewAfter, type InboxView } from './inbox-views';
import styles from './Inbox.module.css';

/**
 * Who is driving this conversation, and how to change it.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ⚠ TAKING CONTROL CAN MESSAGE THE CUSTOMER
 * ════════════════════════════════════════════════════════════════════════════
 * `claim()` ends in `sendAutoGreeting`, on claim **and on reclaim**. So the
 * button says so before it is pressed, and it is not drawn at all when the
 * conversation is already yours - a second press would greet the customer a
 * second time for no change in state.
 *
 * ── THE THREE VERBS, AND THE ONE THAT IS NOT HERE ──
 *   Take control        claim - from the AI, or from nobody
 *   Return to the AI    the only thing that clears the handover latch
 *   Transfer to someone reassign, to a named colleague
 *
 * **"Put back in the queue" is not here - it is in the queue's right-click
 * menu.** Omer first ruled it out, then approved 02's seven-item menu with it
 * in (2026-10-02, the newer ruling stands). The caveat travels with it:
 * `release()` clears the assignment without clearing `isHandedOver`, so a
 * released conversation returns to the human queue with the AI still switched
 * off - it waits for a person. Raised with Omer for when the inbox is revisited.
 */
export function ConversationVerbs({
  conversationId,
  mine,
  handedOver,
  hasAiEmployee,
  greeting,
  colleagues,
  resolved,
  meKnown,
}: {
  readonly conversationId: string;
  /** Is this conversation assigned to the person looking at it? */
  readonly mine: boolean;
  /** `isHandedOver` - a human has taken it, whoever that is. */
  readonly handedOver: boolean;
  /**
   * Is an AI employee bound to it? `null` when we could not find out, which
   * is not "no": `return-to-ai` 409s when there is none, and offering the
   * control on a guess is better than withholding it on one - the refusal is
   * harmless and says why, while a missing button is unexplainable.
   */
  readonly hasAiEmployee: boolean | null;
  /**
   * Does the workspace have an auto-greeting? `null` means we could not ask:
   * `GET /settings/auto-greeting` is ADMIN-only, and most people pressing
   * this button are not admins. Three states, and the unknown one hedges
   * rather than promising silence.
   */
  readonly greeting: boolean | null;
  readonly colleagues: readonly { readonly id: string; readonly name: string }[];
  /**
   * Whether this conversation is already closed.
   *
   * ⚠ Resolve is not offered on something already resolved. The route would
   *   accept it - `close` on a CLOSED conversation is a no-op - and a button
   *   whose only effect is nothing is how a screen teaches somebody that its
   *   controls are decorative.
   */
  readonly resolved: boolean;
  /**
   * Could `/auth/me` be read? Without it "Assigned to me" has no query, so a
   * claim lands on "Active" instead (`viewAfter`).
   */
  readonly meKnown: boolean;
}) {
  const t = useTranslations('inbox.verbs');
  const ts = useTranslations('inbox.closeSurvey');
  const [result, setResult] = useState<VerbResult | null>(null);
  const [isPending, startTransition] = useTransition();
  const [transferTo, setTransferTo] = useState('');
  const router = useRouter();
  // One person: a claim lands on "Open", the view that holds it (`viewAfter`).
  const soleHuman = useSoleHuman();
  /*
   * ★ THE SURVEY ON A MANUAL CLOSE (night item 3b): offered only when the
   *   owner turned it on. Read once per tab; unread is "not offered".
   */
  const surveyOffered = useCloseSurvey();
  const [survey, setSurvey] = useState<{
    readonly conversationId: string;
    readonly outcome: SurveyOutcome;
  } | null>(null);

  /*
   * ════════════════════════════════════════════════════════════════════════
   * ★★ THE LIST FOLLOWS THE CONVERSATION (Omer, 2026-10-11)
   * ════════════════════════════════════════════════════════════════════════
   * Taking control moves a conversation out of the queue and into "Assigned
   * to me"; handing it back moves it into "Handled by GOTCHA". The list
   * stayed where it was, so the row the reader just acted on vanished from
   * it. `landsOn` is where it now lives (`viewAfter`), and the address goes
   * there with `c` kept, so the same conversation stays open.
   *
   * ⚠ Only after the server says yes. A refusal (`already_claimed`,
   *   `no_ai_employee`, ...) leaves the reader where they were, with the
   *   sentence saying why - moving them to a view the conversation is not in
   *   would be the opposite of the point.
   *
   * ★ No channel or period on the way: a filter the reader set for the old
   *   view could hide the very conversation we are taking them to.
   *
   * ★ No stale "AI" on the row: the action's `revalidatePath` purges the
   *   client's cache, so this navigation renders the new list and the open
   *   conversation from fresh reads.
   *
   * ★★ EXCEPT "RETURN TO AI" (Omer, 01.12, I2): the agent is done with it and
   *   goes straight on to the next one, so nothing navigates. The action's
   *   revalidation re-reads the page they are on: the row leaves a list it no
   *   longer belongs to and lands in "Handled by GOTCHA" as before.
   */
  function run(verb: () => Promise<VerbResult>, landsOn?: InboxView) {
    setResult(null);
    startTransition(async () => {
      const outcome = await verb();
      setResult(outcome);
      if (outcome.ok && landsOn !== undefined) {
        router.push(
          {
            pathname: '/inbox',
            query: inboxQuery({ view: landsOn, channel: null, c: conversationId }),
          },
          { scroll: false },
        );
      }
    });
  }

  return (
    <div className={styles.verbs} data-testid={`verbs-${conversationId}`}>
      {/*
        ★★ NOT DRAWN WHEN IT IS ALREADY YOURS.
        Re-claiming is allowed by the route and changes nothing - except that
        it greets the customer again. A button whose only effect is a second
        "Hi, I'm Dana, taking over from here" is worse than no button.
      */}
      {!mine ? (
        <button
          type="button"
          className={styles.verbButton}
          data-testid={`claim-${conversationId}`}
          disabled={isPending}
          onClick={() =>
            run(() => claimConversation(conversationId), viewAfter('claim', meKnown, soleHuman))
          }
        >
          {t('claim')}
        </button>
      ) : null}

      {/*
        Only once a human has it. `return-to-ai` clears a latch that is not
        set on a conversation the AI is already answering, so offering it
        there would be a control for a state the reader is already in.
      */}
      {handedOver ? (
        <button
          type="button"
          className={styles.verbButton}
          data-testid={`return-${conversationId}`}
          disabled={isPending}
          onClick={() => run(() => returnToAi(conversationId))}
        >
          {t('returnToAi')}
        </button>
      ) : null}

      {/*
        ════════════════════════════════════════════════════════════════════
        ★★ RESOLVE - 02's THIRD BUTTON, AND THE ROUTE EXISTED ALL ALONG
        ════════════════════════════════════════════════════════════════════
        The design's conversation header carries three: Assign · Pause AI ·
        Resolve, the last one filled `#121212`. We drew one.

        ★ `closeConversation` posts to `/conversations/{id}/close`, which the
          platform has always had - it was missing from THIS app, not from
          the API. Measured against the OpenAPI rather than assumed.

        ⚠ Not offered on something already closed: the route accepts it as a
          no-op, and a button whose only effect is nothing teaches a reader
          that the controls are decorative.
      */}
      {/*
        ★ Resolve stays one click; the chevron beside it, only when the owner
          offers a survey, holds the one other way to close.
      */}
      {!resolved ? (
        <span className={styles.verbSplit}>
          <button
            type="button"
            className={styles.verbButtonPrimary}
            data-testid={`resolve-${conversationId}`}
            disabled={isPending}
            onClick={() => run(() => closeConversation(conversationId))}
          >
            {t('resolve')}
          </button>
          {surveyOffered ? (
            <Menu>
              <MenuTrigger asChild>
                <button
                  type="button"
                  className={`${styles.verbButtonPrimary} ${styles.verbSplitMore}`}
                  data-testid={`resolve-more-${conversationId}`}
                  aria-label={ts('menu')}
                  disabled={isPending}
                >
                  <ChevronDown size={13} aria-hidden="true" />
                </button>
              </MenuTrigger>
              <MenuContent align="end">
                <MenuItem
                  data-testid={`resolve-survey-${conversationId}`}
                  onSelect={() =>
                    run(async () => {
                      const outcome = await closeConversationWithSurvey(conversationId);
                      if (!outcome.ok) return outcome;
                      setSurvey({ conversationId, outcome: outcome.survey });
                      return { ok: true };
                    })
                  }
                >
                  {ts('withSurvey')}
                </MenuItem>
              </MenuContent>
            </Menu>
          ) : null}
        </span>
      ) : null}

      {survey?.conversationId === conversationId ? (
        <p
          className={styles.verbNote}
          role="status"
          data-testid={`resolve-survey-outcome-${conversationId}`}
        >
          {ts(survey.outcome)}
        </p>
      ) : null}

      {/*
        ★ TRANSFER IS FOR THE PERSON HOLDING IT. The route refuses a
        non-admin transferring a conversation that is not theirs, so drawing
        it elsewhere would be a control that answers 403 every time.
      */}
      {mine && colleagues.length > 0 ? (
        <span className={styles.verbTransfer}>
          <label className={styles.verbLabel} htmlFor={`transfer-${conversationId}`}>
            {t('transferTo')}
          </label>
          <select
            id={`transfer-${conversationId}`}
            className={styles.verbSelect}
            data-testid={`transfer-select-${conversationId}`}
            value={transferTo}
            disabled={isPending}
            onChange={(event) => setTransferTo(event.target.value)}
          >
            <option value="">{t('transferPick')}</option>
            {colleagues.map((colleague) => (
              <option key={colleague.id} value={colleague.id}>
                {colleague.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className={styles.verbButton}
            data-testid={`transfer-${conversationId}`}
            disabled={isPending || transferTo === ''}
            onClick={() => run(() => transferConversation(conversationId, transferTo))}
          >
            {t('transfer')}
          </button>
        </span>
      ) : null}

      {/*
        ════════════════════════════════════════════════════════════════════
        ★★ WHAT THE CUSTOMER WILL SEE, BEFORE THE BUTTON IS PRESSED
        ════════════════════════════════════════════════════════════════════
        Claiming enqueues the workspace's greeting on the customer's channel,
        with the agent's name substituted in. An agent who does not know that
        is about to send a stranger a message by pressing a button labelled
        "take control".

        Three states, because we cannot always find out: the setting is
        readable by admins only, and most people pressing this are not
        admins. `false` - a workspace with no greeting - says nothing at all,
        since a warning about something that cannot happen is noise on every
        conversation.
      */}
      {!mine && greeting !== false ? (
        <p className={styles.verbNote} data-testid={`greeting-${conversationId}`}>
          {greeting === true ? t('greetingSends') : t('greetingMaybe')}
        </p>
      ) : null}

      {/*
        ★ THE AI CANNOT BE HANDED BACK TO IF THERE IS NONE.
        Said as a fact next to the control rather than by removing it: the
        route answers 409 either way, and a reader who can see the button and
        the reason can act on the reason.
      */}
      {handedOver && hasAiEmployee === false ? (
        <p className={styles.verbNote} data-testid={`no-ai-${conversationId}`}>
          {t('noAiEmployee')}
        </p>
      ) : null}

      {result && !result.ok ? (
        <p className={styles.verbProblem} data-testid={`verb-problem-${conversationId}`}>
          {t(`problem.${result.reason}` as 'problem.failed')}
        </p>
      ) : null}
    </div>
  );
}

/* Once per tab: the owner's setting changes rarely, and every conversation asks the same question. */
let surveyRead: Promise<boolean> | null = null;

function useCloseSurvey(): boolean {
  const [offered, setOffered] = useState(false);
  useEffect(() => {
    let live = true;
    surveyRead ??= readCloseSurvey().catch(() => false);
    void surveyRead.then((enabled) => {
      if (live) setOffered(enabled);
    });
    return () => {
      live = false;
    };
  }, []);
  return offered;
}

/** For tests: forget the tab's answer. */
export function forgetCloseSurvey(): void {
  surveyRead = null;
}
