import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { skillOneSchema, type Skill, type SkillValidation } from '@/api/contracts/skills';
import automationsMessages from '@/i18n/messages/en/automations.json';
import commonMessages from '@/i18n/messages/en/common.json';
import skillsMessages from '@/i18n/messages/en/skills.json';

const messages = {
  skills: skillsMessages,
  automations: automationsMessages,
  common: commonMessages,
};
const f = skillsMessages.flow;

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: unknown; children: ReactNode }) => (
    <a href={typeof href === 'string' ? href : JSON.stringify(href)} {...rest}>
      {children}
    </a>
  ),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
const actions = vi.hoisted(() => ({
  createSkill: vi.fn(),
  saveSkill: vi.fn(),
  saveFlow: vi.fn(),
  checkFlow: vi.fn(),
  giveSkill: vi.fn(),
  readRuns: vi.fn(),
  archiveSkill: vi.fn(),
}));
vi.mock('../skill-actions', () => actions);

import { SkillEditor } from '../SkillEditor';
import { CHECK_DELAY } from './use-flow-check';

const graph = {
  nodes: [
    { id: 'start', type: 'skill_start', position: { x: 0, y: 0 }, data: {} },
    {
      id: 'n1',
      type: 'intent',
      position: { x: 0, y: 0 },
      data: {
        integration: 'shopify',
        instruction: 'Find the order',
        extract: [{ key: 'f1', label: 'Order number' }],
        conditions: [],
      },
    },
    { id: 'n2', type: 'message', position: { x: 0, y: 0 }, data: { text: 'Order {{f1}}' } },
    { id: 'n3', type: 'end', position: { x: 0, y: 0 }, data: { outcome: 'resolved' } },
  ],
  edges: [
    { source: 'start', sourceHandle: 'next', target: 'n1' },
    { source: 'n1', sourceHandle: 'found', target: 'n2' },
    { source: 'n2', sourceHandle: 'next', target: 'n3' },
  ],
};

const skill = (over: Record<string, unknown> = {}): Skill =>
  skillOneSchema.parse({
    data: {
      id: 'k1',
      name: 'Where is my order',
      situation: null,
      category: 'orders',
      whenToUse: 'The customer asks where the order is',
      examples: [],
      exclusions: [],
      steps: [],
      rules: [],
      requiredInfo: [],
      status: 'draft',
      version: 3,
      createdAt: null,
      updatedAt: null,
      archivedAt: null,
      stats: null,
      graph,
      converted: false,
      limits: { steps: 20 },
      ...over,
    },
  }).data;

const clean: SkillValidation = { errors: [], warnings: [], limits: { steps: 20 } };
const broken: SkillValidation = {
  errors: [{ severity: 'error', code: 'instruction_missing', nodeId: 'n1', message: 'x' }],
  warnings: [{ severity: 'warning', code: 'exit_unconnected', nodeId: 'n1', message: 'y' }],
  limits: { steps: 20 },
};

const show = (s: Skill = skill()) =>
  render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Jerusalem" messages={messages}>
      <SkillEditor skill={s} employees={[]} tools={[]} otherSkills={[]} />
    </NextIntlClientProvider>,
  );

/** Let the check's delay pass and its answer land. */
const settle = async () => {
  await act(async () => {
    vi.advanceTimersByTime(CHECK_DELAY + 10);
  });
  await act(async () => {});
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  for (const m of Object.values(actions)) m.mockReset();
  actions.checkFlow.mockResolvedValue({ ok: true, check: clean });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the skill flow editor (item B)', () => {
  it('★ a skill with a flow opens as a canvas, with the count and no step list', async () => {
    show();
    expect(screen.getByTestId('flow-canvas')).toBeInTheDocument();
    expect(screen.getByTestId('flow-count')).toHaveTextContent('3 of 20 steps');
    expect(screen.getByTestId('flow-node-start')).toHaveTextContent(f.canvas.start);
    // A card reads a field by its label, as the compiled skill does.
    expect(screen.getByTestId('flow-node-n2')).toHaveTextContent('Order {{Order number}}');
    expect(screen.queryByTestId('skill-steps')).toBeNull();
    await settle();
    expect(actions.checkFlow).toHaveBeenCalledWith('k1', graph);
  });

  it('★ a converted skill says so, and can be saved unchanged', async () => {
    show(skill({ converted: true }));
    expect(screen.getByTestId('flow-converted')).toHaveTextContent(f.canvas.converted);
    expect(screen.getByTestId('skill-save')).toBeEnabled();
  });

  it('★★ the server marks the steps; errors are listed, warnings only on the step', async () => {
    actions.checkFlow.mockResolvedValue({ ok: true, check: broken });
    show();
    await settle();
    expect(screen.getByTestId('flow-issue-n1')).toHaveTextContent(f.problems.instruction_missing);
    const list = screen.getByTestId('flow-problems');
    expect(list).toHaveTextContent(f.problems.title);
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
  });

  it('★★ a free exit is a warning: the step says it hands over, unmarked, and nothing is listed', async () => {
    actions.checkFlow.mockResolvedValue({
      ok: true,
      check: { errors: [], warnings: broken.warnings, limits: { steps: 20 } },
    });
    show(skill({ status: 'active' }));
    await settle();
    expect(screen.getByTestId('flow-issue-n1')).toHaveTextContent(f.problems.exit_handsOver);
    expect(screen.getByTestId('flow-issue-n1')).not.toHaveAttribute('data-error');
    expect(screen.getByTestId('flow-node-n1')).not.toHaveAttribute('data-marked');
    expect(screen.queryByTestId('flow-problems')).toBeNull();
  });

  it('★ an empty text reads by the step: an intent says "what to do", a message never does', async () => {
    actions.checkFlow.mockResolvedValue({
      ok: true,
      check: {
        errors: [
          { severity: 'error', code: 'instruction_missing', nodeId: 'n1', message: '' },
          { severity: 'error', code: 'instruction_missing', nodeId: 'n2', message: '' },
        ],
        warnings: [],
      },
    });
    show();
    await settle();
    expect(screen.getByTestId('flow-issue-n1')).toHaveTextContent(f.problems.instruction_missing);
    expect(screen.getByTestId('flow-issue-n2')).toHaveTextContent(f.problems.message_missing);
  });

  it('zoom steps between 40% and 100%; the flow fits the view on open', async () => {
    show();
    await settle();
    // jsdom's view has no size: the fit is the floor.
    expect(screen.getByTestId('flow-zoom')).toHaveAttribute('data-zoom', '0.40');
    expect(screen.getByTestId('flow-zoom-out')).toBeDisabled();
    fireEvent.click(screen.getByTestId('flow-zoom-in'));
    expect(screen.getByTestId('flow-zoom')).toHaveAttribute('data-zoom', '0.50');
    for (let i = 0; i < 6; i += 1) fireEvent.click(screen.getByTestId('flow-zoom-in'));
    expect(screen.getByTestId('flow-zoom')).toHaveAttribute('data-zoom', '1.00');
    expect(screen.getByTestId('flow-zoom-in')).toBeDisabled();
    // Fit brings it back to the view (the floor in jsdom), named as Omer approved.
    fireEvent.click(screen.getByTestId('flow-zoom-fit'));
    expect(screen.getByTestId('flow-zoom')).toHaveAttribute('data-zoom', '0.40');
    expect(screen.getByTestId('flow-zoom-fit')).toHaveAccessibleName(f.canvas.fit);
  });

  it('★★ a draft with errors saves as a draft and says so', async () => {
    actions.checkFlow.mockResolvedValue({ ok: true, check: broken });
    actions.saveFlow.mockResolvedValue({
      ok: true,
      skill: skill({ version: 4, check: { errors: broken.errors, warnings: [] } }),
    });
    show();
    await settle();
    fireEvent.click(screen.getByTestId('flow-node-n2'));
    fireEvent.change(screen.getByTestId('flow-field-text'), { target: { value: 'Hi' } });
    await settle();
    fireEvent.click(screen.getByTestId('skill-save'));
    await waitFor(() =>
      expect(screen.getByTestId('skill-saved')).toHaveTextContent(f.canvas.savedDraft),
    );
    const [id, sent, details] = actions.saveFlow.mock.calls[0]!;
    expect(id).toBe('k1');
    expect(sent.nodes.find((n: { id: string }) => n.id === 'n2').data.text).toBe('Hi');
    // ★ Steps are never sent with a flow: the route keeps them for old runs.
    expect(details).not.toHaveProperty('steps');
    expect(details).toHaveProperty('whenToUse', 'The customer asks where the order is');
  });

  it('★★★ an ACTIVE skill with errors cannot be saved (a live skill never stops by accident)', async () => {
    actions.checkFlow.mockResolvedValue({ ok: true, check: broken });
    show(skill({ status: 'active' }));
    await settle();
    fireEvent.click(screen.getByTestId('flow-node-n2'));
    fireEvent.change(screen.getByTestId('flow-field-text'), { target: { value: 'Hi' } });
    await settle();
    expect(screen.getByTestId('skill-save')).toBeDisabled();
    expect(screen.getByTestId('flow-problems')).toBeInTheDocument();
  });

  it('adding a step on a free exit puts it there and opens it', async () => {
    show();
    await settle();
    fireEvent.keyDown(screen.getByTestId('flow-add-n1-not_found'), { key: 'Enter' });
    fireEvent.click(await screen.findByTestId('flow-add-n1-not_found-handover'));
    expect(screen.getByTestId('flow-count')).toHaveTextContent('4 of 20 steps');
    expect(screen.getByTestId('flow-inspector-n4')).toBeInTheDocument();
    expect(screen.getByTestId('flow-label-n1-not_found')).toHaveTextContent(f.inspector.notFound);
  });

  it('a message offers the data earlier steps extract, and marks a chip with no source', async () => {
    show();
    fireEvent.click(screen.getByTestId('flow-node-n2'));
    expect(screen.getByTestId('flow-chip-f1')).toHaveTextContent('Order number');
    expect(screen.queryByTestId('flow-chips-gone')).toBeNull();
    fireEvent.click(screen.getByTestId('flow-node-n1'));
    fireEvent.click(screen.getByTestId('flow-extract-f1-remove'));
    fireEvent.click(screen.getByTestId('flow-node-n2'));
    expect(screen.getByTestId('flow-chips-gone')).toHaveTextContent(f.inspector.chipGone);
  });

  it('★ with a step open, Run log brings the log to the front (it was opened unseen)', async () => {
    actions.readRuns.mockResolvedValue({ runs: [], nextCursor: null });
    show();
    fireEvent.click(screen.getByTestId('flow-node-n2'));
    expect(screen.queryByTestId('skill-log')).toBeNull();
    fireEvent.click(screen.getByTestId('skill-run-log'));
    expect(await screen.findByTestId('skill-log')).toBeInTheDocument();
    expect(screen.getByTestId('skill-run-log')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTestId('flow-node-n2'));
    expect(screen.getByTestId('skill-run-log')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByTestId('skill-run-log'));
    expect(screen.getByTestId('skill-log')).toBeInTheDocument();
  });

  it('the first step opens Details, the form without its steps', () => {
    show();
    fireEvent.click(screen.getByTestId('flow-node-start'));
    expect(screen.getByTestId('flow-details')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('skill-steps')).toBeNull();
  });

  it('★ a run with node states draws on the flow, read only; an old run says why it cannot', async () => {
    actions.readRuns.mockResolvedValue({
      nextCursor: null,
      runs: [
        {
          id: 'r1',
          status: 'active',
          mode: 'on',
          skillVersion: 3,
          trace: [],
          flow: 'graph',
          nodes: [
            { nodeId: 'start', status: 'done', extracted: {}, tools: [] },
            {
              nodeId: 'n1',
              status: 'done',
              extracted: {},
              tools: [{ name: 'shopify.find_order', outcome: 'success', at: null }],
            },
            { nodeId: 'n2', status: 'current', extracted: {}, tools: [] },
            { nodeId: 'n3', status: 'not_reached', extracted: {}, tools: [] },
          ],
        },
        {
          id: 'r0',
          status: 'completed',
          mode: 'on',
          skillVersion: 2,
          trace: [],
          flow: 'steps',
          nodes: null,
        },
      ],
    });
    show();
    fireEvent.click(screen.getByTestId('skill-run-log'));
    fireEvent.click(await screen.findByTestId('skill-run-view-r1'));
    expect(screen.getByTestId('flow-status-n2')).toHaveTextContent(f.run.current);
    expect(screen.getByTestId('flow-status-n3')).toHaveTextContent(f.run.notReached);
    expect(screen.queryByTestId('flow-add-n1-not_found')).toBeNull();
    expect(screen.getByTestId('skill-run-old-r0')).toHaveTextContent(f.run.legacyRun);
    expect(screen.queryByTestId('skill-run-view-r0')).toBeNull();
  });
});
