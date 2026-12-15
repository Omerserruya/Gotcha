'use client';

import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useId, type ReactNode } from 'react';

import styles from './Builder.module.css';
import { MessageBox } from './MessageBox';
import {
  addRule,
  choiceOf,
  JUDGE_ACTIONS,
  JUDGE_INSTRUCTION_MAX,
  JUDGE_INTENTS,
  JUDGE_OUTCOMES,
  JUDGE_RULES_MAX,
  keywordsOf,
  moveRule,
  needsEmployee,
  newRuleId,
  removeRule,
  rulesOf,
  setChoice,
  setWhen,
  type JudgeRule,
} from './judge-rules';

type Data = Readonly<Record<string, unknown>>;

/** "Any", "yes" or "no" for a yes-or-no condition; any is no condition. */
const TRI = ['any', 'yes', 'no'] as const;
const triOf = (v: unknown) => (v === true ? 'yes' : v === false ? 'no' : 'any');
const fromTri = (v: string) => (v === 'yes' ? true : v === 'no' ? false : undefined);

/**
 * ★★ "AI DECIDES ON THE COMMENT" (Instagram plan P4, chatbot 9876728d9).
 * Watch (the default) proposes in the run log and sends nothing; live acts.
 * The rules come first, in order, and the first that matches decides; the
 * AI decides the rest. `employeePicker` is the inspector's own Pick, so a
 * saved employee that is no longer listed is kept and said, as everywhere;
 * `postPicker` is the trigger's, over the same accounts (null: none read).
 *
 * Copy: Omer's approved P4 batch (14.12), except the few words marked NEW
 * in the catalogue's batch to Supervisor.
 */
export function JudgeSection({
  data,
  set,
  employeePicker,
  postPicker,
  zone,
}: {
  readonly data: Data;
  readonly set: (patch: Data) => void;
  readonly employeePicker: ReactNode;
  readonly postPicker:
    ((ids: readonly string[], onChange: (ids: readonly string[]) => void) => ReactNode) | null;
  /** The editor's own zone, given to rules with hours when the step has none. */
  readonly zone: string;
}) {
  const t = useTranslations('automations.inspector.judge');
  const nodes = useTranslations('automations.nodes');
  const base = useId();
  const rules = rulesOf(data.rules);
  const mode = data.mode === 'live' ? 'live' : 'watch';
  const timeZone = typeof data.timeZone === 'string' && data.timeZone ? data.timeZone : null;
  const save = (next: readonly JudgeRule[]) =>
    set({
      rules: next.length > 0 ? next : undefined,
      // Hours mean nothing without a zone: the first rule with hours fixes it to the editor's.
      ...(timeZone === null && next.some((r) => r.when.hours) ? { timeZone: zone } : {}),
    });

  return (
    <>
      <div className={styles.checks} role="radiogroup" aria-label={nodes('ai_comment_judge')}>
        {(['watch', 'live'] as const).map((m) => (
          <label key={m} className={styles.check}>
            <input
              type="radio"
              name={`${base}-mode`}
              checked={mode === m}
              onChange={() => set({ mode: m })}
              data-testid={`judge-mode-${m}`}
            />
            {t(`mode.${m}`)}
          </label>
        ))}
      </div>

      <label className={styles.check}>
        <input
          type="checkbox"
          checked={data.noPricesInPublic !== false}
          onChange={(e) => set({ noPricesInPublic: e.target.checked })}
          data-testid="judge-no-prices"
        />
        {t('noPricesInPublic')}
      </label>

      <label className={styles.field}>
        <span className={styles.fieldLabel}>{t('instruction')}</span>
        <MessageBox
          value={typeof data.instruction === 'string' ? data.instruction : ''}
          maxLength={JUDGE_INSTRUCTION_MAX}
          dir="auto"
          onChange={(e) => set({ instruction: e.target.value || undefined })}
          data-testid="judge-instruction"
        />
      </label>

      {employeePicker}
      {needsEmployee(rules, data.aiAgentId) ? (
        <p className={styles.problem} data-testid="judge-needs-employee">
          {t('needsEmployee')}
        </p>
      ) : null}

      <section aria-labelledby={`${base}-rules`} data-testid="judge-rules">
        <h3 className={styles.fieldLabel} id={`${base}-rules`}>
          {t('rules.title')}
        </h3>
        <ol className={styles.judgeRules}>
          {rules.map((rule, i) => (
            <RuleCard
              key={rule.id}
              rule={rule}
              index={i}
              count={rules.length}
              zone={timeZone ?? zone}
              postPicker={postPicker}
              onRules={(edit) => save(edit(rules))}
            />
          ))}
        </ol>
        <button
          type="button"
          className={styles.textButton}
          disabled={rules.length >= JUDGE_RULES_MAX}
          onClick={() => save(addRule(rules, newRuleId(rules)))}
          data-testid="judge-add-rule"
        >
          {t('rules.add')}
        </button>
      </section>
    </>
  );
}

function RuleCard({
  rule,
  index,
  count,
  zone,
  postPicker,
  onRules,
}: {
  readonly rule: JudgeRule;
  readonly index: number;
  readonly count: number;
  readonly zone: string;
  readonly postPicker:
    ((ids: readonly string[], onChange: (ids: readonly string[]) => void) => ReactNode) | null;
  readonly onRules: (edit: (rules: readonly JudgeRule[]) => readonly JudgeRule[]) => void;
}) {
  const t = useTranslations('automations.inspector.judge.rules');
  const branch = useTranslations('automations.branches');
  const when = rule.when;
  const intents = Array.isArray(when.intents) ? when.intents : [];
  const choice = choiceOf(rule);
  const id = rule.id;
  const n = index + 1;
  const hours = when.hours;
  // "Choose the outcome" is one of the four things a rule can do; the outcome is then picked.
  const does = choice.startsWith('outcome:') ? 'outcome' : choice.replace('action:', '');
  const outcome = choice.startsWith('outcome:') ? choice.slice('outcome:'.length) : '';
  return (
    <li className={styles.judgeRule} data-testid={`judge-rule-${id}`}>
      <div className={styles.judgeRuleHead}>
        <span className={styles.fieldLabel}>{t('number', { n })}</span>
        <button
          type="button"
          className={styles.iconButton}
          aria-label={t('up', { n })}
          disabled={index === 0}
          onClick={() => onRules((all) => moveRule(all, id, -1))}
          data-testid={`judge-rule-up-${id}`}
        >
          <ArrowUp size={14} aria-hidden />
        </button>
        <button
          type="button"
          className={styles.iconButton}
          aria-label={t('down', { n })}
          disabled={index === count - 1}
          onClick={() => onRules((all) => moveRule(all, id, 1))}
          data-testid={`judge-rule-down-${id}`}
        >
          <ArrowDown size={14} aria-hidden />
        </button>
        <button
          type="button"
          className={styles.iconButton}
          aria-label={t('remove', { n })}
          onClick={() => onRules((all) => removeRule(all, id))}
          data-testid={`judge-rule-remove-${id}`}
        >
          <Trash2 size={14} aria-hidden />
        </button>
      </div>

      <div className={styles.checks} role="group" aria-label={t('intent')}>
        <span className={styles.fieldLabel}>{t('intent')}</span>
        {JUDGE_INTENTS.map((intent) => (
          <label key={intent} className={styles.check}>
            <input
              type="checkbox"
              checked={intents.includes(intent)}
              onChange={(e) =>
                onRules((all) =>
                  setWhen(all, id, {
                    intents: e.target.checked
                      ? [...intents, intent]
                      : intents.filter((x) => x !== intent),
                  }),
                )
              }
              data-testid={`judge-rule-intent-${id}-${intent}`}
            />
            {t(`intents.${intent}`)}
          </label>
        ))}
      </div>

      <label className={styles.field}>
        <span className={styles.fieldLabel}>{t('keywords')}</span>
        <input
          defaultValue={(Array.isArray(when.keywords) ? when.keywords : []).join(', ')}
          dir="auto"
          onBlur={(e) =>
            onRules((all) => setWhen(all, id, { keywords: keywordsOf(e.target.value) }))
          }
          data-testid={`judge-rule-keywords-${id}`}
        />
      </label>

      {postPicker ? (
        <div className={styles.field} data-testid={`judge-rule-posts-${id}`}>
          <span className={styles.fieldLabel}>{t('posts')}</span>
          {postPicker(Array.isArray(when.postIds) ? when.postIds : [], (ids) =>
            onRules((all) => setWhen(all, id, { postIds: [...ids] })),
          )}
        </div>
      ) : null}

      {(['knownCustomer', 'openDm'] as const).map((key) => (
        <label key={key} className={styles.field}>
          <span className={styles.fieldLabel}>{t(key)}</span>
          <select
            value={triOf(when[key])}
            onChange={(e) => onRules((all) => setWhen(all, id, { [key]: fromTri(e.target.value) }))}
            data-testid={`judge-rule-${key}-${id}`}
          >
            {TRI.map((v) => (
              <option key={v} value={v}>
                {v === 'any' ? t('any') : branch(v)}
              </option>
            ))}
          </select>
        </label>
      ))}

      <div className={styles.checks}>
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={hours !== undefined}
            onChange={(e) =>
              onRules((all) =>
                setWhen(all, id, {
                  hours: e.target.checked ? { from: '09:00', to: '18:00' } : undefined,
                }),
              )
            }
            data-testid={`judge-rule-hours-${id}`}
          />
          {t('hours')}
        </label>
        {hours ? (
          <>
            {(['from', 'to'] as const).map((end) => (
              <label key={end} className={styles.check}>
                {t(`hoursEnd.${end}`)}
                <input
                  type="time"
                  value={hours[end]}
                  required
                  onChange={(e) =>
                    onRules((all) =>
                      setWhen(all, id, { hours: { ...hours, [end]: e.target.value } }),
                    )
                  }
                  data-testid={`judge-rule-hours-${end}-${id}`}
                />
              </label>
            ))}
            <span className={styles.quiet}>{t('zone', { zone })}</span>
          </>
        ) : null}
      </div>

      <label className={styles.field}>
        <span className={styles.fieldLabel}>{t('then')}</span>
        <select
          value={does}
          onChange={(e) =>
            onRules((all) =>
              setChoice(
                all,
                id,
                e.target.value === 'outcome'
                  ? `outcome:${outcome || 'person'}`
                  : `action:${e.target.value}`,
              ),
            )
          }
          data-testid={`judge-rule-then-${id}`}
        >
          {does === '' ? <option value="" /> : null}
          {(['outcome', ...JUDGE_ACTIONS] as const).map((a) => (
            <option key={a} value={a}>
              {t(`action.${a}`)}
            </option>
          ))}
        </select>
      </label>
      {does === 'outcome' ? (
        <label className={styles.field}>
          <span className={styles.fieldLabel}>{t('action.outcome')}</span>
          <select
            value={outcome}
            onChange={(e) => onRules((all) => setChoice(all, id, `outcome:${e.target.value}`))}
            data-testid={`judge-rule-outcome-${id}`}
          >
            {JUDGE_OUTCOMES.map((o) => (
              <option key={o} value={o}>
                {branch(o)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </li>
  );
}
