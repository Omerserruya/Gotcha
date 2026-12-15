'use client';

import { ChevronRight, MoreHorizontal } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useState, useTransition } from 'react';

import { humanizeTag } from '@/api/contracts/approvals';
import { skillStatus, type Skill, type SkillRun, type ToolChoice } from '@/api/contracts/skills';
import { Dialog, DialogContent } from '@/design-system/primitives/overlay/Dialog';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/design-system/primitives/overlay/Menu';
import { Link, useRouter } from '@/i18n/navigation';

import { FlowWorkspace, type FlowPanel } from './flow/FlowWorkspace';
import { integrationsOf } from './flow/flow-words';
import { useFlowCheck } from './flow/use-flow-check';
import {
  archiveSkill,
  giveSkill,
  readRuns,
  saveFlow,
  saveSkill,
  type SaveResult,
} from './skill-actions';
import {
  bodyOf,
  detailProblems,
  detailsOf,
  draftOf,
  draftProblems,
  type SkillDraft,
} from './skill-draft';
import { SkillForm } from './SkillForm';
import { avatarTone, employeeInitials } from './skill-words';
import type { Employee } from './NewSkill';
import styles from './SkillEditor.module.css';

/**
 * 09b - Edit a skill (design 6).
 *
 *   header   Skills › name, its standing; Run log; Save (PUT - every save is
 *            a new version, step ids sent back so a run in progress keeps its
 *            place)
 *   left     the skill, written (`SkillForm`)
 *   right    Used by - a switch per employee, written at once; the test
 *            panel, or the run log in its place
 *
 * ★ "USED BY" WRITES THE EMPLOYEE'S LIST. A skill given here starts in
 *   Watch (design: new skills watch first); On / Watch / Off per employee is
 *   07g's. A draft runs nowhere, so giving one makes it active first.
 * ★ The live test is the next phase: drawn, saying so, with the real 7-day
 *   numbers under it.
 */
export function SkillEditor({
  skill: initial,
  employees,
  tools,
  otherSkills,
}: {
  readonly skill: Skill;
  readonly employees: readonly Employee[] | null;
  readonly tools: readonly ToolChoice[] | null;
  readonly otherSkills: readonly { readonly id: string; readonly name: string }[];
}) {
  const t = useTranslations('skills');
  const format = useFormatter();
  const [skill, setSkill] = useState(initial);
  const [draft, setDraft] = useState<SkillDraft>(() => draftOf(initial));
  const [shown, setShown] = useState(false);
  const [result, setResult] = useState<SaveResult | null>(null);
  const [carried, setCarried] = useState<ReadonlyMap<string, string>>(
    () => new Map((initial.stats?.usedBy ?? []).map((u) => [u.aiAgentId, u.mode])),
  );
  const [giving, setGiving] = useState<string | null>(null);
  const [giveFailed, setGiveFailed] = useState<string | null>(null);
  const [log, setLog] = useState<
    | {
        readonly runs: readonly SkillRun[];
        readonly nextCursor: string | null;
      }
    | null
    | 'reading'
    | 'failed'
  >(null);
  const router = useRouter();
  /** Archive's confirmation: closed, open, or open and refused. */
  const [archiving, setArchiving] = useState<'closed' | 'open' | 'failed'>('closed');
  const [isArchiving, startArchive] = useTransition();
  const [isSaving, startSave] = useTransition();
  const [, startGive] = useTransition();
  /*
   * ★★ ITEM B: a skill the route reads with a flow opens as one (a list of
   * steps comes converted, nothing written until a save). The saved flow is
   * the last one this screen sent: a PUT answers without the editor's view.
   */
  const [graph, setGraph] = useState(initial.graph ?? null);
  const [savedGraph, setSavedGraph] = useState(initial.graph ?? null);
  const [converted, setConverted] = useState(initial.converted === true);
  const [viewRun, setViewRun] = useState<SkillRun | null>(null);
  const [panel, setPanel] = useState<FlowPanel>('side');
  const flow = graph !== null;
  const check = useFlowCheck(skill.id, graph);
  const flowErrors = check.state === 'read' && check.check.errors.length > 0;
  // A live skill never stops by accident: with errors its Save waits (Supervisor, 10.12).
  const blocked = flow && skill.status === 'active' && flowErrors;

  const problems = flow ? detailProblems(draft) : draftProblems(draft);
  const errors = new Map<string, string>(
    shown ? problems.map((p) => [p.field, t(`form.problems.${p.code}`)]) : [],
  );
  if (result && !result.ok && result.reason === 'invalid' && result.field) {
    errors.set(result.field, result.error || t('new.failed.invalid'));
  }
  const dirty = flow
    ? converted ||
      JSON.stringify(detailsOf(draft)) !== JSON.stringify(detailsOf(draftOf(skill))) ||
      JSON.stringify(graph) !== JSON.stringify(savedGraph)
    : JSON.stringify(bodyOf(draft)) !== JSON.stringify(bodyOf(draftOf(skill)));
  const status = skillStatus({
    ...skill,
    stats: skill.stats
      ? {
          ...skill.stats,
          usedBy: [...carried].map(([aiAgentId, mode], order) => ({
            aiAgentId,
            name: '',
            mode: mode as 'on' | 'watch' | 'off',
            order,
          })),
        }
      : null,
  });

  const save = () => {
    setShown(true);
    if (problems.length > 0 || blocked) return;
    setResult(null);
    startSave(async () => {
      const sent = graph;
      const saved = sent
        ? await saveFlow(skill.id, sent, detailsOf(draft))
        : await saveSkill(skill.id, bodyOf(draft));
      setResult(saved);
      if (saved.ok && sent) {
        setSavedGraph(sent);
        setConverted(false);
      }
      if (saved.ok) {
        setSkill({ ...saved.skill, stats: saved.skill.stats ?? skill.stats });
        setDraft(draftOf(saved.skill));
        setShown(false);
      }
    });
  };

  const give = (employee: Employee, on: boolean) => {
    setGiving(employee.id);
    setGiveFailed(null);
    startGive(async () => {
      if (on && skill.status === 'draft') {
        const active = await saveSkill(skill.id, { status: 'active' });
        if (!active.ok) {
          setGiveFailed(employee.id);
          setGiving(null);
          return;
        }
        setSkill({ ...active.skill, stats: active.skill.stats ?? skill.stats });
      }
      const list = await giveSkill(employee.id, skill.id, on ? 'watch' : null);
      if (list === null) setGiveFailed(employee.id);
      else {
        const row = list.skills.find((s) => s.skillId === skill.id);
        const next = new Map(carried);
        if (row) next.set(employee.id, row.mode);
        else next.delete(employee.id);
        setCarried(next);
      }
      setGiving(null);
    });
  };

  const archive = () =>
    startArchive(async () => {
      if (await archiveSkill(skill.id)) router.push('/studio/skills?archived=1');
      else setArchiving('failed');
    });

  const openLog = (cursor: string | null) => {
    if (cursor === null) setLog('reading');
    startGive(async () => {
      const page = await readRuns(skill.id, cursor);
      if (page === null) setLog('failed');
      else
        setLog((now) =>
          cursor && now && typeof now === 'object'
            ? { runs: [...now.runs, ...page.runs], nextCursor: page.nextCursor }
            : page,
        );
    });
  };

  const stats = skill.stats;

  const sidePanel = (
    <>
      <section className={styles.card} data-testid="skill-used-by">
        <h2 className={styles.eyebrow}>{t('editor.usedBy')}</h2>
        {employees === null ? (
          <p className={styles.quiet}>{t('new.employeesUnread')}</p>
        ) : employees.length === 0 ? (
          <p className={styles.quiet}>{t('new.noEmployees')}</p>
        ) : (
          <ul className={styles.people}>
            {employees.map((employee) => {
              const mode = carried.get(employee.id);
              const on = mode !== undefined && mode !== 'off';
              return (
                <li key={employee.id} className={styles.person}>
                  <span className={styles.avatar} data-tone={avatarTone(employee.id)}>
                    {employeeInitials(employee.name)}
                  </span>
                  <span className={styles.personText}>
                    <span className={styles.personName}>
                      {employee.name}
                      {mode === 'watch' ? (
                        <span className={styles.watchTag}>{t('editor.mode.watch')}</span>
                      ) : null}
                    </span>
                    <span className={styles.quiet}>
                      {giveFailed === employee.id ? t('editor.giveFailed') : (employee.role ?? '')}
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    role="switch"
                    className={`${styles.switch} ${styles.phoneHidden}`}
                    checked={on}
                    // A flow with errors cannot be switched on (the route refuses it too).
                    disabled={giving !== null || (!on && flowErrors)}
                    onChange={(e) => give(employee, e.target.checked)}
                    aria-label={employee.name}
                    title={on ? undefined : t('editor.startsWatching')}
                    data-testid={`skill-give-${employee.id}`}
                  />
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {log === null ? (
        <section className={styles.test} data-testid="skill-test">
          <h2 className={styles.testTitle}>
            <span className={styles.testDot} aria-hidden="true" />
            {t('editor.test')}
            <span className={styles.sandbox}>{t('editor.sandbox')}</span>
          </h2>
          <p className={styles.testWhy}>{t('editor.testWhy')}</p>
          <p className={styles.testStats} data-testid="skill-week-stats">
            {stats === null
              ? t('editor.statsUnread')
              : stats.runs === 0
                ? t('editor.statsNone')
                : t('editor.stats', {
                    runs: stats.runs,
                    // A share of FINISHED runs: multiplied by all runs it would invent a count.
                    alone:
                      stats.aloneShare === null
                        ? '-'
                        : format.number(stats.aloneShare, { style: 'percent' }),
                    asked: stats.askedYou,
                  })}
          </p>
        </section>
      ) : (
        <section className={styles.card} data-testid="skill-log">
          <h2 className={styles.eyebrow}>{t('editor.runLog')}</h2>
          {log === 'reading' ? (
            <p className={styles.quiet}>{t('editor.logReading')}</p>
          ) : log === 'failed' ? (
            <p className={styles.quiet}>{t('editor.logFailed')}</p>
          ) : log.runs.length === 0 ? (
            <p className={styles.quiet}>{t('editor.logEmpty')}</p>
          ) : (
            <ol className={styles.runs}>
              {log.runs.map((run) => (
                <li key={run.id} className={styles.run} data-testid={`skill-run-${run.id}`}>
                  <span className={styles.runTop}>
                    {flow && run.nodes ? (
                      // ★ The guided-run view: this run, drawn on the flow, read only.
                      <button
                        type="button"
                        className={styles.runStatus}
                        data-status={run.status}
                        aria-pressed={viewRun?.id === run.id}
                        onClick={() => setViewRun(viewRun?.id === run.id ? null : run)}
                        data-testid={`skill-run-view-${run.id}`}
                      >
                        {t(`editor.runStatus.${run.status}`)}
                      </button>
                    ) : (
                      <span className={styles.runStatus} data-status={run.status}>
                        {t(`editor.runStatus.${run.status}`)}
                      </span>
                    )}
                    {run.mode === 'watch' ? (
                      <span className={styles.quiet}>{t('editor.mode.watch')}</span>
                    ) : null}
                    <span className={styles.quiet}>
                      {run.startedAt
                        ? format.dateTime(new Date(run.startedAt), {
                            day: 'numeric',
                            month: 'short',
                            hour: '2-digit',
                            minute: '2-digit',
                            hourCycle: 'h23',
                          })
                        : '-'}
                    </span>
                  </span>
                  <span className={styles.quiet}>
                    {t('editor.runSteps', {
                      count: run.trace.length,
                      version: run.skillVersion,
                    })}
                    {run.stopReason ? ` · ${humanizeTag(run.stopReason)}` : ''}
                  </span>
                  {flow && !run.nodes && run.flow ? (
                    <span className={styles.quiet} data-testid={`skill-run-old-${run.id}`}>
                      {run.flow === 'graph'
                        ? t('flow.run.earlierVersion')
                        : t('flow.run.legacyRun')}
                    </span>
                  ) : null}
                  {run.conversationId ? (
                    <Link
                      href={{ pathname: '/inbox', query: { c: run.conversationId } }}
                      className={styles.runLink}
                    >
                      {t('editor.openConversation')}
                    </Link>
                  ) : null}
                </li>
              ))}
            </ol>
          )}
          {log && typeof log === 'object' && log.nextCursor ? (
            <button
              type="button"
              className={styles.more}
              onClick={() => openLog(log.nextCursor)}
              data-testid="skill-log-more"
            >
              {t('editor.logMore')}
            </button>
          ) : null}
        </section>
      )}
    </>
  );

  return (
    <div className={styles.editor} data-flow={flow ? '' : undefined}>
      <header className={styles.bar}>
        <nav className={styles.crumbs} aria-label={t('editor.crumbs')}>
          <Link href="/studio/skills" className={styles.crumb}>
            {t('title')}
          </Link>
          <ChevronRight size={14} aria-hidden="true" className={styles.crumbArrow} />
          <h1 className={styles.name}>
            <bdi dir="auto">{skill.name}</bdi>
          </h1>
          <span className={styles.chip} data-standing={status} data-testid="skill-standing">
            {status === 'live' ? <span className={styles.dot} aria-hidden="true" /> : null}
            {t(`standing.${status}`)}
          </span>
          <span className={styles.version} data-testid="skill-version">
            {t('editor.version', { version: skill.version })}
          </span>
        </nav>
        <span className={styles.actions}>
          <button
            type="button"
            className={styles.secondary}
            aria-pressed={log !== null && (!flow || panel === 'side')}
            onClick={() => {
              // With a flow, a step or Details may hold the side: the log comes to the front first.
              if (flow && panel !== 'side') {
                setPanel('side');
                if (log === null) openLog(null);
              } else if (log === null) openLog(null);
              else setLog(null);
            }}
            data-testid="skill-run-log"
          >
            {t('editor.runLog')}
          </button>
          {skill.status === 'archived' ? null : (
            // Quiet, as the design has no archive: one item behind ⋯.
            <Menu>
              <MenuTrigger asChild>
                <button
                  type="button"
                  className={`${styles.secondary} ${styles.phoneHidden}`}
                  aria-label={t('editor.more')}
                  data-testid="skill-more"
                >
                  <MoreHorizontal size={14} aria-hidden="true" />
                </button>
              </MenuTrigger>
              <MenuContent align="end">
                <MenuItem
                  tone="danger"
                  onSelect={() => setArchiving('open')}
                  data-testid="skill-archive"
                >
                  {t('editor.archive.item')}
                </MenuItem>
              </MenuContent>
            </Menu>
          )}
          <button
            type="button"
            className={`${styles.primary} ${styles.phoneHidden}`}
            onClick={save}
            disabled={isSaving || !dirty || blocked}
            title={dirty ? undefined : t('editor.nothingToSave')}
            data-testid="skill-save"
          >
            {isSaving ? t('new.saving') : t('editor.save')}
          </button>
        </span>
      </header>
      {result && !result.ok ? (
        <p className={styles.problem} role="alert" data-testid="skill-save-problem">
          {t(`new.failed.${result.reason}`)}
        </p>
      ) : result?.ok ? (
        <p className={styles.saved} role="status" data-testid="skill-saved">
          {(result.skill.check?.errors.length ?? 0) > 0
            ? t('flow.canvas.savedDraft')
            : t('editor.saved', { version: result.skill.version })}
        </p>
      ) : null}

      <Dialog
        open={archiving !== 'closed'}
        onOpenChange={(open) => (open ? null : setArchiving('closed'))}
      >
        <DialogContent
          title={t('editor.archive.title', { name: skill.name })}
          description={t('editor.archive.what')}
          data-testid="skill-archive-confirm"
        >
          {archiving === 'failed' ? (
            <p className={styles.problem} role="alert" data-testid="skill-archive-failed">
              {t('editor.archive.failed')}
            </p>
          ) : null}
          <span className={styles.confirmActions}>
            <button
              type="button"
              className={styles.secondary}
              onClick={() => setArchiving('closed')}
            >
              {t('editor.archive.cancel')}
            </button>
            <button
              type="button"
              className={styles.danger}
              onClick={archive}
              disabled={isArchiving}
              data-testid="skill-archive-yes"
            >
              {isArchiving ? t('editor.archive.archiving') : t('editor.archive.yes')}
            </button>
          </span>
        </DialogContent>
      </Dialog>

      {graph ? (
        <FlowWorkspace
          graph={graph}
          onGraph={(next) => {
            setGraph(next);
            setResult(null);
          }}
          whenToUse={draft.whenToUse}
          max={skill.limits?.steps ?? 20}
          converted={converted}
          check={check}
          integrations={integrationsOf(tools)}
          run={viewRun}
          panel={panel}
          onPanel={setPanel}
          details={
            <SkillForm
              draft={draft}
              onChange={setDraft}
              tools={tools}
              otherSkills={otherSkills.filter((s) => s.id !== skill.id)}
              errors={errors}
              newId={() => crypto.randomUUID()}
              withSteps={!flow}
            />
          }
          side={<div className={styles.side}>{sidePanel}</div>}
        />
      ) : (
        <div className={styles.columns}>
          <SkillForm
            draft={draft}
            onChange={setDraft}
            tools={tools}
            otherSkills={otherSkills.filter((s) => s.id !== skill.id)}
            errors={errors}
            newId={() => crypto.randomUUID()}
            withSteps={!flow}
          />

          <div className={styles.side}>{sidePanel}</div>
        </div>
      )}
    </div>
  );
}
