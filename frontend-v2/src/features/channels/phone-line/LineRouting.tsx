'use client';

import { useTranslations } from 'next-intl';
import { useId, useState, useTransition, type ReactNode } from 'react';

import type { LineMember, VoiceRouting } from '@/api/contracts/voice-routing';
import { useRouter } from '@/i18n/navigation';

import { saveLineRouting, saveMemberPhone } from './line-actions';
import styles from './PhoneLine.module.css';

type T = ReturnType<typeof useTranslations<'channels.phoneLine'>>;

function nameOf(m: LineMember): string {
  return m.name?.trim() || m.email?.trim() || m.id;
}

function find(members: readonly LineMember[], id: string | null): LineMember | null {
  return id ? (members.find((m) => m.id === id) ?? null) : null;
}

/**
 * A phone line's call routing - the old app's routing page, in this one's
 * words and parts. Two questions, each with its mode and what that mode
 * needs: who answers when a customer calls, and how a call out is placed.
 *
 * Nothing is written until Save; the person a mode rings can have their
 * mobile set right under their name, since without it that mode rings no one.
 */
export function LineRouting({
  lineId,
  initial,
  members,
  teams,
  meId,
}: {
  readonly lineId: string;
  readonly initial: VoiceRouting;
  readonly members: readonly LineMember[];
  readonly teams: readonly { readonly id: string; readonly name: string }[];
  readonly meId: string | null;
}) {
  const t = useTranslations('channels.phoneLine');
  const [routing, setRouting] = useState<VoiceRouting>(initial);
  const [saved, setSaved] = useState<{ readonly ok: boolean; readonly text: string } | null>(null);
  const [isPending, startTransition] = useTransition();
  const set = (next: Partial<VoiceRouting>) => {
    setSaved(null);
    setRouting((r) => ({ ...r, ...next }));
  };

  const forward = routing.inboundMode === 'FORWARD_TO_AGENT';
  const agentFirst = routing.outboundMode === 'AGENT_FIRST';
  const inboundAgent = find(members, routing.defaultAgentId);
  const explicitOutbound = find(members, routing.agentFirstAgentId);
  const outboundAgent = explicitOutbound ?? inboundAgent;

  const inboundWarning = !forward
    ? null
    : !inboundAgent
      ? t('inbound.forwardMissingAgent')
      : !inboundAgent.phoneNumber
        ? t('inbound.forwardMissingPhone')
        : null;
  const outboundWarning = !agentFirst
    ? null
    : !outboundAgent
      ? t('outbound.agentFirstMissingAgent')
      : !outboundAgent.phoneNumber
        ? t('outbound.agentFirstMissingPhone')
        : null;

  return (
    <form
      className={styles.form}
      data-testid="line-routing"
      onSubmit={(e) => {
        e.preventDefault();
        setSaved(null);
        startTransition(async () => {
          const answer = await saveLineRouting(lineId, routing);
          if (answer.ok) {
            setRouting(answer.routing);
            setSaved({ ok: true, text: t('saved') });
          } else {
            setSaved({
              ok: false,
              text: t.has(`error.${answer.reason}`)
                ? t(`error.${answer.reason}` as 'error.failed')
                : t('error.failed'),
            });
          }
        });
      }}
    >
      <Section title={t('inbound.title')} sub={t('inbound.subtitle')} testId="line-inbound">
        <Modes
          name="inbound-mode"
          value={routing.inboundMode}
          onChange={(v) => set({ inboundMode: v as VoiceRouting['inboundMode'] })}
          options={[
            {
              value: 'IN_PLATFORM',
              title: t('inbound.modeInPlatform'),
              hint: t('inbound.modeInPlatformHint'),
            },
            {
              value: 'FORWARD_TO_AGENT',
              title: t('inbound.modeForward'),
              hint: t('inbound.modeForwardHint'),
            },
          ]}
        />

        <Field label={t('inbound.agentLabel')} hint={t('inbound.agentHint')}>
          {(id) => (
            <MemberSelect
              id={id}
              t={t}
              members={members}
              value={routing.defaultAgentId}
              onChange={(v) => set({ defaultAgentId: v })}
              placeholder={t('inbound.agentPlaceholder')}
              testId="line-inbound-agent"
            />
          )}
        </Field>
        {forward && inboundAgent ? (
          <MemberPhone key={inboundAgent.id} member={inboundAgent} meId={meId} t={t} />
        ) : null}

        {!forward ? (
          <>
            <Field label={t('inbound.ringTimeoutLabel')} hint={t('inbound.ringTimeoutHint')}>
              {(id) => (
                <span className={styles.seconds}>
                  <input
                    id={id}
                    type="number"
                    min={5}
                    max={120}
                    className={styles.number}
                    value={routing.ringTimeoutSeconds || ''}
                    data-testid="line-ring-timeout"
                    onChange={(e) => set({ ringTimeoutSeconds: Number(e.target.value) || 0 })}
                  />
                  <span>{t('seconds')}</span>
                </span>
              )}
            </Field>

            <Field label={t('inbound.fallbackDeptLabel')} hint={t('inbound.fallbackDeptHint')}>
              {(id) => (
                <select
                  id={id}
                  className={styles.select}
                  value={routing.fallbackDepartmentId ?? ''}
                  data-testid="line-fallback-team"
                  onChange={(e) => set({ fallbackDepartmentId: e.target.value || null })}
                >
                  <option value="">{t('inbound.fallbackDeptAll')}</option>
                  {teams.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>

            <Field label={t('inbound.autoHangupLabel')} hint={t('inbound.autoHangupHint')}>
              {(id) => (
                <span className={styles.seconds}>
                  <label className={styles.check}>
                    <input
                      type="checkbox"
                      checked={routing.autoHangupSeconds !== null}
                      data-testid="line-auto-hangup"
                      onChange={(e) =>
                        set({
                          autoHangupSeconds: e.target.checked
                            ? Math.min(120, Math.max(10, (routing.ringTimeoutSeconds || 20) + 30))
                            : null,
                        })
                      }
                    />
                    <span>{t('inbound.autoHangupEnable')}</span>
                  </label>
                  {routing.autoHangupSeconds !== null ? (
                    <>
                      <input
                        id={id}
                        type="number"
                        min={10}
                        max={120}
                        className={styles.number}
                        value={routing.autoHangupSeconds || ''}
                        aria-label={t('inbound.autoHangupLabel')}
                        data-testid="line-auto-hangup-seconds"
                        onChange={(e) => set({ autoHangupSeconds: Number(e.target.value) || 0 })}
                      />
                      <span>{t('seconds')}</span>
                    </>
                  ) : null}
                </span>
              )}
            </Field>
          </>
        ) : null}

        {inboundWarning ? (
          <p className={styles.warning} data-testid="line-inbound-warning">
            {inboundWarning}
          </p>
        ) : null}
      </Section>

      <Section title={t('outbound.title')} sub={t('outbound.subtitle')} testId="line-outbound">
        <Modes
          name="outbound-mode"
          value={routing.outboundMode}
          onChange={(v) => set({ outboundMode: v as VoiceRouting['outboundMode'] })}
          options={[
            {
              value: 'IN_PLATFORM',
              title: t('outbound.modeInPlatform'),
              hint: t('outbound.modeInPlatformHint'),
            },
            {
              value: 'AGENT_FIRST',
              title: t('outbound.modeAgentFirst'),
              hint: t('outbound.modeAgentFirstHint'),
            },
          ]}
        />

        {agentFirst ? (
          <>
            <Field label={t('outbound.agentLabel')} hint={t('outbound.agentHint')}>
              {(id) => (
                <>
                  <MemberSelect
                    id={id}
                    t={t}
                    members={members}
                    value={routing.agentFirstAgentId}
                    onChange={(v) => set({ agentFirstAgentId: v })}
                    placeholder={
                      inboundAgent
                        ? t('outbound.agentInheritsInbound', { name: nameOf(inboundAgent) })
                        : t('outbound.agentPlaceholder')
                    }
                    testId="line-outbound-agent"
                  />
                  {!explicitOutbound && inboundAgent ? (
                    <span className={styles.hint}>
                      {t('outbound.fallbackHint', { name: nameOf(inboundAgent) })}
                    </span>
                  ) : null}
                </>
              )}
            </Field>
            {outboundAgent && !(forward && outboundAgent.id === inboundAgent?.id) ? (
              <MemberPhone key={outboundAgent.id} member={outboundAgent} meId={meId} t={t} />
            ) : null}

            <label className={styles.check} data-testid="line-open-workspace">
              <input
                type="checkbox"
                checked={routing.openWorkspaceOnAgentFirst}
                onChange={(e) => set({ openWorkspaceOnAgentFirst: e.target.checked })}
              />
              <span className={styles.checkText}>
                <span className={styles.label}>{t('outbound.openWorkspaceLabel')}</span>
                <span className={styles.hint}>{t('outbound.openWorkspaceHint')}</span>
              </span>
            </label>
          </>
        ) : null}

        {outboundWarning ? (
          <p className={styles.warning} data-testid="line-outbound-warning">
            {outboundWarning}
          </p>
        ) : null}
      </Section>

      <footer className={styles.foot}>
        {saved ? (
          <p
            className={styles.saved}
            role="status"
            data-kind={saved.ok ? 'ok' : 'problem'}
            data-testid="line-saved"
          >
            {saved.text}
          </p>
        ) : null}
        <button
          type="submit"
          className={styles.save}
          disabled={isPending}
          data-testid="line-save"
        >
          {isPending ? t('saving') : t('save')}
        </button>
      </footer>
    </form>
  );
}

function Section({
  title,
  sub,
  testId,
  children,
}: {
  readonly title: string;
  readonly sub: string;
  readonly testId: string;
  readonly children: ReactNode;
}) {
  return (
    <section className={styles.section} data-testid={testId}>
      <header className={styles.sectionHead}>
        <h2 className={styles.sectionTitle}>{title}</h2>
        <p className={styles.sectionSub}>{sub}</p>
      </header>
      {children}
    </section>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  readonly label: string;
  readonly hint?: string;
  readonly children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className={styles.field}>
      <label className={styles.label} htmlFor={id}>
        {label}
      </label>
      {hint ? <span className={styles.hint}>{hint}</span> : null}
      {children(id)}
    </div>
  );
}

function Modes({
  name,
  value,
  onChange,
  options,
}: {
  readonly name: string;
  readonly value: string;
  readonly onChange: (v: string) => void;
  readonly options: readonly { readonly value: string; readonly title: string; readonly hint: string }[];
}) {
  return (
    <div className={styles.modes} role="radiogroup">
      {options.map((o) => (
        <label
          key={o.value}
          className={styles.mode}
          data-current={o.value === value ? 'yes' : 'no'}
          data-testid={`${name}-${o.value}`}
        >
          <input
            type="radio"
            name={name}
            className="srOnly"
            value={o.value}
            checked={o.value === value}
            onChange={() => onChange(o.value)}
          />
          <span className={styles.radio} aria-hidden="true" />
          <span className={styles.modeBody}>
            <span className={styles.modeTitle}>{o.title}</span>
            <span className={styles.hint}>{o.hint}</span>
          </span>
        </label>
      ))}
    </div>
  );
}

function MemberSelect({
  id,
  t,
  members,
  value,
  onChange,
  placeholder,
  testId,
}: {
  readonly id: string;
  readonly t: T;
  readonly members: readonly LineMember[];
  readonly value: string | null;
  readonly onChange: (v: string | null) => void;
  readonly placeholder: string;
  readonly testId: string;
}) {
  return (
    <select
      id={id}
      className={styles.select}
      value={value ?? ''}
      data-testid={testId}
      onChange={(e) => onChange(e.target.value || null)}
    >
      <option value="">{placeholder}</option>
      {/* A saved person who is no longer listed stays choosable, so Save never drops them unseen. */}
      {value && !members.some((m) => m.id === value) ? (
        <option value={value}>{t('unknownMember')}</option>
      ) : null}
      {members.map((m) => (
        <option key={m.id} value={m.id}>
          {m.phoneNumber ? nameOf(m) : t('noPhone', { name: nameOf(m) })}
        </option>
      ))}
    </select>
  );
}

/** The mobile this person is rung on, set here: theirs through their account, an agent's through the member route. */
function MemberPhone({
  member,
  meId,
  t,
}: {
  readonly member: LineMember;
  readonly meId: string | null;
  readonly t: T;
}) {
  const router = useRouter();
  const id = useId();
  const [value, setValue] = useState(member.phoneNumber ?? '');
  const [note, setNote] = useState<{ readonly ok: boolean; readonly text: string } | null>(null);
  const [isPending, startTransition] = useTransition();

  return (
    <div className={styles.phone} data-testid="member-phone">
      <label className={styles.label} htmlFor={id}>
        {member.id === meId ? t('agentPhone.labelYou') : t('agentPhone.label', { name: nameOf(member) })}
      </label>
      <span className={styles.hint}>{t('agentPhone.hint')}</span>
      <span className={styles.phoneRow}>
        <input
          id={id}
          type="tel"
          inputMode="tel"
          dir="ltr"
          className={styles.text}
          value={value}
          placeholder="+972501234567"
          data-testid="member-phone-input"
          onChange={(e) => {
            setNote(null);
            setValue(e.target.value);
          }}
        />
        <button
          type="button"
          className={styles.secondary}
          disabled={isPending || value.trim() === (member.phoneNumber ?? '')}
          data-testid="member-phone-save"
          onClick={() => {
            setNote(null);
            startTransition(async () => {
              const answer = await saveMemberPhone(member.id, value);
              if (answer.ok) {
                setValue(answer.phone ?? '');
                setNote({ ok: true, text: t('agentPhone.saved') });
                router.refresh();
              } else {
                setNote({
                  ok: false,
                  text:
                    answer.reason === 'notHere'
                      ? t('agentPhone.notHere', { name: nameOf(member) })
                      : t(`agentPhone.${answer.reason}`),
                });
              }
            });
          }}
        >
          {isPending ? t('saving') : t('agentPhone.save')}
        </button>
      </span>
      {note ? (
        <span
          className={styles.phoneNote}
          role="status"
          data-kind={note.ok ? 'ok' : 'problem'}
          data-testid="member-phone-note"
        >
          {note.text}
        </span>
      ) : null}
    </div>
  );
}
