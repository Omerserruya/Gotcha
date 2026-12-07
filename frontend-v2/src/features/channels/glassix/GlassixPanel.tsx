'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';

import {
  GLASSIX_MONTHS_MIN,
  isGlassixMoving,
  type GlassixCounts,
  type GlassixView,
} from '@/api/contracts/glassix-import';
import { Button } from '@/design-system/primitives/button/Button';
import { Input } from '@/design-system/primitives/input/Input';
import { UserText } from '@/design-system/primitives/text/UserText';
import { Link } from '@/i18n/navigation';
import { ltr } from '@/lib/bidi';

import {
  checkGlassix,
  readGlassix,
  resumeGlassix,
  startGlassix,
  type GlassixKey,
  type GlassixRefused,
} from './glassix-actions';
import styles from './Glassix.module.css';
import type { GlassixPanelData } from './load-glassix';

/** How often a moving import is read again. */
export const GLASSIX_POLL_MS = 4000;

const EMPTY_KEY: GlassixKey = { workspace: '', userName: '', apiKey: '', apiSecret: '' };

/**
 * History from Glassix, in a panel over Channels (`?panel=glassix`).
 *
 * - No import: the owner's connect form (Check, how far back, Start); anyone else a line saying it
 *   is the owner's.
 * - Running (`options.running`): its progress instead of the form, read again every few seconds
 *   while it copies or analyzes - and said plainly that Glassix's pace can make it take days.
 * - Stopped: why, from the code; "Continue" only when the route says it can, and a new key for one
 *   that was changed or revoked.
 * - Done: what came over, the Glassix team (an invite for anyone not here - we send nothing), quick
 *   replies not brought over, and what to set up by hand.
 *
 * ★ The key and secret live in this form only while typed: Start and Continue clear them, whatever
 *   the answer, and no answer carries them back.
 */
export function GlassixPanel({ data }: { readonly data: GlassixPanelData }) {
  const t = useTranslations('channels.glassix');

  if (data.kind === 'forbidden') {
    return (
      <p className={styles.note} data-testid="glassix-owner-only">
        {t('ownerOnly')}
      </p>
    );
  }
  if (data.kind === 'failed') {
    return (
      <p className={styles.problem} role="alert" data-testid="glassix-unread">
        {t('unread')}
      </p>
    );
  }
  return <GlassixFlow owner={data.owner} options={data.options} initial={data.view} />;
}

function GlassixFlow({
  owner,
  options,
  initial,
}: {
  readonly owner: boolean;
  readonly options: { readonly defaultMonths: number; readonly maxMonths: number };
  readonly initial: GlassixView | null;
}) {
  const t = useTranslations('channels.glassix');
  const [view, setView] = useState<GlassixView | null>(initial);
  const [key, setKey] = useState<GlassixKey>(EMPTY_KEY);
  const [months, setMonths] = useState(Math.min(options.defaultMonths, options.maxMonths));
  const [busy, setBusy] = useState<'check' | 'start' | 'resume' | null>(null);
  const [refusal, setRefusal] = useState<GlassixRefused | null>(null);
  const [checked, setChecked] = useState<{ readonly users: number | null } | null>(null);
  const [replacing, setReplacing] = useState(false);

  const moving = view !== null && isGlassixMoving(view);
  const viewId = view?.id ?? null;
  useEffect(() => {
    if (!moving || viewId === null) return;
    let live = true;
    const timer = window.setTimeout(() => {
      void readGlassix(viewId).then((read) => {
        if (live && read.ok) setView(read.view);
      });
    }, GLASSIX_POLL_MS);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [moving, viewId, view]);

  const edit = (field: keyof GlassixKey, value: string) => {
    setKey((now) => ({ ...now, [field]: value }));
    setRefusal(null);
    setChecked(null);
  };
  /** The secret part is never kept past a submit. */
  const forget = () => setKey((now) => ({ ...now, apiKey: '', apiSecret: '' }));

  const check = async () => {
    setBusy('check');
    setRefusal(null);
    const read = await checkGlassix(key);
    setBusy(null);
    if (read.ok) setChecked({ users: read.users });
    else setRefusal(read);
  };

  const start = async () => {
    setBusy('start');
    setRefusal(null);
    const read = await startGlassix(key, months);
    forget();
    setBusy(null);
    setChecked(null);
    if (read.ok) setView(read.view);
    else setRefusal(read);
  };

  const resume = async (withKey: boolean) => {
    if (view === null) return;
    setBusy('resume');
    setRefusal(null);
    const read = await resumeGlassix(view.id, withKey ? key : null);
    forget();
    setBusy(null);
    if (read.ok) {
      setView(read.view);
      setReplacing(false);
    } else setRefusal(read);
  };

  const complete = Object.values(key).every((value) => value.trim() !== '');

  const form = (purpose: 'start' | 'replace') => (
    <div className={styles.form} data-testid={`glassix-form-${purpose}`}>
      <Input
        label={t('form.workspace')}
        hint={t('form.workspaceHint')}
        value={key.workspace}
        dir="ltr"
        autoComplete="off"
        disabled={busy !== null}
        data-testid="glassix-workspace"
        onChange={(event) => edit('workspace', event.target.value)}
      />
      <Input
        label={t('form.userName')}
        hint={t('form.userNameHint')}
        type="email"
        value={key.userName}
        dir="ltr"
        autoComplete="off"
        disabled={busy !== null}
        data-testid="glassix-user"
        onChange={(event) => edit('userName', event.target.value)}
      />
      <Input
        label={t('form.apiKey')}
        value={key.apiKey}
        dir="ltr"
        autoComplete="off"
        spellCheck={false}
        disabled={busy !== null}
        data-testid="glassix-key"
        onChange={(event) => edit('apiKey', event.target.value)}
      />
      <Input
        label={t('form.apiSecret')}
        type="password"
        value={key.apiSecret}
        dir="ltr"
        autoComplete="new-password"
        disabled={busy !== null}
        data-testid="glassix-secret"
        onChange={(event) => edit('apiSecret', event.target.value)}
      />
      <p className={styles.note}>{t('form.where')}</p>

      {purpose === 'start' ? (
        <label className={styles.months}>
          <span className={styles.label}>{t('form.months')}</span>
          <select
            className={styles.select}
            value={months}
            disabled={busy !== null}
            data-testid="glassix-months"
            onChange={(event) => setMonths(Number(event.target.value))}
          >
            {Array.from(
              { length: options.maxMonths - GLASSIX_MONTHS_MIN + 1 },
              (_, i) => i + GLASSIX_MONTHS_MIN,
            ).map((value) => (
              <option key={value} value={value}>
                {t('form.monthsValue', { count: value })}
              </option>
            ))}
          </select>
        </label>
      ) : null}

      {checked ? (
        <p className={styles.good} role="status" data-testid="glassix-checked">
          {checked.users === null
            ? t('form.checkedPlain')
            : t('form.checked', { count: checked.users })}
        </p>
      ) : null}

      <div className={styles.actions}>
        {purpose === 'start' ? (
          <>
            <Button
              variant="primary"
              disabled={!complete || busy !== null}
              data-testid="glassix-start"
              onClick={() => void start()}
            >
              {busy === 'start' ? t('form.starting') : t('form.start')}
            </Button>
            <Button
              variant="secondary"
              disabled={!complete || busy !== null}
              data-testid="glassix-check"
              onClick={() => void check()}
            >
              {busy === 'check' ? t('form.checking') : t('form.check')}
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="primary"
              disabled={!complete || busy !== null}
              data-testid="glassix-resume-key"
              onClick={() => void resume(true)}
            >
              {t('failure.resumeWithKey')}
            </Button>
            <Button variant="ghost" disabled={busy !== null} onClick={() => setReplacing(false)}>
              {t('failure.keepKey')}
            </Button>
          </>
        )}
      </div>
    </div>
  );

  const problem = refusal ? (
    <p className={styles.problem} role="alert" data-testid="glassix-refused">
      {refusal.reason === 'rate_limited' && refusal.retryAfterSeconds
        ? t('error.rate_limited_for', {
            minutes: Math.max(1, Math.ceil(refusal.retryAfterSeconds / 60)),
          })
        : t(`error.${refusal.reason}`)}
    </p>
  ) : null;

  if (view === null) {
    return (
      <div className={styles.panel} data-testid="glassix-panel" data-state="none">
        <p className={styles.lead}>{t('lead')}</p>
        {owner ? (
          form('start')
        ) : (
          <p className={styles.note} data-testid="glassix-owner-only">
            {t('ownerOnly')}
          </p>
        )}
        {problem}
      </div>
    );
  }

  return (
    <div className={styles.panel} data-testid="glassix-panel" data-state={view.phase ?? 'unknown'}>
      {view.phase === 'copying' || view.phase === 'analyzing' ? (
        <Progress view={view} />
      ) : view.phase === 'failed' ? (
        <section className={styles.block} data-testid="glassix-failed">
          <h3 className={styles.title}>{t('failure.title')}</h3>
          <p className={styles.text} data-testid="glassix-failure-why">
            {t(`failure.code.${view.failure?.code ?? 'unknown'}`)}
          </p>
          {owner && view.failure?.resumable ? (
            replacing ? (
              form('replace')
            ) : (
              <div className={styles.actions}>
                <Button
                  variant="primary"
                  disabled={busy !== null}
                  data-testid="glassix-resume"
                  onClick={() => void resume(false)}
                >
                  {t('failure.resume')}
                </Button>
                <Button
                  variant="secondary"
                  disabled={busy !== null}
                  data-testid="glassix-replace-key"
                  onClick={() => setReplacing(true)}
                >
                  {t('failure.replaceKey')}
                </Button>
              </div>
            )
          ) : owner ? (
            <div className={styles.actions}>
              <Button
                variant="secondary"
                data-testid="glassix-start-over"
                onClick={() => {
                  setView(null);
                  setRefusal(null);
                }}
              >
                {t('failure.startOver')}
              </Button>
            </div>
          ) : null}
        </section>
      ) : view.phase === 'ready' ? (
        <Summary view={view} />
      ) : (
        <p className={styles.text} data-testid="glassix-unknown">
          {t('unknownPhase')}
        </p>
      )}
      {problem}
    </div>
  );
}

function Progress({ view }: { readonly view: GlassixView }) {
  const t = useTranslations('channels.glassix.progress');
  const format = useFormatter();
  const copying = view.phase === 'copying';
  const percent = copying && view.percent !== null ? view.percent : null;
  const waiting = copying && view.waitingUntil ? new Date(view.waitingUntil) : null;

  return (
    <section className={styles.block} data-testid="glassix-progress" aria-live="polite">
      <h3 className={styles.title}>{copying ? t('copying') : t('analyzing')}</h3>
      {percent !== null ? (
        <>
          <span className={styles.bar} aria-hidden="true">
            <span style={{ inlineSize: `${percent}%` }} />
          </span>
          <p className={styles.figure} data-testid="glassix-percent">
            {format.number(percent / 100, { style: 'percent', maximumFractionDigits: 0 })}
          </p>
        </>
      ) : null}
      {copying && view.windows?.total ? (
        <p className={styles.text} data-testid="glassix-windows">
          {t('windows', { done: view.windows.done ?? 0, total: view.windows.total })}
        </p>
      ) : null}
      {copying && view.counts.conversations !== null && view.counts.messages !== null ? (
        <p className={styles.text} data-testid="glassix-so-far">
          {t('soFar', {
            conversations: view.counts.conversations,
            messages: view.counts.messages,
          })}
        </p>
      ) : null}
      {waiting && !Number.isNaN(waiting.getTime()) ? (
        <p className={styles.text} data-testid="glassix-waiting">
          {t('waiting', {
            time: format.dateTime(waiting, {
              weekday: 'short',
              hour: '2-digit',
              minute: '2-digit',
              hourCycle: 'h23',
            }),
          })}
        </p>
      ) : null}
      <p className={styles.note} data-testid="glassix-slow">
        {copying ? t('slow') : t('analyzingSub')}
      </p>
    </section>
  );
}

const SHOWN_COUNTS = [
  'conversations',
  'messages',
  'attachments',
  'notes',
  'contactsCreated',
  'contactsMatched',
  'tags',
] as const satisfies readonly (keyof GlassixCounts)[];

function Summary({ view }: { readonly view: GlassixView }) {
  const t = useTranslations('channels.glassix.summary');
  const format = useFormatter();
  const summary = view.summary;
  const counts = summary?.counts ?? view.counts;

  return (
    <section className={styles.block} data-testid="glassix-summary">
      <h3 className={styles.title}>{t('title')}</h3>
      <dl className={styles.counts}>
        {SHOWN_COUNTS.filter((name) => counts[name] !== null).map((name) => (
          <div key={name} className={styles.count} data-testid={`glassix-count-${name}`}>
            <dt>{t(`count.${name}`)}</dt>
            <dd>{format.number(counts[name]!)}</dd>
          </div>
        ))}
      </dl>
      {counts.attachmentsFailed ? (
        <p className={styles.note} data-testid="glassix-attachments-failed">
          {t('attachmentsFailed', { count: counts.attachmentsFailed })}
        </p>
      ) : null}

      <Link
        href={{
          pathname: '/settings/channels',
          query: { panel: 'whatsapp', import: view.id, view: 'report' },
        }}
        prefetch={false}
        className={styles.link}
        data-testid="glassix-review"
      >
        {t('review')}
      </Link>

      {summary && summary.users.length > 0 ? (
        <div className={styles.sub}>
          <h4 className={styles.subTitle}>{t('users.title')}</h4>
          <ul className={styles.users}>
            {summary.users.map((user, index) => (
              <li key={user.email ?? index} className={styles.user} data-testid="glassix-user-row">
                <span className={styles.userName}>
                  {user.name ? <UserText>{user.name}</UserText> : null}
                  {user.email ? <span className={styles.userEmail}>{ltr(user.email)}</span> : null}
                </span>
                {user.gotchaUserId ? (
                  <span className={styles.here}>{t('users.here')}</span>
                ) : (
                  <Link
                    href={{ pathname: '/settings/people', query: { invite: '1' } }}
                    prefetch={false}
                    className={styles.link}
                    data-testid="glassix-invite"
                  >
                    {t('users.invite')}
                  </Link>
                )}
              </li>
            ))}
          </ul>
          <p className={styles.note}>{t('users.weSendNothing')}</p>
        </div>
      ) : null}

      {summary?.cannedReplies ? (
        <p className={styles.note} data-testid="glassix-canned">
          {summary.cannedReplies.count
            ? t('canned', { count: summary.cannedReplies.count })
            : t('cannedPlain')}
        </p>
      ) : null}

      {summary && summary.manual.length > 0 ? (
        <div className={styles.sub}>
          <h4 className={styles.subTitle}>{t('manual.title')}</h4>
          <ul className={styles.manual} data-testid="glassix-manual">
            {summary.manual.map((item) => (
              <li key={item}>{t(`manual.${item}`)}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
