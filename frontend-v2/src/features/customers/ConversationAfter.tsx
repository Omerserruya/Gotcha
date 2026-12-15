import {
  ArrowRightLeft,
  CircleHelp,
  LayoutTemplate,
  CalendarClock,
  ListTodo,
  MessageSquareMore,
  PencilLine,
  Search,
  ShoppingBag,
  Sparkles,
  StickyNote,
  Tag,
  Wrench,
  type LucideIcon,
} from 'lucide-react';

import type { createFormatter } from 'next-intl';

import { labelOf } from '@/api/contracts/ai-activity';
import type {
  ActionField,
  ActionKind,
  ActionStatus,
  ConversationAction,
  ConversationAfter as After,
} from '@/api/contracts/conversation-actions';
import { INTEGRATION_LOGOS } from '@/features/capabilities/IntegrationLogo';
import { Link } from '@/i18n/navigation';
import { appPath } from '@/lib/base-path';
import { isolate } from '@/lib/bidi';
import { UserText } from '@/design-system/primitives/text/UserText';

import styles from './Customers.module.css';

/** Lines drawn before the rest fold into "N more". */
export const AFTER_VISIBLE = 4;

/** CRM field names drawn by name before "and N more". */
const FIELDS_SHOWN = 3;

const KIND_ICON: Readonly<Record<ActionKind, LucideIcon>> = {
  crm_update: PencilLine,
  note: StickyNote,
  task: ListTodo,
  meeting_scheduled: CalendarClock,
  followup_scheduled: MessageSquareMore,
  status_change: Tag,
  handover: ArrowRightLeft,
  order_action: ShoppingBag,
  lookup: Search,
  tool: Wrench,
  team_question: CircleHelp,
  tag_added: Tag,
  card_sent: LayoutTemplate,
};

/**
 * Reasons a person can fix on the system's own page, so the line carries a
 * way there (never a dead end): the same target as Home's alert.
 */
export const FIXABLE_REASONS = ['crm_auth_failed', 'no_crm_connected', 'rate_limited'] as const;

/** Reason codes with words of their own. Any other code draws the state alone. */
export const KNOWN_REASONS = [
  'no_crm_link',
  'no_crm_connected',
  'not_supported_by_crm',
  'already_scheduled',
  'no_contact',
  'no_active_channel',
  'blocked_by_policy',
  'already_recorded',
  'timeout',
  'crm_auth_failed',
  'rate_limited',
] as const;

// requires_approval, failed and denied only repeat the state beside them: no words of their own.

/** A summary's failure codes (Backend 4eb7a1afd). */
export const SUMMARY_REASONS = ['pipeline_failed', 'no_summary'] as const;

const TONE: Readonly<Record<ActionStatus, 'waiting' | 'danger' | 'neutral' | null>> = {
  done: null,
  running: 'neutral',
  awaiting_approval: 'waiting',
  failed: 'danger',
  denied: 'neutral',
  skipped: 'neutral',
};

/**
 * Under a conversation card: what happened after it (Omer 13.12). The
 * summary first, then each action oldest first, then what the AI did while
 * the conversation was live, marked so. Quiet: one line each, a state word
 * only when the action is not simply done.
 *
 * Draws nothing when there is nothing - a conversation with no summary and
 * no actions keeps the card exactly as it was.
 */
export type AfterWords = {
  /** `customers.card.after`. */
  readonly t: (key: string, values?: Record<string, string | number>) => string;
  /** `inbox.wall.activity.label`: the live line's own words for a step. */
  readonly activity: (key: string) => string;
  /** `customers.card.approval`: "Approved by {name}" / "Rejected by {name}", already approved copy. */
  readonly approval: (key: 'APPROVEDBy' | 'REJECTEDBy', values: { name: string }) => string;
  /** `inbox.stream.system.returned_to_ai`, approved. */
  readonly returnedToAi: string;
  /** `customers.card.handover`: the bare "Handed over", approved. */
  readonly handedOver: string;
  /**
   * `common.integrationAlert.fix`, approved. `null` for a viewer who may not
   * reconnect systems: the line keeps its reason and draws no link.
   */
  readonly fix: string | null;
  readonly format: Pick<ReturnType<typeof createFormatter>, 'dateTime'>;
};

/** Where the words come from - the tab loads them once for every card. */
export const AFTER_NAMESPACE = 'customers.card.after';
export const ACTIVITY_NAMESPACE = 'inbox.wall.activity.label';

/*
 * Synchronous on purpose: the tab is the async server component and hands
 * its translators down, so every card renders in one pass.
 */
export function ConversationAfter({
  conversationId,
  after,
  words,
}: {
  readonly conversationId: string;
  readonly after: After | undefined;
  readonly words: AfterWords;
}) {
  if (!after || (after.summary === null && after.actions.length === 0)) return null;
  const { t, activity, approval, format } = words;

  const byTime = (a: ConversationAction, b: ConversationAction) => a.at.localeCompare(b.at);
  const ordered = [
    ...after.actions.filter((a) => a.phase === 'after').sort(byTime),
    ...after.actions.filter((a) => a.phase === 'live').sort(byTime),
  ];

  const when = (iso: string) => {
    const date = new Date(iso);
    return {
      date: format.dateTime(date, { day: 'numeric', month: 'numeric' }),
      time: format.dateTime(date, { hour: '2-digit', minute: '2-digit', hour12: false }),
    };
  };

  /*
   * Fields by the workspace's own label. A field with only GOTCHA's key is
   * counted, never printed: the key is English and snake_case, and a Hebrew
   * line would carry it raw.
   */
  const fieldsOf = (fields: readonly ActionField[]): string | null => {
    const named = fields.flatMap((f) => (f.label ? [f.label] : []));
    if (named.length === 0) return null;
    // One island for the list: a Hebrew list in an English line reads in its own order.
    const shown = isolate(named.slice(0, FIELDS_SHOWN).join(', '));
    const rest = fields.length - Math.min(named.length, FIELDS_SHOWN);
    return rest > 0 ? t('fieldsMore', { fields: shown, count: rest }) : shown;
  };

  /*
   * ★ Done reads as what happened ("Lead updated"); anything else as what was
   * meant ("Lead update"), so the state beside it never contradicts the line:
   * "Call scheduled · Awaiting approval" says both that it was and was not.
   */
  const sentence = (action: ConversationAction): string => {
    const { detail } = action;
    const k = action.status === 'done' ? 'kind' : 'intent';
    const named = fieldsOf(detail.fields);
    switch (action.kind) {
      case 'crm_update':
        if (named) return t(`${k}.crm_updateFields`, { fields: named });
        return detail.fields.length > 0
          ? t(`${k}.crm_updateCount`, { count: detail.fields.length })
          : t(`${k}.crm_update`);
      case 'note':
        return t(`${k}.note`);
      case 'task':
        if (detail.title && detail.dueAt)
          return t(`${k}.taskDue`, { title: isolate(detail.title), ...when(detail.dueAt) });
        return detail.title
          ? t(`${k}.taskTitled`, { title: isolate(detail.title) })
          : t(`${k}.task`);
      case 'meeting_scheduled':
        return detail.scheduledAt
          ? t(`${k}.meeting_scheduledAt`, when(detail.scheduledAt))
          : t(`${k}.meeting_scheduled`);
      case 'followup_scheduled':
        return detail.scheduledAt
          ? t(`${k}.followup_scheduledAt`, when(detail.scheduledAt))
          : t(`${k}.followup_scheduled`);
      case 'status_change':
        return detail.statusTo
          ? t(`${k}.status_changeTo`, { status: isolate(detail.statusTo) })
          : t(`${k}.status_change`);
      case 'handover':
        // A row from the handover table says where it went; the AI's own escalate call does not.
        if (detail.handoverTo === 'ai_agent') return words.returnedToAi;
        if (detail.handoverTo === 'human' && detail.toName?.trim())
          return t('kind.handoverTo', { name: isolate(detail.toName.trim()) });
        if (detail.handoverTo === 'flow') return words.handedOver;
        return t(`${k}.handover`);
      case 'team_question': {
        const question = detail.question?.trim();
        return question
          ? t('kind.team_question', { question: isolate(question) })
          : t('kind.team_question_bare');
      }
      case 'tag_added':
        // Done reads as what happened; anything else as the step, so a failed tag never reads "Tagged".
        if (action.status === 'done' && detail.tag?.trim()) {
          const tag = isolate(detail.tag.trim());
          const by = detail.byName?.trim();
          return by
            ? t('kind.tag_addedBy', { name: isolate(by), tag })
            : t('kind.tag_added', { tag });
        }
        return activity(labelOf(action.labelKey ?? 'tagging_customer'));
      case 'card_sent':
        return action.status === 'done'
          ? t('kind.card_sent')
          : activity(labelOf(action.labelKey ?? ''));
      case 'order_action':
      case 'lookup':
      case 'tool':
        return activity(labelOf(action.labelKey ?? ''));
    }
  };

  const reasonOf = (reason: string | null) =>
    reason && (KNOWN_REASONS as readonly string[]).includes(reason)
      ? t(`reason.${reason as (typeof KNOWN_REASONS)[number]}`)
      : null;

  const line = (action: ConversationAction) => {
    const logo =
      action.integration && action.integration !== 'internal'
        ? INTEGRATION_LOGOS[action.integration]
        : undefined;
    const Icon = KIND_ICON[action.kind];
    const tone = action.status ? TONE[action.status] : null;
    const reason = action.status === 'done' ? null : reasonOf(action.reason);
    const state = action.status && action.status !== 'done' ? t(`status.${action.status}`) : null;
    // Who decided: on a decided request only, as the approvals list says it.
    const decided =
      action.decidedByName && (action.status === 'done' || action.status === 'running')
        ? approval('APPROVEDBy', { name: action.decidedByName })
        : action.decidedByName && action.status === 'denied'
          ? approval('REJECTEDBy', { name: action.decidedByName })
          : null;
    const fixable =
      (action.status === 'failed' || action.status === 'skipped') &&
      action.reason !== null &&
      (FIXABLE_REASONS as readonly string[]).includes(action.reason);
    const system =
      action.integration && action.integration !== 'internal' ? action.integration : null;
    return (
      <li
        key={action.id}
        className={styles.afterLine}
        data-testid={`after-action-${action.id}`}
        data-status={action.status ?? 'unknown'}
        data-phase={action.phase}
      >
        <span className={styles.afterIcon} aria-hidden="true">
          {logo ? (
            // A 12px static mark, as IntegrationLogo draws it.
            // eslint-disable-next-line @next/next/no-img-element
            <img className={styles.afterLogo} src={appPath(`/integrations/${logo}`)} alt="" />
          ) : (
            <Icon size={13} strokeWidth={1.8} />
          )}
        </span>
        <span className={styles.afterText}>{sentence(action)}</span>
        {action.phase === 'live' ? (
          <span className={styles.afterLive} data-testid="after-live">
            {t('live')}
          </span>
        ) : null}
        {decided ? (
          <span
            className={styles.spineChip}
            data-tone={action.status === 'denied' ? 'neutral' : undefined}
            data-testid="after-decided"
          >
            {decided}
          </span>
        ) : state ? (
          action.status === 'awaiting_approval' && action.approvalId ? (
            <Link
              href={{ pathname: '/approvals', query: { id: action.approvalId } }}
              className={styles.spineChip}
              data-tone={tone ?? undefined}
              data-testid="after-approval"
            >
              {state}
            </Link>
          ) : (
            <span className={styles.spineChip} data-tone={tone ?? undefined}>
              {reason ? t('stateWithReason', { state, reason }) : state}
            </span>
          )
        ) : null}
        {fixable && words.fix ? (
          <Link
            href={
              system
                ? { pathname: '/studio/capabilities', query: { system } }
                : { pathname: '/studio/capabilities' }
            }
            className={styles.afterFix}
            data-testid="after-fix"
          >
            {words.fix}
          </Link>
        ) : null}
      </li>
    );
  };

  const summary = after.summary;
  const visible = ordered.slice(0, summary ? AFTER_VISIBLE - 1 : AFTER_VISIBLE);
  const folded = ordered.slice(visible.length);

  return (
    <section
      className={styles.after}
      aria-label={t('title')}
      data-testid={`after-${conversationId}`}
    >
      <ol className={styles.afterList}>
        {summary ? (
          <li className={styles.afterLine} data-testid="after-summary" data-status={summary.status}>
            <span className={styles.afterIcon} aria-hidden="true">
              <Sparkles size={13} strokeWidth={1.8} />
            </span>
            {summary.status === 'done' && summary.text ? (
              <UserText className={styles.afterSummary}>{summary.text}</UserText>
            ) : summary.status === 'failed' ? (
              <>
                <span className={styles.afterText}>{t('summary.failed')}</span>
                {summary.reason &&
                (SUMMARY_REASONS as readonly string[]).includes(summary.reason) ? (
                  <span className={styles.spineChip} data-tone="danger">
                    {t(`summaryReason.${summary.reason}`)}
                  </span>
                ) : null}
              </>
            ) : (
              <span className={styles.afterText}>
                {summary.status === 'running' ? t('summary.running') : t('summary.empty')}
              </span>
            )}
          </li>
        ) : null}
        {visible.map(line)}
      </ol>
      {folded.length > 0 ? (
        <details className={styles.afterMore}>
          <summary data-testid="after-more">{t('more', { count: folded.length })}</summary>
          <ol className={styles.afterList}>{folded.map(line)}</ol>
        </details>
      ) : null}
    </section>
  );
}
