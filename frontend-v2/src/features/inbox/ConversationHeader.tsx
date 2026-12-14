import { getTranslations } from 'next-intl/server';
import type { ReactNode } from 'react';

import {
  channelAccountName,
  channelName,
  waitingMinutes,
  waitingScale,
  type ConversationRow,
} from '@/api/contracts/inbox';
import type { CommerceContextResponse } from '@/api/contracts/customer-orders';

import { ChannelMark } from './channel-marks';
import { initials } from './initials';
import styles from './Inbox.module.css';
import { ltr } from '@/lib/bidi';
import { CustomerWho, unnamedFor } from '@/features/inbox/CustomerWho';
import { customerLabel, shownExternalId } from '@/lib/customer-label';
import { CustomerFace } from './CustomerFace';

/**
 * How many orders this customer has, or `null` when we cannot say.
 *
 * ⚠ `orderCount` DEFAULTS TO 0 IN THE CONTRACT, so a 0 is indistinguishable
 *   from "not sent". Only a positive count from an `ok` read is a statement;
 *   anything else draws no chip rather than a confident "0 orders".
 */
export function orderCountOf(orders: CommerceContextResponse | null): number | null {
  if (orders?.state !== 'ok') return null;
  const count = (orders.data?.summary ?? orders.summary)?.orderCount ?? 0;
  return count > 0 ? count : null;
}

/**
 * Who this conversation is with - screen 02's header.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ 02's HEADER IS ONE ROW: AVATAR · NAME AND CHIP OVER A SUBLINE · VERBS
 * ════════════════════════════════════════════════════════════════════════════
 * Measured: `[856x67] flex, align-items:center, gap:14px, padding:16px 22px`
 * over a `#EDE9E1` hairline. A 34px initials disc, then the name at 15px/600
 * with a chip beside it, then an 11.5px subline. The verbs sit at the right
 * end of the same row; they are `ConversationVerbs`, a sibling in the page,
 * because this is an async server component and that is a client one.
 *
 * Every field was already loaded for the queue row beside it. Nothing new is
 * read except the order count, which the commerce panel already fetched.
 */
export async function ConversationHeader({
  conversation,
  now,
  chip = null,
}: {
  readonly conversation: ConversationRow;
  /** One `now` for the whole render - the capture runs at three viewports. */
  readonly now: Date;
  /**
   * 02's "Returning · 6 orders" chip - `OrdersChip`, inside a `<Suspense>`.
   *
   * ⚠ A slot rather than the order read: the read is the second round, and
   *   the header must paint before it returns. The chip arrives beside the
   *   name when the count is known.
   */
  readonly chip?: ReactNode;
}) {
  const t = await getTranslations('inbox');
  const customers = await getTranslations('customers');
  const label = customerLabel(conversation);
  const channels = await getTranslations('channels');

  const minutes = waitingMinutes(conversation, now);
  const waiting = minutes === null ? null : waitingScale(minutes);

  return (
    <header className={styles.openHeader} data-testid="conversation-header">
      <span className={styles.openAvatar} aria-hidden="true">
        <CustomerFace
          url={conversation.customerAvatarUrl}
          initials={initials(conversation.customerName)}
        />
      </span>

      <div className={styles.openWho}>
        <div className={styles.openNameRow}>
          {/*
            The customer's own name, isolated. A Hebrew name in an English page
            reorders the line around it without `bdi`, which is the defect that
            shipped on five other surfaces.
          */}
          <h2 className={styles.openName} data-testid="conversation-who">
            {/*
             * ★★ THE SAME CHAIN AS THE LIST (customer-label.ts, 2026-11-17):
             * the name, else the handle ("052-123-4567"), else "Someone".
             * Then the facts below do not say the handle a second time.
             */}
            {label === null ? (
              <span className={styles.openUnnamed}>
                {unnamedFor(conversation.channel, t('queue.unnamed'), customers)}
              </span>
            ) : (
              <CustomerWho
                row={conversation}
                unnamed={unnamedFor(conversation.channel, t('queue.unnamed'), customers)}
              />
            )}
          </h2>

          {/*
            ★★ 02's CHIP, FROM THE COUNT WE ALREADY HAD - see `OrdersChip`.
            "Returning" means more than one order (our definition); no chip
            for a count that is absent, zero or unreadable.
          */}
          {chip}
        </div>

        {/*
          02's subline: channel · handle · one more fact, on one line. Ours
          carries the status and how long they have waited.
        */}
        <p className={styles.openFacts} data-testid="conversation-facts">
          {/*
            ★★ THE CHANNEL'S OWN MARK BEFORE ITS NAME (Omer, 2026-10-11).
            Decorative: the name is written right after it, and a screen
            reader would otherwise hear "WhatsApp, WhatsApp".
          */}
          <span className={styles.openFactsMark}>
            {/* W1: started on the website - its mark first, then where it continues. */}
            {conversation.continuedFrom ? (
              <span data-testid="conversation-continued-from">
                <ChannelMark channel={conversation.continuedFrom.channel} size={14} decorative />
              </span>
            ) : null}
            <ChannelMark channel={conversation.channel} size={14} decorative />
          </span>
          {(() => {
            /*
             * ★★ AND WHICH NUMBER (Omer, 2026-11-16): "WhatsApp · Gotcha" when
             *   the workspace has two or more accounts of the channel. The
             *   account's name is the workspace's own text: isolated.
             */
            const named = channelName(conversation.channel, channels);
            const account = channelAccountName(conversation);
            if (named === null && account === null) return null;
            return (
              <>
                {named}
                {named !== null && account !== null ? ' · ' : null}
                {account === null ? null : (
                  <bdi dir="auto" data-testid="conversation-account">
                    {account}
                  </bdi>
                )}
                {' · '}
              </>
            );
          })()}
          {[
            /*
             * The handle, which is what makes two unnamed people tellable
             * apart. Already on screen 04's rows, so this is not new exposure.
             */
            // Never a website or store chat's id: that is our session key (shownExternalId).
            label?.kind === 'handle'
              ? null
              : ltr(shownExternalId(conversation.channel, conversation.customerExternalId)),
            t(`open.status.${conversation.status}` as 'open.status.OPEN'),
          ]
            .filter(Boolean)
            .join(' · ')}
          {/*
            ★★ HOW LONG THEY HAVE BEEN WAITING, AND "UNKNOWN" WHEN WE CANNOT
            SAY. `waitingMinutes` is `null` when `lastMessageAt` is absent - a
            denormalised cache maintained by convention. "0m" would sort it as
            the freshest thing on the screen and read as just-arrived.

            ⚠ The full reason was a sentence on its own line; the subline is
              one line, so it is the tooltip now and the line says the fact.
          */}
          {' · '}
          {waiting ? (
            <span data-testid="conversation-waiting" data-scale={waiting.scale}>
              {t(`queue.waitingFor.${waiting.scale}` as 'queue.waitingFor.minutes', {
                value: waiting.value,
              })}
            </span>
          ) : (
            <span data-testid="conversation-waiting-unknown" title={t('open.waitingUnknown')}>
              {t('open.waitingUnknownShort')}
            </span>
          )}
        </p>
      </div>
    </header>
  );
}
