'use client';

import { SquarePen, X } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';

import { fillTemplate } from '@/api/contracts/inbox';
import {
  EMAIL_CHANNELS,
  OUTBOUND_BODY_MAX,
  OUTBOUND_SUBJECT_MAX,
  SEARCH_MIN,
  healthNoteOf,
  sendableAs,
  typedAddress,
  type PersonHit,
  type ReachOption,
  type ReachTemplate,
} from '@/api/contracts/outbound';
import { ChannelMark } from '@/design-system/brand/channel-marks';
import { Button } from '@/design-system/primitives/button/Button';
import { Input } from '@/design-system/primitives/input/Input';
import {
  Dialog,
  DialogContent,
  Sheet,
  SheetClose,
  SheetContent,
} from '@/design-system/primitives/overlay/Dialog';
import { UserText } from '@/design-system/primitives/text/UserText';
import { Link, useRouter } from '@/i18n/navigation';
import { ltr } from '@/lib/bidi';
import { typedDir } from '@/lib/typed-dir';

import { initials } from './initials';
import {
  reachForAddress,
  readEmailTemplateOn,
  readReach,
  searchCustomers,
  startConversation,
  type AddressReachResult,
  type ReachResult,
  type SearchResult,
  type Draft,
  type StartRefusal,
  type UnreadAccount,
} from './outbound-actions';
import { prefillValue } from './reply-window';

import inbox from './Inbox.module.css';
import styles from './NewMessage.module.css';

/** How long typing rests before the search is asked. */
export const SEARCH_REST_MS = 250;

/** A window the server moved while the sheet was open: re-read, never resend. */
const WINDOW_MOVED: readonly StartRefusal[] = [
  'template_required',
  'window_closed',
  'human_agent_closed',
];
/** The number's health moved while the sheet was open: said as itself, and re-read (night item 1). */
const HEALTH_MOVED: readonly StartRefusal[] = ['number_blocked', 'payment_issue'];

const keyOf = (option: ReachOption) =>
  `${option.contactId ?? 'new'}|${option.channelAccountId ?? ''}`;

/** Who the message is to: a customer found, or a number or address typed. */
type To =
  | { readonly kind: 'person'; readonly person: PersonHit }
  | { readonly kind: 'address'; readonly address: string };

const keyOfTo = (to: To) => (to.kind === 'person' ? to.person.id : `address:${to.address}`);

/** The option to write on when the person has not chosen: the only one that can take a message. */
export function defaultOption(options: readonly ReachOption[]): ReachOption | null {
  const open = options.filter((option) => sendableAs(option) !== null);
  return open.length === 1 ? open[0]! : null;
}

/**
 * "New message" in the inbox: find a customer you already have, choose where to write, write, send.
 * A successful send opens the conversation.
 *
 * ⚠⚠ SEND IS A REAL MESSAGE TO A REAL PERSON, on the business's own WhatsApp, email, Instagram or
 *    Messenger. Only a press sends; the tests mock `outbound-actions`.
 */
export function NewMessage() {
  const t = useTranslations('inbox.newMessage');
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className={styles.trigger}
        data-testid="new-message"
        data-tour="inbox-new"
        aria-label={t('open')}
        title={t('open')}
        onClick={() => setOpen(true)}
      >
        <SquarePen size={16} aria-hidden />
      </button>
      {/* Mounted only while open: every opening starts from an empty draft. */}
      {open ? <NewMessageSheet onClose={() => setOpen(false)} /> : null}
    </>
  );
}

export function NewMessageSheet({
  onClose,
  openPhone = false,
}: {
  readonly onClose: () => void;
  /** Opened from the phone app (`/m`): a send opens the conversation there. */
  readonly openPhone?: boolean;
}) {
  const t = useTranslations('inbox.newMessage');
  const tc = useTranslations('common');
  const router = useRouter();
  const [to, setTo] = useState<To | null>(null);
  const [sent, setSent] = useState(false);

  const body = (
    <div className={styles.sheet}>
      {to === null ? (
        <FindCustomer onPick={setTo} />
      ) : (
        <>
          <Chosen to={to} onChange={() => setTo(null)} disabled={sent} />
          <Write
            key={keyOfTo(to)}
            to={to}
            onCancel={onClose}
            onSending={setSent}
            onSent={(conversationId) => {
              onClose();
              if (openPhone) {
                router.push(`/m/inbox/${encodeURIComponent(conversationId)}` as '/m/inbox');
              } else {
                router.push({ pathname: '/inbox', query: { c: conversationId } });
              }
            }}
          />
        </>
      )}
    </div>
  );
  // The phone app's own sheet, from the bottom edge, as its other sheets (New outreach; Supervisor 09.12).
  if (openPhone) {
    return (
      <Sheet open onOpenChange={(next) => (next ? null : onClose())}>
        <SheetContent title={t('title')} data-testid="new-message-sheet" data-variant="phone">
          {/* A way out from the first step on, before anyone is chosen (Mobile, dev 10.12). */}
          <SheetClose
            className={styles.phoneClose}
            aria-label={tc('actions.close')}
            data-testid="new-message-close"
          >
            <X size={20} aria-hidden="true" />
          </SheetClose>
          <p className={styles.phoneLede}>{t('description')}</p>
          {body}
        </SheetContent>
      </Sheet>
    );
  }
  return (
    <Dialog open onOpenChange={(next) => (next ? null : onClose())}>
      <DialogContent
        title={t('title')}
        description={t('description')}
        data-testid="new-message-sheet"
      >
        {body}
      </DialogContent>
    </Dialog>
  );
}

function FindCustomer({ onPick }: { readonly onPick: (to: To) => void }) {
  const t = useTranslations('inbox.newMessage');
  const [q, setQ] = useState('');
  const [answer, setAnswer] = useState<{
    readonly q: string;
    readonly result: SearchResult;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const words = q.trim();

  useEffect(() => {
    if (words.length < SEARCH_MIN) return;
    let live = true;
    const timer = setTimeout(() => {
      void searchCustomers(words)
        .catch((): SearchResult => ({ ok: false }))
        .then((result) => {
          if (live) setAnswer({ q: words, result });
        });
    }, SEARCH_REST_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [words, attempt]);

  // Only the answer to what is typed now: an older answer is never shown as this one.
  const result = words.length < SEARCH_MIN ? null : answer?.q === words ? answer.result : 'asking';
  // A number or an email address can be written to as typed, found or not.
  const typed = typedAddress(words) !== null;

  return (
    <div className={styles.step}>
      <Input
        label={t('searchLabel')}
        hint={t('searchHint')}
        value={q}
        dir={typedDir(q)}
        autoFocus
        autoComplete="off"
        data-testid="new-message-search"
        onChange={(event) => setQ(event.target.value)}
      />
      {result === null ? null : result === 'asking' ? (
        <p className={inbox.composerNote} role="status" data-testid="new-message-searching">
          {t('searching')}
        </p>
      ) : !result.ok ? (
        <p className={inbox.composerProblem} role="alert" data-testid="new-message-search-failed">
          {t('searchFailed')}{' '}
          <button
            type="button"
            className={inbox.composerChip}
            onClick={() => setAttempt((n) => n + 1)}
          >
            {t('retry')}
          </button>
        </p>
      ) : result.people.length === 0 ? (
        <p className={inbox.composerNote} role="status" data-testid="new-message-none">
          {t('noneFound')}
        </p>
      ) : (
        <>
          <ul className={styles.people} data-testid="new-message-people">
            {result.people.map((hit) => (
              <li key={hit.id}>
                <button
                  type="button"
                  className={styles.person}
                  data-testid={`new-message-person-${hit.id}`}
                  onClick={() => onPick({ kind: 'person', person: hit })}
                >
                  <Who person={hit} />
                </button>
              </li>
            ))}
          </ul>
          {result.more ? (
            <p className={inbox.composerNote} data-testid="new-message-more">
              {t('more')}
            </p>
          ) : null}
        </>
      )}
      {typed ? (
        <button
          type="button"
          className={styles.person}
          data-testid="new-message-address"
          onClick={() => onPick({ kind: 'address', address: words })}
        >
          <span className={styles.avatar} aria-hidden>
            +
          </span>
          <span className={styles.personText}>
            <span className={styles.personName}>{t('writeTo', { address: ltr(words) })}</span>
          </span>
        </button>
      ) : null}
    </div>
  );
}

/** A name, or the phone or address that stands for one; and the channels they are on. */
function Who({ person }: { readonly person: PersonHit }) {
  const line = [person.phone ? ltr(person.phone) : null, person.email].filter(Boolean).join(' · ');
  const shown = person.displayName ?? (person.phone ? ltr(person.phone) : person.email) ?? '';
  return (
    <>
      <span className={styles.avatar} aria-hidden>
        {initials(person.displayName)}
      </span>
      <span className={styles.personText}>
        <span className={styles.personName}>
          <UserText>{shown}</UserText>
        </span>
        {line && line !== shown ? (
          <span className={styles.personLine}>
            <UserText>{line}</UserText>
          </span>
        ) : null}
      </span>
      <span className={styles.marks}>
        {[...new Set(person.channels.map((row) => row.channel))].map((channel) => (
          <ChannelMark key={channel} channel={channel} size={14} decorative />
        ))}
      </span>
    </>
  );
}

function Chosen({
  to,
  onChange,
  disabled,
}: {
  readonly to: To;
  readonly onChange: () => void;
  readonly disabled: boolean;
}) {
  const t = useTranslations('inbox.newMessage');
  return (
    <div className={styles.chosen} data-testid="new-message-chosen">
      <span className={styles.chosenLabel}>{t('searchLabel')}</span>
      <span className={styles.person} data-static="">
        {to.kind === 'person' ? (
          <Who person={to.person} />
        ) : (
          <>
            <span className={styles.avatar} aria-hidden>
              +
            </span>
            <span className={styles.personText}>
              <span className={styles.personName}>
                <UserText>{ltr(to.address)}</UserText>
              </span>
              <span className={styles.personLine}>{t('newCustomer')}</span>
            </span>
          </>
        )}
      </span>
      <button
        type="button"
        className={inbox.composerChip}
        data-testid="new-message-change"
        disabled={disabled}
        onClick={onChange}
      >
        {t('change')}
      </button>
    </div>
  );
}

function Write({
  to,
  onCancel,
  onSending,
  onSent,
}: {
  readonly to: To;
  readonly onCancel: () => void;
  readonly onSending: (sending: boolean) => void;
  readonly onSent: (conversationId: string) => void;
}) {
  const t = useTranslations('inbox.newMessage');
  const tt = useTranslations('inbox.composer.template');
  const [attempt, setAttempt] = useState(0);
  const [reach, setReach] = useState<{
    readonly attempt: number;
    readonly result: ReachResult | AddressReachResult;
  } | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [body, setBody] = useState('');
  const [subject, setSubject] = useState('');
  const [newThread, setNewThread] = useState(false);
  const [templateId, setTemplateId] = useState<string | null>(null);
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const [sending, setSending] = useState(false);
  const [refusal, setRefusal] = useState<StartRefusal | null>(null);
  const [request, setRequest] = useState<{ readonly key: string; readonly id: string } | null>(
    null,
  );

  // A found customer: their first contact row (reach reads the person's every row). Typed: the address.
  const byContact = to.kind === 'person';
  const target = to.kind === 'person' ? to.person.channels[0]!.contactId : to.address;
  const typed = to.kind === 'address' ? typedAddress(to.address) : null;
  useEffect(() => {
    let live = true;
    const read: Promise<ReachResult | AddressReachResult> = byContact
      ? readReach(target)
      : reachForAddress(target);
    void read
      .catch((): ReachResult => ({ ok: false, reason: 'failed' }))
      .then((result) => {
        if (live) setReach({ attempt, result });
      });
    return () => {
      live = false;
    };
  }, [byContact, target, attempt]);

  const result = reach?.attempt === attempt ? reach.result : null;
  const options = result?.ok ? result.options : [];
  // Only a typed address's read carries them; a customer's reach reads one contact's accounts.
  const unread: readonly UnreadAccount[] =
    result?.ok && 'unread' in result ? (result as AddressReachResult & { ok: true }).unread : [];
  const option =
    options.find((each) => keyOf(each) === picked && sendableAs(each) !== null) ??
    defaultOption(options);
  const kind = option ? sendableAs(option) : null;
  const shown = option?.templates.filter((each) => each.body !== null) ?? [];
  const template =
    kind === 'template' ? (shown.find((each) => each.id === templateId) ?? null) : null;
  // An email to someone with an open email conversation: continue it, or start a new thread.
  const threadChoice =
    kind === 'text' &&
    option!.openConversationId !== null &&
    (EMAIL_CHANNELS as readonly string[]).includes(option!.channel);
  const freshThread = threadChoice && newThread;
  const askSubject =
    kind === 'text' &&
    ((option!.needsSubject && option!.openConversationId === null) || freshThread);

  const edit = () => setRefusal(null);
  const choose = (next: ReachOption) => {
    setPicked(keyOf(next));
    setNewThread(false);
    setTemplateId(null);
    setRefusal(null);
  };
  const chooseTemplate = (next: ReachTemplate) => {
    setTemplateId(next.id);
    setRefusal(null);
    setValues(
      Object.fromEntries(
        next.placeholders.map(
          (p) =>
            [p.key, prefillValue(p, to.kind === 'person' ? to.person.displayName : null)] as const,
        ),
      ),
    );
  };

  const draft = (): Draft | null => {
    if (!option?.channelAccountId) return null;
    // A typed address the server found as a contact is sent by that contact; else by the address.
    const base =
      option.contactId !== null
        ? { contactId: option.contactId, channelAccountId: option.channelAccountId }
        : to.kind === 'address'
          ? { address: to.address, channelAccountId: option.channelAccountId }
          : null;
    if (base === null) return null;
    // Nothing to send until it is all written: the words, a new email's subject, every variable.
    if (kind === 'text') {
      if (!body.trim() || (askSubject && !subject.trim())) return null;
      return {
        ...base,
        kind: 'text',
        body,
        subject: askSubject ? subject : null,
        ...(freshThread ? { newThread: true as const } : {}),
      };
    }
    if (kind === 'template' && template) {
      if (template.placeholders.some((p) => !values[p.key]?.trim())) return null;
      return { ...base, kind: 'template', templateId: template.id, variables: values };
    }
    return null;
  };

  const send = () => {
    const next = draft();
    if (next === null || sending) return;
    // The same draft keeps its id, so a second press - or a retry after a cut - sends once.
    const key = JSON.stringify(next);
    const id = request?.key === key ? request.id : crypto.randomUUID();
    setRequest({ key, id });
    setSending(true);
    onSending(true);
    setRefusal(null);
    void startConversation({ ...next, requestId: id })
      .catch((): Awaited<ReturnType<typeof startConversation>> => ({ ok: false, reason: 'failed' }))
      .then((outcome) => {
        if (outcome.ok) {
          onSent(outcome.conversationId);
          return;
        }
        setRefusal(outcome.reason);
        if (WINDOW_MOVED.includes(outcome.reason) || HEALTH_MOVED.includes(outcome.reason)) {
          setAttempt((n) => n + 1);
        }
      })
      .finally(() => {
        setSending(false);
        onSending(false);
      });
  };

  return (
    <div className={styles.step}>
      <p className={styles.stepLabel}>{t('where')}</p>
      {result === null ? (
        <p className={inbox.composerNote} role="status" data-testid="new-message-reach-loading">
          {t('reachLoading')}
        </p>
      ) : !result.ok ? (
        <p className={inbox.composerProblem} role="alert" data-testid="new-message-reach-failed">
          {result.reason === 'forbidden'
            ? t('reachForbidden')
            : result.reason === 'not_found'
              ? t('reachGone')
              : result.reason === 'invalid'
                ? typed === 'email'
                  ? t('addressInvalidEmail')
                  : t('addressInvalidPhone', { example: ltr('+972 50 123 4567') })
                : result.reason === 'no_account'
                  ? t('addressNoAccount')
                  : t('reachFailed')}{' '}
          {result.reason === 'failed' ? (
            <button
              type="button"
              className={inbox.composerChip}
              onClick={() => setAttempt((n) => n + 1)}
            >
              {t('retry')}
            </button>
          ) : null}
        </p>
      ) : options.length === 0 && unread.length === 0 ? (
        <p className={inbox.composerNote} role="status" data-testid="new-message-reach-none">
          {t('reachNone')}
        </p>
      ) : (
        <ul className={styles.options} data-testid="new-message-options">
          {options.map((each) => (
            <li key={keyOf(each)}>
              <OptionRow
                option={each}
                chosen={option !== null && keyOf(option) === keyOf(each)}
                disabled={sending}
                onChoose={() => choose(each)}
              />
            </li>
          ))}
          {/*
            ★ An account that could not be checked is still listed, disabled, with why (night item
              1c): two numbers on the screen, never one with the other silently gone.
          */}
          {unread.map((each) => (
            <li key={`unread|${each.channelAccountId}`}>
              <UnreadRow account={each} />
            </li>
          ))}
        </ul>
      )}

      {unread.some((each) => each.reason === 'failed') ? (
        <button
          type="button"
          className={inbox.composerChip}
          data-testid="new-message-unread-retry"
          disabled={sending}
          onClick={() => setAttempt((n) => n + 1)}
        >
          {t('retry')}
        </button>
      ) : null}

      {option ? <ChosenNotes option={option} /> : null}

      {kind === 'text' ? (
        <div className={styles.fields}>
          {threadChoice ? (
            <div className={styles.threadChoice}>
              <input
                id="new-message-new-thread"
                type="checkbox"
                checked={newThread}
                disabled={sending}
                data-testid="new-message-new-thread"
                aria-describedby="new-message-new-thread-hint"
                onChange={(event) => {
                  setNewThread(event.target.checked);
                  edit();
                }}
              />
              <span>
                <label htmlFor="new-message-new-thread" className={styles.threadTitle}>
                  {t('newThread.label')}
                </label>
                <span id="new-message-new-thread-hint" className={styles.threadHint}>
                  {t('newThread.hint')}
                </span>
              </span>
            </div>
          ) : null}
          {askSubject ? (
            <Input
              label={t('subject')}
              value={subject}
              dir={typedDir(subject)}
              maxLength={OUTBOUND_SUBJECT_MAX}
              disabled={sending}
              data-testid="new-message-subject"
              onChange={(event) => {
                setSubject(event.target.value);
                edit();
              }}
            />
          ) : null}
          <label className={styles.label} htmlFor="new-message-body">
            {t('body')}
          </label>
          <textarea
            id="new-message-body"
            className={styles.body}
            value={body}
            dir={typedDir(body)}
            rows={5}
            maxLength={OUTBOUND_BODY_MAX}
            disabled={sending}
            data-testid="new-message-body"
            onChange={(event) => {
              setBody(event.target.value);
              edit();
            }}
          />
        </div>
      ) : kind === 'template' ? (
        shown.length === 0 ? (
          <p className={inbox.composerNote} data-testid="new-message-templates-unshown">
            {option!.templates.length > 0 ? t('templatesUnshown') : tt('none')}
          </p>
        ) : (
          <div className={styles.fields}>
            <p className={styles.stepLabel}>{tt('title')}</p>
            <ul className={inbox.templateList} data-testid="new-message-templates">
              {shown.map((each) => (
                <li key={each.id}>
                  <button
                    type="button"
                    className={inbox.composerChip}
                    data-testid={`new-message-template-${each.id}`}
                    aria-pressed={template?.id === each.id}
                    disabled={sending}
                    onClick={() => chooseTemplate(each)}
                  >
                    <UserText>{each.name}</UserText>
                    {each.language ? ` · ${each.language}` : null}
                  </button>
                </li>
              ))}
            </ul>
            {template === null ? null : (
              <>
                <p className={inbox.templatePreviewLabel}>{tt('preview')}</p>
                <p className={inbox.templatePreview} data-testid="new-message-template-preview">
                  {template.headerType === 'TEXT' && template.headerContent ? (
                    <>
                      <strong>
                        <UserText>{fillTemplate(template.headerContent, values)}</UserText>
                      </strong>
                      {'\n'}
                    </>
                  ) : null}
                  <UserText>{fillTemplate(template.body ?? '', values)}</UserText>
                  {template.footer ? (
                    <span className={inbox.templateFooter}>
                      <UserText>{template.footer}</UserText>
                    </span>
                  ) : null}
                </p>
                {template.placeholders.map((p) => (
                  <label key={p.key} className={inbox.templateField}>
                    <span>{tt('field', { key: p.key })}</span>
                    <input
                      type="text"
                      dir={typedDir(values[p.key] ?? '')}
                      data-testid={`new-message-var-${p.key}`}
                      value={values[p.key] ?? ''}
                      disabled={sending}
                      onChange={(event) => {
                        const value = event.target.value;
                        setValues((now) => ({ ...now, [p.key]: value }));
                        edit();
                      }}
                    />
                  </label>
                ))}
              </>
            )}
          </div>
        )
      ) : null}

      {kind !== null && option?.openConversationId === null ? (
        <p className={inbox.composerNote} data-testid="new-message-owned">
          {t('owned')}
        </p>
      ) : null}

      {refusal ? (
        <p className={inbox.composerProblem} role="alert" data-testid="new-message-refused">
          {t(`error.${WINDOW_MOVED.includes(refusal) ? 'window' : refusal}`)}
        </p>
      ) : null}

      <div className={styles.actions}>
        <Button
          variant="ghost"
          onClick={onCancel}
          disabled={sending}
          data-testid="new-message-cancel"
        >
          {t('cancel')}
        </Button>
        <Button
          variant="primary"
          onClick={send}
          disabled={sending || draft() === null}
          data-testid="new-message-send"
        >
          {sending ? t('sending') : t('send')}
        </Button>
      </div>
    </div>
  );
}

function OptionRow({
  option,
  chosen,
  disabled,
  onChoose,
}: {
  readonly option: ReachOption;
  readonly chosen: boolean;
  readonly disabled: boolean;
  readonly onChoose: () => void;
}) {
  const t = useTranslations('inbox.newMessage');
  const names = useTranslations('channels.name');
  const format = useFormatter();
  const channel = names.has(option.channel) ? names(option.channel) : names('other');
  const can = sendableAs(option) !== null;
  const health = healthNoteOf(option);
  const until = option.window?.closesAt
    ? format.dateTime(new Date(option.window.closesAt), {
        day: 'numeric',
        month: 'long',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
    : null;
  const status =
    option.refusal === 'OPTED_OUT'
      ? t('status.optedOut')
      : option.refusal === 'BROWSER_ONLY'
        ? t('status.browserOnly')
        : option.refusal === 'NO_CONNECTED_ACCOUNT'
          ? t('status.noAccount', { channel })
          : option.refusal !== null || option.mode === null
            ? t('status.unknown')
            : option.mode === 'template_only'
              ? t('status.templateOnly')
              : option.mode === 'closed'
                ? t('status.closed', { channel })
                : until === null
                  ? null
                  : option.window?.humanAgent
                    ? t('status.humanAgentUntil', { until })
                    : t('status.freeUntil', { until });
  return (
    <button
      type="button"
      className={styles.option}
      data-testid={`new-message-option-${option.contactId ?? 'new'}-${option.channelAccountId ?? 'none'}`}
      aria-pressed={chosen}
      data-can={can ? '' : undefined}
      disabled={disabled || !can}
      onClick={onChoose}
    >
      <ChannelMark channel={option.channel} size={16} decorative />
      <span className={styles.optionText}>
        <span className={styles.optionName}>
          {channel}
          {option.accountName ? (
            <>
              {' · '}
              <UserText>{option.accountName}</UserText>
            </>
          ) : null}
        </span>
        <span className={styles.optionLine}>{t('optionTo', { address: ltr(option.address) })}</span>
        {status ? (
          <span className={styles.optionStatus} data-testid="new-message-option-status">
            {status}
          </span>
        ) : null}
        {can && option.openConversationId ? (
          <span className={styles.optionStatus}>{t('status.continues')}</span>
        ) : null}
        {health ? (
          <span
            className={styles.optionHealth}
            data-health={health}
            data-testid="new-message-option-health"
          >
            {t(`health.${health}`)}
          </span>
        ) : null}
      </span>
    </button>
  );
}

/** An account whose read failed or was refused: listed, never pressable, with the reason. */
function UnreadRow({ account }: { readonly account: UnreadAccount }) {
  const t = useTranslations('inbox.newMessage');
  const names = useTranslations('channels.name');
  const channel = names.has(account.channel) ? names(account.channel) : names('other');
  return (
    <button
      type="button"
      className={styles.option}
      data-testid={`new-message-unread-${account.channelAccountId}`}
      aria-pressed={false}
      disabled
    >
      <ChannelMark channel={account.channel} size={16} decorative />
      <span className={styles.optionText}>
        <span className={styles.optionName}>
          {channel}
          {account.accountName ? (
            <>
              {' · '}
              <UserText>{account.accountName}</UserText>
            </>
          ) : null}
        </span>
        <span className={styles.optionStatus} data-testid="new-message-unread-reason">
          {t(`unread.${account.reason}`)}
        </span>
      </span>
    </button>
  );
}

/**
 * Under the list, for the option chosen: where to look at a number with a problem, and which
 * email template a mailbox sends with (night item 1). The links sit here, not inside the option's
 * button, which cannot hold another control.
 */
function ChosenNotes({ option }: { readonly option: ReachOption }) {
  const t = useTranslations('inbox.newMessage');
  const health = healthNoteOf(option);
  const email = (EMAIL_CHANNELS as readonly string[]).includes(option.channel);
  const id = option.channelAccountId;
  const [template, setTemplate] = useState<{ readonly id: string; readonly on: boolean } | null>(
    null,
  );
  useEffect(() => {
    if (!email || id === null) return;
    let live = true;
    void readEmailTemplateOn(id)
      .catch(() => null)
      .then((on) => {
        if (live && on !== null) setTemplate({ id, on });
      });
    return () => {
      live = false;
    };
  }, [email, id]);
  const shown = template !== null && template.id === id ? template : null;
  if (!health && !shown) return null;
  return (
    <div className={styles.chosenNotes} data-testid="new-message-chosen-notes">
      {health ? (
        <p className={inbox.composerNote} data-testid="new-message-health-note">
          <Link
            prefetch={false}
            href={{ pathname: '/settings/channels', query: { panel: 'whatsapp' } }}
            data-testid="new-message-check-number"
            className={styles.noteLink}
          >
            {t('health.checkNumber')}
          </Link>
        </p>
      ) : null}
      {shown ? (
        <p className={inbox.composerNote} data-testid="new-message-email-template">
          {shown.on
            ? t('email.template', { account: option.accountName ?? '' })
            : t('email.noTemplate')}{' '}
          <Link
            prefetch={false}
            href={{ pathname: '/settings/channels', query: { panel: 'email', id: id ?? '' } }}
            data-testid="new-message-edit-template"
            className={styles.noteLink}
          >
            {t('email.edit')}
          </Link>
        </p>
      ) : null}
    </div>
  );
}
