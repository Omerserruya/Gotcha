'use client';

import { useTranslations } from 'next-intl';
import { Maximize, Minus, Plus } from 'lucide-react';
import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';

import { NODE_W, layout } from '@/features/automations/graph';

import type { SkillGraph, SkillIssue, SkillRun } from '@/api/contracts/skills';

import { FlowCanvas, exitName, lineOf, typeName, type NodeStatus } from './FlowCanvas';
import { FlowInspector } from './FlowInspector';
import { problemKey, type IntegrationChoice } from './flow-words';
import {
  START,
  canvasRules,
  insertAfter,
  readingOrder,
  removeStep,
  stepCount,
  withData,
  withLabels,
} from './skill-graph';
import type { FlowCheckState } from './use-flow-check';
import styles from './Flow.module.css';

export type FlowPanel = 'side' | 'details' | 'step';

const MIN_ZOOM = 0.4;
const ZOOMS = [0.4, 0.5, 0.6, 0.75, 0.9, 1] as const;

/**
 * ★★ ITEM B, PHASE 1 (spec of 10.12): the skill's steps are a canvas; its
 * other fields are Details beside it. There is no step engine yet: the flow
 * compiles into the model's instructions, so an intent's conditions are
 * guidance (Supervisor's note 1) and the screen promises nothing more.
 *
 *   canvas   the count ("n of 20"), the converted note, the flow
 *   side     a chosen step's inspector, or Details, or the skill's own side
 *            (Used by, the run log); the problems above it
 *   phone    the steps as a read-only list; editing is on a computer
 *   a run    chosen in the log: the same flow, read only, each step marked
 */
export function FlowWorkspace({
  graph,
  onGraph,
  whenToUse,
  max,
  converted,
  check,
  integrations,
  run,
  details,
  side,
  panel,
  onPanel,
}: {
  readonly graph: SkillGraph;
  readonly onGraph: (next: SkillGraph) => void;
  readonly whenToUse: string;
  readonly max: number;
  /** Converted from the list of steps and not saved yet. */
  readonly converted: boolean;
  readonly check: FlowCheckState;
  readonly integrations: readonly IntegrationChoice[] | null;
  /** A run chosen in the log: drawn read only. */
  readonly run: SkillRun | null;
  readonly details: ReactNode;
  readonly side: ReactNode;
  /** What the side shows; the editor's Run log brings `side` back (held there). */
  readonly panel: FlowPanel;
  readonly onPanel: (panel: FlowPanel) => void;
}) {
  const t = useTranslations('skills.flow');
  const [selected, setSelected] = useState<string | null>(null);
  const ta = useTranslations('automations.builder');
  const [zoom, setZoom] = useState(1);
  const scroller = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);

  /** The scale at which the whole flow shows in the view, between 40% and 100%. */
  const fitOf = () => {
    const box = scroller.current;
    if (!box) return 1;
    const { width, height } = layout(graph, canvasRules);
    const w = width + NODE_W + 48;
    const h = height + 80 + 48;
    return Math.max(MIN_ZOOM, Math.min(1, box.clientWidth / w, box.clientHeight / h));
  };
  // ★ On open the flow fits the view (Supervisor, 10.12: nodes were cut at both edges).
  useEffect(() => {
    const frame = requestAnimationFrame(() => setZoom(fitOf()));
    return () => cancelAnimationFrame(frame);
    // Once, on open: later edits keep the scale the person chose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const zoomBy = (dir: 1 | -1) =>
    setZoom((z) =>
      dir > 0
        ? (ZOOMS.find((l) => l > z + 0.001) ?? 1)
        : ([...ZOOMS].reverse().find((l) => l < z - 0.001) ?? MIN_ZOOM),
    );

  // Drag the dotted ground to move around; a press on a step or a button is theirs.
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    const box = scroller.current;
    const target = e.target as HTMLElement;
    /*
     * ★ React bubbles a portal's events through the component tree: a press on
     * an add-step menu item (portalled out of the canvas) reached here, was
     * taken as a pan, and the item never got its click (walk, 10.12). Only a
     * press physically inside the canvas, on no control, pans.
     */
    if (!box || e.button !== 0 || !box.contains(target)) return;
    if (target.closest('button, [role="menuitem"], a, input, textarea, select')) return;
    // ★ No text selection and no focus taken: a drag selected the bar's words (walk, 10.12).
    e.preventDefault();
    drag.current = { x: e.clientX, y: e.clientY, left: box.scrollLeft, top: box.scrollTop };
    box.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const box = scroller.current;
    const from = drag.current;
    if (!box || !from) return;
    box.scrollLeft = from.left - (e.clientX - from.x);
    box.scrollTop = from.top - (e.clientY - from.y);
  };
  const endDrag = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    if (scroller.current?.hasPointerCapture?.(e.pointerId)) {
      scroller.current.releasePointerCapture(e.pointerId);
    }
  };

  const issues = check.state === 'read' ? [...check.check.errors, ...check.check.warnings] : [];
  const words = (issue: SkillIssue) =>
    t(
      `problems.${problemKey(issue, graph.nodes.find((n) => n.id === issue.nodeId)?.type ?? null)}` as 'problems.generic',
      { max },
    );
  // A step's first problem, an error before a warning.
  const onNode = new Map<string, { readonly text: string; readonly error: boolean }>();
  for (const issue of issues) {
    if (issue.nodeId && !onNode.has(issue.nodeId)) {
      onNode.set(issue.nodeId, { text: words(issue), error: issue.severity === 'error' });
    }
  }
  const errors = check.state === 'read' ? check.check.errors : [];

  const statuses: ReadonlyMap<string, NodeStatus> | null = run?.nodes
    ? new Map(run.nodes.map((n) => [n.nodeId, n.status]))
    : null;
  const viewing = statuses !== null;
  const count = stepCount(graph);
  const node = selected ? (graph.nodes.find((n) => n.id === selected) ?? null) : null;
  const runNode = node && run?.nodes ? run.nodes.find((n) => n.nodeId === node.id) : null;

  const select = (id: string) => {
    const picked = graph.nodes.find((n) => n.id === id);
    setSelected(id);
    // The first step is "when GOTCHA chooses this skill": that is Details.
    onPanel(picked?.type === START && !viewing ? 'details' : 'step');
  };

  return (
    <div className={styles.workspace}>
      <main className={styles.canvasWrap} aria-label={t('canvas.addStep')}>
        <div className={styles.canvasHead}>
          <span
            className={styles.count}
            data-over={count > max ? '' : undefined}
            data-testid="flow-count"
          >
            {t('canvas.count', { count, max })}
          </span>
          {converted ? (
            <p className={styles.note} data-testid="flow-converted">
              {t('canvas.converted')}
            </p>
          ) : null}
          {viewing && run?.mode === 'watch' ? (
            <p className={styles.note} data-testid="flow-run-watch">
              {t('run.watch')}
            </p>
          ) : null}
        </div>
        <div
          className={styles.canvasScroll}
          ref={scroller}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          data-testid="flow-scroll"
        >
          <FlowCanvas
            zoom={zoom}
            graph={graph}
            whenToUse={whenToUse}
            selected={selected}
            issues={onNode}
            statuses={statuses}
            canAdd={count < max}
            onSelect={select}
            onAdd={(after, handle, type) => {
              const { graph: next, id } = insertAfter(graph, after, handle, type);
              onGraph(next);
              setSelected(id);
              onPanel('step');
            }}
          />
        </div>
        <span className={styles.zoom} data-testid="flow-zoom" data-zoom={zoom.toFixed(2)}>
          <button
            type="button"
            onClick={() => zoomBy(-1)}
            disabled={zoom <= MIN_ZOOM + 0.001}
            aria-label={ta('zoomOut')}
            data-testid="flow-zoom-out"
          >
            <Minus size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => zoomBy(1)}
            disabled={zoom >= 1}
            aria-label={ta('zoomIn')}
            data-testid="flow-zoom-in"
          >
            <Plus size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => setZoom(fitOf())}
            aria-label={t('canvas.fit')}
            data-testid="flow-zoom-fit"
          >
            <Maximize size={12} aria-hidden="true" />
          </button>
        </span>
        <div className={styles.phoneList} data-testid="flow-phone">
          <p className={styles.note}>{t('canvas.phone')}</p>
          <ol>
            {readingOrder(graph).map(({ node: n, via, depth }) => (
              <li
                key={n.id}
                data-status={statuses?.get(n.id)}
                style={{ marginInlineStart: `${Math.min(depth, 4) * 14}px` }}
                data-testid={`flow-phone-${n.id}`}
              >
                {via ? (
                  <span className={styles.via} data-testid={`flow-phone-via-${n.id}`}>
                    <bdi dir="auto">{exitName(via.from, via.handle, t)}</bdi>
                  </span>
                ) : null}
                <span className={styles.eyebrow}>
                  {n.type === START ? t('canvas.start') : typeName(n.type, t)}
                </span>
                <bdi dir="auto">{withLabels(graph, lineOf(n, whenToUse, t))}</bdi>
              </li>
            ))}
          </ol>
        </div>
      </main>

      <aside className={styles.side}>
        <span className={styles.sideTabs}>
          <button
            type="button"
            className={styles.tab}
            aria-pressed={panel === 'details'}
            onClick={() => onPanel(panel === 'details' ? 'side' : 'details')}
            data-testid="flow-details"
          >
            {t('canvas.details')}
          </button>
        </span>

        {errors.length > 0 && !viewing ? (
          <section className={styles.problems} data-testid="flow-problems">
            <h2 className={styles.problemsTitle}>{t('problems.title')}</h2>
            <ul>
              {errors.map((issue, i) => {
                const at = issue.nodeId ? graph.nodes.find((n) => n.id === issue.nodeId) : null;
                return (
                  <li key={`${issue.code}-${issue.nodeId}-${i}`}>
                    {at ? (
                      <button
                        type="button"
                        className={styles.problemLink}
                        onClick={() => select(at.id)}
                        data-testid={`flow-problem-${at.id}`}
                      >
                        {at.type === START ? t('canvas.start') : typeName(at.type, t)}
                      </button>
                    ) : null}{' '}
                    {words(issue)}
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        {panel === 'step' && node && viewing ? (
          <section className={styles.inspector} data-testid={`flow-run-node-${node.id}`}>
            <h2 className={styles.inspectorTitle}>
              {node.type === START ? t('canvas.start') : typeName(node.type, t)}
            </h2>
            <p className={styles.fieldLabel}>{t('run.extracted')}</p>
            <p className={styles.help}>{t('run.noValues')}</p>
            {runNode && runNode.tools.length > 0 ? (
              <>
                <p className={styles.fieldLabel}>{t('run.ran')}</p>
                <ul className={styles.tools}>
                  {runNode.tools.map((tool, i) => (
                    <li key={`${tool.name}-${i}`} dir="ltr">
                      <code>{tool.name}</code> {tool.outcome}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </section>
        ) : panel === 'step' && node ? (
          <FlowInspector
            key={node.id}
            graph={graph}
            node={node}
            integrations={integrations}
            disabled={false}
            onData={(data) => onGraph(withData(graph, node.id, data))}
            onRemove={() => {
              onGraph(removeStep(graph, node.id));
              setSelected(null);
              onPanel('side');
            }}
          />
        ) : panel === 'details' ? (
          details
        ) : (
          side
        )}
      </aside>
    </div>
  );
}
