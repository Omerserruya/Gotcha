import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * ★ THE HUMAN WHO TAKES OVER FROM THE AI IS "נציג אנושי", NEVER "אדם" (Omer's standing rule).
 *
 * 41 Hebrew strings (42 phrases) said "אדם" for the hand-over (04.12). This walks every
 * Hebrew catalogue for the hand-over phrasings: passing a conversation, a
 * question or a customer TO a person, asking FOR one, or answering WITHOUT
 * one. "אדם" meaning a customer or a team member ("האדם הזה", "אדם אחד", a
 * specific person picked in a flow, the approver in the approvals queue) is
 * not the agent, and is left alone.
 */
const DIR = join(process.cwd(), 'src/i18n/messages/he');
const HANDOVER =
  /(?:מעביר|מעבירה|מעבירים|להעביר|העברה|הועבר|הועברה|הועברו|עובר|עוברת|תעבור|נזקקו|ממתינה|מתחזה|להגיע|שמשויכות)\s+לאדם(?![א-ת])(?!\s+(?:מסוים|או לצוות|בתור))|(?:ביקשו|מבקש|מבקשים|לדבר עם|או עם|בלי|תשובה מ)\s*אדם(?![א-ת])|מתי אדם לוקח|שאדם מטפל/g;

describe('★ the hand-over says "נציג אנושי", in every Hebrew catalogue', () => {
  const files = readdirSync(DIR).filter((name) => name.endsWith('.json'));

  it('there are catalogues to read', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it('the rule catches the old phrasings it was written for', () => {
    for (const old of ['העברה לאדם', 'הועברו לאדם', 'ביקשו אדם ישר', 'בלי אדם', 'תשובה מאדם']) {
      expect(old.match(HANDOVER)).not.toBeNull();
    }
    for (const fine of [
      'האדם הזה',
      'אדם אחד',
      'לאדם אחד שבחרת',
      'מעבירים לנציג אנושי',
      // A specific team member picked in a flow, and the approver: not the agent.
      'עוברת לאדם מסוים',
      'מעבירים לאדם או לצוות',
      'ממתינה לאדם בתור האישורים',
    ]) {
      expect(fine.match(HANDOVER)).toBeNull();
    }
  });

  it.each(files)('%s', (name) => {
    const text = readFileSync(join(DIR, name), 'utf8');
    const found = [...text.matchAll(HANDOVER)].map((m) =>
      text.slice(Math.max(0, m.index - 16), m.index + m[0].length + 8),
    );
    expect(found).toEqual([]);
  });
});
