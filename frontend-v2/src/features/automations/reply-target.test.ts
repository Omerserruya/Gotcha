import { describe, expect, it } from 'vitest';

import { replyIncomplete, replyInOf } from './reply-target';

describe('★★ a comment reply’s target and what the route would refuse (chatbot 14.12)', () => {
  it('★ missing or unknown reads as public: what an older automation sends', () => {
    expect(replyInOf({})).toBe('public');
    expect(replyInOf({ replyIn: 'everywhere' })).toBe('public');
    expect(replyInOf({ replyIn: 'both' })).toBe('both');
  });

  it.each([
    [{ text: 'Hi' }, false],
    [{ text: ' ' }, true],
    [{ replyIn: 'dm', dmText: 'Hi' }, false],
    [{ replyIn: 'dm', text: 'Hi' }, true],
    [{ replyIn: 'both', text: 'Hi' }, true],
    [{ replyIn: 'both', text: '{{judge.publicText}}', dmText: '{{judge.dmText}}' }, false],
    [{ mode: 'ai' }, true],
    [{ mode: 'ai', agentId: 'e1' }, false],
    [{ mode: 'ai', agentId: 'e1', instructions: 'x'.repeat(1001) }, true],
    [{ mode: 'ai', agentId: 'e1', instructions: ` ${'x'.repeat(1000)} ` }, false],
  ])('★★ %j unfinished: %s', (data, unfinished) => {
    expect(replyIncomplete(data)).toBe(unfinished);
  });
});
