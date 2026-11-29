import { describe, expect, it } from 'vitest';

import { ApiError } from '@/api/client/api-error';
import {
  eventSeq,
  parseThreadEvent,
  proposalStateOf,
  threadDetailSchema,
  threadMessageSchema,
  type ThreadEvent,
} from '@/api/contracts/assistant-threads';

import { applyEvent, newTurn, problemOf, turnsFromMessages, type ThreadTurn } from './thread-turns';

const ev = (name: string, data: unknown): ThreadEvent => {
  const parsed = parseThreadEvent(name, JSON.stringify(data));
  if (!parsed) throw new Error(`fixture ${name} does not parse`);
  return parsed;
};

/** The run as the server sends it (Backend's live order): seq from 1, no gaps. */
const RUN: readonly ThreadEvent[] = [
  ev('run.start', { runId: 'run1', userMessageId: 'u1', messageId: 'm1' }),
  ev('step.start', { stepId: 's1', text: 'Counting open WhatsApp conversations' }),
  ev('step.done', { stepId: 's1', status: 'done', durationMs: 840 }),
  ev('text.delta', { text: 'You have ' }),
  ev('text.delta', { text: '**9** open.' }),
  ev('suggestions', { items: ['Which are oldest?', 'By channel', 'By agent', 'A fourth'] }),
  ev('thread.title', { title: 'Open conversations' }),
  ev('message.done', { messageId: 'm1', status: 'done' }),
];
const play = (events: readonly ThreadEvent[], from = 1, turn = newTurn('t', 'How many?')) =>
  events.reduce<ThreadTurn>((acc, event, i) => applyEvent(acc, event, from + i), turn);

describe('★★ a turn is folded from the run, each event once', () => {
  it('steps with their time, the text in order, up to three suggestions, then done', () => {
    const turn = play(RUN);
    expect(turn.steps).toEqual([
      {
        id: 's1',
        text: 'Counting open WhatsApp conversations',
        status: 'done',
        durationMs: 840,
        approvalRequestId: null,
      },
    ]);
    expect(turn.answer).toBe('You have **9** open.');
    expect(turn.suggestions).toEqual(['Which are oldest?', 'By channel', 'By agent']);
    expect(turn).toMatchObject({ status: 'done', lastSeq: 8, problem: null });
  });

  it('★★ a replay is applied once: a resume from seq 3, then a reload from 0, double no word', () => {
    const firstFive = play(RUN.slice(0, 5));
    expect(firstFive.answer).toBe('You have **9** open.');
    // The resume sends 3.. again (Last-Event-ID run1:2 lost the ack of 3-5).
    const resumed = play(RUN.slice(2), 3, firstFive);
    expect(resumed.answer).toBe('You have **9** open.');
    expect(resumed.steps).toHaveLength(1);
    // A whole replay over a finished turn changes nothing at all.
    expect(play(RUN, 1, resumed)).toBe(resumed);
  });

  it('a waiting step keeps its approval request', () => {
    const turn = play([
      ev('step.start', { stepId: 's2', text: 'Preparing a refund' }),
      ev('step.done', {
        stepId: 's2',
        status: 'waiting_approval',
        durationMs: 10,
        approvalRequestId: 'ar1',
      }),
    ]);
    expect(turn.steps[0]).toMatchObject({ status: 'waiting_approval', approvalRequestId: 'ar1' });
  });

  it('the stream’s own errors in the screen’s terms; the text so far is kept', () => {
    const cut = play([
      ev('text.delta', { text: 'Partly' }),
      ev('error', { code: 'BUDGET_EXCEEDED', message: 'x' }),
      ev('message.done', { messageId: 'm1', status: 'failed' }),
    ]);
    expect(cut).toMatchObject({ answer: 'Partly', status: 'failed', problem: { kind: 'budget' } });
    expect(play([ev('error', { code: 'AI_UNAVAILABLE' })]).problem).toEqual({
      kind: 'unavailable',
    });
    expect(play([ev('error', { code: 'SOMETHING_NEW' })]).problem).toEqual({ kind: 'failed' });
  });

  it('a cancelled answer keeps its text and is no longer "stopping"', () => {
    const turn = play(
      [
        ev('text.delta', { text: 'So far' }),
        ev('message.done', { messageId: 'm1', status: 'cancelled' }),
      ],
      1,
      { ...newTurn('t', 'q'), cancelling: true },
    );
    expect(turn).toMatchObject({ answer: 'So far', status: 'cancelled', cancelling: false });
  });
});

describe('★★ a refusal before the stream, each in its own terms', () => {
  it('409 busy, 429 rate with its wait, 402 credits, 404 missing, the rest failed', () => {
    const refusal = (status: number, extra: object = {}) =>
      problemOf(new ApiError({ kind: 'conflict', status, ...extra }));
    expect(refusal(409, { code: 'RUN_IN_PROGRESS' })).toEqual({ kind: 'busy' });
    expect(refusal(429, { retryAfterSeconds: 12 })).toEqual({
      kind: 'rate',
      retryAfterSeconds: 12,
    });
    expect(refusal(429)).toEqual({ kind: 'rate', retryAfterSeconds: null });
    expect(refusal(402, { code: 'AI_UNITS_EXHAUSTED' })).toEqual({ kind: 'credits' });
    expect(refusal(404)).toEqual({ kind: 'missing' });
    expect(refusal(500)).toEqual({ kind: 'failed' });
    expect(problemOf(new Error('x'))).toEqual({ kind: 'failed' });
  });
});

describe('the stored thread as turns', () => {
  const message = (over: Record<string, unknown>) =>
    threadMessageSchema.parse({ id: 'x', role: 'user', text: '', status: 'done', ...over });

  it('each question with the answer after it; a streaming answer is running; an unanswered one failed', () => {
    const turns = turnsFromMessages([
      message({ id: 'u1', text: 'First?' }),
      message({ id: 'a1', role: 'assistant', text: 'One.', suggestions: ['More?'] }),
      message({ id: 'u2', text: 'Second?' }),
      message({ id: 'u3', text: 'Third?' }),
      message({ id: 'a3', role: 'assistant', text: 'Half', status: 'streaming' }),
    ]);
    expect(turns.map((t) => [t.question, t.answer, t.status])).toEqual([
      ['First?', 'One.', 'done'],
      ['Second?', '', 'failed'],
      ['Third?', 'Half', 'running'],
    ]);
    expect(turns[0]!.suggestions).toEqual(['More?']);
  });

  it('each answer keeps its language (Backend d43ba57c); none, or one with no words here: the interface’s', () => {
    const turns = turnsFromMessages([
      message({ id: 'u1', text: 'כמה?' }),
      message({ id: 'a1', role: 'assistant', text: '17.', lang: 'he' }),
      message({ id: 'u2', text: '17?' }),
      message({ id: 'a2', role: 'assistant', text: 'Yes.' }),
      message({ id: 'u3', text: 'Combien?' }),
      message({ id: 'a3', role: 'assistant', text: '17.', lang: 'fr' }),
    ]);
    expect(turns.map((t) => t.lang)).toEqual(['he', null, null]);
  });
});

describe('the contract reads the stream by the event’s NAME', () => {
  it('an unknown event, or one whose data does not fit, is skipped - never a crash', () => {
    expect(parseThreadEvent('run.heartbeat', '{}')).toBeNull();
    expect(parseThreadEvent(undefined, '{}')).toBeNull();
    expect(parseThreadEvent('text.delta', '{"txt":"x"}')).toBeNull();
    expect(parseThreadEvent('text.delta', 'not json')).toBeNull();
    expect(parseThreadEvent('text.delta', '{"text":"x"}')).toEqual({
      name: 'text.delta',
      data: { text: 'x' },
    });
  });

  it('an event id is <runId>:<seq>', () => {
    expect(eventSeq('run_ab:12')).toBe(12);
    expect(eventSeq('run:with:colons:3')).toBe(3);
    expect(eventSeq(undefined)).toBeNull();
    expect(eventSeq('run1:0')).toBeNull();
    expect(eventSeq('garbage')).toBeNull();
  });

  it('★ a message status it does not know fails the read - never guessed into "done"', () => {
    const detail = (status: string) => ({
      thread: { id: 't', title: null, scope: { range: 'last_7', channels: 'all' } },
      messages: [{ id: 'm', role: 'assistant', text: '', status }],
      activeRun: null,
    });
    expect(threadDetailSchema.safeParse(detail('done')).success).toBe(true);
    expect(threadDetailSchema.safeParse(detail('paused')).success).toBe(false);
  });
});

describe('★★ stage 2: blocks and sources are the server’s, applied once (§9)', () => {
  const chart = {
    type: 'chart',
    id: 'b1',
    title: 'Conversations this week',
    sourceId: 's1',
    kind: 'bar',
    x: { kind: 'day', values: ['2026-10-06', '2026-10-07'] },
    series: [{ key: 'c', label: 'Conversations', values: [3, 9] }],
    unit: 'count',
  };

  it('the run’s message id, each block once in order, the sources as given', () => {
    const turn = play([
      ev('run.start', { runId: 'run1', userMessageId: 'u1', messageId: 'm1' }),
      ev('block', { block: chart }),
      ev('block', { block: chart }),
      ev('block', {
        block: { type: 'record', id: 'b2', title: 'Duvet', kind: 'product', fields: [] },
      }),
      ev('sources', { items: [{ id: 's1', label: '12 conversations', kind: 'conversations' }] }),
    ]);
    expect(turn.messageId).toBe('m1');
    expect(turn.blocks.map((b) => b.id)).toEqual(['b1', 'b2']);
    expect(turn.sources.map((s) => s.label)).toEqual(['12 conversations']);
  });

  it('★ a block this screen cannot read is left out - the message is never rejected for it', () => {
    const message = threadMessageSchema.parse({
      id: 'a1',
      role: 'assistant',
      text: 'x',
      status: 'done',
      blocks: [chart, { type: 'map', id: 'b9' }, { type: 'chart', id: 'b8' }],
      sources: [{ id: 's1', label: 'L', kind: 'k' }, { nope: true }],
    });
    expect(message.blocks.map((b) => b.id)).toEqual(['b1']);
    expect(message.sources.map((s) => s.id)).toEqual(['s1']);
  });

  it('a stored answer carries its blocks, sources and message id', () => {
    const [turn] = turnsFromMessages([
      threadMessageSchema.parse({ id: 'u1', role: 'user', text: 'q', status: 'done' }),
      threadMessageSchema.parse({
        id: 'a1',
        role: 'assistant',
        text: 'x',
        status: 'done',
        blocks: [chart],
        sources: [{ id: 's1', label: 'L', kind: 'k' }],
      }),
    ]);
    expect(turn).toMatchObject({
      messageId: 'a1',
      blocks: [{ id: 'b1' }],
      sources: [{ id: 's1' }],
    });
  });
});

describe('★★ design 7 stage 3: a proposal is its own list, read beside the blocks (Backend 26b04e52)', () => {
  const proposal = {
    type: 'proposal',
    approvalRequestId: 'ap1',
    summary: 'Assign Dana to you',
    steps: [{ summary: 'Assign Dana to you', target: { conversationId: 'c1', junk: 1 } }],
    state: 'pending',
  };
  const chart = {
    type: 'chart',
    id: 'b1',
    title: 'Week',
    kind: 'bar',
    x: { kind: 'day', values: ['2026-10-06'] },
    series: [{ key: 'c', label: 'C', values: [3] }],
    unit: 'count',
  };

  it('★ a stored message: the chart in blocks, the proposal in proposals, a stranger in neither', () => {
    const m = threadMessageSchema.parse({
      id: 'm1',
      role: 'assistant',
      text: 'A request waits in Approvals.',
      status: 'done',
      blocks: [chart, proposal, { type: 'poll', id: 'x' }],
    });
    expect(m.blocks.map((b) => b.type)).toEqual(['chart']);
    expect(m.proposals).toHaveLength(1);
    expect(m.proposals[0]!.steps[0]!.target).toEqual({ conversationId: 'c1' });
  });

  it('a state this screen has no words for reads as still waiting; a step with no target is null', () => {
    const m = threadMessageSchema.parse({
      id: 'm1',
      role: 'assistant',
      text: '',
      status: 'done',
      blocks: [{ ...proposal, state: 'cancelled', steps: [{ summary: 'x' }] }],
    });
    expect(m.proposals[0]!.state).toBe('pending');
    expect(m.proposals[0]!.steps[0]!.target).toBeNull();
  });

  it('★ the `proposal` event adds it once, and a stored thread carries it into the turn', () => {
    const turn = play([
      ev('run.start', { runId: 'run1', userMessageId: 'u1', messageId: 'm1' }),
      ev('proposal', { block: proposal }),
      ev('proposal', { block: proposal }),
    ]);
    expect(turn.proposals.map((p) => p.approvalRequestId)).toEqual(['ap1']);
    const [stored] = turnsFromMessages(
      threadDetailSchema.parse({
        thread: { id: 't1', title: null, scope: { range: { preset: '7d' }, channels: 'all' } },
        messages: [
          { id: 'u1', role: 'user', text: 'q', status: 'done' },
          { id: 'm1', role: 'assistant', text: 'a', status: 'done', blocks: [proposal] },
        ],
        activeRun: null,
      }).messages,
    );
    expect(stored!.proposals.map((p) => p.approvalRequestId)).toEqual(['ap1']);
    // ★ Rejected in Approvals: the thread's read says so, and the turn keeps it.
    const [rejected] = turnsFromMessages(
      threadDetailSchema.parse({
        thread: { id: 't1', title: null, scope: { range: { preset: '7d' }, channels: 'all' } },
        messages: [
          { id: 'u1', role: 'user', text: 'q', status: 'done' },
          {
            id: 'm1',
            role: 'assistant',
            text: 'a',
            status: 'done',
            blocks: [{ ...proposal, state: 'rejected' }],
          },
        ],
        activeRun: null,
      }).messages,
    );
    expect(rejected!.proposals[0]!.state).toBe('rejected');
  });

  it('★ the state is Backend’s rule: expired past its deadline, executed only when it ran', () => {
    const now = new Date('2026-10-09T12:00:00Z');
    const at = (
      status: string,
      executionState = 'NOT_STARTED',
      expiresAt = '2026-10-10T00:00:00Z',
    ) => proposalStateOf({ status, executionState, expiresAt }, now);
    expect(at('PENDING')).toBe('pending');
    expect(at('PENDING', 'NOT_STARTED', '2026-10-09T11:00:00Z')).toBe('expired');
    expect(at('APPROVED', 'FAILED')).toBe('approved');
    expect(at('APPROVED', 'SUCCEEDED')).toBe('executed');
    expect(at('REJECTED')).toBe('rejected');
    expect(at('EXPIRED')).toBe('expired');
    expect(at('CANCELLED')).toBeNull();
  });
});

describe('★★ the Command Center: an action on the stream (Backend, 29.11)', () => {
  const action = (state: string) => ({
    block: {
      type: 'action',
      actionId: 'a1',
      kind: 'learn_from_replies',
      presentation: 'write',
      summary: 'Learn from the replies',
      state,
    },
  });

  it('★ proposed once; its later block (a long action finishing) takes its place, never a second card', () => {
    let turn = newTurn('q1', 'Learn from last month');
    turn = applyEvent(turn, ev('action', action('proposed')), 1);
    turn = applyEvent(turn, ev('action', action('running')), 2);
    turn = applyEvent(turn, ev('action', action('done')), 3);
    expect(turn.actions.map((a) => [a.actionId, a.state])).toEqual([['a1', 'done']]);
  });

  it('★★ an action block on the `proposal` event is an action, by its actionId (Backend, 29.11)', () => {
    let turn = newTurn('q1', 'Add a rule');
    turn = applyEvent(turn, ev('proposal', action('proposed')), 1);
    turn = applyEvent(turn, ev('action', action('done')), 2);
    expect(turn.proposals).toEqual([]);
    expect(turn.actions.map((a) => [a.actionId, a.state])).toEqual([['a1', 'done']]);
  });

  it('a stored answer brings its actions', () => {
    const [turn] = turnsFromMessages([
      {
        id: 'u1',
        role: 'user',
        text: 'q',
        status: 'done',
        steps: [],
        suggestions: [],
        runId: null,
        blocks: [],
        proposals: [],
        actions: [],
        sources: [],
      },
      {
        id: 'm1',
        role: 'assistant',
        text: 'a',
        status: 'done',
        steps: [],
        suggestions: [],
        runId: null,
        blocks: [],
        proposals: [],
        sources: [],
        actions: [
          {
            ...action('declined').block,
            details: { target: null, before: null, after: [] },
            result: null,
            decidedAt: null,
          } as never,
        ],
      },
    ]);
    expect(turn!.actions.map((a) => a.state)).toEqual(['declined']);
  });
});
