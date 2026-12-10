'use client';

import { Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useLayoutEffect, useRef, useState } from 'react';

import type { SkillGraph, SkillNode, SkillRun } from '@/api/contracts/skills';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/design-system/primitives/overlay/Menu';
import { fanOf, layout, linePath, linePoint, NODE_W } from '@/features/automations/graph';

import {
  ADDABLE,
  START,
  canvasRules,
  conditionsOf,
  freeExits,
  str,
  withLabels,
} from './skill-graph';
import styles from './Flow.module.css';

export type NodeStatus = NonNullable<SkillRun['nodes']>[number]['status'];

const TYPE_WORD: Record<string, string> = {
  intent: 'intent',
  ask_customer: 'ask',
  approval: 'approval',
  message: 'message',
  handover: 'handover',
  end: 'end',
};

const STATUS_WORD: Record<NodeStatus, string> = {
  done: 'done',
  current: 'current',
  waiting_customer: 'waitingCustomer',
  waiting_approval: 'waitingApproval',
  failed: 'failed',
  skipped: 'skipped',
  not_reached: 'notReached',
};

type T = ReturnType<typeof useTranslations<'skills.flow'>>;

export const typeName = (type: string, t: T) =>
  TYPE_WORD[type] ? t(`types.${TYPE_WORD[type]}` as 'types.intent') : type;

/** An exit's name on its line or its "+": found, not found, a condition's own words... */
export function exitName(node: SkillNode, handle: string, t: T): string {
  switch (handle) {
    case 'found':
      return t('inspector.found');
    case 'not_found':
      return t('inspector.notFound');
    case 'answered':
      return t('inspector.answered');
    case 'approved':
      return t('inspector.approved');
    case 'rejected':
      return t('inspector.rejected');
    case 'next':
      return '';
    default: {
      const id = handle.startsWith('cond:') ? handle.slice(5) : handle;
      return (
        conditionsOf(node)
          .find((c) => c.id === id)
          ?.text.trim() || '…'
      );
    }
  }
}

export function lineOf(node: SkillNode, whenToUse: string, t: T): string {
  switch (node.type) {
    case START:
      return whenToUse;
    case 'intent':
      return str(node.data.instruction);
    case 'ask_customer':
      return str(node.data.question);
    case 'approval':
      return str(node.data.what);
    case 'message':
      return str(node.data.text);
    case 'handover':
      return str(node.data.note);
    case 'end':
      return node.data.outcome === 'not_resolved'
        ? t('inspector.notResolved')
        : t('inspector.resolved');
    default:
      return '';
  }
}

/**
 * Item B's canvas (09d's look, its own node types): laid out by the
 * automations canvas's own layout. Spatial, so left to right in either
 * language. `statuses`: a run drawn on it, read only (the guided-run view).
 */
export function FlowCanvas({
  graph,
  whenToUse,
  selected,
  issues,
  statuses = null,
  canAdd,
  zoom = 1,
  onSelect,
  onAdd,
}: {
  readonly graph: SkillGraph;
  readonly whenToUse: string;
  readonly selected: string | null;
  /** Per node, our words for its first problem. */
  readonly issues: ReadonlyMap<string, { readonly text: string; readonly error: boolean }>;
  readonly statuses?: ReadonlyMap<string, NodeStatus> | null;
  /** `false` at the step limit. */
  readonly canAdd: boolean;
  /** The canvas's scale: the editor fits the flow to the view on open. */
  readonly zoom?: number;
  readonly onSelect: (id: string) => void;
  readonly onAdd: (after: string, handle: string, type: string) => void;
}) {
  const t = useTranslations('skills.flow');
  const { at, width, height } = layout(graph, canvasRules);
  const fan = fanOf(graph, canvasRules);
  const readOnly = statuses !== null;

  // A line starts at its card's measured bottom (the automations canvas's AU5).
  const stageRef = useRef<HTMLDivElement>(null);
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(new Map());
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const measure = () => {
      const next = new Map(
        [...stage.querySelectorAll<HTMLElement>('[data-node-id]')].map((slot) => [
          slot.dataset.nodeId ?? '',
          (slot.firstElementChild as HTMLElement | null)?.offsetHeight ?? 0,
        ]),
      );
      setHeights((was) =>
        was.size === next.size && [...next].every(([id, h]) => was.get(id) === h) ? was : next,
      );
    };
    const frame = requestAnimationFrame(measure);
    if (typeof ResizeObserver === 'undefined') return () => cancelAnimationFrame(frame);
    const observer = new ResizeObserver(measure);
    for (const slot of stage.querySelectorAll('[data-node-id] > :first-child')) {
      observer.observe(slot);
    }
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  });
  const bottomOf = (id: string) => heights.get(id) ?? 96;

  const w = width + NODE_W;
  const h = height + 80;

  return (
    <div className={styles.canvas} style={{ inlineSize: w * zoom, blockSize: h * zoom }}>
      <div
        className={styles.stage}
        ref={stageRef}
        style={{ inlineSize: w, blockSize: h, transform: `scale(${zoom})` }}
        data-testid="flow-canvas"
      >
        <svg className={styles.lines} width={w} height={h} aria-hidden="true">
          {graph.edges.map((edge, i) => {
            const from = at.get(edge.source);
            const to = at.get(edge.target);
            if (!from || !to) return null;
            return (
              <path
                key={`${edge.source}-${edge.sourceHandle}-${i}`}
                d={linePath(
                  from.x + NODE_W,
                  from.y + 20 + bottomOf(edge.source),
                  to.x + NODE_W,
                  to.y + 20,
                  fan.get(edge) ?? 0,
                )}
                data-testid={`flow-line-${edge.source}-${edge.sourceHandle}`}
              />
            );
          })}
        </svg>
        {graph.edges.map((edge, i) => {
          const from = at.get(edge.source);
          const to = at.get(edge.target);
          const source = graph.nodes.find((n) => n.id === edge.source);
          if (!from || !to || !source || edge.sourceHandle === 'next') return null;
          const bow = fan.get(edge) ?? 0;
          const spot =
            bow === 0
              ? { x: to.x + NODE_W, y: to.y + 2 }
              : linePoint(
                  from.x + NODE_W,
                  from.y + 20 + bottomOf(edge.source),
                  to.x + NODE_W,
                  to.y + 20,
                  bow,
                  0.55,
                );
          return (
            <span
              key={`label-${i}`}
              className={styles.branch}
              data-fan={bow === 0 ? undefined : ''}
              style={{ insetInlineStart: spot.x, insetBlockStart: spot.y }}
              data-testid={`flow-label-${edge.source}-${edge.sourceHandle}`}
            >
              <bdi dir="auto">{exitName(source, edge.sourceHandle, t)}</bdi>
            </span>
          );
        })}
        {graph.nodes.map((node) => {
          const place = at.get(node.id);
          if (!place) return null;
          const issue = issues.get(node.id);
          const status = statuses?.get(node.id) ?? null;
          const kind = node.type === START ? t('canvas.start') : typeName(node.type, t);
          const line = withLabels(graph, lineOf(node, whenToUse, t).trim());
          const free = readOnly ? [] : freeExits(graph, node);
          return (
            <div
              key={node.id}
              className={styles.slot}
              data-node-id={node.id}
              style={{ insetInlineStart: place.x + NODE_W / 2, insetBlockStart: place.y + 20 }}
            >
              <button
                type="button"
                className={styles.card}
                data-type={node.type}
                data-status={status ?? undefined}
                data-marked={issue?.error ? '' : undefined}
                aria-pressed={node.id === selected}
                onClick={() => onSelect(node.id)}
                data-testid={`flow-node-${node.id}`}
              >
                <span className={styles.eyebrow}>{kind}</span>
                {line ? (
                  <span className={node.type === 'message' ? styles.bubble : styles.cardLine}>
                    <bdi dir="auto">{line}</bdi>
                  </span>
                ) : null}
                {status ? (
                  <span className={styles.status} data-testid={`flow-status-${node.id}`}>
                    {t(`run.${STATUS_WORD[status]}` as 'run.done')}
                  </span>
                ) : null}
                {issue && !readOnly ? (
                  <span
                    className={styles.cardIssue}
                    data-error={issue.error ? '' : undefined}
                    data-testid={`flow-issue-${node.id}`}
                  >
                    {issue.text}
                  </span>
                ) : null}
              </button>
              {free.length > 0 && canAdd ? (
                <span className={styles.adds}>
                  {free.map((handle) => {
                    const name = exitName(node, handle, t);
                    return (
                      <Menu key={handle}>
                        <MenuTrigger asChild>
                          <button
                            type="button"
                            className={styles.add}
                            aria-label={
                              name ? `${t('canvas.addStep')}: ${name}` : t('canvas.addStep')
                            }
                            data-testid={`flow-add-${node.id}-${handle}`}
                          >
                            <Plus size={12} aria-hidden="true" />
                            {name ? <bdi dir="auto">{name}</bdi> : null}
                          </button>
                        </MenuTrigger>
                        <MenuContent align="center">
                          {ADDABLE.map((type) => (
                            <MenuItem
                              key={type}
                              onSelect={() => onAdd(node.id, handle, type)}
                              data-testid={`flow-add-${node.id}-${handle}-${type}`}
                            >
                              {typeName(type, t)}
                            </MenuItem>
                          ))}
                        </MenuContent>
                      </Menu>
                    );
                  })}
                </span>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
