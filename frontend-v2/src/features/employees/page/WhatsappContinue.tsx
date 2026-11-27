'use client';

import { useTranslations } from 'next-intl';

import { WHATSAPP_CONTINUE_WHEN, type Employee } from '@/api/contracts/employees';

import { typedDir } from '@/lib/typed-dir';

import { MAX_WHATSAPP_RULE, whatsappProblem, type WhatsappDraft } from './profile-plan';
import hire from '../hire/Hire.module.css';
import styles from './EmployeePage.module.css';

/**
 * Offer the visitor to continue on WhatsApp (Omer, 2026-11-27): on, and
 * when. Whether it can be offered is Backend's answer
 * (`whatsappContinueAvailable`): when it cannot, the switch is off and
 * disabled, and the reason is said. A custom "when" needs its words.
 */
export function WhatsappContinue({
  draft,
  available,
  onChange,
}: {
  readonly draft: WhatsappDraft;
  readonly available: Employee['whatsappContinueAvailable'];
  readonly onChange: (next: WhatsappDraft) => void;
}) {
  const t = useTranslations('employees.profile.whatsapp');
  const blocked = available !== null && !available.ok;
  const problem = whatsappProblem(draft);
  return (
    <div data-testid="profile-whatsapp-body">
      <label className={styles.switchRow}>
        <span className={styles.quiet} id="profile-whatsapp-label">
          {draft.enabled && !blocked ? t('on') : t('off')}
        </span>
        <input
          type="checkbox"
          role="switch"
          className={hire.switch}
          checked={draft.enabled && !blocked}
          disabled={blocked}
          aria-labelledby="profile-whatsapp-label"
          data-testid="profile-whatsapp"
          onChange={(e) => onChange({ ...draft, enabled: e.target.checked })}
        />
      </label>
      {blocked ? (
        <p className={styles.quiet} data-testid="profile-whatsapp-why">
          {t(`why.${available.why ?? 'other'}`)}
        </p>
      ) : null}
      {draft.enabled && !blocked ? (
        <div role="radiogroup" aria-label={t('when')} data-testid="profile-whatsapp-when">
          <span className={styles.quiet}>{t('when')}</span>
          {WHATSAPP_CONTINUE_WHEN.map((when) => (
            <label key={when} className={styles.switchRow}>
              <input
                type="radio"
                name="profile-whatsapp-when"
                checked={draft.when === when}
                data-testid={`profile-whatsapp-when-${when}`}
                onChange={() => onChange({ ...draft, when })}
              />
              <span>{t(`whenOption.${when}`)}</span>
            </label>
          ))}
          {draft.when === 'custom' ? (
            <textarea
              className={styles.field}
              dir={typedDir(draft.rule)}
              rows={2}
              value={draft.rule}
              placeholder={t('rulePlaceholder')}
              aria-label={t('rule')}
              data-testid="profile-whatsapp-rule"
              onChange={(e) => onChange({ ...draft, rule: e.target.value })}
            />
          ) : null}
          {problem ? (
            <p className={styles.problem} data-testid="profile-whatsapp-rule-needed">
              {problem === 'emptyRule'
                ? t('ruleNeeded')
                : t('ruleTooLong', { max: MAX_WHATSAPP_RULE })}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
