'use client';

import { useTranslations } from 'next-intl';
import { useState, useTransition } from 'react';

import type { CredentialField } from '@/api/contracts/integrations';
import { useRouter } from '@/i18n/navigation';

import { connectIntegration } from './connect-actions';
import { configFor, credentialsFor } from './connect-form';
import styles from './Capabilities.module.css';

/**
 * 10's Connect for a system that connects with credentials - live (Omer,
 * 2026-10-04). The fields are the catalogue's own (`authSchema.fields`), in
 * its words; a secret is a password field and is never shown back. Nothing is
 * sent until the button is pressed.
 */
export function ConnectForm({
  slug,
  name,
  fields,
  configFields = [],
  label,
}: {
  readonly slug: string;
  readonly name: string;
  readonly fields: readonly CredentialField[];
  /** Settings that are not secrets, sent as `config` (the catalogue's `configFields`). */
  readonly configFields?: readonly CredentialField[];
  /** The button's words, when the caller names the system in them (onboarding). */
  readonly label?: string;
}) {
  const t = useTranslations('capabilities.available');
  const tf = useTranslations('capabilities.fieldLabels');
  /* A line on where a system's credentials come from, for the systems we have one for. */
  const th = useTranslations('capabilities.connectHelp');
  /*
   * The catalogue's labels are its own English ("API key"). The common ones
   * are said in the screen's language; any other is shown as the catalogue
   * wrote it, never guessed.
   */
  const labelOf = (label: string) => {
    const known = label
      .trim()
      .toLowerCase()
      .replace(/[^a-z]+/g, '_');
    return tf.has(known) ? tf(known) : label;
  };
  const router = useRouter();
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      fields.map((f) => [f.key, f.type === 'select' ? (f.default ?? f.options?.[0] ?? '') : '']),
    ),
  );
  const [config, setConfig] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const ready = credentialsFor(fields, values) !== null && configFor(configFields, config) !== null;

  function connect() {
    setProblem(null);
    startTransition(async () => {
      const result = await connectIntegration(slug, values, config);
      if (result.ok) router.refresh();
      // 422: which way it failed, in the reader's words (ai 36739bcc); with
      // no code, the backend's own sentence, written for the merchant (1aaaefe4).
      else if (result.reason === 'validation')
        setProblem(
          result.code
            ? t(`error.${result.code}`, { name })
            : (result.message ?? t('error.validation', { name })),
        );
      else setProblem(t(`error.${result.reason}`, { name }));
    });
  }

  return (
    <form
      className={styles.connectForm}
      data-testid="connect-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready && !isPending) connect();
      }}
    >
      {fields.map((field) => (
        <label key={field.key} className={styles.connectField}>
          <span className={styles.connectLabel}>{labelOf(field.label)}</span>
          {field.type === 'select' ? (
            <select
              className={styles.connectBox}
              value={values[field.key]}
              data-testid={`connect-${field.key}`}
              onChange={(e) => setValues({ ...values, [field.key]: e.target.value })}
            >
              {(field.options ?? []).map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          ) : (
            <input
              className={styles.connectBox}
              type={field.type === 'password' ? 'password' : field.type === 'url' ? 'url' : 'text'}
              autoComplete="off"
              spellCheck={false}
              dir="ltr"
              placeholder={field.placeholder}
              required={field.required}
              value={values[field.key]}
              data-testid={`connect-${field.key}`}
              onChange={(e) => setValues({ ...values, [field.key]: e.target.value })}
            />
          )}
        </label>
      ))}
      {configFields.map((field) => (
        <label key={`config-${field.key}`} className={styles.connectField}>
          <span className={styles.connectLabel}>
            {labelOf(field.label)}
            {field.required ? null : ` ${t('optional')}`}
          </span>
          <input
            className={styles.connectBox}
            type={field.type === 'url' ? 'url' : 'text'}
            autoComplete="off"
            spellCheck={false}
            dir="ltr"
            placeholder={field.placeholder}
            required={field.required}
            value={config[field.key] ?? ''}
            data-testid={`connect-config-${field.key}`}
            onChange={(e) => setConfig({ ...config, [field.key]: e.target.value })}
          />
        </label>
      ))}
      {th.has(slug) ? (
        <p className={styles.connectNote} data-testid="connect-help">
          {th(slug as 'konimbo')}
        </p>
      ) : null}
      <div className={styles.connectFoot}>
        <button
          type="submit"
          className={styles.connectButton}
          disabled={!ready || isPending}
          data-testid="connect-submit"
        >
          {isPending ? t('connecting') : (label ?? t('connect'))}
        </button>
        {problem ? (
          <span className={styles.connectProblem} role="alert" data-testid="connect-problem">
            {problem}
          </span>
        ) : (
          <span className={styles.connectNote}>{t('secretNote')}</span>
        )}
      </div>
    </form>
  );
}
