'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';

import {
  MAX_NUDGE_TURNS,
  WHATSAPP_MODES,
  type WebchatConfig,
  type WhatsappMode,
} from '@/api/contracts/webchat';
import { isTemplateLanguage } from '@/api/contracts/required-templates';
import type { HandoffNumber } from '@/api/contracts/website-widget';
import {
  loadRequiredTemplates,
  saveRequiredTemplate,
  syncRequiredTemplates,
} from '@/features/channels/required-templates-actions';
import { useRouter } from '@/i18n/navigation';

import styles from './Webchat.module.css';

/** Meta's body limit for a template (the route's BAD_BODY: 1 to 1024). */
export const MAX_TEMPLATE_BODY = 1024;
/** Meta's limit for a quick-reply button's text. */
export const MAX_TEMPLATE_BUTTON = 25;
/** While Meta reviews it: the screen reads the widget again this often (Backend: nothing pushes). */
export const PENDING_REREAD_MS = 30_000;
/** Meta's billing settings: Backend keeps no per-account link (02.12). */
export const META_BILLING_URL = 'https://business.facebook.com/billing_hub/accounts';
/** The website widget's template, by its role on the required-templates route. */
const ROLE = 'website_handoff';
/** The route lists the template once the mode's save landed: asked again this many times. */
const OPEN_TRIES = 4;
const OPEN_RETRY_MS = 1_500;

type Whatsapp = WebchatConfig['ux']['whatsapp'];

type Editor = {
  readonly language: string;
  readonly body: string;
  readonly button: string;
};

type Problem = 'notConnected' | 'refused' | 'failed' | 'body';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * ★★ How "Continue on WhatsApp" continues, and when the AI offers it (Omer,
 * 02.12) - under the hand-over note, for a chat widget whose continuation is
 * on (Channels turns it on and picks the number; this screen never does).
 *
 * The mode is the owner's choice; the server serves the leave-your-number box
 * only when the number is ready at Meta (connected, its website_chat_handoff
 * template APPROVED, no payment block) and the button until then (Backend
 * ecf1d715d). So the box can be chosen before it is ready - choosing it is
 * what lists the template to send (the route lists it while phone handoff is
 * on) - and the screen walks the owner to ready: the template's state in
 * words, its editor prefilled with the server's own text, the send to Meta,
 * a re-read every 30s while Meta reviews it, and a payment block said with
 * the way to fix it. Only a number that is not connected disables the box:
 * nothing here can make it ready.
 *
 * ★ `submit: true` SENDS A TEMPLATE TO META FOR REVIEW - only from the
 *   editor's own button, pressed by the owner. Tests mock the actions.
 */
export function WhatsappContinuation({
  whatsapp,
  numbers,
  onChange,
}: {
  readonly whatsapp: Whatsapp;
  readonly numbers: readonly HandoffNumber[];
  readonly onChange: (patch: Partial<Whatsapp>) => void;
}) {
  const t = useTranslations('channels.webchat.continuation');
  const router = useRouter();
  const number = numbers.find((n) => n.channelId === whatsapp.channelAccountId) ?? null;
  const handoff = number?.phoneHandoff;
  // A typed number, or a service before W2: the button is all there is.
  const offersPhone = number !== null && handoff !== undefined;
  const connected = number?.available === true;
  const mode: WhatsappMode = whatsapp.mode ?? (whatsapp.phoneHandoff ? 'phone' : 'button');
  const wantsPhone = offersPhone && connected && mode !== 'button';
  const pending = wantsPhone && handoff?.template === 'pending';

  const [editor, setEditor] = useState<Editor | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  // While Meta reviews it, read again - only while the tab is in front.
  useEffect(() => {
    if (!pending) return undefined;
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') router.refresh();
    }, PENDING_REREAD_MS);
    return () => clearInterval(id);
  }, [pending, router]);

  const open = async () => {
    if (!number) return;
    setBusy(true);
    setProblem(null);
    setRefusal(null);
    for (let attempt = 0; attempt < OPEN_TRIES; attempt += 1) {
      const read = await loadRequiredTemplates(number.channelId);
      const item = read.ok ? read.data.items.find((i) => i.role === ROLE) : undefined;
      if (item) {
        setEditor({ language: item.language, body: item.body, button: item.buttons[0] ?? '' });
        setBusy(false);
        return;
      }
      if (!read.ok) break;
      // Listed once the mode's save lands: a press right after the choice waits for it.
      await wait(OPEN_RETRY_MS);
    }
    setProblem('failed');
    setBusy(false);
  };

  const send = async () => {
    if (!number || !editor) return;
    const body = editor.body.trim();
    if (!body || body.length > MAX_TEMPLATE_BODY) {
      setProblem('body');
      return;
    }
    setBusy(true);
    setProblem(null);
    setRefusal(null);
    const answer = await saveRequiredTemplate({
      channelAccountId: number.channelId,
      role: ROLE,
      language: editor.language,
      body,
      button: editor.button.trim() || null,
      submit: true,
    });
    setBusy(false);
    if (answer.ok && answer.submitted) {
      setEditor(null);
      router.refresh();
      return;
    }
    if (answer.ok) {
      // Meta refused it: its reason is on the row now.
      const read = await loadRequiredTemplates(
        number.channelId,
        isTemplateLanguage(editor.language) ? editor.language : undefined,
      );
      const reason = read.ok ? read.data.items.find((i) => i.role === ROLE)?.reason : null;
      setRefusal(reason?.trim() || null);
      setProblem(reason?.trim() ? 'refused' : 'failed');
      router.refresh();
      return;
    }
    if (answer.reason === 'not_connected') {
      setEditor(null);
      setProblem('notConnected');
      router.refresh();
      return;
    }
    if (answer.reason === 'already_submitted') {
      setEditor(null);
      router.refresh();
      return;
    }
    setProblem(answer.reason === 'bad_body' ? 'body' : 'failed');
  };

  const checkNow = async () => {
    if (!number) return;
    setChecking(true);
    await syncRequiredTemplates(number.channelId);
    router.refresh();
    setChecking(false);
  };

  return (
    <section className={styles.continuation} data-testid="webchat-continuation">
      {offersPhone ? (
        <div className={styles.contGroup}>
          <span className={styles.kindLabel} id="webchat-cont-mode">
            {t('mode.label')}
          </span>
          <span
            className={styles.kindOptions}
            role="radiogroup"
            aria-labelledby="webchat-cont-mode"
          >
            {WHATSAPP_MODES.map((m) => {
              const blocked = m !== 'button' && !connected;
              return (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={mode === m}
                  disabled={blocked}
                  className={styles.kindOption}
                  onClick={() => onChange({ mode: m })}
                  data-testid={`webchat-cont-mode-${m}`}
                >
                  <span className={styles.kindName}>{t(`mode.${m}.name`)}</span>
                  <span className={styles.rowHint}>{t(`mode.${m}.hint`)}</span>
                  {blocked ? (
                    <span className={styles.rowHint} data-testid={`webchat-cont-why-${m}`}>
                      {t('why.connect')}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </span>
        </div>
      ) : null}

      {wantsPhone && handoff ? (
        <div className={styles.contTemplate} data-testid="webchat-cont-template">
          <span className={styles.kindName}>{t('template.title')}</span>
          <p
            className={styles.contStatus}
            role="status"
            data-state={handoff.template}
            data-testid="webchat-cont-status"
          >
            {handoff.template === 'rejected'
              ? handoff.templateReason?.trim()
                ? t('template.rejected', { reason: handoff.templateReason.trim() })
                : t('template.rejectedNoReason')
              : t(`template.${handoff.template}`)}
          </p>
          {handoff.template === 'draft' ||
          handoff.template === 'pending' ||
          handoff.template === 'rejected' ? (
            <p className={styles.rowHint} data-testid="webchat-cont-until">
              {t('untilThen')}
            </p>
          ) : null}
          {handoff.paymentBlocked ? (
            <p className={styles.contAlert} role="alert" data-testid="webchat-cont-payment">
              {t('payment.text')}{' '}
              <a
                href={META_BILLING_URL}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="webchat-cont-payment-link"
              >
                {t('payment.link')}
              </a>
            </p>
          ) : null}

          {editor ? (
            <div className={styles.contEditor} data-testid="webchat-cont-editor">
              <label className={styles.contField}>
                <span className={styles.rowHint}>{t('template.bodyLabel')}</span>
                <textarea
                  className={styles.contTextarea}
                  value={editor.body}
                  rows={5}
                  dir="auto"
                  disabled={busy}
                  onChange={(e) => {
                    setEditor({ ...editor, body: e.target.value });
                    if (problem === 'body') setProblem(null);
                  }}
                  data-testid="webchat-cont-body"
                />
              </label>
              <label className={styles.contField}>
                <span className={styles.rowHint}>{t('template.buttonLabel')}</span>
                <span className={styles.textField}>
                  <input
                    value={editor.button}
                    maxLength={MAX_TEMPLATE_BUTTON}
                    dir="auto"
                    disabled={busy}
                    onChange={(e) => setEditor({ ...editor, button: e.target.value })}
                    data-testid="webchat-cont-button"
                  />
                </span>
              </label>
              <p className={styles.rowHint}>{t('template.hint')}</p>
              <span className={styles.kindAskActions}>
                <button
                  type="button"
                  className={styles.kindAskYes}
                  disabled={busy}
                  onClick={() => void send()}
                  data-testid="webchat-cont-submit"
                >
                  {t('template.submit')}
                </button>
                <button
                  type="button"
                  className={styles.linkButton}
                  disabled={busy}
                  onClick={() => {
                    setEditor(null);
                    setProblem(null);
                  }}
                  data-testid="webchat-cont-cancel"
                >
                  {t('template.cancel')}
                </button>
              </span>
            </div>
          ) : handoff.template === 'missing' ||
            handoff.template === 'draft' ||
            handoff.template === 'rejected' ? (
            <span>
              <button
                type="button"
                className={styles.kindAskYes}
                disabled={busy}
                onClick={() => void open()}
                data-testid="webchat-cont-open"
              >
                {t(
                  handoff.template === 'missing'
                    ? 'template.create'
                    : handoff.template === 'draft'
                      ? 'template.continue'
                      : 'template.fix',
                )}
              </button>
            </span>
          ) : handoff.template === 'pending' ? (
            <span>
              <button
                type="button"
                className={styles.linkButton}
                disabled={checking}
                onClick={() => void checkNow()}
                data-testid="webchat-cont-check"
              >
                {t('template.checkNow')}
              </button>
            </span>
          ) : null}

          {problem ? (
            <p className={styles.contAlert} role="alert" data-testid="webchat-cont-problem">
              {problem === 'refused'
                ? t('error.refused', { reason: refusal ?? '' })
                : problem === 'body'
                  ? t('error.body', { max: MAX_TEMPLATE_BODY })
                  : t(`error.${problem}`)}
            </p>
          ) : null}
        </div>
      ) : null}

      <label className={styles.contNudge} data-testid="webchat-cont-nudge">
        <span>{t('nudge.before')}</span>
        <span className={styles.textField}>
          <select
            value={whatsapp.nudgeAfterTurns ?? ''}
            onChange={(e) =>
              onChange({ nudgeAfterTurns: e.target.value ? Number(e.target.value) : null })
            }
            data-testid="webchat-cont-nudge-select"
          >
            <option value="">{t('nudge.off')}</option>
            {Array.from({ length: MAX_NUDGE_TURNS }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </span>
        {/* Off reads "after [Don't offer]": the count's word only beside a count. */}
        {whatsapp.nudgeAfterTurns === null ? null : <span>{t('nudge.after')}</span>}
      </label>
    </section>
  );
}
