import { describe, expect, it } from 'vitest';

import { issueSchema } from '@/api/contracts/automations';
import en from '@/i18n/messages/en/automations.json';
import he from '@/i18n/messages/he/automations.json';

import { defaultData } from './graph';
import {
  ASSIGN_CHOICES,
  MAX_HANDOVER_MESSAGE,
  MAX_HANDOVER_TEXT,
  handledAccounts,
  handoverMessageProblem,
  withHandoverMessage,
  outsideHoursOf,
  withOutsideHours,
  assignChoiceOf,
  firstMessageProblem,
  readHandover,
  withAssignChoice,
  withDepartment,
  withFirstMessage,
  withPerson,
} from './handover-section';
import { issueWords } from './issue-words';

/**
 * The hand_to_ai step's hand-over section (Omer, 29.11), in Backend's shape
 * (chatbot 39ebfd7f). One place only (Omer, 29.11): there is no "as in the
 * general settings"; the step always says who gets the conversation.
 */
describe('★★ what the section writes', () => {
  it('★★ three choices, no inherit; a change of kind keeps the first message', () => {
    expect(ASSIGN_CHOICES).toEqual(['none', 'user', 'department']);
    expect(
      withAssignChoice(
        { assign: { kind: 'user', userId: 'u1' }, firstMessage: { enabled: true, text: 'hi' } },
        'none',
      ),
    ).toEqual({ assign: { kind: 'none' }, firstMessage: { enabled: true, text: 'hi' } });
  });

  it('★★ a new step starts on the whole team, written', () => {
    expect(defaultData('hand_to_ai', () => 'x')).toEqual({
      aiAgentId: '',
      handover: { assign: { kind: 'none' } },
    });
  });

  it('★★ the three kinds, in Backend’s words', () => {
    expect(withAssignChoice({}, 'none')).toEqual({ assign: { kind: 'none' } });
    expect(withPerson(withAssignChoice({}, 'user')!, 'u1')).toEqual({
      assign: { kind: 'user', userId: 'u1' },
    });
    expect(withDepartment(withAssignChoice({}, 'department')!, 'd1')).toEqual({
      assign: { kind: 'department', departmentId: 'd1' },
    });
  });

  it('★ switching kind starts the other picker empty; back to the same kind keeps it', () => {
    const person = withPerson({}, 'u1');
    expect(withAssignChoice(person, 'department')).toEqual({
      assign: { kind: 'department', departmentId: '' },
    });
    expect(withAssignChoice(person, 'user')).toEqual(person);
  });

  it('★★ unticking keeps the text and says "send nothing here" (Omer, 29.11)', () => {
    const on = withFirstMessage({}, true, 'Hi, I’m {agent_name}');
    expect(withFirstMessage(on, false, on.firstMessage!.text)).toEqual({
      firstMessage: { enabled: false, text: 'Hi, I’m {agent_name}' },
    });
  });
});

describe('★★ what it reads', () => {
  it('★ a step saved before this, with no section, reads as the whole team', () => {
    expect(readHandover(undefined)).toEqual({});
    expect(assignChoiceOf(readHandover(undefined))).toBe('none');
  });

  it('★ each kind reads back; anything unreadable reads as the whole team', () => {
    expect(assignChoiceOf(readHandover({ assign: { kind: 'user', userId: 'u1' } }))).toBe('user');
    expect(
      assignChoiceOf(readHandover({ assign: { kind: 'department', departmentId: 'd' } })),
    ).toBe('department');
    expect(assignChoiceOf(readHandover({ assign: { kind: 'none' } }))).toBe('none');
    expect(assignChoiceOf(readHandover({ assign: { kind: 'robot' } }))).toBe('none');
    expect(readHandover('nonsense')).toEqual({});
    expect(readHandover({ firstMessage: { enabled: 'yes', text: 3 } })).toEqual({
      firstMessage: { enabled: false, text: '' },
    });
  });
});

describe('★ the first message’s own problems, while it is on', () => {
  it('empty or blank, too long, fine, and nothing while off', () => {
    expect(firstMessageProblem(withFirstMessage({}, true, '  '))).toBe('empty');
    expect(firstMessageProblem(withFirstMessage({}, true, 'x'.repeat(MAX_HANDOVER_TEXT + 1)))).toBe(
      'tooLong',
    );
    expect(
      firstMessageProblem(withFirstMessage({}, true, 'x'.repeat(MAX_HANDOVER_TEXT))),
    ).toBeNull();
    expect(firstMessageProblem(withFirstMessage({}, false, ''))).toBeNull();
  });
});

describe('★★ a refused hand-over is said by its cause (Backend 39ebfd7f)', () => {
  const issue = (code: string, reason?: string) =>
    issueSchema.parse({ code, nodeId: 'ai', message: 'English', ...(reason ? { reason } : {}) });

  it.each([
    ['inactive_user', 'issues.handover_inactive_user'],
    ['inactive_department', 'issues.handover_inactive_department'],
    ['unreadable', 'issues.handover_invalid'],
    [undefined, 'issues.handover_invalid'],
  ])('handover_invalid, %s', (reason, key) => {
    expect(issueWords(issue('handover_invalid', reason))?.key).toBe(key);
  });

  it('text_too_long carries the limit the code owns', () => {
    expect(issueWords(issue('text_too_long'))).toEqual({
      key: 'issues.text_too_long',
      values: { max: MAX_HANDOVER_TEXT },
    });
  });

  it('a code we have no words for: null, so the server’s sentence shows', () => {
    expect(issueWords(issue('something_new'))).toBeNull();
    expect(issueWords(issue('no_steps'))?.key).toBe('issues.no_steps');
  });

  it.each([
    ['he', he],
    ['en', en],
  ])('★ every key it can name exists in %s', (_lang, messages) => {
    const issues = (messages as { issues: Record<string, string> }).issues;
    for (const key of [
      'handover_invalid',
      'handover_inactive_user',
      'handover_inactive_department',
      'text_too_long',
    ]) {
      expect(typeof issues[key]).toBe('string');
    }
  });
});

describe('★★ outside business hours (Omer, 29.11; Backend)', () => {
  it('absent reads as "handover"; picking writes it; anything else reads as absent', () => {
    expect(outsideHoursOf(readHandover({}))).toBe('handover');
    expect(withOutsideHours({}, 'defer')).toEqual({ outsideHours: 'defer' });
    expect(readHandover({ outsideHours: 'defer' })).toEqual({ outsideHours: 'defer' });
    expect(readHandover({ outsideHours: 'later' })).toEqual({});
  });

  it('★ changing who gets it keeps the outside-hours choice and the message', () => {
    expect(
      withAssignChoice(
        { outsideHours: 'defer', firstMessage: { enabled: true, text: 'Hi' } },
        'department',
      ),
    ).toEqual({
      outsideHours: 'defer',
      firstMessage: { enabled: true, text: 'Hi' },
      assign: { kind: 'department', departmentId: '' },
    });
  });
});

describe('★★ the hand-over message (Omer, 29.11; Backend)', () => {
  it('written as typed; emptied, the key goes (today’s line), never ""', () => {
    expect(withHandoverMessage({}, 'Sara takes it from here')).toEqual({
      handoverMessage: 'Sara takes it from here',
    });
    expect(withHandoverMessage({ handoverMessage: 'x', outsideHours: 'defer' }, '')).toEqual({
      outsideHours: 'defer',
    });
  });

  it('reads a string; "" and anything else read as absent', () => {
    expect(readHandover({ handoverMessage: 'Hi' })).toEqual({ handoverMessage: 'Hi' });
    expect(readHandover({ handoverMessage: '' })).toEqual({});
    expect(readHandover({ handoverMessage: 5 })).toEqual({});
  });

  it('★ at most 500, measured trimmed, as Backend measures it', () => {
    expect(MAX_HANDOVER_MESSAGE).toBe(500);
    expect(handoverMessageProblem({ handoverMessage: `  ${'a'.repeat(500)}  ` })).toBeNull();
    expect(handoverMessageProblem({ handoverMessage: 'a'.repeat(501) })).toBe('tooLong');
  });

  it('★ changing who gets it keeps the message', () => {
    expect(withAssignChoice({ handoverMessage: 'Hi' }, 'none')).toEqual({
      handoverMessage: 'Hi',
      assign: { kind: 'none' },
    });
  });

  it('★★ Backend’s refusal over 500 names 500, not the first message’s 1000', () => {
    const issue = issueSchema.parse({
      code: 'text_too_long',
      nodeId: 'n1',
      reason: 'handover_message',
      message: 'at most 500 characters.',
    });
    expect(issueWords(issue)).toEqual({ key: 'issues.text_too_long', values: { max: 500 } });
    const first = issueSchema.parse({ code: 'text_too_long', nodeId: 'n1', message: 'x' });
    expect(issueWords(first)).toEqual({
      key: 'issues.text_too_long',
      values: { max: MAX_HANDOVER_TEXT },
    });
  });

  it('★★ a comment reply over its limit names 2,200 (Backend 69325b78f: reason "comment_reply")', () => {
    const issue = issueSchema.parse({
      severity: 'error',
      code: 'text_too_long',
      reason: 'comment_reply',
      nodeId: 'r1',
      message: 'x',
    });
    expect(issueWords(issue)).toEqual({ key: 'issues.text_too_long', values: { max: 2200 } });
  });

  it('★ said in both languages', () => {
    for (const m of [he, en]) {
      expect(m.inspector.handover.line.title).toBeTruthy();
      expect(m.inspector.handover.line.empty).toBeTruthy();
      expect(m.inspector.handover.line.outsideHours).toBeTruthy();
    }
  });
});

describe('★★ handledAccounts: the trigger’s accounts one person handles', () => {
  const accounts = [
    { id: 'a', channel: 'WHATSAPP', name: '+972 1', handler: { kind: 'user', name: 'Dana' } },
    { id: 'b', channel: 'WHATSAPP', name: '+972 2', handler: { kind: 'team' } },
    { id: 'c', channel: 'EMAIL', name: 'shop@x', handler: { kind: 'user', name: 'Avi' } },
    { id: 'd', channel: 'WEBCHAT', name: 'Site', handler: null },
  ];
  const ids = (r: readonly { id: string }[]) => r.map((x) => x.id);

  it('chosen accounts, or the single number', () => {
    expect(ids(handledAccounts(accounts, { channelAccountIds: ['a', 'b', 'c'] }))).toEqual([
      'a',
      'c',
    ]);
    expect(ids(handledAccounts(accounts, { channelAccountId: 'c' }))).toEqual(['c']);
  });

  it('★ none chosen is any: by the saved channel types, else the trigger’s channels, else all', () => {
    expect(ids(handledAccounts(accounts, { channels: ['EMAIL'] }))).toEqual(['c']);
    expect(ids(handledAccounts(accounts, {}, ['WHATSAPP']))).toEqual(['a']);
    expect(ids(handledAccounts(accounts, {}))).toEqual(['a', 'c']);
  });

  it('a person with no name is not said', () => {
    expect(
      handledAccounts([{ id: 'x', channel: 'EMAIL', name: 'n', handler: { kind: 'user' } }], {}),
    ).toEqual([]);
  });
});
