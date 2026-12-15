'use client';

import { Link2, Pencil, Trash2, X } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useRef, useState, useSyncExternalStore, useTransition, type ReactNode } from 'react';

import type {
  AutomationNode,
  NodeStats,
  Trigger,
  WebhookTrigger,
} from '@/api/contracts/automations';

import { UnavailableItem } from '@/design-system/primitives/unavailable/Unavailable';
import { Link } from '@/i18n/navigation';

import { provisionWebhook } from './automation-actions';
import {
  buttonsOf,
  cartFirstSend,
  fileNameOf,
  TRIGGER_NODE,
  UNREACHABLE_HANDLE,
  VIA_TYPES,
  outputsOf,
  removeStep,
  viaOf,
  withButtonStep,
  type Graph,
  type StepButton,
} from './graph';
import styles from './Builder.module.css';
import { MessageBox } from './MessageBox';
import { assigneePreview } from './assignee-words';
import { PostPicker } from './PostPicker';
import { JudgeSection } from './JudgeSection';
import { ChannelTypeTiles } from './ChannelTypeTiles';
import { TriggerChannelList, type ChannelAccountRow } from './TriggerChannelList';
import {
  ASSIGN_CHOICES,
  MAX_HANDOVER_TEXT,
  OUTSIDE_HOURS,
  outsideHoursOf,
  withOutsideHours,
  assignChoiceOf,
  firstMessageProblem,
  handledAccounts,
  handoverMessageProblem,
  type HandledAccount,
  MAX_HANDOVER_MESSAGE,
  withHandoverMessage,
  readHandover,
  withAssignChoice,
  withDepartment,
  withFirstMessage,
  withPerson,
} from './handover-section';
import {
  JUDGE_VARIABLES,
  REPLY_INSTRUCTIONS_MAX,
  REPLY_TARGET_WORDS,
  REPLY_TARGETS,
  replyInOf,
} from './reply-target';

/** The route's limits (`LIMITS`): enforced here, where they are typed. */
const LIMITS = { buttons: 3, buttonTitle: 20, listOptions: 10, listTitle: 24 } as const;
const TRIGGER_CHANNELS = ['WHATSAPP', 'INSTAGRAM', 'MESSENGER', 'EMAIL', 'WEBCHAT'] as const;
/** The triggers scoped by connected account when the service can (Backend f501fb6b). */
const ACCOUNT_TRIGGERS = new Set([
  'message_received',
  'conversation_started',
  'new_customer',
  'ai_handover',
  'message_from_ad',
  'button_tapped',
]);
/** Each trigger's channels, as the route accepts them (`normalizeTrigger`). */
const CHANNELS_OF: Readonly<Record<string, readonly string[]>> = {
  message_received: TRIGGER_CHANNELS,
  // Every conversation channel the route's catalogue names for it.
  conversation_started: [
    'WHATSAPP',
    'INSTAGRAM',
    'MESSENGER',
    'EMAIL',
    'GMAIL',
    'OUTLOOK',
    'WEBCHAT',
    'SHOPIFY_LIVE_CHAT',
    'SLACK',
  ],
  // A hand-over can happen on any conversation channel an AI employee answers.
  ai_handover: [
    'WHATSAPP',
    'INSTAGRAM',
    'MESSENGER',
    'EMAIL',
    'GMAIL',
    'OUTLOOK',
    'WEBCHAT',
    'SHOPIFY_LIVE_CHAT',
    'SLACK',
  ],
  new_customer: TRIGGER_CHANNELS,
  message_from_ad: ['WHATSAPP', 'MESSENGER', 'INSTAGRAM'],
  button_tapped: ['WHATSAPP', 'MESSENGER', 'INSTAGRAM'],
  comment_received: ['INSTAGRAM', 'MESSENGER'],
  // AU4: a cart reminder has none - its first message names the channel.
  order_event: ['WHATSAPP', 'EMAIL'],
};
/** The order events the route knows (`ORDER_STATUSES`); none chosen: all. */
const ORDER_STATUSES = ['created', 'paid', 'fulfilled', 'cancelled'] as const;
/** The cart's delay, as the route bounds it. */
const CART_DELAY = { min: 15, max: 2880 } as const;
const LANGUAGES = ['he', 'en', 'ar', 'ru', 'fr', 'es'] as const;
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const UNITS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 } as const;
/** Steps whose settings are "the existing shape" in the contract: not editable here yet. */
const NOT_HERE = new Set(['condition_group', 'update_customer', 'http_request']);

type Named = { readonly id: string; readonly name: string };
export interface Choices {
  /** Approved WhatsApp templates, with their variables. `null`: unread. */
  readonly templates?:
    | readonly {
        readonly id: string;
        readonly name: string;
        readonly variables: readonly string[];
      }[]
    | null;
  readonly employees: readonly Named[] | null;
  readonly teams: readonly Named[] | null;
  readonly members: readonly Named[] | null;
  readonly skills: readonly Named[] | null;
  /** The workspace's numbers and accounts (the hand-over trigger's filter). Optional: older callers. */
  readonly numbers?: readonly Named[] | null;
  /** Business hours, for the hand-over's "outside business hours"; `null`: unread. */
  readonly hours?: { readonly configured: boolean; readonly aiSilent: boolean } | null;
  /** Connected, active accounts with their channel: the trigger's channel list. Optional: older callers. */
  readonly accounts?: readonly ChannelAccountRow[] | null;
  /**
   * Who a hand-over may land on: active members and active departments only
   * (Backend 39ebfd7f refuses anyone else). Optional: older callers.
   */
  readonly activeMembers?: readonly Named[] | null;
  readonly activeTeams?: readonly Named[] | null;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strs = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
const noSubscription = () => () => {};

/**
 * 09d's right pane: the chosen step's settings, written into the canvas's
 * graph (published with it). Only what the contract stores is a field; a
 * step whose settings are "the existing shape" (conditions, HTTP, update a
 * field, templates) says it cannot be edited here yet.
 */
export function Inspector({
  node,
  graph,
  trigger,
  automationId,
  webhook,
  stats,
  statsRead,
  variables,
  choices,
  reach = null,
  automationName = '',
  channelAccounts = false,
  onNode,
  onGraph,
  onTrigger,
}: {
  /** AU4: which channels can reach a customer (the catalogue's context); `null`: unknown. */
  readonly reach?: { readonly whatsapp: boolean; readonly email: boolean } | null;
  /** AU4: an email's subject starts as the automation's name. */
  readonly automationName?: string;
  /** The service scopes a trigger by account (the catalogue's `channelAccounts`). */
  readonly channelAccounts?: boolean;
  readonly node: AutomationNode;
  readonly graph: Graph;
  readonly trigger: Trigger;
  readonly automationId: string;
  readonly webhook: WebhookTrigger | null;
  readonly stats: NodeStats[string] | null;
  readonly statsRead: boolean;
  readonly variables: readonly string[];
  readonly choices: Choices;
  readonly onNode: (node: AutomationNode) => void;
  readonly onGraph: (graph: Graph) => void;
  readonly onTrigger: (trigger: Trigger) => void;
}) {
  const t = useTranslations('automations');
  const [removing, setRemoving] = useState(false);
  const d = node.data;
  const set = (patch: Record<string, unknown>) => onNode({ ...node, data: { ...d, ...patch } });
  const name =
    node.type === TRIGGER_NODE
      ? t(`nodes.trigger.${trigger.type ?? 'unknown'}` as 'nodes.trigger.webhook')
      : t(`nodes.${node.type}` as 'nodes.wait');
  // What Remove takes with it: removeStep's own result, never a second rule. A
  // step with one way on goes alone (its neighbours are joined); only a
  // branching step takes what only it leads to.
  const after =
    node.type === TRIGGER_NODE
      ? 0
      : graph.nodes.length - removeStep(graph, node.id).nodes.length - 1;

  return (
    <div className={styles.inspector} data-testid="inspector">
      <StepTitle
        key={node.id}
        label={str(d.label)}
        typeName={name}
        onSave={(label) => set({ label })}
      />

      {/*
        ★ The type is fixed once added (Omer, 15.12): no select here. It is
        the title (or the line under a name of its own); to change it, the
        step's menu has "Replace" (Builder, AU8's changeType).
      */}
      {node.type === TRIGGER_NODE ? (
        <TriggerFields
          trigger={trigger}
          automationId={automationId}
          webhook={webhook}
          onTrigger={onTrigger}
          choices={choices}
          channelAccounts={channelAccounts}
        />
      ) : NOT_HERE.has(node.type) ? (
        <p className={styles.why} data-testid="inspector-not-here">
          {t('inspector.notHere')}
        </p>
      ) : (
        <>
          <CartVia
            node={node}
            graph={graph}
            reach={reach}
            automationName={automationName}
            set={set}
          />
          <StepFields
            node={node}
            set={set}
            variables={variables}
            choices={choices}
            trigger={trigger}
            graph={graph}
            onGraph={onGraph}
          />
        </>
      )}

      <p className={styles.quiet} data-testid="inspector-stats">
        {!statsRead
          ? t('inspector.statsUnread')
          : stats && stats.reached > 0
            ? stats.failed > 0
              ? t('inspector.statsFailed', { reached: stats.reached, failed: stats.failed })
              : t('inspector.stats', { reached: stats.reached })
            : t('noRuns')}
      </p>

      {node.type === TRIGGER_NODE ? null : removing ? (
        <div className={styles.confirm} role="alert">
          <p>
            {after > 0
              ? t('inspector.removeWithAfter', { count: after })
              : t('inspector.removeOne')}
          </p>
          <span className={styles.confirmActions}>
            <button type="button" className={styles.secondary} onClick={() => setRemoving(false)}>
              {t('inspector.keep')}
            </button>
            <button
              type="button"
              className={styles.danger}
              onClick={() => onGraph(removeStep(graph, node.id))}
              data-testid="inspector-remove-yes"
            >
              {t('inspector.remove')}
            </button>
          </span>
        </div>
      ) : (
        <button
          type="button"
          className={styles.textButton}
          onClick={() => setRemoving(true)}
          data-testid="inspector-remove"
        >
          <Trash2 size={12} aria-hidden="true" />
          {t('inspector.remove')}
        </button>
      )}
    </div>
  );
}

/**
 * ★★ AU4 (Backend 0c410009): in a cart reminder the FIRST message decides how
 * the customer is reached - a template is WhatsApp; a message, file or
 * buttons step names WhatsApp or email (an email with its subject, starting
 * as the automation's name). Its "if they can't be reached" step is tried on
 * the other channel and names its own. A channel that cannot reach anyone
 * (not connected) is offered with why, never chosen silently.
 */
function CartVia({
  node,
  graph,
  reach,
  automationName,
  set,
}: {
  readonly node: AutomationNode;
  readonly graph: Graph;
  readonly reach: { readonly whatsapp: boolean; readonly email: boolean } | null;
  readonly automationName: string;
  readonly set: (patch: Record<string, unknown>) => void;
}) {
  const t = useTranslations('automations');
  if (!graph.cart) return null;
  const first = cartFirstSend(graph);
  const fallbackId = first
    ? (graph.edges.find((e) => e.source === first.id && e.sourceHandle === UNREACHABLE_HANDLE)
        ?.target ?? null)
    : null;
  const isFirst = first?.id === node.id;
  const isFallback = fallbackId === node.id;
  if (!isFirst && !isFallback) return null;
  const note = isFallback ? (
    <p className={styles.quiet} data-testid="inspector-fallback-note">
      {t('inspector.fallbackNote')}
    </p>
  ) : null;
  if (node.type === 'send_message_template') {
    return (
      <>
        {note}
        <p className={styles.quiet} data-testid="inspector-template-whatsapp">
          {t('inspector.templateWhatsapp')}
        </p>
      </>
    );
  }
  if (!VIA_TYPES.has(node.type)) return note;
  const via = viaOf(node);
  return (
    <>
      {note}
      <div className={styles.checks} role="radiogroup" aria-label={t('inspector.via')}>
        <span className={styles.fieldLabel}>{t('inspector.via')}</span>
        {(['whatsapp', 'email'] as const).map((v) => {
          const off = reach !== null && reach[v] === false;
          return (
            <label key={v} className={styles.check}>
              <input
                type="radio"
                name={`via-${node.id}`}
                checked={via === v}
                disabled={off && via !== v}
                onChange={() =>
                  set(
                    v === 'email'
                      ? {
                          via: 'email',
                          subject: str(node.data.subject) || automationName.slice(0, 200),
                        }
                      : { via: 'whatsapp', subject: undefined },
                  )
                }
                data-testid={`inspector-via-${v}`}
              />
              {off ? t('inspector.viaNotConnected', { channel: t(`via.${v}`) }) : t(`via.${v}`)}
            </label>
          );
        })}
        {via === null ? <span className={styles.why}>{t('inspector.viaChoose')}</span> : null}
      </div>
      {via === 'email' ? (
        <Field label={t('inspector.subject')}>
          <input
            value={str(node.data.subject)}
            maxLength={200}
            onChange={(e) => set({ subject: e.target.value })}
            dir="auto"
            data-testid="inspector-subject"
          />
        </Field>
      ) : null}
    </>
  );
}

/**
 * ★ The step's name as its title (Omer, 15.12: the boxed field read as one
 * that must be filled). Its name, or its type's when it has none; under it,
 * the type, when the name is its own. A click on it or on the pencil edits it
 * in place: Enter or leaving the field saves, Esc puts it back. Cleared, the
 * step is called by its type again.
 */
function StepTitle({
  label,
  typeName,
  onSave,
}: {
  readonly label: string;
  readonly typeName: string;
  readonly onSave: (label: string) => void;
}) {
  const t = useTranslations('automations');
  const [draft, setDraft] = useState<string | null>(null);
  const shown = label.trim() || typeName;
  if (draft !== null) {
    const save = () => {
      const next = draft.trim();
      setDraft(null);
      if (next !== label.trim()) onSave(next === typeName ? '' : next);
    };
    return (
      <div className={styles.titleRow}>
        <input
          className={styles.titleInput}
          value={draft}
          maxLength={60}
          placeholder={typeName}
          aria-label={t('inspector.rename')}
          // Opened by the owner's own click, to type in.
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              save();
            } else if (e.key === 'Escape') {
              // Esc here puts the name back; it must not also close the step's sheet.
              e.preventDefault();
              e.stopPropagation();
              setDraft(null);
            }
          }}
          dir="auto"
          data-testid="inspector-label"
        />
      </div>
    );
  }
  return (
    <div className={styles.titleRow}>
      <h2 className={styles.inspectorTitle}>
        <button
          type="button"
          className={styles.titleButton}
          onClick={() => setDraft(label.trim() || '')}
          data-testid="inspector-title"
        >
          <bdi dir="auto">{shown}</bdi>
        </button>
      </h2>
      <button
        type="button"
        className={styles.iconButton}
        onClick={() => setDraft(label.trim() || '')}
        aria-label={t('inspector.rename')}
        title={t('inspector.rename')}
        data-testid="inspector-rename"
      >
        <Pencil size={13} aria-hidden="true" />
      </button>
      {label.trim() ? (
        <span className={styles.titleType} data-testid="inspector-type-name">
          {typeName}
        </span>
      ) : null}
    </div>
  );
}

function Field({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <label className={styles.field}>
      <span className={styles.fieldLabel}>{label}</span>
      {children}
    </label>
  );
}

function Pick({
  label,
  value,
  options,
  onChange,
  testid,
}: {
  readonly label: string;
  readonly value: string;
  readonly options: readonly Named[] | null;
  readonly onChange: (id: string) => void;
  readonly testid: string;
}) {
  const t = useTranslations('automations');
  /*
   * ★★ A SAVED ID THAT NO OPTION CARRIES (F2, Omer, 2026-11-09). A <select>
   *   whose value matches no <option> shows the first one, "Choose…": the
   *   setup route's employee read as "nothing selected" while the step kept
   *   the id and the runner handed every conversation to it. Say that a
   *   choice is kept, and keep it selected, until someone picks another.
   */
  const notListed = options !== null && value !== '' && !options.some((o) => o.id === value);
  return (
    <Field label={label}>
      {options === null ? (
        <span className={styles.quiet}>{t('inspector.unread')}</span>
      ) : (
        <>
          <select value={value} onChange={(e) => onChange(e.target.value)} data-testid={testid}>
            {notListed ? (
              <option value={value}>{t('inspector.notListed')}</option>
            ) : (
              <option value="">{t('inspector.choose')}</option>
            )}
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
          {notListed ? (
            <span className={styles.quiet} data-testid={`${testid}-not-listed`}>
              {t('inspector.notListedNote')}
            </span>
          ) : null}
        </>
      )}
    </Field>
  );
}

/** A duration in a unit people use; stored in ms. */
function Duration({
  label,
  ms,
  onChange,
  testid,
}: {
  readonly label: string;
  readonly ms: unknown;
  readonly onChange: (ms: number) => void;
  readonly testid: string;
}) {
  const t = useTranslations('automations');
  const value = typeof ms === 'number' && ms > 0 ? ms : 0;
  const unit =
    (['days', 'hours', 'minutes'] as const).find((u) => value > 0 && value % UNITS[u] === 0) ??
    'minutes';
  return (
    <Field label={label}>
      <span className={styles.duration}>
        <input
          type="number"
          min={1}
          value={value === 0 ? '' : value / UNITS[unit]}
          onChange={(e) => onChange(Math.max(0, Number(e.target.value)) * UNITS[unit])}
          data-testid={testid}
        />
        <select
          value={unit}
          onChange={(e) =>
            onChange((value / UNITS[unit] || 1) * UNITS[e.target.value as keyof typeof UNITS])
          }
          aria-label={t('inspector.unit')}
        >
          {(['minutes', 'hours', 'days'] as const).map((u) => (
            <option key={u} value={u}>
              {t(`inspector.units.${u}`)}
            </option>
          ))}
        </select>
      </span>
    </Field>
  );
}

/** Message text; variables go in as chips' words, at the cursor. */
/** Who a message step speaks as (Backend): the automation (today), or the person it was assigned to. */
function SentAs({
  value,
  onChange,
}: {
  readonly value: 'flow' | 'assignee';
  readonly onChange: (sender: 'flow' | 'assignee') => void;
}) {
  const t = useTranslations('automations');
  return (
    <div
      className={styles.checks}
      role="radiogroup"
      aria-label={t('inspector.sentAs')}
      data-testid="inspector-sent-as"
    >
      <span className={styles.fieldLabel}>{t('inspector.sentAs')}</span>
      {(['flow', 'assignee'] as const).map((sender) => (
        <label key={sender} className={styles.check}>
          <input
            type="radio"
            name="sent-as"
            checked={value === sender}
            onChange={() => onChange(sender)}
            data-testid={`inspector-sent-as-${sender}`}
          />
          {t(`inspector.sentAsOption.${sender}`)}
        </label>
      ))}
    </div>
  );
}

/**
 * The assigned person's message: its two placeholders and what the customer
 * will read. The server keeps {agentName} {businessName} and also reads the
 * Hebrew and snake-case forms, so a Hebrew screen inserts the Hebrew ones.
 * The preview fills every form with a sample, never the raw token.
 */
function AssigneeWords({
  text,
  onChange,
  hint = true,
}: {
  readonly text: string;
  readonly onChange: (text: string) => void;
  /** The send-message step's "sent only when…" line; the hand-over says its own. */
  readonly hint?: boolean;
}) {
  const t = useTranslations('automations');
  const locale = useLocale();
  const token = (which: 'agent' | 'business') =>
    locale === 'he'
      ? which === 'agent'
        ? '{שם הנציג}'
        : '{שם העסק}'
      : which === 'agent'
        ? '{agent_name}'
        : '{business_name}';
  const insert = (which: 'agent' | 'business') => {
    const gap = text === '' || /\s$/.test(text) ? '' : ' ';
    onChange(`${text}${gap}${token(which)}`);
  };
  const preview = assigneePreview(text, t('inspector.sampleAgent'), t('inspector.sampleBusiness'));
  return (
    <>
      {hint ? (
        <p className={styles.quiet} data-testid="inspector-sent-as-hint">
          {t('inspector.sentAsHint')}
        </p>
      ) : null}
      <span className={styles.variables}>
        {(['agent', 'business'] as const).map((which) => (
          <button
            key={which}
            type="button"
            className={styles.variable}
            onClick={() => insert(which)}
            data-testid={`inspector-insert-${which}`}
          >
            {t(`inspector.insert.${which}`)}
          </button>
        ))}
      </span>
      {text.trim() !== '' ? (
        <div className={styles.field} data-testid="inspector-assignee-preview">
          <span className={styles.fieldLabel}>{t('inspector.preview')}</span>
          <p className={styles.quiet} dir="auto">
            {preview}
          </p>
        </div>
      ) : null}
    </>
  );
}

/** Instagram's comment limit, per wording (Backend ecff984db: `text_too_long` past it). */
export const PUBLIC_REPLY_MAX = 2200;
/** The other wordings beside the first (Backend c257ef2d7: `textVariants`, at most 10). */
export const REPLY_VARIANTS_MAX = 10;

/**
 * ★ The public reply in several wordings (Omer, 15.12, like ManyChat): the
 * first is `text`, as every older automation has it; the others are
 * `textVariants`. Each comment gets one of them at random (the worker picks,
 * empty ones never sent). The DM stays one text.
 */
function PublicReplyVariants({
  text,
  variants,
  variables,
  onChange,
}: {
  readonly text: string;
  readonly variants: readonly string[];
  readonly variables: readonly string[];
  readonly onChange: (patch: { text?: string; textVariants?: string[] | undefined }) => void;
}) {
  const t = useTranslations('automations');
  const setVariants = (next: readonly string[]) =>
    onChange({ textVariants: next.length > 0 ? [...next] : undefined });
  const many = variants.length > 0;
  return (
    <div className={styles.variants} data-testid="inspector-reply-variants">
      {many ? <span className={styles.fieldLabel}>{t('branches.public')}</span> : null}
      <Message
        value={text}
        onChange={(next) => onChange({ text: next })}
        variables={variables}
        label={many ? t('inspector.variants.item', { n: 1 }) : t('branches.public')}
        testid="inspector-reply-text"
        maxLength={PUBLIC_REPLY_MAX}
      />
      {variants.map((v, i) => (
        <div key={i} className={styles.variant} data-testid={`inspector-variant-${i + 2}`}>
          <Message
            value={v}
            onChange={(next) => setVariants(variants.map((x, j) => (j === i ? next : x)))}
            variables={variables}
            label={t('inspector.variants.item', { n: i + 2 })}
            testid={`inspector-variant-text-${i + 2}`}
            maxLength={PUBLIC_REPLY_MAX}
          />
          <button
            type="button"
            className={styles.iconButton}
            onClick={() => setVariants(variants.filter((_, j) => j !== i))}
            aria-label={t('inspector.variants.remove', { n: i + 2 })}
            data-testid={`inspector-variant-remove-${i + 2}`}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      ))}
      {many ? (
        <p className={styles.quiet} data-testid="inspector-variants-hint">
          {t('inspector.variants.hint')}
        </p>
      ) : null}
      <span>
        <button
          type="button"
          className={styles.textButton}
          disabled={variants.length >= REPLY_VARIANTS_MAX}
          title={
            variants.length >= REPLY_VARIANTS_MAX
              ? t('inspector.atMost', { max: REPLY_VARIANTS_MAX + 1 })
              : undefined
          }
          onClick={() => setVariants([...variants, ''])}
          data-testid="inspector-variant-add"
        >
          {t('inspector.variants.add')}
        </button>
      </span>
    </div>
  );
}

function Message({
  value,
  onChange,
  variables,
  label,
  testid = 'inspector-text',
  maxLength = 4096,
}: {
  readonly value: string;
  readonly onChange: (text: string) => void;
  readonly variables: readonly string[];
  /** The field's own words; "Message" when not given. */
  readonly label?: string;
  readonly testid?: string;
  /** At most this many characters; 4096 when not given. */
  readonly maxLength?: number;
}) {
  const t = useTranslations('automations');
  const box = useRef<HTMLTextAreaElement>(null);
  // The chip says it in words and inserts the token. A dotted id
  // (comment.text) is keyed with "_"; one we have not named yet shows its
  // token, never a key path.
  const variableLabel = (v: string) => {
    const key = `variables.${v.replaceAll('.', '_')}` as 'variables.first_name';
    return t.has(key) ? t(key) : `{{${v}}}`;
  };
  const insert = (name: string) => {
    const el = box.current;
    const token = `{{${name}}}`;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    onChange(value.slice(0, start) + token + value.slice(end));
  };
  return (
    <Field label={label ?? t('inspector.message')}>
      <MessageBox
        ref={box}
        value={value}
        maxLength={maxLength}
        onChange={(e) => onChange(e.target.value)}
        dir="auto"
        data-testid={testid}
      />
      {variables.length > 0 ? (
        <span className={styles.variables}>
          {variables
            .filter((v) => !v.includes('<'))
            .map((v) => (
              <button key={v} type="button" className={styles.variable} onClick={() => insert(v)}>
                {variableLabel(v)}
              </button>
            ))}
        </span>
      ) : null}
    </Field>
  );
}

function StepFields({
  node,
  set,
  variables,
  choices,
  trigger,
  graph,
  onGraph,
}: {
  /** The automation's trigger: which accounts a hand-over here can come from. */
  readonly trigger?: Trigger;
  /** The canvas, for a step whose settings change its branches (buttons, A5). */
  readonly graph?: Graph;
  readonly onGraph?: (graph: Graph) => void;
  readonly node: AutomationNode;
  readonly set: (patch: Record<string, unknown>) => void;
  readonly variables: readonly string[];
  readonly choices: Choices;
}) {
  const t = useTranslations('automations');
  const locale = useLocale();
  const d = node.data;
  // A reply step in a flow with a judge is offered the judge's texts too.
  const replyVariables = graph?.nodes.some((n) => n.type === 'ai_comment_judge')
    ? [...variables, ...JUDGE_VARIABLES.filter((v) => !variables.includes(v))]
    : variables;
  switch (node.type) {
    case 'send_message_text':
      return (
        <>
          <SentAs
            value={d.sender === 'assignee' ? 'assignee' : 'flow'}
            onChange={(sender) => set({ sender: sender === 'flow' ? undefined : sender })}
          />
          <Message value={str(d.text)} onChange={(text) => set({ text })} variables={variables} />
          {d.sender === 'assignee' ? (
            <AssigneeWords text={str(d.text)} onChange={(text) => set({ text })} />
          ) : null}
        </>
      );
    case 'send_buttons':
      // A5/A7 (Omer, 01.12): its own branches, a type per button, each channel's limits.
      return (
        <>
          <Message value={str(d.text)} onChange={(text) => set({ text })} variables={variables} />
          {graph && onGraph ? (
            <ButtonsEditor node={node} graph={graph} onGraph={onGraph} trigger={trigger} />
          ) : null}
          <Off label={t('inspector.smsFallback')} />
          <Off label={t('inspector.headerImage')} />
        </>
      );
    case 'send_list': {
      const isList = node.type === 'send_list';
      const key = isList ? 'options' : 'buttons';
      const rows = Array.isArray(d[key])
        ? (d[key] as { id: string; title?: string; description?: string }[])
        : [];
      const max = isList ? LIMITS.listOptions : LIMITS.buttons;
      const titleMax = isList ? LIMITS.listTitle : LIMITS.buttonTitle;
      return (
        <>
          <Message value={str(d.text)} onChange={(text) => set({ text })} variables={variables} />
          {isList ? (
            <Field label={t('inspector.listButton')}>
              <input
                value={str(d.buttonText)}
                maxLength={20}
                onChange={(e) => set({ buttonText: e.target.value })}
                dir="auto"
              />
            </Field>
          ) : null}
          <span className={styles.fieldLabel}>
            {t(isList ? 'inspector.options' : 'inspector.buttons', { max })}
          </span>
          {rows.map((row, i) => (
            <span key={row.id} className={styles.option}>
              <input
                value={row.title ?? ''}
                maxLength={titleMax}
                aria-label={t('inspector.optionTitle', { n: i + 1 })}
                onChange={(e) =>
                  set({
                    [key]: rows.map((r) => (r.id === row.id ? { ...r, title: e.target.value } : r)),
                  })
                }
                dir="auto"
                data-testid={`inspector-option-${i}`}
              />
              <span className={styles.quiet}>{t('inspector.newBranch')}</span>
              <button
                type="button"
                className={styles.iconButton}
                onClick={() => set({ [key]: rows.filter((r) => r.id !== row.id) })}
                aria-label={t('inspector.removeOption', { n: i + 1 })}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </span>
          ))}
          <button
            type="button"
            className={styles.textButton}
            disabled={rows.length >= max}
            title={rows.length >= max ? t('inspector.atMost', { max }) : undefined}
            onClick={() => set({ [key]: [...rows, { id: crypto.randomUUID(), title: '' }] })}
            data-testid="inspector-add-option"
          >
            {t(isList ? 'inspector.addOption' : 'inspector.addButton')}
          </button>
          {isList ? null : (
            <>
              <Off label={t('inspector.smsFallback')} />
              <Off label={t('inspector.headerImage')} />
            </>
          )}
        </>
      );
    }
    case 'send_message_file':
      return (
        <>
          <Field label={t('inspector.fileUrl')}>
            <input
              value={str(d.url)}
              onChange={(e) => set({ url: e.target.value })}
              placeholder="https://"
              dir="ltr"
            />
          </Field>
          <Field label={t('inspector.fileName')}>
            <input
              value={fileNameOf(d)}
              // The executor's key; an old draft's `fileName` is dropped as it is rewritten.
              onChange={(e) => set({ filename: e.target.value, fileName: undefined })}
              dir="auto"
              data-testid="inspector-file-name"
            />
          </Field>
          <Field label={t('inspector.caption')}>
            <input
              value={str(d.caption)}
              onChange={(e) => set({ caption: e.target.value })}
              dir="auto"
            />
          </Field>
        </>
      );
    case 'wait':
      return (
        <Duration
          label={t('inspector.waitFor')}
          ms={d.durationMs}
          onChange={(durationMs) => set({ durationMs })}
          testid="inspector-duration"
        />
      );
    case 'wait_for_reply':
      return (
        <Duration
          label={t('inspector.timeout')}
          ms={d.timeoutMs}
          onChange={(timeoutMs) => set({ timeoutMs })}
          testid="inspector-duration"
        />
      );
    case 'ab_split':
      return (
        <Field label={t('inspector.percentA')}>
          <input
            type="number"
            min={1}
            max={99}
            value={typeof d.percentA === 'number' ? d.percentA : ''}
            onChange={(e) => set({ percentA: Math.min(99, Math.max(1, Number(e.target.value))) })}
          />
        </Field>
      );
    case 'language': {
      const on = strs(d.languages);
      return (
        <div className={styles.checks} role="group" aria-label={t('inspector.languages')}>
          <span className={styles.fieldLabel}>{t('inspector.languages')}</span>
          {LANGUAGES.map((lang) => (
            <label key={lang} className={styles.check}>
              <input
                type="checkbox"
                checked={on.includes(lang)}
                onChange={(e) =>
                  set({
                    languages: e.target.checked ? [...on, lang] : on.filter((l) => l !== lang),
                  })
                }
              />
              {new Intl.DisplayNames([locale], { type: 'language' }).of(lang)}
            </label>
          ))}
        </div>
      );
    }
    case 'opening_hours':
    case 'segment':
    case 'split_channel':
      return <p className={styles.quiet}>{t(`inspector.about.${node.type}`)}</p>;
    case 'assign':
      return (
        <>
          <div className={styles.checks} role="radiogroup" aria-label={t('inspector.assignTo')}>
            {(['team', 'person'] as const).map((to) => (
              <label key={to} className={styles.check}>
                <input type="radio" checked={d.to === to} onChange={() => set({ to })} />
                {t(`inspector.to.${to}`)}
              </label>
            ))}
          </div>
          {d.to === 'person' ? (
            <Pick
              label={t('inspector.person')}
              value={str(d.userId)}
              options={choices.members}
              onChange={(userId) => set({ userId })}
              testid="inspector-person"
            />
          ) : (
            <Pick
              label={t('inspector.team')}
              value={str(d.departmentId)}
              options={choices.teams}
              onChange={(departmentId) => set({ departmentId })}
              testid="inspector-team"
            />
          )}
        </>
      );
    case 'continue_on_whatsapp': {
      // How the visitor is reached on WhatsApp, as the widget's hand-off does it.
      const mode = d.mode === 'code' ? 'code' : 'phone';
      return (
        <>
          <div
            className={styles.checks}
            role="radiogroup"
            aria-label={t('inspector.waMode')}
            data-testid="inspector-wa-mode"
          >
            <span className={styles.fieldLabel}>{t('inspector.waMode')}</span>
            {(['phone', 'code'] as const).map((m) => (
              <label key={m} className={styles.check}>
                <input
                  type="radio"
                  name="wa-mode"
                  checked={mode === m}
                  onChange={() => set({ mode: m })}
                  data-testid={`inspector-wa-mode-${m}`}
                />
                {t(`inspector.waModeOption.${m}`)}
              </label>
            ))}
          </div>
          {mode === 'phone' ? (
            <Field label={t('inspector.waPhoneVariable')}>
              <input
                value={str(d.phoneVariable) || 'phone'}
                maxLength={64}
                dir="ltr"
                spellCheck={false}
                onChange={(e) => set({ phoneVariable: e.target.value.trim() })}
                data-testid="inspector-wa-phone-variable"
              />
            </Field>
          ) : null}
          {/* Backend 8d8efa43: phone moves the run to WhatsApp; code keeps it in the website chat. */}
          <p className={styles.quiet} data-testid="inspector-wa-next">
            {mode === 'phone'
              ? t('inspector.waNext')
              : t('inspector.waNextCode', { token: '{{whatsapp_link}}' })}
          </p>
        </>
      );
    }
    case 'hand_to_ai':
      return (
        <>
          <Pick
            label={t('inspector.employee')}
            value={str(d.aiAgentId)}
            options={choices.employees}
            onChange={(aiAgentId) => set({ aiAgentId })}
            testid="inspector-employee"
          />
          <HandoverSection
            value={d.handover}
            onChange={(handover) => set({ handover })}
            members={choices.activeMembers ?? choices.members}
            teams={choices.activeTeams ?? choices.teams}
            hours={choices.hours ?? null}
            handled={
              trigger && choices.accounts
                ? handledAccounts(
                    choices.accounts,
                    trigger.config,
                    trigger.type ? CHANNELS_OF[trigger.type] : undefined,
                  )
                : []
            }
          />
        </>
      );
    case 'run_skill':
      return (
        <>
          <Pick
            label={t('inspector.skill')}
            value={str(d.skillId)}
            options={choices.skills}
            onChange={(skillId) => set({ skillId })}
            testid="inspector-skill"
          />
          <Pick
            label={t('inspector.employee')}
            value={str(d.aiAgentId)}
            options={choices.employees}
            onChange={(aiAgentId) => set({ aiAgentId })}
            testid="inspector-employee"
          />
        </>
      );
    case 'ai_generate':
      return (
        <>
          <Field label={t('inspector.prompt')}>
            <MessageBox
              value={str(d.prompt)}
              onChange={(e) => set({ prompt: e.target.value })}
              placeholder={t('inspector.promptHint')}
              dir="auto"
              data-testid="inspector-prompt"
            />
          </Field>
          <Pick
            label={t('inspector.writer')}
            value={str(d.aiAgentId)}
            options={choices.employees}
            onChange={(aiAgentId) => set({ aiAgentId })}
            testid="inspector-writer"
          />
          <label className={styles.check}>
            <input
              type="checkbox"
              checked={d.send !== false}
              onChange={(e) => set({ send: e.target.checked })}
              data-testid="inspector-send"
            />
            {t('inspector.sendIt')}
          </label>
          {d.send === false ? (
            <Field label={t('inspector.keepAs')}>
              <input
                value={str(d.responseVariable)}
                onChange={(e) => set({ responseVariable: e.target.value })}
                dir="ltr"
              />
            </Field>
          ) : null}
        </>
      );
    case 'send_message_template': {
      const template = choices.templates?.find((x) => x.id === str(d.templateId)) ?? null;
      const values =
        d.variables && typeof d.variables === 'object'
          ? (d.variables as Record<string, string>)
          : {};
      return (
        <>
          <Pick
            label={t('inspector.template')}
            value={str(d.templateId)}
            options={choices.templates ?? null}
            onChange={(templateId) => set({ templateId, variables: {} })}
            testid="inspector-template"
          />
          {choices.templates && choices.templates.length === 0 ? (
            <p className={styles.quiet}>{t('inspector.noTemplates')}</p>
          ) : null}
          {template?.variables.map((key) => (
            <Field key={key} label={t('inspector.templateVar', { key })}>
              <input
                value={values[key] ?? ''}
                onChange={(e) => set({ variables: { ...values, [key]: e.target.value } })}
                dir="auto"
                data-testid={`inspector-template-var-${key}`}
              />
            </Field>
          ))}
          {template && variables.length > 0 ? (
            <p className={styles.quiet}>
              {t('inspector.templateVarsHint', {
                list: variables.map((v) => `{{${v}}}`).join(' '),
              })}
            </p>
          ) : null}
        </>
      );
    }
    case 'ai_comment_judge': {
      // The trigger's comment accounts (as its post picker reads them): a rule's posts come from those.
      const channels = strs(trigger?.config.channels);
      const commentAccounts = (choices.accounts ?? []).filter(
        (a) =>
          (a.channel === 'INSTAGRAM' || a.channel === 'MESSENGER') &&
          (channels.length === 0 || channels.includes(a.channel)),
      );
      return (
        <JudgeSection
          data={d}
          set={set}
          zone={Intl.DateTimeFormat().resolvedOptions().timeZone}
          employeePicker={
            <Pick
              label={t('inspector.judge.aiAgentId')}
              value={str(d.aiAgentId)}
              options={choices.employees}
              onChange={(aiAgentId) => set({ aiAgentId: aiAgentId || undefined })}
              testid="judge-employee"
            />
          }
          postPicker={
            commentAccounts.length > 0
              ? (ids, onChange) => (
                  <PostPicker accounts={commentAccounts} postIds={[...ids]} onChange={onChange} />
                )
              : null
          }
        />
      );
    }
    case 'send_comment_reply':
      return (
        <>
          <div className={styles.checks} role="radiogroup" aria-label={t('inspector.replyAs')}>
            {(['text', 'ai'] as const).map((mode) => (
              <label key={mode} className={styles.check}>
                <input
                  type="radio"
                  checked={(str(d.mode) || 'text') === mode}
                  onChange={() => set({ mode })}
                />
                {t(`inspector.replyMode.${mode}`)}
              </label>
            ))}
          </div>
          {/*
            ★★ WHERE THE REPLY GOES (chatbot automation-catalog.ts; Instagram-
            Team 14.12): under the post, Meta's private reply, or both - the
            public one, then the DM. Missing is "public" (older automations).
            The words are the judge's own branches, so a judge flow reads the
            same thing at both ends.
          */}
          <div
            className={styles.checks}
            role="radiogroup"
            aria-label={t('inspector.replyIn')}
            data-testid="inspector-reply-in"
          >
            <span className={styles.fieldLabel}>{t('inspector.replyIn')}</span>
            {REPLY_TARGETS.map((target) => (
              <label key={target} className={styles.check}>
                <input
                  type="radio"
                  checked={replyInOf(d) === target}
                  onChange={() => set({ replyIn: target })}
                  data-testid={`inspector-reply-in-${target}`}
                />
                {t(`branches.${REPLY_TARGET_WORDS[target]}`)}
              </label>
            ))}
          </div>
          {d.mode === 'ai' ? (
            <>
              <Pick
                label={t('inspector.writer')}
                value={str(d.agentId)}
                options={choices.employees}
                onChange={(agentId) => set({ agentId })}
                testid="inspector-reply-writer"
              />
              <Field label={t('inspector.judge.instruction')}>
                <MessageBox
                  value={str(d.instructions)}
                  maxLength={REPLY_INSTRUCTIONS_MAX}
                  onChange={(e) => set({ instructions: e.target.value })}
                  dir="auto"
                  data-testid="inspector-reply-instructions"
                />
              </Field>
              <Message
                value={str(d.fallbackText)}
                onChange={(fallbackText) => set({ fallbackText })}
                variables={replyVariables}
                label={t('inspector.replyFallback')}
                testid="inspector-reply-fallback"
              />
            </>
          ) : (
            <>
              {replyInOf(d) !== 'dm' ? (
                <PublicReplyVariants
                  text={str(d.text)}
                  variants={strs(d.textVariants)}
                  variables={replyVariables}
                  onChange={(patch) => set(patch)}
                />
              ) : null}
              {replyInOf(d) !== 'public' ? (
                <Message
                  value={str(d.dmText)}
                  onChange={(dmText) => set({ dmText })}
                  variables={replyVariables}
                  label={t('runLog.judge.dmText')}
                  testid="inspector-reply-dm"
                />
              ) : null}
            </>
          )}
        </>
      );
    case 'add_tag':
      return (
        <Field label={t('inspector.tag')}>
          <input
            value={str(d.tag)}
            maxLength={60}
            onChange={(e) => set({ tag: e.target.value })}
            dir="auto"
            data-testid="inspector-tag"
          />
        </Field>
      );
    case 'create_task':
      return (
        <>
          <Field label={t('inspector.taskTitle')}>
            <input
              value={str(d.title)}
              onChange={(e) => set({ title: e.target.value })}
              dir="auto"
              data-testid="inspector-task"
            />
          </Field>
          <Field label={t('inspector.taskBody')}>
            <MessageBox
              value={str(d.body)}
              onChange={(e) => set({ body: e.target.value })}
              dir="auto"
            />
          </Field>
          <Duration
            label={t('inspector.due')}
            ms={typeof d.dueInMinutes === 'number' ? d.dueInMinutes * 60_000 : undefined}
            onChange={(ms) => set({ dueInMinutes: Math.round(ms / 60_000) })}
            testid="inspector-due"
          />
          <p className={styles.quiet}>{t('inspector.taskWhere')}</p>
        </>
      );
    case 'notify_team':
      return (
        <>
          <Field label={t('inspector.notification')}>
            <MessageBox
              value={str(d.message)}
              onChange={(e) => set({ message: e.target.value })}
              dir="auto"
              data-testid="inspector-notify"
            />
          </Field>
          <Pick
            label={t('inspector.team')}
            value={str(d.departmentId)}
            options={choices.teams}
            onChange={(departmentId) => set({ departmentId: departmentId || undefined })}
            testid="inspector-notify-team"
          />
          <label className={styles.check}>
            <input
              type="checkbox"
              checked={d.toAssignee === true}
              onChange={(e) => set({ toAssignee: e.target.checked ? true : undefined })}
              data-testid="inspector-notify-assignee"
            />
            {t('inspector.notifyAssignee')}
          </label>
        </>
      );
    case 'close_conversation':
      return (
        <Field label={t('inspector.closingMessage')}>
          <MessageBox
            value={str(d.message)}
            onChange={(e) => set({ message: e.target.value })}
            dir="auto"
          />
        </Field>
      );
    default:
      return <p className={styles.why}>{t('inspector.notHere')}</p>;
  }
}

/** A setting the design draws and the route does not store: off, saying so. */
function Off({ label }: { readonly label: string }) {
  const t = useTranslations('automations');
  return <UnavailableItem title={label} tag={t('notYet')} why={t('inspector.notStored')} />;
}

function TriggerFields({
  trigger,
  automationId,
  webhook: initialWebhook,
  onTrigger,
  choices,
  channelAccounts = false,
}: {
  readonly trigger: Trigger;
  readonly automationId: string;
  readonly webhook: WebhookTrigger | null;
  readonly onTrigger: (trigger: Trigger) => void;
  readonly choices?: Choices;
  readonly channelAccounts?: boolean;
}) {
  const t = useTranslations('automations');
  const c = trigger.config;
  const set = (patch: Record<string, unknown>) =>
    onTrigger({ ...trigger, config: { ...c, ...patch } });
  const channels = strs(c.channels);
  const [lists, setLists] = useState<Record<string, string>>({});
  const [tags, setTags] = useState(strs(c.tags).join(', '));
  const [webhook, setWebhook] = useState(initialWebhook);
  const [failed, setFailed] = useState(false);
  const [isMaking, start] = useTransition();
  const origin = useSyncExternalStore(
    noSubscription,
    () => window.location.origin,
    () => '',
  );
  const split = (v: string) =>
    v
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);

  const channelList = trigger.type ? CHANNELS_OF[trigger.type] : undefined;
  /*
   * ★★ BY CONNECTED ACCOUNT (Omer, 29.11): a list of the business's own
   *   channels, by name, "any channel" first - only when the service scopes by
   *   account (the catalogue's flag), the accounts were read, and the trigger
   *   takes them (a comment trigger keeps its own page picker, Backend).
   *   Otherwise the channel-type checkboxes below, as before.
   * ★ Saved by type (an older automation): those types' accounts read as
   *   chosen, with the note; written as accounts only when changed. A hand-
   *   over's single number reads as a list of one.
   */
  const accounts = choices?.accounts ?? null;
  const byAccount =
    channelAccounts &&
    accounts !== null &&
    channelList !== undefined &&
    ACCOUNT_TRIGGERS.has(trigger.type ?? '');
  const offered = byAccount ? accounts.filter((a) => channelList.includes(a.channel)) : [];
  const savedIds = strs(c.channelAccountIds);
  const single = str(c.channelAccountId);
  const byType = savedIds.length === 0 && single === '' && channels.length > 0;
  const chosenIds =
    savedIds.length > 0
      ? savedIds
      : single !== ''
        ? [single]
        : offered.filter((a) => byType && channels.includes(a.channel)).map((a) => a.id);
  const kindOf = (ch: string) => t(`channels.${ch}` as 'channels.WHATSAPP');
  const accountList = !byAccount ? null : offered.length === 0 && chosenIds.length === 0 ? (
    <p className={styles.quiet} data-testid="trigger-channels-none">
      {t('inspector.channelList.none')}
    </p>
  ) : (
    <TriggerChannelList
      accounts={offered}
      selected={chosenIds}
      onChange={(ids) => {
        // Accounts replace the type list and a hand-over's single number;
        // none chosen saves neither key: any channel.
        const rest = Object.fromEntries(
          Object.entries(c).filter(
            ([key]) => !['channels', 'channelAccountId', 'channelAccountIds'].includes(key),
          ),
        );
        onTrigger({
          ...trigger,
          config: ids.length > 0 ? { ...rest, channelAccountIds: [...ids] } : rest,
        });
      }}
      words={{
        label: t('inspector.channels'),
        any: t('inspector.channelList.any'),
        anyHint: t('inspector.channelList.anyHint'),
        kind: kindOf,
        note: byType
          ? t('inspector.channelList.byType', { kinds: channels.map(kindOf).join(', ') })
          : null,
      }}
    />
  );
  const channelPicker =
    accountList ??
    (channelList ? (
      <ChannelTypeTiles
        channels={channelList}
        selected={channels}
        onToggle={(ch, on) =>
          set({ channels: on ? [...channels, ch] : channels.filter((x) => x !== ch) })
        }
        words={{
          label: t('inspector.channels'),
          name: kindOf,
          any: t('inspector.anyChannel'),
        }}
      />
    ) : null);
  /** A list typed with commas, kept as written while typing and saved as its items. */
  const listField = (key: string, label: string, hint: string, testid: string) => (
    <Field label={label}>
      <input
        value={lists[key] ?? strs(c[key]).join(', ')}
        onChange={(e) => {
          setLists({ ...lists, [key]: e.target.value });
          set({ [key]: split(e.target.value) });
        }}
        placeholder={hint}
        dir="auto"
        data-testid={testid}
      />
    </Field>
  );
  const matchField =
    strs(c.keywords).length > 0 ? (
      <Field label={t('inspector.match')}>
        <select value={str(c.match) || 'contains'} onChange={(e) => set({ match: e.target.value })}>
          {(['contains', 'exact', 'any_word'] as const).map((m) => (
            <option key={m} value={m}>
              {t(`inspector.matches.${m}`)}
            </option>
          ))}
        </select>
      </Field>
    ) : null;

  switch (trigger.type) {
    case 'message_received':
      return (
        <>
          {channelPicker}
          {listField(
            'keywords',
            t('inspector.keywords'),
            t('inspector.keywordsHint'),
            'inspector-keywords',
          )}
          {matchField}
        </>
      );
    case 'conversation_started':
    case 'new_customer':
      return channelPicker;
    case 'ai_handover': {
      // Optional filters on the trigger itself (Backend): channels, one
      // number, which AI employees. None chosen: any.
      const agents = strs(c.aiAgentIds);
      const employees = choices?.employees ?? null;
      return (
        <>
          {channelPicker}
          {/* By account, the list above already names the number. */}
          {byAccount ? null : (
            <>
              <Pick
                label={t('inspector.handoverNumber')}
                value={str(c.channelAccountId)}
                options={choices?.numbers ?? null}
                onChange={(channelAccountId) =>
                  set({ channelAccountId: channelAccountId || undefined })
                }
                testid="inspector-handover-number"
              />
              <span className={styles.quiet}>{t('inspector.handoverAnyNumber')}</span>
            </>
          )}
          <div
            className={styles.checks}
            role="group"
            aria-label={t('inspector.handoverEmployees')}
            data-testid="inspector-handover-employees"
          >
            <span className={styles.fieldLabel}>{t('inspector.handoverEmployees')}</span>
            {employees === null ? (
              <span className={styles.quiet}>{t('inspector.unread')}</span>
            ) : (
              employees.map((e) => (
                <label key={e.id} className={styles.check}>
                  <input
                    type="checkbox"
                    checked={agents.includes(e.id)}
                    onChange={(ev) =>
                      set({
                        aiAgentIds: ev.target.checked
                          ? [...agents, e.id]
                          : agents.filter((x) => x !== e.id),
                      })
                    }
                    data-testid={`inspector-handover-employee-${e.id}`}
                  />
                  {e.name}
                </label>
              ))
            )}
            <span className={styles.quiet}>{t('inspector.handoverAnyEmployee')}</span>
          </div>
        </>
      );
    }
    case 'message_from_ad':
      return (
        <>
          {channelPicker}
          {listField('adIds', t('inspector.adIds'), t('inspector.adIdsHint'), 'inspector-ad-ids')}
        </>
      );
    case 'button_tapped':
      return (
        <>
          {channelPicker}
          {listField(
            'payloads',
            t('inspector.payloads'),
            t('inspector.payloadsHint'),
            'inspector-payloads',
          )}
        </>
      );
    case 'comment_received': {
      /*
        ★★ A1 (Omer, 01.12): the posts are picked from the account's own, by
        thumbnail. Its accounts: the connected Instagram and Messenger ones,
        those of the chosen channel types when any are. Unread accounts: the
        ids typed, as before.
      */
      const commentAccounts = (accounts ?? []).filter(
        (a) =>
          (a.channel === 'INSTAGRAM' || a.channel === 'MESSENGER') &&
          (channels.length === 0 || channels.includes(a.channel)),
      );
      return (
        <>
          {channelPicker}
          {/* The words first, then the posts (Omer, 15.12): the posts no longer stand between him and the keywords. */}
          {listField(
            'keywords',
            t('inspector.keywords'),
            t('inspector.keywordsHint'),
            'inspector-keywords',
          )}
          {matchField}
          {commentAccounts.length > 0 ? (
            <PostPicker
              accounts={commentAccounts}
              postIds={strs(c.postIds)}
              onChange={(ids) => set({ postIds: ids.length > 0 ? [...ids] : undefined })}
            />
          ) : (
            listField(
              'postIds',
              t('inspector.postIds'),
              t('inspector.postIdsHint'),
              'inspector-post-ids',
            )
          )}
        </>
      );
    }
    case 'cart_abandoned': {
      const minutes = typeof c.delayMinutes === 'number' ? c.delayMinutes : 120;
      return (
        <>
          <p className={styles.quiet} data-testid="inspector-cart-channel">
            {t('inspector.cartChannel')}
          </p>
          <Duration
            label={t('inspector.cartDelay')}
            ms={minutes * 60_000}
            onChange={(ms) =>
              set({
                delayMinutes: Math.min(
                  CART_DELAY.max,
                  Math.max(CART_DELAY.min, Math.round(ms / 60_000)),
                ),
              })
            }
            testid="inspector-cart-delay"
          />
          <p className={styles.quiet}>{t('inspector.cartDelayRange')}</p>
          {/* The route's own rule, said where the trigger is set. */}
          <p className={styles.why} data-testid="inspector-cart-consent">
            {t('inspector.cartConsent')}
          </p>
        </>
      );
    }
    case 'order_event': {
      const statuses = strs(c.statuses);
      return (
        <>
          {channelPicker}
          <div className={styles.checks} role="group" aria-label={t('inspector.orderStatuses')}>
            <span className={styles.fieldLabel}>{t('inspector.orderStatuses')}</span>
            {ORDER_STATUSES.map((status) => (
              <label key={status} className={styles.check}>
                <input
                  type="checkbox"
                  checked={statuses.includes(status)}
                  onChange={(e) =>
                    set({
                      statuses: e.target.checked
                        ? [...statuses, status]
                        : statuses.filter((x) => x !== status),
                    })
                  }
                  data-testid={`inspector-order-${status}`}
                />
                {t(`inspector.orderStatus.${status}`)}
              </label>
            ))}
            <span className={styles.quiet}>{t('inspector.anyOrderStatus')}</span>
          </div>
          {/* The route's own rule, said where the trigger is set. */}
          <p className={styles.why} data-testid="inspector-order-template-only">
            {t('inspector.orderTemplateOnly')}
          </p>
        </>
      );
    }
    case 'story_mention':
      return (
        <p className={styles.quiet} data-testid="inspector-story-mention">
          {t('inspector.storyMention')}
        </p>
      );
    case 'tag_added':
      return (
        <Field label={t('new.tags')}>
          <input
            value={tags}
            onChange={(e) => {
              setTags(e.target.value);
              set({ tags: split(e.target.value) });
            }}
            dir="auto"
          />
        </Field>
      );
    case 'schedule': {
      const days = strs(c.days);
      return (
        <>
          <Field label={t('new.at')}>
            <input type="time" value={str(c.at)} onChange={(e) => set({ at: e.target.value })} />
          </Field>
          <div className={styles.checks} role="group" aria-label={t('new.days')}>
            <span className={styles.fieldLabel}>{t('new.days')}</span>
            {DAYS.map((day) => (
              <label key={day} className={styles.check}>
                <input
                  type="checkbox"
                  checked={days.includes(day)}
                  onChange={(e) =>
                    set({ days: e.target.checked ? [...days, day] : days.filter((x) => x !== day) })
                  }
                />
                {t(`days.${day}`)}
              </label>
            ))}
            <span className={styles.quiet}>{t('new.everyDay')}</span>
          </div>
        </>
      );
    }
    case 'webhook':
      return webhook ? (
        <>
          <Field label={t('inspector.webhookUrl')}>
            <input
              readOnly
              value={origin ? `${origin}${webhook.path}` : webhook.path}
              dir="ltr"
              data-testid="inspector-webhook-url"
            />
          </Field>
          <Field label={t('inspector.webhookSecret')}>
            <input readOnly value={webhook.secret} dir="ltr" type="password" />
          </Field>
          <p className={styles.quiet}>{t('inspector.webhookHow')}</p>
        </>
      ) : (
        <>
          <p className={styles.quiet}>{t('inspector.webhookNone')}</p>
          <button
            type="button"
            className={styles.secondary}
            disabled={isMaking}
            onClick={() =>
              start(async () => {
                const made = await provisionWebhook(automationId);
                setFailed(made === null);
                if (made) setWebhook(made);
              })
            }
            data-testid="inspector-webhook-make"
          >
            {t('inspector.webhookMake')}
          </button>
          {failed ? <p className={styles.problem}>{t('inspector.webhookFailed')}</p> : null}
        </>
      );
    default:
      return <p className={styles.quiet}>{t('inspector.triggerAsIs')}</p>;
  }
}

/**
 * The hand_to_ai step's "when the employee hands over to a person" (Omer,
 * 29.11): who gets the conversation, and an optional first message to the
 * customer in that person's name. The shape and its rules: handover-section.ts.
 */
function HandoverSection({
  value,
  onChange,
  members,
  teams,
  hours,
  handled = [],
}: {
  /** The trigger's accounts one person handles: who a hand-over there goes to. */
  readonly handled?: readonly HandledAccount[];
  readonly value: unknown;
  readonly onChange: (handover: unknown) => void;
  readonly members: readonly Named[] | null;
  readonly teams: readonly Named[] | null;
  readonly hours: { readonly configured: boolean; readonly aiSilent: boolean } | null;
}) {
  const t = useTranslations('automations');
  const h = readHandover(value);
  const choice = assignChoiceOf(h);
  const message = h.firstMessage;
  const problem = firstMessageProblem(h);
  const line = h.handoverMessage ?? '';
  const lineProblem = handoverMessageProblem(h);
  return (
    <section className={styles.field} data-testid="inspector-handover">
      <span className={styles.fieldLabel}>{t('inspector.handover.title')}</span>
      <div
        className={styles.checks}
        role="radiogroup"
        aria-label={t('inspector.handover.who')}
        data-testid="inspector-handover-who"
      >
        <span className={styles.fieldLabel}>{t('inspector.handover.who')}</span>
        {ASSIGN_CHOICES.map((option) => (
          <label key={option} className={styles.check}>
            <input
              type="radio"
              name="handover-who"
              checked={choice === option}
              onChange={() => onChange(withAssignChoice(h, option))}
              data-testid={`inspector-handover-who-${option}`}
            />
            {t(`inspector.handover.option.${option}`)}
          </label>
        ))}
      </div>
      {/* A handled account's person wins for who gets it (Backend); said beside the choice. */}
      {handled.map((account) => (
        <p
          key={account.id}
          className={styles.quiet}
          data-testid={`inspector-handover-handled-${account.id}`}
        >
          {t.rich(
            account.channel === 'WHATSAPP'
              ? 'inspector.handover.handledNumber'
              : 'inspector.handover.handledAccount',
            {
              account: () => (
                <bdi dir={account.channel === 'WHATSAPP' ? 'ltr' : 'auto'}>{account.name}</bdi>
              ),
              person: () => <bdi dir="auto">{account.person}</bdi>,
            },
          )}
        </p>
      ))}
      {choice === 'none' || choice === 'department' ? (
        <p className={styles.quiet} data-testid="inspector-handover-hint">
          {t(`inspector.handover.hint.${choice}`)}
        </p>
      ) : null}
      {h.assign?.kind === 'user' ? (
        <Pick
          label={t('inspector.handover.person')}
          value={h.assign.userId}
          options={members}
          onChange={(userId) => onChange(withPerson(h, userId))}
          testid="inspector-handover-person"
        />
      ) : null}
      {h.assign?.kind === 'department' ? (
        <Pick
          label={t('inspector.handover.department')}
          value={h.assign.departmentId}
          options={teams}
          onChange={(departmentId) => onChange(withDepartment(h, departmentId))}
          testid="inspector-handover-department"
        />
      ) : null}

      <div
        className={styles.checks}
        role="radiogroup"
        aria-label={t('inspector.handover.outsideHours.title')}
        data-testid="inspector-handover-outside"
      >
        <span className={styles.fieldLabel}>{t('inspector.handover.outsideHours.title')}</span>
        {OUTSIDE_HOURS.map((option) => (
          <label key={option} className={styles.check}>
            <input
              type="radio"
              name="handover-outside"
              checked={outsideHoursOf(h) === option}
              onChange={() => onChange(withOutsideHours(h, option))}
              data-testid={`inspector-handover-outside-${option}`}
            />
            {t(`inspector.handover.outsideHours.option.${option}`)}
          </label>
        ))}
      </div>
      {/* Why it might not apply here: the AI is silent when closed, or no hours are set (Backend). */}
      {hours?.aiSilent ? (
        <p className={styles.quiet} data-testid="inspector-handover-outside-note">
          {t('inspector.handover.outsideHours.silent')}
        </p>
      ) : hours && !hours.configured ? (
        <p className={styles.quiet} data-testid="inspector-handover-outside-note">
          {t('inspector.handover.outsideHours.noHours')}
        </p>
      ) : null}
      <p className={styles.quiet} data-testid="inspector-handover-outside-hint">
        {t.rich('inspector.handover.outsideHours.hint', {
          link: (chunks) => (
            <Link href="/settings/workspace" data-testid="inspector-handover-hours-link">
              {chunks}
            </Link>
          ),
        })}
      </p>

      {/* The line at the moment of the hand-over (Omer, 29.11): empty is today's. */}
      <label className={styles.fieldLabel} htmlFor="inspector-handover-line">
        {t('inspector.handover.line.title')}
      </label>
      <MessageBox
        id="inspector-handover-line"
        value={line}
        minLines={2}
        maxLength={MAX_HANDOVER_MESSAGE}
        dir="auto"
        onChange={(e) => onChange(withHandoverMessage(h, e.target.value))}
        data-testid="inspector-handover-line"
      />
      <span className={styles.quiet} data-testid="inspector-handover-line-count">
        {t('inspector.handover.count', { count: line.trim().length, max: MAX_HANDOVER_MESSAGE })}
      </span>
      <p className={styles.quiet} data-testid="inspector-handover-line-hint">
        {line.trim() === ''
          ? t('inspector.handover.line.empty')
          : t('inspector.handover.line.outsideHours')}
      </p>
      {lineProblem ? (
        <p className={styles.problem} role="alert" data-testid="inspector-handover-line-problem">
          {t('inspector.handover.tooLong', { max: MAX_HANDOVER_MESSAGE })}
        </p>
      ) : null}

      <label className={styles.check}>
        <input
          type="checkbox"
          checked={message?.enabled === true}
          onChange={(e) => onChange(withFirstMessage(h, e.target.checked, message?.text ?? ''))}
          data-testid="inspector-handover-message-on"
        />
        {t('inspector.handover.firstMessage')}
      </label>
      {message?.enabled ? (
        <>
          <MessageBox
            value={message.text}
            maxLength={MAX_HANDOVER_TEXT}
            dir="auto"
            aria-label={t('inspector.handover.firstMessage')}
            onChange={(e) => onChange(withFirstMessage(h, true, e.target.value))}
            data-testid="inspector-handover-text"
          />
          <span className={styles.quiet} data-testid="inspector-handover-count">
            {t('inspector.handover.count', {
              count: message.text.length,
              max: MAX_HANDOVER_TEXT,
            })}
          </span>
          <AssigneeWords
            text={message.text}
            onChange={(text) => onChange(withFirstMessage(h, true, text))}
            hint={false}
          />
          <p className={styles.quiet} data-testid="inspector-handover-only-person">
            {choice === 'none'
              ? t('inspector.handover.noSender')
              : t('inspector.handover.onlyPerson')}
          </p>
          {problem ? (
            <p className={styles.problem} role="alert" data-testid="inspector-handover-problem">
              {t(`inspector.handover.${problem}`, { max: MAX_HANDOVER_TEXT })}
            </p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

/** What a buttons step may hold on the channels its trigger can reach (A7, Backend). */
export function buttonRules(trigger: Trigger | undefined): {
  /** WhatsApp is not ruled out: up to 3 replies, or one link alone. */
  readonly whatsapp: boolean;
  /** Instagram or Messenger: up to 3, replies and links together. */
  readonly meta: boolean;
  /**
   * A comment automation on Instagram alone (Backend, 15.12): the first
   * message to the comment holds up to 3 buttons, replies and links
   * together. On any other comment automation a link is refused
   * (`url_buttons_not_supported`): Messenger's private reply has none.
   */
  readonly commentInstagram: boolean;
  /** A link button can go at all: WhatsApp, Instagram or Messenger; in a comment automation, Instagram alone. */
  readonly links: boolean;
} {
  const named = strs(trigger?.config.channels);
  const type = trigger?.type ?? '';
  const reach = named.length > 0 ? named : (CHANNELS_OF[type] ?? TRIGGER_CHANNELS);
  const whatsapp = reach.includes('WHATSAPP');
  const meta = reach.includes('INSTAGRAM') || reach.includes('MESSENGER');
  const comment = type === 'comment_received';
  const commentInstagram = comment && named.length === 1 && named[0] === 'INSTAGRAM';
  return {
    whatsapp,
    meta,
    commentInstagram,
    links: (whatsapp || meta) && (!comment || commentInstagram),
  };
}

const HTTPS = /^https:\/\/[^\s/$.?#].[^\s]*$/i;

/**
 * ★★ A5/A7 (Omer, 01.12; Backend 7ce4bb3f, 3d364b64): a buttons step's
 * buttons. Each is a reply (its own branch on the canvas) or a link (opens
 * it; Meta sends no tap, so no branch). The limits of every channel the
 * trigger can reach are said, and broken ones are said at the button - the
 * route refuses them on publish too. While it waits for a tap: a set time,
 * after which "No reply" is a branch of its own.
 *
 * A step with a plain line on (every existing one, to a "wait for reply")
 * keeps that shape and says so: its branches are on the wait. Anything that
 * would drop a branch with steps on it (a button removed, made a link, the
 * wait cleared) asks first, naming how many steps go with it.
 */
function ButtonsEditor({
  node,
  graph,
  onGraph,
  trigger,
}: {
  readonly node: AutomationNode;
  readonly graph: Graph;
  readonly onGraph: (graph: Graph) => void;
  readonly trigger?: Trigger;
}) {
  const t = useTranslations('automations');
  const [pending, setPending] = useState<{ readonly graph: Graph; readonly lost: number } | null>(
    null,
  );
  const buttons = buttonsOf(node);
  const rules = buttonRules(trigger);
  const legacy = outputsOf(node, graph).join() === 'next';
  const links = buttons.filter((b) => b.type === 'url');
  const replies = buttons.filter((b) => b.type !== 'url');
  const minutes = typeof node.data.timeoutMinutes === 'number' ? node.data.timeoutMinutes : 0;

  const change = (patch: Parameters<typeof withButtonStep>[2]) => {
    const made = withButtonStep(graph, node.id, patch);
    if (made.lost > 0) setPending(made);
    else {
      setPending(null);
      onGraph(made.graph);
    }
  };
  const replace = (id: string, next: Partial<StepButton>) =>
    change({ buttons: buttons.map((b) => (b.id === id ? { ...b, ...next } : b)) });

  return (
    <>
      <span className={styles.fieldLabel}>{t('inspector.buttons', { max: LIMITS.buttons })}</span>
      {buttons.map((b, i) => {
        const isLink = b.type === 'url';
        const badUrl = isLink && (b.url ?? '').trim() !== '' && !HTTPS.test((b.url ?? '').trim());
        return (
          <div key={b.id} className={styles.buttonRow} data-testid={`inspector-button-${i}`}>
            {/* ★ Omer, 15.12: what a button is shows on it; it is chosen when it is added. */}
            <span
              className={isLink ? styles.buttonKindLink : styles.buttonKind}
              data-testid={`inspector-button-kind-${i}`}
            >
              {isLink ? <Link2 size={12} aria-hidden="true" /> : null}
              {t(`inspector.buttonKind.${isLink ? 'url' : 'reply'}`)}
            </span>
            <span className={styles.option}>
              <input
                value={b.title ?? ''}
                maxLength={LIMITS.buttonTitle}
                aria-label={t('inspector.optionTitle', { n: i + 1 })}
                onChange={(e) => replace(b.id, { title: e.target.value })}
                dir="auto"
                data-testid={`inspector-option-${i}`}
              />
              <button
                type="button"
                className={styles.iconButton}
                onClick={() => change({ buttons: buttons.filter((x) => x.id !== b.id) })}
                aria-label={t('inspector.removeOption', { n: i + 1 })}
                data-testid={`inspector-button-remove-${i}`}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </span>
            {isLink ? (
              <label className={styles.buttonUrl}>
                <span className={styles.fieldLabel}>{t('inspector.buttonUrl')}</span>
                <input
                  value={b.url ?? ''}
                  placeholder="https://"
                  dir="ltr"
                  inputMode="url"
                  aria-invalid={badUrl || undefined}
                  onChange={(e) => replace(b.id, { url: e.target.value })}
                  data-testid={`inspector-button-url-${i}`}
                />
              </label>
            ) : null}
            <span
              className={badUrl ? styles.buttonProblem : styles.quiet}
              data-testid={`inspector-button-note-${i}`}
            >
              {badUrl
                ? t('inspector.buttonRules.badUrl')
                : isLink
                  ? t('inspector.buttonRules.linkNoBranch')
                  : legacy
                    ? t('inspector.newBranch')
                    : t('inspector.buttonRules.ownBranch')}
            </span>
          </div>
        );
      })}
      {/* ★ Omer, 15.12: two ways to add, so a link is never hidden in a select. */}
      <span className={styles.addButtons}>
        {(['reply', ...(rules.links ? (['url'] as const) : [])] as const).map((kind) => (
          <button
            key={kind}
            type="button"
            className={styles.textButton}
            disabled={buttons.length >= LIMITS.buttons}
            title={
              buttons.length >= LIMITS.buttons
                ? t('inspector.atMost', { max: LIMITS.buttons })
                : undefined
            }
            onClick={() =>
              change({
                buttons: [
                  ...buttons,
                  kind === 'url'
                    ? { id: crypto.randomUUID(), type: 'url', title: '', url: '' }
                    : { id: crypto.randomUUID(), type: 'reply', title: '' },
                ],
              })
            }
            data-testid={kind === 'url' ? 'inspector-add-link' : 'inspector-add-option'}
          >
            {t(kind === 'url' ? 'inspector.addLinkButton' : 'inspector.addReplyButton')}
          </button>
        ))}
      </span>

      {/* A7: what each channel the trigger reaches allows, then what breaks it here. */}
      <ul className={styles.buttonRules} data-testid="inspector-button-rules">
        {rules.whatsapp ? <li>{t('inspector.buttonRules.whatsapp')}</li> : null}
        {rules.commentInstagram ? (
          <li>{t('inspector.buttonRules.commentInstagram')}</li>
        ) : rules.meta ? (
          <li>{t('inspector.buttonRules.meta')}</li>
        ) : null}
        {!rules.links ? <li>{t('inspector.buttonRules.noLinks')}</li> : null}
      </ul>
      {!rules.links && links.length > 0 ? (
        <p className={styles.buttonProblem} role="alert" data-testid="inspector-button-problem">
          {t('inspector.buttonRules.noLinks')}
        </p>
      ) : rules.whatsapp && links.length > 1 ? (
        <p className={styles.buttonProblem} role="alert" data-testid="inspector-button-problem">
          {t('inspector.buttonRules.oneLink')}
        </p>
      ) : rules.whatsapp && links.length > 0 && replies.length > 0 ? (
        <p className={styles.buttonProblem} role="alert" data-testid="inspector-button-problem">
          {t('inspector.buttonRules.linkAlone')}
        </p>
      ) : null}

      {legacy ? (
        <p className={styles.quiet} data-testid="inspector-buttons-legacy">
          {t('inspector.buttonRules.legacy')}
        </p>
      ) : (
        <Duration
          label={t('inspector.buttonRules.waitUpTo')}
          ms={minutes * UNITS.minutes}
          onChange={(ms) => {
            const next = Math.round(ms / UNITS.minutes);
            change({ timeoutMinutes: next > 0 ? Math.min(next, 7 * 24 * 60) : undefined });
          }}
          testid="inspector-button-timeout"
        />
      )}
      {!legacy && minutes === 0 ? (
        <p className={styles.quiet} data-testid="inspector-button-timeout-note">
          {t('inspector.buttonRules.noTimeout')}
        </p>
      ) : null}

      {pending ? (
        <div className={styles.confirm} role="alert" data-testid="inspector-button-confirm">
          <p>{t('inspector.buttonRules.dropBranch', { count: pending.lost })}</p>
          <span className={styles.confirmActions}>
            <button type="button" className={styles.secondary} onClick={() => setPending(null)}>
              {t('inspector.keep')}
            </button>
            <button
              type="button"
              className={styles.danger}
              onClick={() => {
                onGraph(pending.graph);
                setPending(null);
              }}
              data-testid="inspector-button-confirm-yes"
            >
              {t('inspector.remove')}
            </button>
          </span>
        </div>
      ) : null}
    </>
  );
}
