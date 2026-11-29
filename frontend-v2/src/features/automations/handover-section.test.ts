import { describe, expect, it } from 'vitest';

import { issueSchema } from '@/api/contracts/automations';
import en from '@/i18n/messages/en/automations.json';
import he from '@/i18n/messages/he/automations.json';

import { defaultData } from './graph';
import {
  ASSIGN_CHOICES,
  MAX_HANDOVER_TEXT,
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
