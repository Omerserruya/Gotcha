import { describe, expect, it } from 'vitest';

import { CATALOG_NAMES, nodeSchema } from '@/api/contracts/automations';
import enAutomations from '@/i18n/messages/en/automations.json';
import heAutomations from '@/i18n/messages/he/automations.json';

import { outputsOf } from './graph';
import { JUDGE_OUTCOMES } from './judge-rules';
import { NODE_ICON } from './node-icons';

const judge = nodeSchema.parse({
  id: 'j',
  type: 'ai_comment_judge',
  position: { x: 0, y: 0 },
  data: {},
});

describe('★★ "AI decides on the comment" on the canvas (P4, chatbot 9876728d9)', () => {
  it('★★ one way on per outcome, in the catalogue’s order - never a plain "next"', () => {
    expect(outputsOf(judge, { nodes: [judge], edges: [] })).toStrictEqual([
      'none',
      'public',
      'public_dm',
      'dm',
      'hide',
      'person',
    ]);
    expect(JUDGE_OUTCOMES).toStrictEqual(outputsOf(judge, { nodes: [judge], edges: [] }));
  });

  it('★ every outcome has words in both languages - the canvas and the run log say them', () => {
    for (const messages of [heAutomations, enAutomations]) {
      for (const outcome of JUDGE_OUTCOMES) {
        expect((messages.branches as Record<string, string>)[outcome], outcome).toBeTruthy();
      }
      expect(messages.nodes.ai_comment_judge).toBeTruthy();
      expect((messages.lines as Record<string, unknown>).ai_comment_judge).toBeTruthy();
    }
  });

  it('★ Omer’s approved words (14.12), exactly', () => {
    expect(heAutomations.nodes.ai_comment_judge).toBe('AI מחליט על התגובה');
    expect(enAutomations.nodes.ai_comment_judge).toBe('AI decides on the comment');
    expect(heAutomations.branches.person).toBe('לנציג מהצוות');
    expect(enAutomations.branches.hide).toBe('Proposed for hiding');
    expect(heAutomations.runLog.judge.decidedBy.error).toBe('שגיאה, לא נשלח דבר');
  });

  it('a step named by the catalogue is said in our words; it has an icon', () => {
    expect(CATALOG_NAMES.ai_comment_judge).toBe('AI decides on the comment');
    expect(NODE_ICON.ai_comment_judge).toBeDefined();
  });
});
