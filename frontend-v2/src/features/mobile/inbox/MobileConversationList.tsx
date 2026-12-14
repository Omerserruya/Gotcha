import { CheckCheck, Inbox } from 'lucide-react';
import { getFormatter, getTranslations } from 'next-intl/server';

import {
  channelAccountName,
  channelName,
  isImported,
  type ConversationRow,
  unreadMark,
} from '@/api/contracts/inbox';
import { relevanceTag } from '@/features/inbox/relevance';
import { ChannelPlate } from '@/design-system/brand/channel-plate';
import { UserText } from '@/design-system/primitives/text/UserText';
import { PersonName } from '@/features/customers/PersonName';
import { CustomerWho, unnamedFor } from '@/features/inbox/CustomerWho';
import { initials } from '@/features/inbox/initials';
import { isAdmin } from '@/features/inbox/queue-menu-rules';
import { RowDelete, RowDeleteNotices } from '@/features/inbox/RowDelete';
import { quoteOf } from '@/features/inbox/media';
import { Link } from '@/i18n/navigation';
import { listTime } from '@/lib/list-time';

import ui from '../mobile-ui.module.css';
import styles from './mobile-inbox.module.css';
import { rowOwner } from './row-owner';
import { MobileRowPick } from './MobileRowPick';
import { RowUnreadMark } from './RowUnreadMark';
import { CustomerFace } from '@/features/inbox/CustomerFace';
import { tagsOf } from '@/features/tags/tag';
import tagStyles from '@/features/mobile/tags/tags.module.css';

/**
 * The conversations, as `GOTCHA Mobile App.dc.html` lists them: the person on
 * their channel, the time, the last thing said, how much is unread, and who
 * has it - one tap to open.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ THE DESKTOP ROW'S FACTS, FROM THE DESKTOP ROW'S HELPERS
 * ════════════════════════════════════════════════════════════════════════════
 * Name, channel plate, `listTime`, `quoteOf` and `unreadMark` are the queue's
 * own (`ConversationList`), so the phone and the website say one thing about
 * one conversation. What is left out is what a phone has no room or no tap
 * for: the row menu, SLA tags, the department. They stay on the website.
 */
export async function MobileConversationList({
  rows,
  now,
  meId,
  colleagues,
  filtered,
  soleHuman = false,
  relevance = false,
  role = null,
}: {
  /** `null` is a failed read, not an empty inbox. */
  readonly rows: readonly ConversationRow[] | null;
  readonly now: Date;
  readonly meId: string | null;
  readonly colleagues: readonly { readonly id: string; readonly name: string }[];
  /** A search or a channel is narrowing the list: an empty one says so. */
  readonly filtered: boolean;
  /** One person in the workspace: an unheld handoff is "waiting for you", not "in queue". */
  readonly soleHuman?: boolean;
  /** `INBOX_RELEVANCE`: a row the platform calls not relevant wears its type. */
  readonly relevance?: boolean;
  /** The viewer's role: swipe-to-delete is the route's, ADMIN and SYSTEM_ADMIN only. */
  readonly role?: string | null;
}) {
  const t = await getTranslations('mobile');
  const inbox = await getTranslations('inbox');
  const customers = await getTranslations('customers');
  const channelNames = await getTranslations('channels');
  const format = await getFormatter();

  if (rows === null) {
    return (
      <p className={ui.empty} role="status" data-testid="mobile-inbox-unavailable">
        {t('inbox.unavailable')}
      </p>
    );
  }
  if (rows.length === 0) {
    return (
      <p className={ui.empty} data-testid="mobile-inbox-empty">
        <Inbox aria-hidden size={30} strokeWidth={2} />
        {filtered ? t('inbox.noMatch') : t('inbox.empty')}
      </p>
    );
  }

  return (
    <RowDeleteNotices className={styles.deleteNotice}>
      <ul className={styles.list} data-testid="mobile-inbox-list">
        {rows.map((row) => {
          const mark = unreadMark(row);
          const said = quoteOf({
            body: row.lastMessageBody ?? '',
            messageType: row.lastMessageType,
            deleted: row.lastMessageDeleted === true,
          });
          const channel = channelName(row.channel, channelNames) ?? inbox('queue.unknownChannel');
          const owner = rowOwner(row, meId, colleagues, soleHuman);
          /* Which number, when the workspace has two or more (Omer, 2026-11-16). */
          const account = channelAccountName(row);
          const kind = relevance ? relevanceTag(row) : null;
          // Archived tags stay on the conversation's page, greyed; the row shows the live ones.
          const tags = tagsOf(row.tags).filter((tag) => !tag.archived);
          return (
            <li key={row.id}>
              {/*
                Swipe right to delete (2026-11-22): admins only, never a thread from the website.
                Swipe left to mark unread, or read again (2026-11-24): everyone, a mark of their own.
              */}
              {/* Select mode (2026-12-09): a tap picks the row instead of opening it. */}
              <MobileRowPick
                id={row.id}
                label={
                  row.customerName ?? unnamedFor(row.channel, inbox('queue.unnamed'), customers)
                }
              >
                <RowDelete
                  id={row.id}
                  open={row.status !== 'CLOSED'}
                  enabled={isAdmin(role) && row.continuedFrom === null && !isImported(row)}
                  read={{ unread: mark !== null }}
                >
                  <Link
                    href={`/m/inbox/${row.id}` as '/m/inbox'}
                    className={`${ui.row} ${styles.row}`}
                    data-unread={mark === null ? undefined : ''}
                    data-testid={`mobile-row-${row.id}`}
                  >
                    <span className={styles.avatarStack} title={channel}>
                      <span
                        className={styles.avatar}
                        data-settled={row.status === 'CLOSED' ? '' : undefined}
                        aria-hidden="true"
                      >
                        <CustomerFace
                          url={row.customerAvatarUrl}
                          initials={initials(row.customerName)}
                        />
                      </span>
                      <span className={styles.channelBadge}>
                        <ChannelPlate channel={row.channel} label={channel} size="xs" />
                      </span>
                    </span>

                    <span className={styles.body}>
                      <span className={styles.top}>
                        <span className={styles.who}>
                          <CustomerWho
                            row={row}
                            unnamed={unnamedFor(row.channel, inbox('queue.unnamed'), customers)}
                          />
                        </span>
                        {row.lastMessageAt === null ? null : (
                          <span className={styles.time}>
                            {listTime(row.lastMessageAt, now, format, (days) =>
                              inbox('queue.daysAgo', { days }),
                            )}
                          </span>
                        )}
                      </span>
                      <span className={styles.bottom}>
                        {/* The last word was ours: the double tick, as a chat list marks a reply. */}
                        {row.lastMessageDirection === 'OUTBOUND' ? (
                          <CheckCheck
                            aria-hidden
                            size={16}
                            strokeWidth={2}
                            className={styles.tick}
                          />
                        ) : null}
                        <span
                          className={styles.preview}
                          data-kind={said !== null && 'kind' in said ? said.kind : undefined}
                        >
                          {said === null ? null : 'text' in said ? (
                            <UserText>{said.text}</UserText>
                          ) : (
                            inbox(`stream.quote.kind.${said.kind}`)
                          )}
                        </span>
                        {/* The server's mark, or the one a swipe has just set (RowUnreadMark). */}
                        <RowUnreadMark
                          mark={mark}
                          unreadLabel={inbox('queue.unread')}
                          countLabel={
                            mark?.kind === 'count'
                              ? inbox('queue.unreadMessages', { count: mark.count })
                              : null
                          }
                        />
                      </span>
                      {owner === null &&
                      account === null &&
                      kind === null &&
                      !isImported(row) &&
                      tags.length === 0 ? null : (
                        <span className={ui.tags}>
                          {/* WhatsApp history brought in by an import (night item 2). */}
                          {isImported(row) ? (
                            <span className={ui.tag} data-testid={`mobile-imported-${row.id}`}>
                              {inbox('queue.tag.imported')}
                            </span>
                          ) : null}
                          {owner === null ? null : (
                            <span className={ui.tag} data-tone={owner.tone}>
                              {owner.kind === 'colleague' ? (
                                <PersonName name={owner.name} />
                              ) : (
                                t(`inbox.owner.${owner.kind}`)
                              )}
                            </span>
                          )}
                          {account === null ? null : (
                            <span className={ui.tag} data-testid={`mobile-account-${row.id}`}>
                              {channel} · <bdi dir="auto">{account}</bdi>
                            </span>
                          )}
                          {kind === null ? null : (
                            <span className={ui.tag} data-testid={`mobile-relevance-${row.id}`}>
                              {inbox(`relevance.tag.${kind}`)}
                            </span>
                          )}
                          {/* Its first live tag in its colour, and how many more (2026-12-06). */}
                          {tags.length === 0 ? null : (
                            <span
                              className={`${ui.tag} ${tagStyles.withDot}`}
                              data-testid={`mobile-row-tag-${row.id}`}
                            >
                              <span
                                className={tagStyles.dot}
                                aria-hidden="true"
                                style={
                                  tags[0]!.color
                                    ? ({ '--tag-color': tags[0]!.color } as React.CSSProperties)
                                    : undefined
                                }
                              />
                              <bdi>{tags[0]!.name}</bdi>
                              {tags.length > 1 ? <span>+{tags.length - 1}</span> : null}
                            </span>
                          )}
                        </span>
                      )}
                    </span>
                  </Link>
                </RowDelete>
              </MobileRowPick>
            </li>
          );
        })}
      </ul>
    </RowDeleteNotices>
  );
}
