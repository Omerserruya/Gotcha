'use client';

import { useTranslations } from 'next-intl';
import { useId, useState, useTransition } from 'react';

import { PERMISSIONS } from '@/permissions/catalogue';
import { usePermissions } from '@/permissions/permissions-context';

import styles from './Learning.module.css';
import { setLearningEnabled, undoLearned, type LearningProblem } from './learning-actions';

/**
 * Daily learning on or off (Omer, 29.11; Backend: off by default, ADMIN only).
 * Optimistic: it moves at once; a refusal moves it back and says why.
 */
export function LearningSwitch({
  enabled,
  label,
  className,
}: {
  readonly enabled: boolean;
  /** The switch's own words; the daily screen's sentence when not given. */
  readonly label?: string;
  /** Its row's look where it sits elsewhere (Knowledge, 08.12); the daily screen's box when not given. */
  readonly className?: string;
}) {
  const t = useTranslations('knowledge.learning');
  const { canSee } = usePermissions();
  const canChange = canSee(PERMISSIONS.ai.knowledge.write);
  const [on, setOn] = useState(enabled);
  const [problem, setProblem] = useState<LearningProblem | null>(null);
  const [saving, startSaving] = useTransition();
  const id = useId();

  const flip = () => {
    const next = !on;
    setOn(next);
    setProblem(null);
    startSaving(async () => {
      const result = await setLearningEnabled(next);
      if (!result.ok) {
        setOn(!next);
        setProblem(result.reason);
      }
    });
  };

  return (
    <div className={className ?? styles.switchRow} data-testid="learning-switch-row">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-labelledby={`${id}-label`}
        className={styles.switch}
        data-on={on ? 'yes' : 'no'}
        disabled={saving || !canChange}
        onClick={flip}
        data-testid="learning-switch"
      />
      <span id={`${id}-label`} className={styles.switchLabel}>
        {label ?? t('switch.label')}
        {canChange ? null : <span className={styles.quiet}> {t('switch.readOnly')}</span>}
      </span>
      {problem ? (
        <p className={styles.problem} role="alert" data-testid="learning-switch-problem">
          {t(`problem.${problem}`)}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Undo one learned item, or a whole day's run (Backend: DELETE, 200 `{ removed }`).
 * A run asks first: it takes back everything that day learned.
 */
export function UndoLearned({
  target,
  count,
}: {
  readonly target: { readonly item: string } | { readonly run: string };
  /** A run's items, for its question. */
  readonly count?: number;
}) {
  const t = useTranslations('knowledge.learning');
  const [state, setState] = useState<'idle' | 'asking' | 'done' | LearningProblem>('idle');
  const [pending, start] = useTransition();
  const run = 'run' in target;
  const testid = run ? `learning-undo-run-${target.run}` : `learning-undo-${target.item}`;

  const undo = () =>
    start(async () => {
      const result = await undoLearned(target);
      setState(result.ok ? 'done' : result.reason);
    });

  if (state === 'done') {
    return (
      <span className={styles.quiet} role="status" data-testid={`${testid}-done`}>
        {t('undone')}
      </span>
    );
  }
  return (
    <span className={styles.undo}>
      {state === 'asking' ? (
        <span className={styles.ask} role="group" data-testid={`${testid}-ask`}>
          <span>{t('run.confirm', { count: count ?? 0 })}</span>
          <button
            type="button"
            className={styles.danger}
            disabled={pending}
            onClick={undo}
            data-testid={`${testid}-yes`}
          >
            {t('run.yes')}
          </button>
          <button
            type="button"
            className={styles.quietButton}
            disabled={pending}
            onClick={() => setState('idle')}
          >
            {t('run.back')}
          </button>
        </span>
      ) : (
        <button
          type="button"
          className={styles.quietButton}
          disabled={pending}
          onClick={run ? () => setState('asking') : undo}
          data-testid={testid}
        >
          {run ? t('run.undo') : t('item.undo')}
        </button>
      )}
      {state === 'forbidden' || state === 'gone' || state === 'failed' ? (
        <span className={styles.problem} role="alert" data-testid={`${testid}-problem`}>
          {t(`problem.${state}`)}
        </span>
      ) : null}
    </span>
  );
}
