'use client';

import { ChevronRight, Maximize, Minus, MoreHorizontal, Plus, Search, X } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
  type DragEvent,
  type MouseEvent,
  useSyncExternalStore,
} from 'react';

import {
  type Automation,
  type AutomationEdge,
  type AutomationNode,
  type Catalog,
  type CatalogItem,
  type Issue,
  type NodeStats,
  type Trigger,
  type WebhookTrigger,
} from '@/api/contracts/automations';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/design-system/primitives/overlay/ContextMenu';
import {
  Dialog,
  DialogContent,
  Sheet,
  SheetClose,
  SheetContent,
} from '@/design-system/primitives/overlay/Dialog';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/design-system/primitives/overlay/Menu';
import {
  UnavailableAction,
  UnavailableTag,
} from '@/design-system/primitives/unavailable/Unavailable';
import { Link, useRouter } from '@/i18n/navigation';

import { checkGraph, publishAutomation, readCatalog } from './automation-actions';
import {
  NODE_W,
  TRIGGER_NODE,
  duplicateStep,
  appendTarget,
  freeHandles,
  UNREACHABLE_HANDLE,
  changeRefusal,
  changeType,
  insertAfter,
  insertBetween,
  insertRefusal,
  nodesForSave,
  removeSteps,
  isLabelled,
  layout,
  ROW_CARD_H,
  fanOf,
  linePath,
  linePoint,
  type Graph,
} from './graph';
import { DeleteAutomation } from './DeleteAutomation';
import { issueWords } from './issue-words';
import { defaultRouteOf, routeNames, savedName, shownName } from './shown-name';
import { Inspector, type Choices } from './Inspector';
import { nodeIcon } from './node-icons';
import { NodeCard } from './NodeCard';
import { RunLog } from './RunLog';
import { modLabel, shortcutsAllowed, withMod } from './shortcuts';
import { StepSheet, nodeKey } from './StepSheet';
import styles from './Builder.module.css';

const ZOOMS = [0.6, 0.75, 0.9, 1] as const;
/** How long the canvas rests before the route checks it. */
export const CHECK_AFTER_MS = 800;
/** A card's height before it has been measured (one with a title and a line). */
const CARD_H = ROW_CARD_H;

/**
 * 09d - the builder (design 6): the library on the left, the canvas in the
 * middle, the chosen step's settings on the right.
 *
 *   canvas    the graph, top down; each branch labelled on its line; a "+"
 *             on every output with nothing after it opens 09e for that spot
 *   library   the same catalogue: a step chosen there goes after the chosen
 *             step, on its first free output
 *   Publish   PUT then - if not live - activate (contract v1, until
 *             versioned publish). A live automation's save is validated and
 *             refused whole; a draft is kept even when it cannot go live,
 *             and the issues are said, the steps they name marked.
 *
 * ★ Test is Phase 3: drawn, off, saying so. Edits are this page's until
 *   Publish - the bar says so, and closing the tab with changes asks first.
 */
/**
 * A narrow screen (a phone): no room beside the menu for a submenu, so
 * "Replace" lists its types in the menu itself (measured 15.12 at 390: the
 * submenu opened at x = -47, cut by the screen's edge).
 */
const NARROW = '(width <= 640px)';
function useNarrow(): boolean {
  return useSyncExternalStore(
    (on) => {
      const query = window.matchMedia(NARROW);
      query.addEventListener('change', on);
      return () => query.removeEventListener('change', on);
    },
    () => window.matchMedia(NARROW).matches,
    () => false,
  );
}

export function Builder({
  automation: initial,
  catalog,
  stats,
  webhook,
  choices,
  canJudge = false,
}: {
  readonly automation: Automation;
  readonly catalog: Catalog | null;
  readonly stats: NodeStats | null;
  readonly webhook: WebhookTrigger | null;
  readonly choices: Choices;
  /** P4: may approve or reject a comment judge's proposal in the run log (owner or admin). */
  readonly canJudge?: boolean;
}) {
  const t = useTranslations('automations');
  const tc = useTranslations('common');
  const locale = useLocale();
  const router = useRouter();
  const [deleting, setDeleting] = useState(false);
  /** Turning on is said first, by what starts it: a draft's publish makes it live. */
  const [confirming, setConfirming] = useState(false);
  const [automation, setAutomation] = useState(initial);
  const [stored, setGraph] = useState<Graph>({
    nodes: initial.nodes ?? [],
    edges: initial.edges ?? [],
  });
  const [name, setName] = useState(() => shownName(initial, routeNames(t)));
  const [trigger, setTrigger] = useState<Trigger>(initial.trigger);
  /* AU4: a cart reminder's first send step has its "unreachable" exit - read from the trigger, never stored. */
  const cart = trigger.type === 'cart_abandoned';
  const graph: Graph = useMemo(() => ({ ...stored, cart }), [stored, cart]);
  const [selected, setSelected] = useState<string | null>(
    () => (initial.nodes ?? []).find((n) => n.type === TRIGGER_NODE)?.id ?? null,
  );
  const [panel, setPanel] = useState<'inspector' | 'runs'>('inspector');
  /** Steps picked with Shift / ⌘ / Ctrl, or ⌘/Ctrl+A - what Delete removes. */
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  /** The canvas before each change since the last publish - ⌘/Ctrl+Z walks back. */
  const [history, setHistory] = useState<readonly Graph[]>([]);
  /** Removing more than one step is said first. */
  const [removing, setRemoving] = useState<{ readonly next: Graph; readonly count: number } | null>(
    null,
  );
  /** The step right-clicked, or `'canvas'` for the background. */
  const [menuFor, setMenuFor] = useState<string | 'canvas' | null>(null);
  const [showKeys, setShowKeys] = useState(false);
  const [sheet, setSheet] = useState<{
    readonly after: string;
    readonly handle: string;
    /** AU9: a step on this line, between its two steps - not after `after`. */
    readonly edge?: AutomationEdge;
    readonly catalog: Catalog | null | 'reading';
  } | null>(null);
  const [insertRefused, setInsertRefused] = useState<Exclude<
    ReturnType<typeof insertRefusal>,
    null
  > | null>(null);
  const [zoom, setZoom] = useState<number>(1);
  const [query, setQuery] = useState('');
  const [outcome, setOutcome] = useState<
    | { readonly kind: 'live' | 'saved'; readonly issues: readonly Issue[] }
    | { readonly kind: 'refused'; readonly issues: readonly Issue[] }
    | { readonly kind: 'stale' | 'forbidden' | 'failed' }
    | null
  >(null);
  const [isPublishing, startPublish] = useTransition();
  const [, startRead] = useTransition();

  const dirty =
    name.trim() !== shownName(automation, routeNames(t)) ||
    JSON.stringify(trigger) !== JSON.stringify(automation.trigger) ||
    // The steps and lines only: `cart` is read from the trigger, never saved.
    JSON.stringify({ nodes: graph.nodes, edges: graph.edges }) !==
      JSON.stringify({ nodes: automation.nodes ?? [], edges: automation.edges ?? [] });
  // Each step's drawn height (card and branch chips), measured below: rows make room for it.
  const [slotHeights, setSlotHeights] = useState<ReadonlyMap<string, number>>(new Map());
  const { at, width, height } = layout(graph, { heightOf: (id) => slotHeights.get(id) });
  // Branches to the same next step: one line each, bowed apart (F2).
  const fan = fanOf(graph);

  /*
    ★★ AU5 (dev, 2026-10-14): a line started at a fixed 112px under its card,
    and cards are as tall as their words - so most lines began in mid-air,
    a gap below the card. Each card's rendered height is measured (and
    re-measured as it changes) and its line starts at its bottom edge.
    `offsetHeight` is the layout height, unscaled by the canvas zoom.
  */
  const stageRef = useRef<HTMLDivElement>(null);
  const [cardHeights, setCardHeights] = useState<ReadonlyMap<string, number>>(new Map());
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const cards = () =>
      [...stage.querySelectorAll<HTMLElement>('[data-node-id]')].flatMap((slot) => {
        const card = slot.firstElementChild;
        return card instanceof HTMLElement ? [[slot.dataset.nodeId ?? '', card] as const] : [];
      });
    const same = (was: ReadonlyMap<string, number>, next: ReadonlyMap<string, number>) =>
      was.size === next.size && [...next].every(([id, h]) => was.get(id) === h);
    const measure = () => {
      const next = new Map(cards().map(([id, card]) => [id, card.offsetHeight] as const));
      setCardHeights((was) => (same(was, next) ? was : next));
      // The whole step - card and its free branches' chips - for the rows (layout's heightOf).
      const slots = new Map(
        [...stage.querySelectorAll<HTMLElement>('[data-node-id]')].map(
          (slot) => [slot.dataset.nodeId ?? '', slot.offsetHeight] as const,
        ),
      );
      setSlotHeights((was) => (same(was, slots) ? was : slots));
    };
    const frame = requestAnimationFrame(measure);
    if (typeof ResizeObserver === 'undefined') return () => cancelAnimationFrame(frame);
    const observer = new ResizeObserver(measure);
    for (const [, card] of cards()) observer.observe(card);
    for (const slot of stage.querySelectorAll<HTMLElement>('[data-node-id]'))
      observer.observe(slot);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [graph]);
  const bottomOf = (id: string) => cardHeights.get(id) || CARD_H;

  /*
   * The route's own validator, on the canvas as it is (debounced): a step it
   * would refuse says why on the step - the 24-hour window after a cart, a
   * comment step before the customer replies. Not filled in yet is the
   * card's "To fill in", not an error.
   */
  const [checked, setChecked] = useState<ReadonlyMap<string, Issue>>(new Map());
  useEffect(() => {
    /*
     * Only the answer for the canvas as it is now. An earlier check still on
     * its way (WhatsApp, before the step chose email) is dropped; one that
     * failed clears: the issues it would replace were about another canvas.
     */
    let current = true;
    const timer = setTimeout(() => {
      void checkGraph(automation.id, {
        trigger: { type: trigger.type ?? '', config: trigger.config },
        nodes: nodesForSave(graph.nodes),
        edges: graph.edges,
      }).then((result) => {
        if (!current) return;
        if (!result) {
          setChecked(new Map());
          return;
        }
        const byNode = new Map<string, Issue>();
        for (const issue of result.errors) {
          if (issue.nodeId && issue.code !== 'missing_config' && !byNode.has(issue.nodeId)) {
            byNode.set(issue.nodeId, issue);
          }
        }
        setChecked(byNode);
      });
    }, CHECK_AFTER_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [automation.id, graph, trigger]);

  // Closing the tab with changes not yet published asks first.
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  const marked = new Set(
    outcome && 'issues' in outcome ? outcome.issues.map((i) => i.nodeId).filter(Boolean) : [],
  );
  const chosen = graph.nodes.find((n) => n.id === selected) ?? null;
  const chosenFree = chosen ? freeHandles(chosen, graph) : [];
  /*
    ★ AU6: a library step goes after the chosen step when it has a way out,
    else after the deepest step that has one - never "choose a step first".
  */
  const target =
    chosen && chosenFree.length > 0
      ? { id: chosen.id, handle: chosenFree[0]! }
      : appendTarget(graph);
  const targetNode = target ? (graph.nodes.find((n) => n.id === target.id) ?? null) : null;

  /** A change to the canvas's shape (add, remove, duplicate): kept, so ⌘/Ctrl+Z can undo it. */
  const commit = (next: Graph) => {
    setHistory((past) => [...past.slice(-49), graph]);
    setGraph(next);
  };

  const undo = () => {
    const last = history[history.length - 1];
    if (!last) return;
    setHistory(history.slice(0, -1));
    setGraph(last);
    setPicked(new Set());
    if (selected && !last.nodes.some((n) => n.id === selected)) setSelected(null);
  };

  const steps = graph.nodes.filter((n) => n.type !== TRIGGER_NODE);

  /** Delete: the picked steps, else the open one - never the trigger; more than one is asked. */
  const removeSelection = () => {
    const ids = (picked.size > 0 ? [...picked] : selected ? [selected] : []).filter(
      (id) => graph.nodes.find((n) => n.id === id)?.type !== TRIGGER_NODE,
    );
    if (ids.length === 0) return;
    const next = removeSteps(graph, ids);
    const count = graph.nodes.length - next.nodes.length;
    if (count === 0) return;
    if (count > 1) {
      setRemoving({ next, count });
      return;
    }
    applyRemoval(next);
  };

  const applyRemoval = (next: Graph) => {
    commit(next);
    setPicked(new Set());
    if (selected && !next.nodes.some((n) => n.id === selected)) setSelected(null);
  };

  /**
   * ★ The step types the catalogue offers here (available, never a trigger):
   * what a step may become, by the menu's "Replace" (Omer, 15.12; it was the
   * inspector's type select, AU8).
   */
  const narrow = useNarrow();
  /*
   * ★ A phone (Supervisor, 15.12): the step's panel is a sheet over the
   * bottom 70% of the screen, so the step itself shows above it - scrolled
   * to the top of the canvas when it is chosen. Once a text field in the
   * sheet has focus, the sheet is the whole screen until it closes, so the
   * keyboard never hides the field being typed in.
   */
  const [typing, setTyping] = useState(false);
  const [editingName, setEditingName] = useState(false);
  // The trigger is chosen when the editor opens; on a phone that would open on a sheet, not the canvas.
  const phoneStart = useRef(false);
  useEffect(() => {
    if (!narrow || phoneStart.current) return;
    phoneStart.current = true;
    const first = selected;
    setSelected(null);
    // The canvas is wider than a phone: its first column (the trigger's) in the middle, at 100%.
    const frame = requestAnimationFrame(() => {
      if (!first) return;
      document
        .querySelector(`[data-testid="node-${CSS.escape(first)}"]`)
        ?.scrollIntoView?.({ block: 'nearest', inline: 'center' });
    });
    return () => cancelAnimationFrame(frame);
  }, [narrow]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!narrow || !chosen) return;
    const frame = requestAnimationFrame(() => {
      document
        .querySelector(`[data-testid="node-${CSS.escape(chosen.id)}"]`)
        ?.scrollIntoView?.({ block: 'start', inline: 'center' });
    });
    return () => cancelAnimationFrame(frame);
  }, [narrow, chosen?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const stepTypes =
    catalog?.groups
      .filter((group) => group.key !== 'trigger')
      .flatMap((group) => group.items)
      .filter((item) => item.available)
      .map((item) => item.type) ?? [];

  /** Replace: the same step as another type - its id and its lines kept (graph.ts changeType). */
  const replace = (id: string, type: string) => {
    const next = changeType(graph, id, type);
    if (!next) return;
    commit(next);
    setSelected(id);
    setPanel('inspector');
  };

  const duplicate = (id: string) => {
    const made = duplicateStep(graph, id, () => crypto.randomUUID());
    if (!made) return;
    commit(made.graph);
    setSelected(made.id);
    setPicked(new Set([made.id]));
    setPanel('inspector');
  };

  const add = (after: string, handle: string, item: CatalogItem) => {
    const made = insertAfter(graph, after, handle, item.type, () => crypto.randomUUID());
    commit(made.graph);
    setSelected(made.id);
    setPanel('inspector');
    setSheet(null);
  };

  /*
    ★★ AU9 (Omer, 2026-10-14): a step on a line, between two steps
    (graph.ts insertBetween): the line keeps its id and branch, the new step
    leads on. In a comment automation, before its first wait, only what the
    catalogue calls comment-safe - one it did not say is not.
  */
  const addBetween = (edge: AutomationEdge, item: CatalogItem) => {
    const comments = {
      automation: trigger.type === 'comment_received',
      safe: (type: string) => (item.type === type ? item.commentSafe === true : false),
    };
    const why = insertRefusal(graph, edge, item.type, comments);
    const made =
      why === null
        ? insertBetween(graph, edge, item.type, () => crypto.randomUUID(), comments)
        : null;
    setSheet(null);
    if (!made) {
      setInsertRefused(why ?? 'branching');
      return;
    }
    setInsertRefused(null);
    commit(made.graph);
    setSelected(made.id);
    setPanel('inspector');
  };

  /*
    ★ AU6 step 2 (Omer, approved): a library step dragged onto the canvas -
    onto a free "+" (after that step, on that branch), onto a line's "+"
    (between the two, with AU9's rules), or anywhere else on the canvas
    (where a click would put it). The drop targets light up while it moves.
  */
  const [dragging, setDragging] = useState<CatalogItem | null>(null);
  const dropOn = (onItem: (item: CatalogItem) => void) => ({
    onDragOver: (e: DragEvent) => {
      if (!dragging) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'copy';
    },
    onDrop: (e: DragEvent) => {
      if (!dragging) return;
      e.preventDefault();
      e.stopPropagation();
      const item = dragging;
      setDragging(null);
      onItem(item);
    },
  });

  const openSheet = (after: string, handle: string, edge?: AutomationEdge) => {
    setInsertRefused(null);
    setSheet({ after, handle, ...(edge ? { edge } : {}), catalog: 'reading' });
    startRead(async () => {
      const read = await readCatalog({ automationId: automation.id, after });
      setSheet((now) => (now && now.after === after ? { ...now, catalog: read } : now));
    });
  };

  const publish = () =>
    startPublish(async () => {
      setOutcome(null);
      const result = await publishAutomation(automation.id, {
        name: savedName(name, automation, routeNames(t)),
        trigger: { type: trigger.type ?? '', config: trigger.config },
        nodes: nodesForSave(graph.nodes),
        edges: graph.edges,
        expectedUpdatedAt: automation.updatedAt,
      });
      if (!result.ok) {
        setOutcome(
          result.reason === 'invalid'
            ? { kind: 'refused', issues: result.errors }
            : { kind: result.reason },
        );
        return;
      }
      setAutomation(result.automation);
      setGraph({ nodes: result.automation.nodes ?? [], edges: result.automation.edges ?? [] });
      // Published: there is nothing before it to undo to.
      setHistory([]);
      setName(shownName(result.automation, routeNames(t)));
      setTrigger(result.automation.trigger);
      setOutcome(
        result.live
          ? { kind: 'live', issues: result.warnings }
          : { kind: 'saved', issues: result.blocked },
      );
    });

  /** Publish, as its button does - a draft's is said first, and nothing to publish is nothing. */
  const canPublish = !isPublishing && name.trim() !== '' && (dirty || automation.status !== 'live');
  const publishAsButton = () => {
    if (!canPublish) return;
    if (automation.status === 'live') publish();
    else setConfirming(true);
  };

  /** "Add a step here": after the open step if it has room, else the first step that does. */
  const addHere = () => {
    const open = graph.nodes.find((n) => n.id === selected);
    const at =
      (open && freeHandles(open, graph).length > 0 ? open : null) ??
      graph.nodes.find((n) => freeHandles(n, graph).length > 0) ??
      null;
    if (at) openSheet(at.id, freeHandles(at, graph)[0]!);
  };

  // 09d's keys (Omer, 2026-10-07) - never while typing, never under a dialog or a menu.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!shortcutsAllowed(event)) return;
      const k = event.key.toLowerCase();
      if (withMod(event) && k === 'a') {
        event.preventDefault();
        setPicked(new Set(steps.map((n) => n.id)));
      } else if (withMod(event) && k === 'z' && !event.shiftKey) {
        event.preventDefault();
        undo();
      } else if (withMod(event) && k === 's') {
        event.preventDefault();
        publishAsButton();
      } else if (event.key === 'Escape' && (picked.size > 0 || selected !== null)) {
        event.preventDefault();
        setPicked(new Set());
        setSelected(null);
      } else if ((event.key === 'Delete' || event.key === 'Backspace') && !withMod(event)) {
        event.preventDefault();
        removeSelection();
      } else if (event.key === '?') {
        event.preventDefault();
        setShowKeys(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  /** Shift / ⌘ / Ctrl on a step: add it to the pick (or take it out); a plain click opens it. */
  const onStepClickCapture = (id: string) => (event: MouseEvent<HTMLDivElement>) => {
    if (!(event.shiftKey || withMod(event))) return;
    if ((event.target as Element).closest('[data-testid^="add-"]')) return;
    event.preventDefault();
    event.stopPropagation();
    setPicked((now) => {
      const next = new Set(now.size === 0 && selected ? [selected] : now);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const onCanvasMenu = (event: MouseEvent<HTMLDivElement>) => {
    const slot = (event.target as Element).closest<HTMLElement>('[data-node-id]');
    const id = slot?.dataset.nodeId ?? null;
    setMenuFor(id ?? 'canvas');
    if (id) {
      setSelected(id);
      setPanel('inspector');
      if (!picked.has(id)) setPicked(new Set([id]));
    }
  };

  const issueText = (issue: Issue) => {
    const words = issueWords(issue);
    return words ? t(words.key as 'issues.no_steps', words.values) : issue.message;
  };

  const libraryGroups = (catalog?.groups ?? []).filter((g) => g.key !== 'trigger');
  const runs = automation.stats.runsThisWeek;

  const sidePanel = (
    <>
          {panel === 'runs' ? (
            <RunLog automationId={automation.id} canJudge={canJudge} />
          ) : chosen ? (
            <Inspector
              key={chosen.id}
              node={chosen}
              graph={graph}
              trigger={trigger}
              automationId={automation.id}
              webhook={webhook}
              stats={stats?.[chosen.id] ?? null}
              statsRead={stats !== null}
              variables={catalog?.variables ?? []}
              choices={choices}
              reach={catalog?.context.reach ?? null}
              /*
                The system's own routes keep the channel-type checkboxes: the
                website chat's and Shopify chat's are known by their one type
                (`defaultRouteOf`), and accounts would unmake them.
              */
              channelAccounts={
                catalog?.context.channelAccounts === true &&
                automation.origin !== 'setup' &&
                defaultRouteOf(automation) === null
              }
              automationName={name}
              onNode={(next: AutomationNode) =>
                setGraph({ ...graph, nodes: graph.nodes.map((n) => (n.id === next.id ? next : n)) })
              }
              onGraph={(next: Graph) => {
                commit(next);
                if (!next.nodes.some((n) => n.id === chosen.id)) setSelected(null);
              }}
              onTrigger={setTrigger}
            />
          ) : (
            <p className={styles.quiet}>{t('builder.pick')}</p>
          )}
    </>
  );

  return (
    <div className={styles.builder}>
      <header className={styles.bar}>
        <nav className={styles.crumbs} aria-label={t('builder.crumbs')}>
          <Link href="/studio/automations" className={styles.crumb}>
            {t('title')}
          </Link>
          <ChevronRight size={14} aria-hidden="true" className={styles.crumbArrow} />
          {/*
            ★ Supervisor, 16.12: the name is text that wraps (two lines at
            most on a wide screen, its box sized so 100 characters fit), never
            cut - an input clips by what is drawn, so "16.12" lost its "1" and
            an ellipsis would have shown "12…". A click makes it the field.
          */}
          {!editingName ? (
            <button
              type="button"
              className={styles.nameShown}
              onClick={() => setEditingName(true)}
              aria-label={t('builder.name')}
              data-testid="builder-name-shown"
            >
              <bdi dir="auto">{name}</bdi>
            </button>
          ) : (
            <input
              className={styles.name}
              value={name}
              maxLength={100}
              onChange={(e) => setName(e.target.value)}
              onBlur={() => setEditingName(false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
              }}
              // Only after a click on the name: the field is what was pressed.
              autoFocus
              aria-label={t('builder.name')}
              dir="auto"
              data-testid="builder-name"
            />
          )}
          <span
            className={styles.status}
            data-status={automation.status}
            data-testid="builder-status"
          >
            {automation.status === 'live' ? (
              <span className={styles.dot} aria-hidden="true" />
            ) : null}
            {t(`builder.status.${automation.status}`)}
          </span>
          {automation.origin === 'setup' ? (
            <span className={styles.quiet} data-testid="builder-origin">
              {t('origin.setup')}
            </span>
          ) : null}
          <span className={styles.quiet}>
            {automation.stats.lastRunAt === null ? t('noRuns') : t('builder.week', { count: runs })}
          </span>
        </nav>
        <span className={styles.actions}>
          <button
            type="button"
            className={styles.secondary}
            aria-pressed={panel === 'runs'}
            onClick={() => setPanel(panel === 'runs' ? 'inspector' : 'runs')}
            data-testid="builder-run-log"
          >
            {t('builder.runLog')}
          </button>
          <UnavailableAction
            label={t('builder.test')}
            tag={t('notYet')}
            why={t('builder.testWhy')}
            testid="builder-test"
          />
          <Menu>
            <MenuTrigger asChild>
              <button
                type="button"
                className={styles.secondary}
                aria-label={t('builder.more')}
                data-testid="builder-more"
              >
                <MoreHorizontal size={14} aria-hidden="true" />
              </button>
            </MenuTrigger>
            <MenuContent align="end">
              <MenuItem
                tone="danger"
                onSelect={() => setDeleting(true)}
                data-testid="builder-delete"
              >
                {t('delete.item')}
              </MenuItem>
            </MenuContent>
          </Menu>
          <button
            type="button"
            className={styles.primary}
            onClick={() => (automation.status === 'live' ? publish() : setConfirming(true))}
            disabled={
              isPublishing || name.trim() === '' || (!dirty && automation.status === 'live')
            }
            title={
              !dirty && automation.status === 'live' ? t('builder.nothingToPublish') : undefined
            }
            data-testid="builder-publish"
          >
            {isPublishing
              ? t('builder.publishing')
              : automation.status === 'live'
                ? t('builder.publish')
                : t('builder.publishOn')}
          </button>
        </span>
      </header>

      {outcome ? (
        <div
          className={styles.outcome}
          data-kind={outcome.kind}
          role={outcome.kind === 'live' || outcome.kind === 'saved' ? 'status' : 'alert'}
          data-testid="builder-outcome"
        >
          <p>{t(`builder.outcome.${outcome.kind}`)}</p>
          {'issues' in outcome && outcome.issues.length > 0 ? (
            <ul>
              {outcome.issues.map((issue, i) => (
                <li key={`${issue.code}-${i}`}>
                  {issue.nodeId ? (
                    <button
                      type="button"
                      className={styles.issueLink}
                      onClick={() => {
                        setSelected(issue.nodeId);
                        setPanel('inspector');
                      }}
                    >
                      {issueText(issue)}
                    </button>
                  ) : (
                    issueText(issue)
                  )}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : dirty ? (
        <p className={styles.unsaved} role="status" data-testid="builder-unsaved">
          {t('builder.unsaved')}
        </p>
      ) : null}

      <div className={styles.panes}>
        <aside className={styles.library} aria-label={t('builder.library')}>
          <label className={styles.find}>
            <Search size={13} aria-hidden="true" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('builder.find')}
              aria-label={t('builder.find')}
            />
          </label>
          {catalog === null ? (
            <p className={styles.quiet}>{t('sheet.unread')}</p>
          ) : (
            <>
              <p className={styles.quiet} data-testid="library-where">
                {targetNode
                  ? t('builder.addsAfter', { step: stepName(targetNode) })
                  : t('builder.nowhereFree')}
              </p>
              {libraryGroups.map((group) => (
                <section key={group.key} className={styles.libGroup}>
                  <h3 className={styles.libTitle} data-group={group.key}>
                    {t(`groups.${group.key}`)}
                  </h3>
                  <ul className={styles.libItems}>
                    {group.items
                      .filter((item) => {
                        const q = query.trim().toLowerCase();
                        const words = [
                          t(`nodes.${nodeKey(item.type)}` as 'nodes.wait'),
                          ...item.synonyms,
                        ];
                        return q === '' || words.some((w) => w.toLowerCase().includes(q));
                      })
                      .map((item) => {
                        const can = item.available && target !== null;
                        const Icon = nodeIcon(item.type);
                        if (!item.available) {
                          // Not here yet: a status with its tag, not a step to press.
                          return (
                            <li key={item.type}>
                              <span
                                className={styles.libItem}
                                data-unavailable=""
                                aria-disabled="true"
                                title={t(`reasons.${item.reason ?? 'coming_later'}`)}
                                data-testid={`library-${item.type}`}
                              >
                                <Icon size={13} strokeWidth={1.75} aria-hidden="true" />
                                {t(`nodes.${nodeKey(item.type)}` as 'nodes.wait')}
                                {item.reason === 'coming_later' ||
                                item.reason === 'no_event_source' ? (
                                  <UnavailableTag label={t('comingSoon')} />
                                ) : null}
                              </span>
                              {/*
                                ★ AU6: why, in words - not only in a title
                                nobody hovers. "Coming later" is the tag's.
                              */}
                              {item.reason && item.reason !== 'coming_later' ? (
                                <span
                                  className={styles.libWhy}
                                  data-testid={`library-${item.type}-why`}
                                >
                                  {t(`reasons.${item.reason}`)}
                                </span>
                              ) : null}
                            </li>
                          );
                        }
                        return (
                          <li key={item.type}>
                            <button
                              type="button"
                              className={styles.libItem}
                              disabled={!can}
                              title={can ? undefined : t('builder.nowhereFree')}
                              onClick={() => target && add(target.id, target.handle, item)}
                              draggable={can}
                              onDragStart={(e) => {
                                e.dataTransfer.setData('text/plain', item.type);
                                e.dataTransfer.effectAllowed = 'copy';
                                setDragging(item);
                              }}
                              onDragEnd={() => setDragging(null)}
                              data-testid={`library-${item.type}`}
                            >
                              <Icon size={13} strokeWidth={1.75} aria-hidden="true" />
                              {t(`nodes.${nodeKey(item.type)}` as 'nodes.wait')}
                            </button>
                          </li>
                        );
                      })}
                  </ul>
                </section>
              ))}
            </>
          )}
        </aside>

        <main className={styles.canvasWrap} aria-label={t('builder.canvas')}>
          <ContextMenu onOpenChange={(open) => (open ? null : setMenuFor(null))}>
            <ContextMenuTrigger asChild>
              <div
                className={styles.canvasScroll}
                onContextMenu={onCanvasMenu}
                {...dropOn((item) => target && add(target.id, target.handle, item))}
                data-dragging={dragging ? '' : undefined}
                data-testid="builder-canvas-area"
              >
                {insertRefused ? (
                  <p
                    className={styles.insertRefused}
                    role="alert"
                    data-testid="builder-insert-refused"
                  >
                    {t(`builder.insertRefused.${insertRefused}`)}
                  </p>
                ) : null}
                <div
                  className={styles.canvas}
                  style={{
                    inlineSize: (width + NODE_W) * zoom,
                    blockSize: (height + 80) * zoom,
                  }}
                >
                  <div
                    className={styles.stage}
                    style={{
                      transform: `scale(${zoom})`,
                      inlineSize: width + NODE_W,
                      blockSize: height + 80,
                    }}
                    data-testid="builder-canvas"
                    ref={stageRef}
                  >
                    <svg
                      className={styles.lines}
                      width={width + NODE_W}
                      height={height + 80}
                      aria-hidden="true"
                    >
                      {graph.edges.map((edge, i) => {
                        const from = at.get(edge.source);
                        const to = at.get(edge.target);
                        if (!from || !to) return null;
                        const x1 = from.x + NODE_W / 2 + NODE_W / 2;
                        // From the card's own bottom edge (AU5), to the next card's top.
                        const y1 = from.y + 20 + bottomOf(edge.source);
                        const x2 = to.x + NODE_W / 2 + NODE_W / 2;
                        const y2 = to.y + 20;
                        return (
                          <path
                            key={edge.id ?? `${edge.source}-${edge.target}-${i}`}
                            d={linePath(x1, y1, x2, y2, fan.get(edge) ?? 0)}
                            data-testid={`line-${edge.source}-${edge.sourceHandle ?? 'next'}`}
                          />
                        );
                      })}
                    </svg>
                    {/* AU9: a "+" on each line, at its middle - a step between the two. */}
                    {graph.edges.map((edge, i) => {
                      const from = at.get(edge.source);
                      const to = at.get(edge.target);
                      if (!from || !to) return null;
                      const y1 = from.y + 20 + bottomOf(edge.source);
                      const y2 = to.y + 20;
                      const bow = fan.get(edge) ?? 0;
                      // A line alone: its middle. One of a fan: higher, clear of its label.
                      const plus = linePoint(
                        from.x + NODE_W,
                        y1,
                        to.x + NODE_W,
                        y2,
                        bow,
                        bow === 0 ? 0.5 : 0.3,
                      );
                      return (
                        <button
                          key={`between-${edge.id ?? i}`}
                          type="button"
                          className={styles.between}
                          style={{ insetInlineStart: plus.x, insetBlockStart: plus.y }}
                          aria-label={t('builder.addBetween', {
                            from: stepName(graph.nodes.find((n) => n.id === edge.source)!),
                            to: stepName(graph.nodes.find((n) => n.id === edge.target)!),
                          })}
                          onClick={() => openSheet(edge.source, edge.sourceHandle ?? 'next', edge)}
                          {...dropOn((item) => addBetween(edge, item))}
                          data-testid={`between-${edge.source}-${edge.target}`}
                        >
                          <Plus size={11} aria-hidden="true" />
                        </button>
                      );
                    })}
                    {graph.edges.map((edge, i) => {
                      const from = at.get(edge.source);
                      const to = at.get(edge.target);
                      if (!from || !to || !isLabelled(edge.sourceHandle)) return null;
                      const source = graph.nodes.find((n) => n.id === edge.source);
                      const bow = fan.get(edge) ?? 0;
                      /*
                       * A line alone: just above the step it leads to. One of a fan
                       * (lines that meet at that step): on its own line, where the
                       * lines are furthest apart, so each label reads.
                       */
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
                          key={`label-${edge.id ?? i}`}
                          className={styles.branch}
                          data-fan={bow === 0 ? undefined : ''}
                          data-testid={`label-${edge.source}-${edge.sourceHandle}`}
                          style={{ insetInlineStart: spot.x, insetBlockStart: spot.y }}
                        >
                          {source
                            ? branchName(source, edge.sourceHandle!, graph, t, locale)
                            : edge.sourceHandle}
                        </span>
                      );
                    })}
                    {graph.nodes.map((node) => {
                      const place = at.get(node.id);
                      if (!place) return null;
                      const free = freeHandles(node, graph);
                      return (
                        <div
                          key={node.id}
                          className={styles.slot}
                          data-node-id={node.id}
                          onClickCapture={onStepClickCapture(node.id)}
                          style={{
                            insetInlineStart: place.x + NODE_W / 2,
                            insetBlockStart: place.y + 20,
                          }}
                        >
                          <NodeCard
                            node={node}
                            trigger={trigger}
                            choices={choices}
                            selected={node.id === selected || picked.has(node.id)}
                            marked={marked.has(node.id) || checked.has(node.id)}
                            issue={checked.has(node.id) ? issueText(checked.get(node.id)!) : null}
                            onSelect={() => {
                              setSelected(node.id);
                              setPicked(new Set([node.id]));
                              setPanel('inspector');
                            }}
                          />
                          {free.length > 0 ? (
                            <span className={styles.adds}>
                              {free.map((handle) => {
                                /*
                                 * ★★ A BRANCH THAT ANSWERS NOBODY (F2, 2026-11-09): a
                                 *   customer who lands on it gets no answer - the run
                                 *   halts. Said on the "+" itself, before any save.
                                 *   Not a cart's "unreachable" exit: nothing was sent.
                                 *   Only on a route that answers NEW conversations: the
                                 *   halted run hands back to the previous owner, which
                                 *   there is nobody. Elsewhere a free branch just ends.
                                 */
                                const unanswered =
                                  trigger.type === 'conversation_started' &&
                                  isLabelled(handle) &&
                                  handle !== UNREACHABLE_HANDLE;
                                const label = isLabelled(handle)
                                  ? t('builder.addOn', {
                                      step: stepName(node),
                                      branch: branchName(node, handle, graph, t, locale),
                                    })
                                  : t('builder.addAfter', { step: stepName(node) });
                                return (
                                  <button
                                    key={handle}
                                    type="button"
                                    className={styles.add}
                                    onClick={() => openSheet(node.id, handle)}
                                    {...dropOn((item) => add(node.id, handle, item))}
                                    aria-label={
                                      unanswered ? `${label}. ${t('builder.unanswered')}` : label
                                    }
                                    data-unanswered={unanswered ? '' : undefined}
                                    data-testid={`add-${node.id}-${handle}`}
                                  >
                                    <Plus size={12} aria-hidden="true" />
                                    {isLabelled(handle) ? (
                                      <span>{branchName(node, handle, graph, t, locale)}</span>
                                    ) : null}
                                    {unanswered ? (
                                      <span className={styles.unanswered}>
                                        {t('builder.unansweredShort')}
                                      </span>
                                    ) : null}
                                  </button>
                                );
                              })}
                            </span>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </ContextMenuTrigger>
            <ContextMenuContent aria-label={t('builder.keys.menu')} data-testid="builder-menu">
              {menuFor === 'canvas' ? (
                <>
                  <ContextMenuItem onSelect={addHere} data-testid="menu-add-here">
                    {t('builder.keys.addHere')}
                  </ContextMenuItem>
                  <ContextMenuItem
                    onSelect={() => setPicked(new Set(steps.map((n) => n.id)))}
                    data-testid="menu-select-all"
                  >
                    {t('builder.keys.selectAll')}
                  </ContextMenuItem>
                </>
              ) : menuFor ? (
                <>
                  <ContextMenuItem
                    onSelect={() => {
                      setSelected(menuFor);
                      setPanel('inspector');
                    }}
                    data-testid="menu-edit"
                  >
                    {t('builder.keys.edit')}
                  </ContextMenuItem>
                  {duplicateStep(graph, menuFor, () => 'probe') ? (
                    <ContextMenuItem
                      onSelect={() => duplicate(menuFor)}
                      data-testid="menu-duplicate"
                    >
                      {t('builder.keys.duplicate')}
                    </ContextMenuItem>
                  ) : null}
                  {(() => {
                    // Replace: each type the step may become; one it may not is shown off, and why, once.
                    const options = stepTypes
                      .map((type) => ({ type, why: changeRefusal(graph, menuFor, type) }))
                      .filter((o) => o.why !== 'same' && o.why !== 'trigger');
                    if (options.length === 0) return null;
                    const reasons = [
                      ...new Set(options.flatMap((o) => (o.why === null ? [] : [o.why]))),
                    ];
                    const list = (
                      <>
                          {options.map((o) => (
                            <ContextMenuItem
                              key={o.type}
                              disabled={o.why !== null}
                              onSelect={() => replace(menuFor, o.type)}
                              data-testid={`menu-replace-${o.type}`}
                            >
                              {t(`nodes.${o.type}` as 'nodes.wait')}
                            </ContextMenuItem>
                          ))}
                          {reasons.map((why) => (
                            <p
                              key={why}
                              className={styles.menuWhy}
                              data-testid={`menu-replace-why-${why}`}
                            >
                              {t(`inspector.typeRefused.${why}`)}
                            </p>
                          ))}
                      </>
                    );
                    return narrow ? (
                      <>
                        <ContextMenuSeparator />
                        <p className={styles.menuLabel} data-testid="menu-replace">
                          {t('builder.keys.replace')}
                        </p>
                        <div className={styles.menuInline} data-testid="menu-replace-list">
                          {list}
                        </div>
                      </>
                    ) : (
                      <ContextMenuSub>
                        <ContextMenuSubTrigger data-testid="menu-replace">
                          {t('builder.keys.replace')}
                        </ContextMenuSubTrigger>
                        <ContextMenuSubContent data-testid="menu-replace-list">
                          {list}
                        </ContextMenuSubContent>
                      </ContextMenuSub>
                    );
                  })()}
                  {graph.nodes.find((n) => n.id === menuFor)?.type === TRIGGER_NODE ? null : (
                    <>
                      <ContextMenuSeparator />
                      <ContextMenuItem
                        tone="danger"
                        onSelect={removeSelection}
                        data-testid="menu-remove"
                      >
                        {picked.size > 1
                          ? t('builder.keys.removeMany', { count: picked.size })
                          : t('builder.keys.delete')}
                      </ContextMenuItem>
                    </>
                  )}
                </>
              ) : null}
            </ContextMenuContent>
          </ContextMenu>
          {narrow ? (
            // ★ A phone: no library beside the canvas - "+" adds after the step a click would.
            target ? (
              <button
                type="button"
                className={styles.fab}
                onClick={() => openSheet(target.id, target.handle)}
                aria-label={t('builder.addAfter', {
                  step: targetNode ? stepName(targetNode) : '',
                })}
                data-testid="builder-add-fab"
              >
                <Plus size={20} aria-hidden="true" />
              </button>
            ) : null
          ) : (
            <button
              type="button"
              className={styles.keysHint}
              onClick={() => setShowKeys(true)}
              data-testid="builder-keys"
            >
              {t('builder.keys.hint')}
            </button>
          )}
          <span className={styles.zoom}>
            <button
              type="button"
              onClick={() =>
                setZoom(ZOOMS[Math.max(0, ZOOMS.indexOf(zoom as (typeof ZOOMS)[number]) - 1)] ?? 1)
              }
              aria-label={t('builder.zoomOut')}
            >
              <Minus size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() =>
                setZoom(
                  ZOOMS[
                    Math.min(ZOOMS.length - 1, ZOOMS.indexOf(zoom as (typeof ZOOMS)[number]) + 1)
                  ] ?? 1,
                )
              }
              aria-label={t('builder.zoomIn')}
            >
              <Plus size={13} aria-hidden="true" />
            </button>
            <button type="button" onClick={() => setZoom(1)} aria-label={t('builder.zoomReset')}>
              <Maximize size={12} aria-hidden="true" />
            </button>
          </span>
        </main>

        {narrow ? null : <aside className={styles.side}>{sidePanel}</aside>}
      </div>

      {deleting ? (
        <DeleteAutomation
          targets={[{ id: automation.id, name: shownName(automation, routeNames(t)) }]}
          onClose={() => setDeleting(false)}
          onDeleted={() => router.push('/studio/automations?deleted=1')}
        />
      ) : null}

      {confirming ? (
        <Dialog open onOpenChange={(open) => (open ? null : setConfirming(false))}>
          <DialogContent
            title={t('builder.turnOn.title')}
            description={t('builder.turnOn.what', {
              when: turnOnWhen(trigger, t),
            })}
            data-testid="builder-turn-on"
          >
            <span className={styles.confirmActions}>
              <button
                type="button"
                className={styles.secondary}
                onClick={() => setConfirming(false)}
              >
                {t('builder.turnOn.cancel')}
              </button>
              <button
                type="button"
                className={styles.primary}
                onClick={() => {
                  setConfirming(false);
                  publish();
                }}
                data-testid="builder-turn-on-yes"
              >
                {t('builder.publishOn')}
              </button>
            </span>
          </DialogContent>
        </Dialog>
      ) : null}

      {removing ? (
        <Dialog open onOpenChange={(open) => (open ? null : setRemoving(null))}>
          <DialogContent
            title={t('builder.keys.removeTitle', { count: removing.count })}
            description={t('builder.keys.removeWhat')}
            data-testid="builder-remove-many"
          >
            <span className={styles.confirmActions}>
              <button type="button" className={styles.secondary} onClick={() => setRemoving(null)}>
                {t('inspector.keep')}
              </button>
              <button
                type="button"
                className={styles.danger}
                onClick={() => {
                  applyRemoval(removing.next);
                  setRemoving(null);
                }}
                data-testid="builder-remove-many-yes"
              >
                {t('builder.keys.removeYes', { count: removing.count })}
              </button>
            </span>
          </DialogContent>
        </Dialog>
      ) : null}

      {showKeys ? (
        <Dialog open onOpenChange={(open) => (open ? null : setShowKeys(false))}>
          <DialogContent title={t('builder.keys.title')} data-testid="builder-keys-list">
            <dl className={styles.keysList}>
              {(
                [
                  ['click', t('builder.keys.click')],
                  [`Shift / ${modLabel()}`, t('builder.keys.add')],
                  [`${modLabel()} A`, t('builder.keys.selectAll')],
                  ['Delete', t('builder.keys.remove')],
                  ['Esc', t('builder.keys.clear')],
                  [`${modLabel()} Z`, t('builder.keys.undo')],
                  [`${modLabel()} S`, t('builder.keys.publish')],
                  ['?', t('builder.keys.title')],
                ] as const
              ).map(([keys, what]) => (
                <div key={keys}>
                  <dt>
                    <kbd>{keys === 'click' ? t('builder.keys.clickKey') : keys}</kbd>
                  </dt>
                  <dd>{what}</dd>
                </div>
              ))}
            </dl>
            <p className={styles.quiet}>{t('builder.keys.notInFields')}</p>
          </DialogContent>
        </Dialog>
      ) : null}

      {narrow ? (
        <Sheet
          open={panel === 'runs' || chosen !== null}
          onOpenChange={(open) => {
            if (open) return;
            setTyping(false);
            if (panel === 'runs') setPanel('inspector');
            else setSelected(null);
          }}
        >
          <SheetContent
            // Each panel names itself (the step's title, the run log's heading): the sheet's is for readers.
            title={panel === 'runs' ? t('builder.runLog') : chosen ? stepName(chosen) : ''}
            hideTitle
            style={{ blockSize: typing ? '100dvh' : '70dvh', maxBlockSize: '100dvh' }}
            // The sheet itself takes focus, not its first field: that would raise the keyboard.
            onOpenAutoFocus={(e) => {
              e.preventDefault();
              (e.currentTarget as HTMLElement).focus();
            }}
            /*
              Full height from the first field typed in until the sheet closes.
              Shrinking on blur moved × and the variable chips out from under a
              press (measured: × lost its click), and Safari gives a pressed
              button no focus, so where focus went cannot tell them apart.
            */
            onFocusCapture={(e) => {
              if (isTextField(e.target)) setTyping(true);
            }}
            data-testid="phone-sheet"
            data-full={typing ? '' : undefined}
          >
            <SheetClose asChild>
              <button
                type="button"
                className={styles.sheetClose}
                aria-label={tc('actions.close')}
                data-testid="phone-sheet-close"
              >
                <X size={16} aria-hidden="true" />
              </button>
            </SheetClose>
            {sidePanel}
          </SheetContent>
        </Sheet>
      ) : null}

      {sheet ? (
        sheet.catalog === 'reading' ? null : (
          <StepSheet
            catalog={sheet.catalog}
            context={sheetContext(sheet.after, graph, trigger, t)}
            onClose={() => setSheet(null)}
            onPick={(item) =>
              sheet.edge ? addBetween(sheet.edge, item) : add(sheet.after, sheet.handle, item)
            }
          />
        )
      ) : null}
    </div>
  );

  function stepName(node: AutomationNode): string {
    const own = typeof node.data.label === 'string' ? node.data.label.trim() : '';
    if (own) return own;
    return node.type === TRIGGER_NODE
      ? t(`nodes.trigger.${trigger.type ?? 'unknown'}` as 'nodes.trigger.webhook')
      : t(`nodes.${node.type}` as 'nodes.wait');
  }
}

type T = ReturnType<typeof useTranslations<'automations'>>;

/**
 * "Turn it on? From now on, every time ___, this runs." With keywords set, a
 * message or a comment runs it only when it has one (Supervisor, 01.12): said
 * so, never "every time a message comes in" for a keyword-only trigger.
 */
export function turnOnWhen(trigger: Trigger, t: T): string {
  const keywords = trigger.config.keywords;
  const keyed =
    Array.isArray(keywords) && keywords.some((k) => typeof k === 'string' && k.trim() !== '');
  if (keyed && trigger.type === 'message_received') return t('when.message_received_keyword');
  if (keyed && trigger.type === 'comment_received') return t('when.comment_received_keyword');
  return t(`when.${trigger.type ?? 'unknown'}` as 'when.webhook');
}

/** A branch's name on the canvas: a button's own title, else the branch in words. */
export function branchName(
  node: AutomationNode,
  handle: string,
  graph: Graph,
  t: T,
  locale: string,
): string {
  if (handle.startsWith('btn:')) {
    const id = handle.slice(4);
    // A5: a buttons step branches on its own buttons; a wait for reply, on the step before it.
    const prev = graph.edges.find((e) => e.target === node.id);
    const source =
      node.type === 'send_buttons'
        ? node
        : prev
          ? graph.nodes.find((n) => n.id === prev.source)
          : null;
    const options = source
      ? ((source.data.buttons ?? source.data.options) as
          { id?: string; title?: string }[] | undefined)
      : undefined;
    const title = Array.isArray(options) ? options.find((o) => o?.id === id)?.title : undefined;
    return title?.trim() || t('branches.button');
  }
  // A5: after buttons, "other" is any reply that is not one of them.
  if (node.type === 'send_buttons' && handle === 'other') return t('branches.reply');
  if (node.type === 'language' && handle !== 'other') {
    try {
      return new Intl.DisplayNames([locale], { type: 'language' }).of(handle) ?? handle;
    } catch {
      return handle;
    }
  }
  if (node.type === 'split_channel' && handle !== 'other') {
    return t(
      `channels.${handle === 'GMAIL' || handle === 'OUTLOOK' ? 'EMAIL' : handle}` as 'channels.WHATSAPP',
    );
  }
  return t(`branches.${handle}` as 'branches.next');
}

function sheetContext(after: string, graph: Graph, trigger: Trigger, t: T): string {
  const node = graph.nodes.find((n) => n.id === after);
  const own = node && typeof node.data.label === 'string' ? node.data.label.trim() : '';
  const step = node
    ? own ||
      (node.type === TRIGGER_NODE
        ? t(`nodes.trigger.${trigger.type ?? 'unknown'}` as 'nodes.trigger.webhook')
        : t(`nodes.${node.type}` as 'nodes.wait'))
    : '';
  const channels = Array.isArray(trigger.config.channels) ? trigger.config.channels : [];
  return channels.length === 1 && typeof channels[0] === 'string'
    ? t('sheet.afterOn', { step, channel: t(`channels.${channels[0]}` as 'channels.WHATSAPP') })
    : t('sheet.after', { step });
}

/** A field a person types in: focus there makes the phone's sheet the whole screen. */
function isTextField(el: EventTarget): boolean {
  if (el instanceof HTMLTextAreaElement) return true;
  if (!(el instanceof HTMLInputElement)) return false;
  return !['checkbox', 'radio', 'button', 'submit', 'range', 'color', 'file'].includes(el.type);
}

