'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState, useTransition } from 'react';

import type { AutomationRun, RunStep } from '@/api/contracts/automations';
import { UserText } from '@/design-system/primitives/text/UserText';

import { decideJudge, readRun, type JudgeDecision, type JudgeRefusal } from './automation-actions';
import styles from './Builder.module.css';

type Run = AutomationRun & { readonly steps: readonly RunStep[] };

/** How long the screen keeps reading after an approval: the worker answers in seconds. */
export const APPROVE_POLL_MS = 2000;
export const APPROVE_POLL_TRIES = 15;

const FAILED = ['not_found', 'too_old', 'already_dm', 'no_account', 'send_failed'] as const;
const DECIDED_BY = ['rule', 'model', 'error'] as const;

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** The judge step's own record (chatbot 9876728d9), read defensively: any field may be missing. */
export function judgeOf(step: RunStep) {
  const out = step.output ?? {};
  const action = text(out.action);
  const decidedBy = text(out.decidedBy);
  const failure = action.startsWith('approve_') ? action.slice('approve_'.length) : null;
  return {
    action,
    decidedBy: (DECIDED_BY as readonly string[]).includes(decidedBy)
      ? (decidedBy as (typeof DECIDED_BY)[number])
      : null,
    failure:
      failure && (FAILED as readonly string[]).includes(failure)
        ? (failure as (typeof FAILED)[number])
        : failure
          ? ('send_failed' as const)
          : null,
    publicText: text(out.publicText),
    dmText: text(out.dmText),
    reason: text(out.reason),
  };
}

/**
 * ★★ P4: what "AI decides on the comment" decided, in the run log - who
 * decided it, the texts, and for a watch-mode proposal, Approve and Reject
 * (owner or admin; the route's requireRole("OWNER", "ADMIN")). An approval
 * is queued: the run is read again until the step says how it went.
 */
export function JudgeRunStep({
  runId,
  step,
  canJudge,
  onRun,
}: {
  readonly runId: string;
  readonly step: RunStep;
  readonly canJudge: boolean;
  readonly onRun: (run: Run) => void;
}) {
  const t = useTranslations('automations.runLog.judge');
  const branches = useTranslations('automations.branches');
  const judge = judgeOf(step);
  const [pending, start] = useTransition();
  const [refused, setRefused] = useState<JudgeRefusal | null>(null);
  const [waiting, setWaiting] = useState(false);
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  const follow = async () => {
    setWaiting(true);
    for (let i = 0; i < APPROVE_POLL_TRIES && alive.current; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, APPROVE_POLL_MS));
      const run = await readRun(runId);
      const now = run?.steps.find((s) => s.nodeId === step.nodeId);
      if (run && now && judgeOf(now).action !== 'approving') {
        if (alive.current) onRun(run);
        break;
      }
    }
    if (alive.current) setWaiting(false);
  };

  const decide = (action: JudgeDecision) => {
    setRefused(null);
    start(async () => {
      const answer = await decideJudge(runId, step.nodeId, action);
      if (!answer.ok) {
        setRefused(answer.reason);
        // Someone else answered: show what they chose.
        if (answer.reason === 'decided') {
          const run = await readRun(runId);
          if (run) onRun(run);
        }
        return;
      }
      if (answer.action === 'approving') await follow();
      else {
        const run = await readRun(runId);
        if (run) onRun(run);
      }
    });
  };

  const busy = pending || waiting || judge.action === 'approving';
  return (
    <div className={styles.judgeRun} data-testid={`judge-run-${step.nodeId}`}>
      {judge.decidedBy ? (
        <span className={styles.quiet} data-testid="judge-decided-by">
          {t(`decidedBy.${judge.decidedBy}`)}
        </span>
      ) : null}
      {judge.publicText ? (
        <p className={styles.judgeText}>
          <span className={styles.fieldLabel}>{branches('public')}</span>{' '}
          <UserText>{judge.publicText}</UserText>
        </p>
      ) : null}
      {judge.dmText ? (
        <p className={styles.judgeText}>
          <span className={styles.fieldLabel}>{t('dmText')}</span>{' '}
          <UserText>{judge.dmText}</UserText>
        </p>
      ) : null}
      {judge.reason ? (
        <p className={styles.quiet}>
          <UserText>{judge.reason}</UserText>
        </p>
      ) : null}

      {judge.action === 'proposed' ? (
        <div className={styles.judgeDecide}>
          <span className={styles.runStatus} data-status="waiting">
            {t('proposed')}
          </span>
          {canJudge ? (
            <>
              <button
                type="button"
                className={styles.textButton}
                disabled={busy}
                onClick={() => decide('approve')}
                data-testid={`judge-approve-${step.nodeId}`}
              >
                {t('approve')}
              </button>
              <button
                type="button"
                className={styles.textButton}
                disabled={busy}
                onClick={() => decide('reject')}
                data-testid={`judge-reject-${step.nodeId}`}
              >
                {t('reject')}
              </button>
            </>
          ) : null}
          {/* The step still reads "proposed" until the run is read again. */}
          {waiting ? (
            <span className={styles.quiet} data-testid="judge-approving">
              {t('approving')}
            </span>
          ) : null}
        </div>
      ) : judge.action === 'approving' ? (
        <span className={styles.quiet} data-testid="judge-approving">
          {t('approving')}
        </span>
      ) : judge.action === 'approved' || judge.action === 'rejected' ? (
        <span className={styles.quiet} data-testid="judge-outcome">
          {t(judge.action)}
        </span>
      ) : judge.failure ? (
        <p className={styles.problem} data-testid="judge-failed">
          {t(`failed.${judge.failure}`)}
        </p>
      ) : null}

      {refused ? (
        <p className={styles.problem} role="alert" data-testid="judge-refused">
          {t(`refused.${refused}`)}
        </p>
      ) : null}
    </div>
  );
}
