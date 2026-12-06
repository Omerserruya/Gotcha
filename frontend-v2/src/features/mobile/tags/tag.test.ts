import { describe, expect, it } from 'vitest';

import { tagColor, tagsOf, typedTagName } from './tag';

describe('★ tags are read loosely until Backend’s contract lands', () => {
  it('reads an array or an envelope, keeps what it can, drops what it cannot', () => {
    const raw = {
      data: [
        { id: 't1', name: ' VIP ', color: '#1A7F5A', count: 4 },
        { id: 2, name: 'משלוח', colour: '#c2410c', conversationCount: 1 },
        { id: 't3', name: 'no colour', color: 'red' },
        { id: 't1', name: 'duplicate' },
        { name: 'no id' },
        { id: 't4', name: '   ' },
        'junk',
      ],
    };
    expect(tagsOf(raw)).toStrictEqual([
      { id: 't1', name: 'VIP', color: '#1a7f5a', count: 4 },
      { id: '2', name: 'משלוח', color: '#c2410c', count: 1 },
      { id: 't3', name: 'no colour', color: null, count: null },
    ]);
    expect(tagsOf([{ id: 'a', name: 'A' }])).toHaveLength(1);
    expect(tagsOf(null)).toStrictEqual([]);
    expect(tagsOf({ error: 'not found' })).toStrictEqual([]);
  });

  it('a colour is #rrggbb or none (it lands in a style)', () => {
    expect(tagColor('#ABCDEF')).toBe('#abcdef');
    for (const bad of ['#abc', 'url(x)', 'red; background: url(x)', 12, null])
      expect(tagColor(bad)).toBeNull();
  });

  it('a typed name is trimmed and its spaces collapsed', () => {
    expect(typedTagName('  לקוח   חוזר ')).toBe('לקוח חוזר');
    expect(typedTagName('   ')).toBe('');
  });
});
