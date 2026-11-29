import { describe, expect, it } from 'vitest';

import { issueSchema } from '@/api/contracts/automations';
import en from '@/i18n/messages/en/automations.json';
import he from '@/i18n/messages/he/automations.json';

import {
  MAX_HANDOVER_TEXT,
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
 * (chatbot 39ebfd7f). What is WRITTEN matters most: a part left out inherits,
 * so "as in the general settings" must write nothing.
 */
describe('★★ what the section writes', () => {
  it('★★ "as in the general settings" writes no assign, and an empty section no handover', () => {
    expect(withAssignChoice({ assign: { kind: 'none' } }, 'inherit')).toBeUndefined();
    expect(
      withAssignChoice(
        { assign: { kind: 'none' }, firstMessage: { enabled: true, text: 'hi' } },
        'inherit',
      ),
    ).toEqual({ firstMessage: { enabled: true, text: 'hi' } });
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
  it('★ a step with no section reads as "inherit" and no message', () => {
    expect(readHandover(undefined)).toEqual({});
    expect(assignChoiceOf(readHandover(undefined))).toBe('inherit');
  });

  it('★ each kind reads back; anything unreadable reads as inherit', () => {
    expect(assignChoiceOf(readHandover({ assign: { kind: 'user', userId: 'u1' } }))).toBe('user');
    expect(
      assignChoiceOf(readHandover({ assign: { kind: 'department', departmentId: 'd' } })),
    ).toBe('department');
    expect(assignChoiceOf(readHandover({ assign: { kind: 'none' } }))).toBe('none');
    expect(assignChoiceOf(readHandover({ assign: { kind: 'robot' } }))).toBe('inherit');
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
