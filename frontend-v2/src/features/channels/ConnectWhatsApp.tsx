'use client';

import {
  ArrowLeftRight,
  Check,
  CircleHelp,
  ExternalLink,
  Info,
  Server,
  Smartphone,
} from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useState, useTransition } from 'react';

import {
  blockReason,
  isConnectable,
  needsPin,
  pendingAction,
  type Candidate,
  type EmbeddedSignupLaunch,
  type InspectResponse,
} from '@/api/contracts/whatsapp-connect';
import drawer from '@/design-system/styles/drawer.module.css';
import { Link, useRouter } from '@/i18n/navigation';

import { useMetaSignup } from './signup/use-meta-signup';
import { requiredForConnected } from './required-templates-actions';
import { RequiredTemplates } from './RequiredTemplates';
import { connectNumber, resumeInspection } from './whatsapp-actions';
import styles from './Channels.module.css';
import { CenteredLoader } from '@/design-system/primitives/loader/Loader';

/*
 * ★ "With another provider" is its own answer (Backend 06.12, Meta's current model): the number is
 *   SHARED with GOTCHA and stays where it is - not moved. It opens Meta exactly as "Not on WhatsApp
 *   yet" does (`newNumber`); only the words and the help differ.
 */
type Path = 'business_app' | 'other_provider' | 'new';
const PATHS = ['business_app', 'other_provider', 'new'] as const satisfies readonly Path[];

/** The help article for a number with another provider, in the reader's language. */
export function otherProviderHelp(locale: string): string {
  const article = 'channels/whatsapp-number-with-another-provider';
  return `https://help.gotcha.co.il/${locale === 'he' ? 'he/' : ''}${article}`;
}
const STEPS = ['where', 'meta', 'number', 'templates', 'learn'] as const;

/**
 * 13c → 13d, as 02 draws them: one sheet, and its steps.
 *
 *   1 Where it lives - one question before Meta (business app, or not)
 *   2 Meta           - Meta's window; nothing is connected
 *   3 Number         - exactly one number per pass, its PIN if it needs one
 *   4 Templates      - the two templates the number needs (Backend 7e91418b):
 *                      saved as drafts, or sent to Meta from their own
 *                      button after a confirm - never on the way past
 *   5 Learn          - 13e, the import, once Meta sends the history
 *
 * Only "Continue with Meta" opens Meta, with the server's launch for the
 * choice made here (backend 294adc0c) - fetched up front for both, since the
 * popup must open inside the click - and inspect follows that choice's path.
 */
export function ConnectWhatsApp({
  launches,
  closeHref,
  onCancel,
  onDone,
}: {
  /** The server's launch per choice (backend 294adc0c). */
  readonly launches: {
    readonly coexistence: EmbeddedSignupLaunch | null;
    readonly newNumber: EmbeddedSignupLaunch | null;
  };
  readonly closeHref: string;
  /** Inline (onboarding): Cancel closes in place rather than navigating to `closeHref`. */
  readonly onCancel?: () => void;
  /** Inline (onboarding): the last Continue stays on the page rather than opening 13e. */
  readonly onDone?: () => void;
}) {
  const t = useTranslations('channels.whatsapp.wizard');
  const locale = useLocale();
  const router = useRouter();
  const [path, setPath] = useState<Path>('business_app');
  const launch = path === 'business_app' ? launches.coexistence : launches.newNumber;
  const meta = useMetaSignup(
    [launches.coexistence, launches.newNumber].find((l) => l?.configured)?.appId ?? '',
  );
  const [chosen, setChosen] = useState<string | null>(null);
  const [pin, setPin] = useState('');
  const [failure, setFailure] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  /** Step 4: after a connect, the number's required templates (or why not). */
  const [required, setRequired] = useState<Awaited<ReturnType<typeof requiredForConnected>> | null>(
    null,
  );
  const [connected, setConnected] = useState(false);
  /*
   * ★ Where the person left off (Omer 07.12): a window closed at number
   *   selection opens there again. The server keeps what Meta returned for 15
   *   minutes (Backend 81971e404); the browser keeps nothing. Read once on
   *   open; until it answers, nothing can be started, so a fresh Meta window
   *   never races a resumed session.
   */
  const [resumed, setResumed] = useState<InspectResponse | null>(null);
  const [resuming, setResuming] = useState(true);
  useEffect(() => {
    let open = true;
    resumeInspection()
      .catch(() => null)
      .then((found) => {
        if (!open) return;
        setResumed(found);
        setResuming(false);
      });
    return () => {
      open = false;
    };
  }, []);
  // A window Meta answered in this visit wins; the resumed session only while nothing has started.
  const inspection = meta.inspection ?? (meta.stage === 'idle' ? resumed : null);

  const candidates = inspection?.candidates ?? [];
  const step: (typeof STEPS)[number] = connected
    ? 'templates'
    : inspection
      ? 'number'
      : meta.stage === 'idle'
        ? 'where'
        : 'meta';
  const current = STEPS.indexOf(step);
  const pick = candidates.find((c) => c.phoneNumberId === chosen) ?? null;
  const pinNeeded = pick !== null && needsPin(pick);

  /** Back to the start: Meta's window is the only way to a new session. */
  function restart() {
    meta.reset();
    setResumed(null);
    setChosen(null);
  }

  function connect() {
    if (!inspection || !pick) return;
    const { sessionId } = inspection;
    setFailure(null);
    startTransition(async () => {
      const result = await connectNumber(
        sessionId,
        pick.phoneNumberId,
        pinNeeded ? pin : undefined,
      );
      if (!result.ok && result.message === 'expired') {
        // The 15 minutes passed: said plainly, and the start - nothing here can revive it.
        restart();
        setFailure(t('number.expired'));
        return;
      }
      if (!result.ok) {
        setFailure(result.message === 'pin' ? t('number.pinInvalid') : t('number.failed'));
        return;
      }
      if (result.pendingAction) {
        // The code in our words; one we do not know is the generic sentence.
        const action = pendingAction(result.pendingAction);
        setFailure(action ? t(`number.pendingAction.${action}`) : t('number.pending'));
        return;
      }
      // 4 · Templates: the number's required ones, read for this number.
      setRequired(await requiredForConnected(pick.phoneNumberId, pick.phoneNumber ?? null));
      setConnected(true);
    });
  }

  /** 5 · Learn: 13e shows the import once Meta sends the history. */
  function toLearn() {
    if (onDone) {
      onDone();
      return;
    }
    router.push(`/settings/channels?panel=whatsapp&view=progress`);
    router.refresh();
  }

  return (
    <>
      <ol className={styles.wizardSteps} data-testid="connect-steps">
        {STEPS.map((key, i) => (
          <li
            key={key}
            className={styles.step}
            data-state={i < current ? 'done' : i === current ? 'current' : 'next'}
            aria-current={i === current ? 'step' : undefined}
          >
            <span className={styles.stepDot}>{i < current ? <Check size={11} /> : i + 1}</span>
            {t(`steps.${key}`)}
          </li>
        ))}
      </ol>

      <div className={drawer.drawerBody}>
        {step === 'templates' ? (
          <TemplatesStep required={required} />
        ) : step === 'number' ? (
          <NumberStep
            candidates={candidates}
            chosen={chosen}
            onChoose={(id) => {
              setChosen(id);
              setPin('');
              setFailure(null);
            }}
            pin={pin}
            onPin={setPin}
            pinNeeded={pinNeeded}
          />
        ) : resuming && step === 'where' ? (
          <div data-testid="connect-resuming">
            <CenteredLoader size={32} minHeight={120} label={t('resuming')} />
          </div>
        ) : (
          <>
            <h3 className={styles.connectQuestion}>{t('where.question')}</h3>
            <div role="radiogroup" aria-label={t('where.question')} className={styles.paths}>
              {PATHS.map((key) => (
                <div key={key} className={styles.pathOption}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={path === key}
                    className={styles.pathCard}
                    disabled={step === 'meta'}
                    data-testid={`path-${key}`}
                    onClick={() => setPath(key)}
                  >
                    <span className={styles.pathRadio} aria-hidden="true" />
                    <span className={styles.pathBody}>
                      <span className={styles.pathTitle}>
                        {key === 'business_app' ? (
                          <Smartphone size={15} aria-hidden="true" />
                        ) : key === 'other_provider' ? (
                          <ArrowLeftRight size={15} aria-hidden="true" />
                        ) : (
                          <Server size={15} aria-hidden="true" />
                        )}
                        {t(`where.${key}.title`)}
                        {key === 'business_app' ? (
                          <span className={styles.pathBadge}>{t('where.mostCommon')}</span>
                        ) : null}
                      </span>
                      <span className={styles.pathText}>{t(`where.${key}.body`)}</span>
                    </span>
                  </button>
                  {/* Beside the card, never inside it: a link in a button is no link. */}
                  {key === 'other_provider' ? (
                    <a
                      href={otherProviderHelp(locale)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={styles.pathHelp}
                      aria-label={t('where.other_provider.help')}
                      title={t('where.other_provider.help')}
                      data-testid="path-other_provider-help"
                    >
                      <CircleHelp size={16} aria-hidden="true" />
                    </a>
                  ) : null}
                </div>
              ))}
            </div>
            {/* Omer, 13c: Meta asks the same question in its window. */}
            <p className={styles.pathsAgain} data-testid="paths-again">
              {t('where.again')}
            </p>
            <div className={styles.needs}>
              <p className={styles.needsTitle}>{t('needs.title')}</p>
              <ul>
                {(['login', 'phone', 'payment'] as const).map((key) => (
                  <li key={key}>
                    <Check size={14} aria-hidden="true" />
                    {t(`needs.${key}`)}
                  </li>
                ))}
              </ul>
            </div>
            {step === 'meta' ? (
              <div data-testid="connect-waiting">
                {/* The loader for the wait; the words still say what is being waited for. */}
                <CenteredLoader
                  size={32}
                  minHeight={72}
                  label={t(`meta.${meta.stage === 'reading' ? 'reading' : 'waiting'}`)}
                />
                <p className={styles.connectWaiting}>
                  {meta.stage === 'reading' ? t('meta.reading') : t('meta.waiting')}
                </p>
              </div>
            ) : null}
            <p className={styles.connectNote}>
              <Info size={14} aria-hidden="true" />
              {t('where.note')}
            </p>
          </>
        )}
        {meta.problem ? (
          <p className={styles.launcherProblem} role="alert" data-testid="launcher-problem">
            {t(`problem.${meta.problem}`)}
          </p>
        ) : null}
        {failure ? (
          <p className={styles.launcherProblem} role="alert" data-testid="connect-failure">
            {failure}
          </p>
        ) : null}
      </div>

      <footer className={drawer.drawerFoot}>
        {step === 'templates' ? (
          <button
            type="button"
            className={styles.connectPrimary}
            data-testid="templates-continue"
            onClick={toLearn}
          >
            {t('continue')}
          </button>
        ) : step === 'number' ? (
          <>
            <button
              type="button"
              className={styles.connectPrimary}
              disabled={
                !pick ||
                !isConnectable(pick) ||
                pick.alreadyConnectedHere ||
                isPending ||
                (pinNeeded && !/^\d{6}$/.test(pin))
              }
              data-testid="connect-number"
              onClick={connect}
            >
              {pick?.usesBusinessApp ? t('number.connectImport') : t('number.connect')}
            </button>
            <button
              type="button"
              className={styles.connectCancel}
              data-testid="connect-back"
              onClick={restart}
            >
              {t('number.back')}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className={styles.connectPrimary}
              disabled={resuming || !launch?.configured || meta.sdk !== 'ready' || step === 'meta'}
              title={
                !launch?.configured
                  ? t('problem.notConfigured')
                  : meta.sdk === 'unavailable'
                    ? t('problem.unavailable')
                    : undefined
              }
              data-testid="continue-meta"
              onClick={() => meta.start(launch)}
            >
              {t('where.continue')}
              <ExternalLink size={13} aria-hidden="true" />
            </button>
            {onCancel ? (
              <button
                type="button"
                className={styles.connectCancel}
                data-testid="connect-cancel"
                onClick={onCancel}
              >
                {t('cancel')}
              </button>
            ) : (
              <Link href={closeHref} className={styles.connectCancel} data-testid="connect-cancel">
                {t('cancel')}
              </Link>
            )}
          </>
        )}
      </footer>
    </>
  );
}

/** Step 4 - the templates the number needs; or, when it cannot be read, where they wait. */
function TemplatesStep({
  required,
}: {
  readonly required: Awaited<ReturnType<typeof requiredForConnected>>;
}) {
  const t = useTranslations('channels.whatsapp.required');
  return (
    <div className={styles.connectStep} data-testid="connect-templates">
      <h3 className={styles.connectQuestion}>{t('title')}</h3>
      <p className={styles.connectLead}>{t('lead')}</p>
      {required === null ? (
        <p className={styles.tabNote} data-testid="required-not-found">
          {t('notFound')}
        </p>
      ) : !required.read.ok ? (
        <p className={styles.tabNote} data-testid="required-unread">
          {required.read.reason === 'forbidden' ? t('forbiddenRead') : t('unread')}
        </p>
      ) : (
        <RequiredTemplates initial={required.read.data} />
      )}
    </div>
  );
}

/** 13d - which number GOTCHA answers. One per pass, so nothing else is rebound by accident. */
function NumberStep({
  candidates,
  chosen,
  onChoose,
  pin,
  onPin,
  pinNeeded,
}: {
  readonly candidates: readonly Candidate[];
  readonly chosen: string | null;
  readonly onChoose: (id: string) => void;
  readonly pin: string;
  readonly onPin: (pin: string) => void;
  readonly pinNeeded: boolean;
}) {
  const t = useTranslations('channels.whatsapp.wizard.number');
  if (candidates.length === 0) {
    return (
      <p className={styles.empty} data-testid="connect-none">
        {t('none')}
      </p>
    );
  }
  return (
    <>
      <h3 className={styles.connectQuestion}>{t('question')}</h3>
      <p className={styles.connectLead}>{t('lead', { count: candidates.length })}</p>
      <div role="radiogroup" aria-label={t('question')} className={styles.paths}>
        {candidates.map((c) => {
          const off = c.alreadyConnectedHere || !isConnectable(c);
          const reason = blockReason(c);
          return (
            <button
              key={c.phoneNumberId}
              type="button"
              role="radio"
              aria-checked={chosen === c.phoneNumberId}
              disabled={off}
              className={styles.pathCard}
              data-testid={`candidate-${c.phoneNumberId}`}
              onClick={() => onChoose(c.phoneNumberId)}
            >
              <span className={styles.pathRadio} aria-hidden="true" />
              <span className={styles.pathBody}>
                <span className={`${styles.pathTitle} ${styles.candidateTitle}`}>
                  {/* One piece, left to right: a 390 phone broke "+972 52-611-" from "0290". */}
                  <bdi dir="ltr" className={styles.pathNumber} data-testid="candidate-number">
                    {c.phoneNumber ?? c.phoneNumberId}
                  </bdi>
                  {c.name ? <span className={styles.pathName}>{c.name}</span> : null}
                </span>
                <span className={styles.pathText}>
                  {c.alreadyConnectedHere
                    ? t('flow.connected')
                    : !isConnectable(c)
                      ? reason
                        ? t(`flow.blockedBy.${reason}`)
                        : t('flow.blocked')
                      : c.usesBusinessApp
                        ? t('flow.businessApp')
                        : needsPin(c)
                          ? t('flow.pin')
                          : t('flow.new')}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      {pinNeeded ? (
        <label className={styles.pinField}>
          <span>{t('pin')}</span>
          <input
            value={pin}
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            onChange={(e) => onPin(e.target.value.replace(/\D/g, ''))}
            data-testid="connect-pin"
          />
        </label>
      ) : null}
      {/*
        02's "Who answers it", the import switch and "Choose contacts". The
        connect route takes none of them: who answers is set on the number
        after, Meta sends history once on its own, and private contacts are
        their own list. Drawn, each saying so.
      */}
      <div
        className={styles.drawnRow}
        aria-disabled="true"
        title={t('ownerNotYet')}
        data-testid="connect-owner"
      >
        <span className={styles.needsTitle}>{t('owner')}</span>
      </div>
      <div
        className={styles.drawnRow}
        aria-disabled="true"
        title={t('importWhy')}
        data-testid="connect-import"
      >
        <span className={styles.needsTitle}>{t('import')}</span>
        <span className={styles.pathText}>{t('importBody')}</span>
      </div>
      <div
        className={styles.drawnRow}
        aria-disabled="true"
        title={t('contactsNotYet')}
        data-testid="connect-contacts"
      >
        <span className={styles.pathText}>{t('contacts')}</span>
      </div>
    </>
  );
}
