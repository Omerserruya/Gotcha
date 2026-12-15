'use client';

import { useTranslations } from 'next-intl';
import { useState, useTransition, type ReactNode } from 'react';

import type { GapField, JobGap } from '@/api/contracts/onboarding-v2';
import { typedDir } from '@/lib/typed-dir';

import { addPolicy, editLearned, type AddPolicyResult } from './learned-actions';
import styles from './Onboarding.module.css';

/** The two policies a PARTIAL scan asks for (Omer's batch, 2026-12-15). */
export const FILL_POLICIES = ['returns', 'shipping'] as const;
type FillPolicy = (typeof FILL_POLICIES)[number];

type Refusal = Exclude<AddPolicyResult, { ok: true }>['reason'];

/** What the owner typed, trimmed: the contact edit carries only what is there. */
export function contactEdit(phone: string, email: string, address: string) {
  const value: Record<string, unknown> = {};
  if (phone.trim()) value.phones = [phone.trim()];
  if (email.trim()) value.emails = [email.trim()];
  if (address.trim()) value.address = address.trim();
  return Object.keys(value).length > 0 ? value : null;
}

/**
 * What a PARTIAL scan could not read, given in place (Supervisor, 2026-12-15):
 * the returns and shipping policy pasted, and the contact details typed. Each
 * goes through Backend's /learned, which writes what was learned AND the
 * knowledge base, so GOTCHA answers from it at once.
 *
 * Never a dead end: whatever saved stays saved (a second press never sends
 * it again), a refusal says why beside its own field, and the way on is
 * always there - Skip leaves Home's to-do (complete_business_details).
 */
export function FillMissing({
  gaps,
  onFinished,
  skip,
  extra,
  disabled = false,
}: {
  /** One per field; only these fields are asked for. */
  readonly gaps: readonly JobGap[];
  /** Everything filled has saved: move on. */
  readonly onFinished: () => void;
  /** The way on without filling; absent where there is nowhere to skip to. */
  readonly skip?: ReactNode;
  /** Another action beside them (the scan's "Try reading again"). */
  readonly extra?: ReactNode;
  /** Preview: drawn, never sent. */
  readonly disabled?: boolean;
}) {
  const t = useTranslations('onboarding.scan.partial');
  const tr = useTranslations('onboarding.review.add.refused');
  const asks = (field: GapField) => gaps.some((gap) => gap.field === field);

  const [policy, setPolicy] = useState<Record<FillPolicy, string>>({ returns: '', shipping: '' });
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [address, setAddress] = useState('');
  const [saved, setSaved] = useState<ReadonlySet<string>>(new Set());
  const [refused, setRefused] = useState<Partial<Record<FillPolicy, Refusal>>>({});
  const [contactFailed, setContactFailed] = useState(false);
  const [pending, start] = useTransition();

  const save = () =>
    start(async () => {
      const done = new Set(saved);
      const nextRefused: Partial<Record<FillPolicy, Refusal>> = {};
      let failed = false;
      if (asks('policies')) {
        // One after another: each answer rewrites what was learned.
        for (const kind of FILL_POLICIES) {
          const text = policy[kind].trim();
          if (!text || done.has(kind)) continue;
          const result = await addPolicy(kind, text);
          if (result.ok) done.add(kind);
          else {
            nextRefused[kind] = result.reason;
            failed = true;
          }
        }
      }
      let contactNotSaved = false;
      const contact = asks('contact') ? contactEdit(phone, email, address) : null;
      if (contact && !done.has('contact')) {
        const result = await editLearned({ section: 'contact', value: contact });
        if (result.ok) done.add('contact');
        else {
          contactNotSaved = true;
          failed = true;
        }
      }
      setSaved(done);
      setRefused(nextRefused);
      setContactFailed(contactNotSaved);
      if (!failed) onFinished();
    });

  return (
    <section className={styles.fill} data-testid="fill-missing">
      <ul className={styles.fillWhy}>
        {gaps.map((gap) => (
          <li key={gap.field} data-testid={`fill-gap-${gap.field}`} data-reason={gap.reason}>
            {t(`${gap.reason === 'site_blocked' ? 'blocked' : 'notFound'}.${gap.field}`)}
          </li>
        ))}
      </ul>
      <p className={styles.quiet}>{t('why')}</p>

      {asks('policies')
        ? FILL_POLICIES.map((kind) => (
            <label key={kind} className={styles.field}>
              <span className={styles.fieldLabel}>{t(kind)}</span>
              <textarea
                // Empty: the page's direction, so the Hebrew placeholder reads in order.
                dir={typedDir(policy[kind])}
                className={styles.textarea}
                rows={4}
                placeholder={t('pasteHint')}
                value={policy[kind]}
                readOnly={saved.has(kind)}
                onChange={(event) => setPolicy((held) => ({ ...held, [kind]: event.target.value }))}
                data-testid={`fill-${kind}`}
              />
              {refused[kind] ? (
                <span className={styles.problem} role="alert" data-testid={`fill-${kind}-refused`}>
                  {tr(refused[kind])}
                </span>
              ) : null}
            </label>
          ))
        : null}

      {asks('contact') ? (
        <div className={styles.fillContact}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>{t('phone')}</span>
            <input
              type="tel"
              dir="ltr"
              autoComplete="tel"
              className={styles.select}
              value={phone}
              readOnly={saved.has('contact')}
              onChange={(event) => setPhone(event.target.value)}
              data-testid="fill-phone"
            />
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>{t('email')}</span>
            <input
              type="email"
              dir="ltr"
              autoComplete="email"
              className={styles.select}
              value={email}
              readOnly={saved.has('contact')}
              onChange={(event) => setEmail(event.target.value)}
              data-testid="fill-email"
            />
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>{t('address')}</span>
            <input
              type="text"
              dir="auto"
              autoComplete="street-address"
              className={styles.select}
              value={address}
              readOnly={saved.has('contact')}
              onChange={(event) => setAddress(event.target.value)}
              data-testid="fill-address"
            />
          </label>
          {contactFailed ? (
            <span className={styles.problem} role="alert" data-testid="fill-contact-failed">
              {t('saveFailed')}
            </span>
          ) : null}
        </div>
      ) : null}

      <span className={styles.actions}>
        <button
          type="button"
          className={styles.primary}
          onClick={save}
          disabled={pending || disabled}
          data-testid="fill-save"
        >
          {pending ? t('saving') : t('save')}
        </button>
        {skip}
        {extra}
      </span>
      {skip ? (
        <p className={styles.quiet} data-testid="fill-skip-note">
          {t('skipNote')}
        </p>
      ) : null}
    </section>
  );
}
