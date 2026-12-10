'use client';

import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { ArrowUp, Camera, Image as ImageIcon, Paperclip, Plus, X } from 'lucide-react';

import { replyWindowOf, type ConversationRow, type ReplyMode } from '@/api/contracts/inbox';

import { composeDraft, type ComposeResult } from './compose-actions';
import { closeConversation, type VerbResult } from './conversation-actions';
import { closingSoon, modeOfRefusal, type WindowRefusal } from './reply-window';
import {
  readImportedReach,
  replyFromImported,
  type ImportedReach,
  type ImportedReply,
} from './imported-reply-actions';
import { TemplatePicker } from './TemplatePicker';
import { CannedMenu, cannedOptionId, type CannedLoad } from './CannedMenu';
import { listCannedReplies } from '@/features/canned-replies/actions';
import {
  filterCanned,
  insertCanned,
  slashQueryAt,
  type SlashQuery,
} from '@/features/canned-replies/slash';
import {
  FILL_COMPOSER_EVENT,
  REPLY_TO_EVENT,
  type ComposerFill,
  type ReplyTarget,
} from './reply-event';
import { COMPOSE_KINDS, type ComposeKind } from './compose-kinds';
import { sendReply, type SendResult } from './send-actions';
import { MAX_MEDIA_BYTES, sendMedia, type MediaResult } from './send-media';

/** As many as the old app took at once. */
const MAX_FILES = 5;
import { Link } from '@/i18n/navigation';

import styles from './Inbox.module.css';
import { UserText } from '@/design-system/primitives/text/UserText';

/**
 * The reply box - screen 02's last missing part.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ⚠⚠ THE ONLY CONTROL HERE WHOSE PURPOSE IS TO BE PRESSED
 * ════════════════════════════════════════════════════════════════════════════
 * Every other write in this project is something somebody might press. A
 * composer is something somebody **will** press, by design, and on the dev
 * tenant the first person to press it is one of us during a walk. Dev's WhatsApp
 * channel reaches real handsets and this platform has no undo anywhere.
 *
 * No automated run presses it. No human presses it on dev until Omer says so.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ IT NEVER SAYS "SENT"
 * ════════════════════════════════════════════════════════════════════════════
 * The route writes a row and enqueues it; delivery happens later through a path
 * the response cannot see. So the strongest true word is **queued**, and the
 * message itself reports the rest from the stream, where its `status` runs
 * `PENDING → SENT → DELIVERED` or lands on `FAILED`.
 *
 * The button says what pressing it does, in the present tense of an outward
 * action - not "Save", not "OK". A control that sends a stranger a message
 * should read like one.
 *
 * ── ENTER SENDS, SHIFT+ENTER IS A NEW LINE (Omer, 2026-10-26) ──
 * As legacy's ChatPanel did. Enter submits the form, so it goes through the
 * button's own path and its own refusals: nothing Enter sends is something the
 * button would not. While an IME is composing, Enter confirms the candidate
 * and sends nothing.
 *
 * ── AND NO OPTIMISTIC ECHO ──
 * The reply does not appear in the stream until the server has it and the page
 * has re-read. An optimistic bubble is a message on screen that may not exist
 * anywhere else, which is the same lie as "Sent" in a different costume.
 */
export function Composer({
  conversationId,
  channelName,
  accountName = null,
  channel = null,
  replyWindow = null,
  customerName = null,
  resolved = false,
  imported = false,
  variant,
}: {
  readonly conversationId: string;
  /** Already-named channel, for the sentence about where this goes. */
  readonly channelName: string | null;
  /**
   * The number or account the reply goes out from ("Gotcha"), when the
   * workspace has two or more of the channel (Omer, 2026-11-16). `null`:
   * the channel alone names it.
   */
  readonly accountName?: string | null;
  /** The channel itself (`WHATSAPP`, …): an image for Meta's is re-encoded to one they take. */
  readonly channel?: string | null;
  /** The row's window (Backend 47e376a4). Absent, null or unknown is free. */
  readonly replyWindow?: ConversationRow['replyWindow'];
  /** For a template's name variable. */
  readonly customerName?: string | null;
  /** Already closed: no "close the conversation" action. */
  readonly resolved?: boolean;
  /**
   * ★ Imported WhatsApp history (night item 2, Omer 2026-12-09): the box is the same, and a
   *   send goes out through the customer's LIVE conversation on the same number
   *   (`imported-reply`), which then opens. What may be sent comes from `imported-reach`, not
   *   the row; no files (the route takes none).
   */
  readonly imported?: boolean;
  /** The phone app's look (`/m`): a pill and a round send, no rewrite chips. */
  readonly variant?: 'phone';
}) {
  const t = useTranslations('inbox.composer');
  const tn = useTranslations('inbox.newMessage');
  const format = useFormatter();
  const router = useRouter();
  const locale = useLocale();
  const [text, setText] = useState('');
  const importedState = useImportedReach(imported ? conversationId : null);
  const importedRead = importedState.read;
  /* One id per draft: a second press of the same words is the same send (the route keeps it once). */
  const requestId = useRef<string | null>(null);
  const openLive = (id: string) => {
    // Every path carries its locale (`localePrefix: 'always'`); Next adds the base path.
    const live = encodeURIComponent(id);
    router.push(variant === 'phone' ? `/${locale}/m/inbox/${live}` : `/${locale}/inbox?c=${live}`);
  };
  /*
   * ════════════════════════════════════════════════════════════════════════
   * ★★ THE CUSTOMER-SERVICE WINDOW (B7)
   * ════════════════════════════════════════════════════════════════════════
   * The row says what may be sent now. A 409 from a send says the window
   * closed while the page was open, and wins - for this conversation, and
   * only until the row itself says something new (a re-read after the
   * customer writes again opens it). The draft is kept either way.
   */
  const server = replyWindowOf({
    replyWindow: imported ? importedWindow(importedRead) : replyWindow,
  });
  /* Imported: nothing goes until the number is read, or when it cannot take a message. */
  const importedBlocked =
    imported && (importedRead === null || !importedRead.ok || importedRead.option.refusal !== null);
  const [refused, setRefused] = useState<{
    readonly conversationId: string;
    readonly serverMode: ReplyMode;
    readonly mode: ReplyMode;
    readonly reason: WindowRefusal;
  } | null>(null);
  const refusedHere =
    refused !== null &&
    refused.conversationId === conversationId &&
    refused.serverMode === server.mode
      ? refused
      : null;
  const mode = refusedHere ? refusedHere.mode : server.mode;
  /*
   * ★ Instagram and Messenger (Backend 0e5dec6a): past the 24 hours a person
   *   may still answer for 7 days, as a person; after those, nothing goes.
   *   Said apart from the 24 hours, whose words name WhatsApp's rule.
   */
  const humanAgentOver = refusedHere
    ? refusedHere.reason === 'human_agent_closed'
    : server.reason === 'humanAgentExpired';
  const asPersonUntil = mode === 'free' && server.reason === 'humanAgent' ? server.closesAt : null;
  const locked = mode !== 'free' || importedBlocked;
  const refuse = (reason: WindowRefusal) => {
    setRefused({ conversationId, serverMode: server.mode, mode: modeOfRefusal(reason), reason });
    setResult(null);
  };
  const [picking, setPicking] = useState(false);
  const [closing, setClosing] = useState(false);
  const [closed, setClosed] = useState<VerbResult | null>(null);
  /* The minute, for "closes in ...": null on the server and the first render. */
  const minute = useSyncExternalStore(everyMinute, currentMinute, () => null);
  const soon =
    mode === 'free' && minute !== null ? closingSoon(server.closesAt, minute * 60_000) : null;
  /*
   * ★ A DRAFT IS KEPT PER CONVERSATION, so Esc can close one without losing
   *   it and opening another does not carry it there. In this tab only.
   */
  const hydrated = useSyncExternalStore(
    noSubscription,
    () => true,
    () => false,
  );
  const [draftOf, setDraftOf] = useState<string | null>(null);
  // State adjusted during render when the conversation changes - React's own
  // pattern for it - and only once hydrated, so the server and the first
  // client render agree on an empty box.
  if (hydrated && draftOf !== conversationId) {
    setDraftOf(conversationId);
    setText(readDraft(conversationId));
    setPicking(false);
    setClosed(null);
  }
  useEffect(() => {
    if (draftOf === conversationId) writeDraft(conversationId, text);
  }, [conversationId, draftOf, text]);
  /*
   * A chosen file, HELD until Send. The media route sends on upload, so
   * choosing a file must not be the moment it leaves.
   */
  const [files, setFiles] = useState<readonly File[]>([]);
  const file = files[0] ?? null;
  /* Image previews, as object URLs - made once per file, released when it goes. */
  const previews = useMemo(
    () =>
      files.map((f) =>
        f.type.startsWith('image/') && typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(f)
          : null,
      ),
    [files],
  );
  useEffect(
    () => () => {
      for (const url of previews) if (url) URL.revokeObjectURL(url);
    },
    [previews],
  );
  const [dragging, setDragging] = useState(false);
  const [result, setResult] = useState<SendResult | MediaResult | null>(null);
  /*
   * ★ WHAT THE DRAFT WAS BEFORE GOTCHA REWORKED IT. The chips replace
   *   somebody's words; without this they would be gone with no way back.
   */
  const [before, setBefore] = useState<string | null>(null);
  const [composed, setComposed] = useState<ComposeResult | null>(null);
  /* The same plain flag as `isComposing`, for the same reason - see there. */
  const [isPending, setPending] = useState(false);
  /*
   * ⚠ A PLAIN FLAG, NOT A SECOND TRANSITION. As `useTransition`, the pending
   *   state never cleared after the reworked text arrived - the field and
   *   Undo stayed disabled - because updates after an `await` are not part of
   *   the transition. Set before the call, cleared in `finally`.
   */
  const [isComposing, setComposing] = useState(false);
  const imageInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  /** The phone's "+" sheet: photos, camera, files. */
  const [attaching, setAttaching] = useState(false);
  const body = useRef<HTMLTextAreaElement>(null);
  /*
   * ★ THE MESSAGE BEING ANSWERED - 02's Reply. Set by a message's button in
   *   the stream, shown above the field, sent as `replyToMessageId`.
   */
  const [replying, setReplying] = useState<ReplyTarget | null>(null);
  /*
   * ★★ "/" OPENS THE PREPARED REPLIES (night item 4). Read once, on the first
   *   "/", and kept for the life of the box. Choosing one puts its text where
   *   the "/query" was; Send is still a press. Esc closes the list for that
   *   "/" only, and the draft stays.
   */
  const cannedListId = useId();
  const [slash, setSlash] = useState<SlashQuery | null>(null);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [canned, setCanned] = useState<CannedLoad | null>(null);
  const [cannedActive, setCannedActive] = useState(0);
  const readCanned = () => {
    setCanned({ state: 'loading' });
    void listCannedReplies()
      .catch(() => ({ ok: false }) as const)
      .then((outcome) =>
        setCanned(
          outcome.ok
            ? { state: 'ready', items: outcome.list.items, canManage: outcome.list.canManage }
            : { state: 'failed' },
        ),
      );
  };
  const trackSlash = (box: HTMLTextAreaElement) => {
    const next =
      box.selectionStart === box.selectionEnd ? slashQueryAt(box.value, box.selectionStart) : null;
    setSlash(next);
    setCannedActive(0);
    if (next === null) setDismissedAt(null);
    else if (canned === null) readCanned();
  };

  useEffect(() => {
    const onReply = (event: Event) => {
      setReplying((event as CustomEvent<ReplyTarget>).detail);
      setResult(null);
      body.current?.focus();
    };
    window.addEventListener(REPLY_TO_EVENT, onReply);
    return () => window.removeEventListener(REPLY_TO_EVENT, onReply);
  }, []);

  /*
   * The Copilot wall's "Use this", "Edit" and "Ask": the text into the box,
   * focused - never sent. Edit selects it, to be typed over; the others leave
   * the caret at the end, ready to send. After the frame, so the box holds it.
   */
  useEffect(() => {
    const onFill = (event: Event) => {
      const { text: filled, select } = (event as CustomEvent<ComposerFill>).detail;
      setText(filled);
      setResult(null);
      requestAnimationFrame(() => {
        const box = body.current;
        if (!box) return;
        box.focus();
        if (select) box.select();
        else box.setSelectionRange(box.value.length, box.value.length);
      });
    };
    window.addEventListener(FILL_COMPOSER_EVENT, onFill);
    return () => window.removeEventListener(FILL_COMPOSER_EVENT, onFill);
  }, []);

  const empty = text.trim() === '';
  const busy = isPending || isComposing;
  /*
   * ★ Only while the "/query" is still in the text where it was read: a fill,
   *   an Undo or a send replaces the text without a keystroke.
   */
  const cannedOpen =
    slash !== null &&
    text.slice(slash.start, slash.start + 1 + slash.query.length) === `/${slash.query}` &&
    slash.start !== dismissedAt &&
    !locked &&
    !busy &&
    canned !== null;
  const cannedMatches =
    cannedOpen && canned.state === 'ready' ? filterCanned(canned.items, slash.query) : [];
  const cannedHighlighted = cannedMatches[Math.min(cannedActive, cannedMatches.length - 1)];
  const pickCanned = (replyText: string) => {
    if (slash === null) return;
    const next = insertCanned(text, slash, replyText);
    setText(next.text);
    // A reply put in is new words: a new send (imported history keys its send by this).
    requestId.current = null;
    setSlash(null);
    setResult(null);
    requestAnimationFrame(() => {
      const box = body.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(next.caret, next.caret);
    });
  };
  /*
   * ⚠ A FILE CANNOT BE A REPLY: the media route takes no reply target. Sending
   *   one while quietly dropping the other would be wrong either way, so with
   *   both present Send waits and the box says why.
   */
  const conflict = file !== null && replying !== null;

  /** Adds what was chosen or dropped - up to five, as the old app allowed. */
  const add = (chosen: FileList | readonly File[] | null | undefined) => {
    setResult(null);
    if (!chosen) return;
    /*
     * ⚠⚠ COPIED NOW, NOT IN THE UPDATER. A FileList is live: the inputs clear
     *    their value right after this call (so the same file can be picked
     *    again), which empties it - and React runs the updater later. Read
     *    there, every pick arrived empty and nothing could be sent
     *    (Omer, 2026-11-04).
     */
    const picked = Array.from(chosen);
    if (picked.length === 0) return;
    setFiles((now) => [...now, ...picked].slice(0, MAX_FILES));
  };
  const remove = (index: number) => {
    setResult(null);
    setFiles((now) => now.filter((_, i) => i !== index));
  };

  const rework = (kind: ComposeKind) => {
    const draft = text;
    setComposed(null);
    setComposing(true);
    void composeDraft(conversationId, kind, draft)
      .then((outcome) => {
        setComposed(outcome);
        if (outcome.ok) {
          setBefore(draft);
          setText(outcome.text);
        }
      })
      .catch(() => setComposed({ ok: false, reason: 'failed' }))
      .finally(() => setComposing(false));
  };

  return (
    <form
      className={styles.composer}
      data-variant={variant}
      data-tour="inbox-composer"
      data-dragging={dragging ? 'yes' : undefined}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('Files') || busy) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        if (!event.dataTransfer.files.length || busy) return;
        event.preventDefault();
        setDragging(false);
        add(event.dataTransfer.files);
      }}
      data-testid="composer"
      onSubmit={(event) => {
        event.preventDefault();
        if ((empty && file === null) || busy || conflict || locked) return;
        /*
         * ★ I1 (Omer, 01.12): an agent sends several in a row. Sent from the
         *   field (Enter) or its own Send button, the field has the caret
         *   again afterwards; sent while somewhere else, nothing is taken.
         */
        const refocus = event.currentTarget.contains(document.activeElement);
        setPending(true);
        void (async () => {
          try {
            let outcome: SendResult | MediaResult;
            let sent = 0;
            if (imported) {
              requestId.current ??= crypto.randomUUID();
              const sent = await replyFromImported(conversationId, {
                kind: 'text',
                body: text,
                requestId: requestId.current,
              });
              if (sent.ok) {
                requestId.current = null;
                setText('');
                openLive(sent.conversationId);
                return;
              }
              outcome = sendResultOf(sent);
            } else if (files.length === 0) {
              outcome = await sendReply(conversationId, text, replying?.id);
            } else {
              /*
               * One upload per file (the route takes one). The words go with
               * the FIRST only - five copies of a caption is not what was
               * written. A failure stops the rest; what did not go stays held.
               */
              outcome = { ok: true };
              for (const [i, f] of files.entries()) {
                outcome = await sendMedia(conversationId, f, i === 0 ? text : '', channel);
                if (!outcome.ok) break;
                sent += 1;
              }
              if (!outcome.ok && sent > 0) {
                setFiles((now) => now.slice(sent));
                setText('');
                router.refresh();
              }
            }
            if (!outcome.ok && isWindowRefusal(outcome.reason)) refuse(outcome.reason);
            else setResult(outcome);
            /*
             * Cleared only on success. A failed send that empties the box loses
             * somebody's words and gives them nothing to retry with - and the
             * commonest failure here is recoverable.
             */
            if (outcome.ok) {
              setText('');
              setFiles([]);
              setReplying(null);
              setBefore(null);
              setComposed(null);
              /*
               * A text reply revalidates on the server; a file goes through the
               * BFF, so the page is re-read from here.
               *
               * ★ And after any send into a RESOLVED conversation: the send
               *   reopens it and gives it to the sender (Backend, 2026-11-03),
               *   so the status, the owner and the AI's verbs all change. The
               *   server's revalidation names the website's inbox only, and
               *   the phone's thread is a different route.
               */
              if (file !== null || resolved) router.refresh();
            }
          } catch {
            setResult({ ok: false, reason: 'failed' });
          } finally {
            setPending(false);
            if (refocus) requestAnimationFrame(() => body.current?.focus());
          }
        })();
      }}
    >
      {/*
        ★ 02's CARD HAS NO VISIBLE LABEL - the placeholder and the channel in
          the bar say what this is. The label stays, for whoever cannot see
          either: a placeholder is not a name.
      */}
      <label className="srOnly" htmlFor="composer-body">
        {channelName && accountName
          ? t('labelFrom', { channel: channelName, account: accountName })
          : channelName
            ? t('labelOn', { channel: channelName })
            : t('label')}
      </label>

      {/* What is being answered, and the way to stop answering it. */}
      {replying === null ? null : (
        <div className={styles.composerQuote} data-testid="composer-replying">
          <span className={styles.quote}>
            <span className={styles.quoteWho}>{t('replyingTo', { who: replying.who })}</span>
            <span className={styles.quoteText}>
              <UserText>{replying.preview}</UserText>
            </span>
          </span>
          <button
            type="button"
            className={styles.composerIcon}
            data-testid="composer-reply-cancel"
            aria-label={t('cancelReply')}
            disabled={busy}
            onClick={() => setReplying(null)}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      {/*
        ★★ PAST THE WINDOW THE BOX SAYS WHY, AND OFFERS THE ONE THING LEFT.
        WhatsApp: an approved template. Instagram and Messenger: nothing more
        can go, so closing the conversation. The draft stays in the box.
      */}
      {/*
        ★ Imported history (night item 2): said only when it cannot reply - a removed or
          disconnected number, no permission, or a read that failed (with a retry).
      */}
      {/* It can reply: where the reply goes, so the jump to another conversation is no surprise (Omer, 09.12). */}
      {imported && importedRead !== null && !importedBlocked ? (
        <div className={styles.composerWindow}>
          <p className={styles.composerNote} data-testid="composer-imported-note">
            {t('imported.note')}
          </p>
        </div>
      ) : null}
      {imported && importedRead !== null && importedBlocked ? (
        <div className={styles.composerWindow} data-testid="composer-imported-blocked">
          <p className={styles.composerNote} data-testid="composer-imported-why">
            {importedRead.ok || importedRead.reason === 'number_gone'
              ? t('error.channelGone')
              : importedRead.reason === 'forbidden'
                ? t('imported.forbidden')
                : t('imported.failed')}
          </p>
          {!importedRead.ok && importedRead.reason === 'failed' ? (
            <button
              type="button"
              className={styles.composerChip}
              data-testid="composer-imported-retry"
              onClick={importedState.retry}
            >
              {tn('retry')}
            </button>
          ) : null}
        </div>
      ) : mode === 'template_only' ? (
        <div className={styles.composerWindow} data-testid="composer-window">
          <p className={styles.composerNote} data-testid="composer-window-template">
            {t('window.templateOnly')}
          </p>
          <button
            type="button"
            className={styles.composerChip}
            data-testid="composer-template-open"
            aria-expanded={picking}
            onClick={() => {
              setResult(null);
              setPicking(true);
            }}
          >
            {t('template.open')}
          </button>
        </div>
      ) : mode === 'closed' ? (
        <div className={styles.composerWindow} data-testid="composer-window">
          <p className={styles.composerNote} data-testid="composer-window-closed">
            {humanAgentOver ? t('window.closedHumanAgent') : t('window.closed')}
          </p>
          {resolved ? null : (
            <button
              type="button"
              className={styles.composerChip}
              data-testid="composer-close-conversation"
              disabled={closing}
              onClick={() => {
                setClosing(true);
                setClosed(null);
                void closeConversation(conversationId)
                  .catch((): VerbResult => ({ ok: false, reason: 'failed' }))
                  .then((outcome) => setClosed(outcome))
                  .finally(() => setClosing(false));
              }}
            >
              {closing ? t('window.closing') : t('window.close')}
            </button>
          )}
          {closed && !closed.ok ? (
            <p className={styles.composerProblem} data-testid="composer-close-failed">
              {t('window.closeFailed')}
            </p>
          ) : null}
        </div>
      ) : soon ? (
        <p className={styles.composerSoon} data-testid="composer-closing-soon">
          {soon.unit === 'hours'
            ? t('window.closesInHours', { count: soon.count })
            : t('window.closesInMinutes', { count: soon.count })}
        </p>
      ) : asPersonUntil && minute !== null ? (
        /*
          ★ Only after the first minute is read (the client): a date written on
            the server and again in the browser can differ (ICU), and React
            refuses the page for it.
        */
        <p className={styles.composerSoon} data-testid="composer-human-agent">
          {t('window.humanAgent', {
            until: format.dateTime(new Date(asPersonUntil), {
              day: 'numeric',
              month: 'long',
              hour: '2-digit',
              minute: '2-digit',
              hourCycle: 'h23',
            }),
          })}
        </p>
      ) : null}

      {mode === 'template_only' && picking ? (
        <TemplatePicker
          conversationId={conversationId}
          customerName={customerName}
          {...(imported && importedRead?.ok
            ? importedTemplates(conversationId, importedRead, openLive)
            : {})}
          onQueued={() => {
            setPicking(false);
            setResult({ ok: true });
          }}
          onClose={() => setPicking(false)}
        />
      ) : null}

      {/*
        ★ THE PHONE'S "+" SHEET. One button beside the pill instead of two
          icons inside it, so the field gets the width (Omer, 2026-11-03).
          Photos open the gallery, Camera takes one, Files opens the files.
      */}
      {variant === 'phone' && attaching ? (
        <div className={styles.composerAttachSheet} data-testid="composer-attach-sheet">
          {(
            [
              ['image', imageInput, ImageIcon, t('attachPhotos')],
              ['camera', cameraInput, Camera, t('attachCamera')],
              ['file', fileInput, Paperclip, t('attachFiles')],
            ] as const
          ).map(([key, input, Icon, label]) => (
            <button
              key={key}
              type="button"
              className={styles.composerAttachOption}
              data-testid={`composer-attach-${key}`}
              disabled={busy || locked || files.length >= MAX_FILES}
              onClick={() => {
                setAttaching(false);
                input.current?.click();
              }}
            >
              <span className={styles.composerAttachBadge} data-kind={key} aria-hidden="true">
                <Icon size={20} />
              </span>
              {label}
            </button>
          ))}
        </div>
      ) : null}

      {cannedOpen ? (
        <CannedMenu
          listId={cannedListId}
          load={canned}
          matches={cannedMatches}
          active={Math.min(cannedActive, Math.max(cannedMatches.length - 1, 0))}
          onPick={(reply) => pickCanned(reply.body)}
          onRetry={readCanned}
        />
      ) : null}

      <textarea
        ref={body}
        id="composer-body"
        className={styles.composerInput}
        data-testid="composer-body"
        value={text}
        rows={1}
        /*
          ★ Read-only while sending, never disabled: a disabled field drops the
            focus to the page, and the agent had to click back in (I1).
        */
        readOnly={busy}
        aria-busy={busy || undefined}
        disabled={locked}
        /*
          ★ The phone's pill has no room for the channel chip, so with two
            numbers the empty field says which one this goes out from.
        */
        placeholder={
          variant === 'phone'
            ? accountName
              ? t('placeholderPhoneFrom', { account: accountName })
              : t('placeholderPhone')
            : t('placeholder')
        }
        role={cannedOpen ? 'combobox' : undefined}
        aria-expanded={cannedOpen ? true : undefined}
        aria-controls={cannedOpen && cannedMatches.length > 0 ? cannedListId : undefined}
        aria-autocomplete={cannedOpen ? 'list' : undefined}
        aria-activedescendant={
          cannedOpen && cannedHighlighted
            ? cannedOptionId(cannedListId, cannedHighlighted.id)
            : undefined
        }
        onChange={(event) => {
          setText(event.target.value);
          // New words are a new send.
          requestId.current = null;
          trackSlash(event.currentTarget);
        }}
        onSelect={(event) => {
          const box = event.currentTarget;
          const next =
            box.selectionStart === box.selectionEnd
              ? slashQueryAt(box.value, box.selectionStart)
              : null;
          if (next?.start !== slash?.start || next?.query !== slash?.query) trackSlash(box);
        }}
        onKeyDown={(event) => {
          /*
           * ★ The open list has the keys first, on the phone too: Enter there
           *   takes the highlighted reply, never sends and never adds a line.
           */
          if (cannedOpen && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            if (event.key === 'Escape') {
              // Prevented, so the inbox's own Esc does not also close the conversation.
              event.preventDefault();
              setDismissedAt(slash.start);
              return;
            }
            if (cannedMatches.length > 0) {
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                const step = event.key === 'ArrowDown' ? 1 : -1;
                setCannedActive((now) => {
                  const from = Math.min(now, cannedMatches.length - 1);
                  return (from + step + cannedMatches.length) % cannedMatches.length;
                });
                return;
              }
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                if (cannedHighlighted) pickCanned(cannedHighlighted.body);
                return;
              }
            }
          }
          /*
           * ★ On the phone Enter is a new line, as in WhatsApp: the send button
           *   sends (Omer, 2026-11-03). A phone keyboard has no Shift+Enter.
           */
          if (variant === 'phone') return;
          if (event.key !== 'Enter' || event.shiftKey) return;
          // An IME's Enter confirms a candidate (229 where isComposing is missing).
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          // The form's submit, so the same refusals as the button apply.
          event.currentTarget.form?.requestSubmit();
        }}
      />

      {/* The held files - a picture as itself - each with the way to take it back out. */}
      {files.length === 0 ? null : (
        <ul className={styles.composerFiles} data-testid="composer-files">
          {files.map((f, i) => (
            <li
              key={`${f.name}-${i}`}
              className={styles.composerFile}
              data-testid={`composer-file-${i}`}
            >
              {previews[i] ? (
                // eslint-disable-next-line @next/next/no-img-element -- a local object URL
                <img className={styles.composerThumb} src={previews[i]!} alt="" />
              ) : (
                <Paperclip size={12} aria-hidden="true" />
              )}
              <span className={styles.composerFileName}>{f.name}</span>
              <button
                type="button"
                className={styles.composerIcon}
                data-testid={`composer-file-remove-${i}`}
                aria-label={t('removeFile', { name: f.name })}
                disabled={busy}
                onClick={() => remove(i)}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </li>
          ))}
          <li className={styles.composerFileNote}>
            {t('attachedCount', { count: files.length, max: MAX_FILES })}
          </li>
        </ul>
      )}

      {/*
        ════════════════════════════════════════════════════════════════════
        ★★ 02's BAR - EVERY CONTROL IN IT DOES SOMETHING
        ════════════════════════════════════════════════════════════════════
        02 draws image · paperclip · mic · bookmark, a divider, Rewrite ·
        Shorter · Translate, the channel and send. The mic and the bookmark
        are not here: there is no voice-note send type and no saved-reply
        model, and a control that does nothing is worse than its absence.
      */}
      <div className={styles.composerBar}>
        <input
          ref={imageInput}
          type="file"
          accept="image/*"
          multiple
          hidden
          data-testid="composer-image-input"
          onChange={(event) => {
            add(event.target.files);
            event.target.value = '';
          }}
        />
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          data-testid="composer-file-input"
          onChange={(event) => {
            add(event.target.files);
            event.target.value = '';
          }}
        />
        <input
          ref={cameraInput}
          type="file"
          accept="image/*"
          capture="environment"
          hidden
          data-testid="composer-camera-input"
          onChange={(event) => {
            add(event.target.files);
            event.target.value = '';
          }}
        />
        {imported ? null : variant === 'phone' ? (
          <button
            type="button"
            className={styles.composerPlus}
            data-testid="composer-attach"
            aria-label={t('attach')}
            aria-expanded={attaching}
            disabled={busy || locked}
            onClick={() => setAttaching((open) => !open)}
          >
            {attaching ? <X size={20} aria-hidden="true" /> : <Plus size={22} aria-hidden="true" />}
          </button>
        ) : (
          <>
            <button
              type="button"
              className={styles.composerIcon}
              data-testid="composer-attach-image"
              aria-label={t('attachImage')}
              title={t('attachImage')}
              disabled={busy || locked || files.length >= MAX_FILES}
              onClick={() => imageInput.current?.click()}
            >
              <ImageIcon size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={styles.composerIcon}
              data-testid="composer-attach-file"
              aria-label={t('attachFile')}
              title={t('attachFile')}
              disabled={busy || locked || files.length >= MAX_FILES}
              onClick={() => fileInput.current?.click()}
            >
              <Paperclip size={15} aria-hidden="true" />
            </button>
          </>
        )}

        <span className={styles.composerDivider} aria-hidden="true" />

        {/*
          ★ They act on the draft, so with no draft they are not ready -
            the same reasoning as Send.
        */}
        <span role="group" aria-label={t('compose.label')} className={styles.composerChips}>
          {COMPOSE_KINDS.map((kind) => (
            <button
              key={kind}
              type="button"
              className={styles.composerChip}
              data-testid={`compose-${kind}`}
              disabled={empty || busy || locked}
              onClick={() => rework(kind)}
            >
              {t(`compose.${kind}`)}
            </button>
          ))}
          {before === null ? null : (
            <button
              type="button"
              className={styles.composerChip}
              data-testid="compose-undo"
              disabled={busy}
              onClick={() => {
                setText(before);
                setBefore(null);
                setComposed(null);
              }}
            >
              {t('compose.undo')}
            </button>
          )}
        </span>

        {/*
          Where this goes, named. An agent with four conversations open should
          not have to infer the channel from the thread above.
        */}
        {/*
          ★★ AND FROM WHICH NUMBER (Omer, 2026-11-16): "WhatsApp · Gotcha"
            when the workspace has two or more, so a reply is not sent from
            the sales number by someone who meant Matan's.
        */}
        {channelName ? (
          <span
            className={styles.composerChannel}
            title={
              accountName
                ? t('labelFrom', { channel: channelName, account: accountName })
                : channelName
            }
            data-testid="composer-channel"
          >
            {channelName}
            {accountName ? (
              <>
                {' · '}
                <bdi dir="auto" data-testid="composer-account">
                  {accountName}
                </bdi>
              </>
            ) : null}
          </span>
        ) : null}

        {/*
          Disabled on empty rather than sending and being refused: the route
          answers 400 for an empty body, and a round trip to be told what the
          screen already knew is worse than a control that says it is not ready.
          A held file is something to send, with or without words.

          ⚠ An arrow, as 02 draws it - and the words stay, for a screen
            reader: "Send to the customer" is what pressing it does.
        */}
        <button
          type="submit"
          className={styles.composerSend}
          data-testid="composer-send"
          disabled={(empty && file === null) || busy || conflict || locked}
        >
          <ArrowUp size={15} strokeWidth={2.2} aria-hidden="true" />
          <span className="srOnly">{isPending ? t('sending') : t('send')}</span>
        </button>
      </div>

      {/* Only when there is something to say, so an idle card is 02's height. */}
      {result || composed || isComposing || conflict ? (
        <div className={styles.composerActions} aria-live="polite">
          {conflict ? (
            <p className={styles.composerProblem} data-testid="composer-conflict">
              {t('noFileOnReply')}
            </p>
          ) : null}

          {isComposing ? (
            <p className={styles.composerNote} data-testid="compose-working">
              {t('compose.working')}
            </p>
          ) : null}

          {/*
            ★ A rewrite is said, so nobody sends GOTCHA's words believing they
              are their own.
          */}
          {composed?.ok ? (
            <p className={styles.composerNote} data-testid="compose-done">
              {t('compose.done')}
            </p>
          ) : null}

          {composed && !composed.ok && composed.reason !== 'empty' ? (
            <p className={styles.composerProblem} data-testid="compose-problem">
              {composed.reason === 'units_exhausted' ? (
                <>
                  {t('compose.unitsExhausted')}{' '}
                  {/* Where a top-up happens. Somebody without billing access is told so there. */}
                  <Link prefetch={false} href="/settings/billing" data-testid="compose-units-link">
                    {t('compose.unitsLink')}
                  </Link>
                </>
              ) : composed.reason === 'blank' ? (
                t('compose.blank')
              ) : (
                t('compose.failed')
              )}
            </p>
          ) : null}

          {/*
            ★★ "QUEUED", AND IT IS NOT A HEDGE. The route enqueued a row. Saying
            "sent" would be a claim about a phone we have heard nothing from, and
            the operator who believes it stops watching the one message that failed.
          */}
          {/* The phone says it in the bubble itself: the tick inside it. */}
          {result?.ok && variant !== 'phone' ? (
            <p className={styles.composerNote} data-testid="composer-queued">
              {t('queued')}
            </p>
          ) : null}

          {result && !result.ok ? (
            <p className={styles.composerProblem} data-testid="composer-problem">
              {result.reason === 'channel_not_configured'
                ? /*
                   * Not "try again". The conversation arrived on a channel whose
                   * credentials have since been removed, and nothing about the
                   * message is at fault - so the sentence points at the channel.
                   */
                  t('error.channelGone')
                : result.reason === 'not_found'
                  ? t('error.gone')
                  : result.reason === 'empty'
                    ? t('error.empty')
                    : result.reason === 'quote_not_here'
                      ? t('error.quoteGone')
                      : result.reason === 'too_large'
                        ? t('error.tooLarge', { limit: MAX_MEDIA_BYTES / (1024 * 1024) })
                        : t('error.failed')}
            </p>
          ) : null}
        </div>
      ) : null}
    </form>
  );
}

const draftKey = (conversationId: string) => `gotcha:draft:${conversationId}`;

/** Storage can be missing or refuse (a private window): then there is simply no draft. */
function readDraft(conversationId: string): string {
  try {
    return window.sessionStorage.getItem(draftKey(conversationId)) ?? '';
  } catch {
    return '';
  }
}

function writeDraft(conversationId: string, text: string): void {
  try {
    if (text.trim()) window.sessionStorage.setItem(draftKey(conversationId), text);
    else window.sessionStorage.removeItem(draftKey(conversationId));
  } catch {
    /* Nothing to keep it in; the box still holds it. */
  }
}

const noSubscription = () => () => {};

function isWindowRefusal(reason: string): reason is WindowRefusal {
  return (
    reason === 'template_required' || reason === 'window_closed' || reason === 'human_agent_closed'
  );
}

/* A minute clock for "closes in ...": the snapshot changes once a minute. */
function everyMinute(onChange: () => void): () => void {
  const id = window.setInterval(onChange, 15_000);
  return () => window.clearInterval(id);
}
const currentMinute = () => Math.floor(Date.now() / 60_000);

/** The imported conversation's number, read once per conversation and on a retry. */
function useImportedReach(conversationId: string | null): {
  readonly read: ImportedReach | null;
  readonly retry: () => void;
} {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    readonly key: string;
    readonly read: ImportedReach;
  } | null>(null);
  const key = `${conversationId ?? ''}|${attempt}`;
  useEffect(() => {
    if (conversationId === null) return;
    let live = true;
    void readImportedReach(conversationId)
      .catch((): ImportedReach => ({ ok: false, reason: 'failed' }))
      .then((read) => {
        if (live) setState({ key, read });
      });
    return () => {
      live = false;
    };
  }, [conversationId, key]);
  return {
    read: state !== null && state.key === key ? state.read : null,
    retry: () => setAttempt((n) => n + 1),
  };
}

/**
 * The reach option as the row's window, for the same box: its mode, and when the window ends.
 * ★ No mode (or none read yet) is CLOSED here - the row reads an unknown mode as free, which
 *   for a send nobody has checked would be the wrong way round.
 */
function importedWindow(read: ImportedReach | null): ConversationRow['replyWindow'] {
  if (read === null || !read.ok) return { mode: 'closed', closesAt: null };
  const { option } = read;
  return {
    channel: option.channel,
    mode: option.mode ?? 'closed',
    closesAt: option.window?.closesAt ?? null,
    humanAgent: option.window?.humanAgent ?? false,
  };
}

/** An imported reply's refusal, in the words the box already has. */
function sendResultOf(sent: Extract<ImportedReply, { ok: false }>): SendResult {
  switch (sent.reason) {
    case 'template_required':
    case 'window_closed':
    case 'human_agent_closed':
      return { ok: false, reason: sent.reason };
    case 'not_connected':
    case 'number_gone':
      return { ok: false, reason: 'channel_not_configured' };
    case 'text_required':
      return { ok: false, reason: 'empty' };
    default:
      return { ok: false, reason: 'failed' };
  }
}

/** The template list and its send, for imported history: the reach's templates, the imported route. */
function importedTemplates(
  conversationId: string,
  read: Extract<ImportedReach, { ok: true }>,
  openLive: (id: string) => void,
) {
  return {
    // Only what can be shown as the customer will read it (the picker's preview needs a body).
    templates: read.option.templates.flatMap((each) =>
      each.body === null ? [] : [{ ...each, body: each.body }],
    ),
    send: async (
      _conversationId: string,
      templateId: string,
      variables: Readonly<Record<string, string>>,
    ) => {
      const sent = await replyFromImported(conversationId, {
        kind: 'template',
        templateId,
        variables,
        requestId: crypto.randomUUID(),
      });
      if (sent.ok) {
        openLive(sent.conversationId);
        return { ok: true as const };
      }
      return {
        ok: false as const,
        reason:
          sent.reason === 'blank'
            ? ('blank' as const)
            : sent.reason === 'template_not_usable'
              ? ('not_usable' as const)
              : sent.reason === 'not_connected' || sent.reason === 'number_gone'
                ? ('channel_not_configured' as const)
                : ('failed' as const),
      };
    },
  };
}
