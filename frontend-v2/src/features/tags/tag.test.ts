import { describe, expect, it } from 'vitest';

import type { InboxView } from '@/features/inbox/inbox-views';

import { tagColor, tagParam, tagsOf, typedTagName, withTag } from './tag';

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
      { id: 't1', name: 'VIP', color: '#1a7f5a', count: 4, archived: false },
      { id: '2', name: 'משלוח', color: '#c2410c', count: 1, archived: false },
      { id: 't3', name: 'no colour', color: null, count: null, archived: false },
    ]);
    expect(tagsOf([{ id: 'a', name: 'A' }])).toHaveLength(1);
    expect(tagsOf(null)).toStrictEqual([]);
    expect(tagsOf({ error: 'not found' })).toStrictEqual([]);
  });

  it('archived is read as the contract says', () => {
    expect(tagsOf([{ id: 'a', name: 'A', color: '#000000', archived: true }])[0]!.archived).toBe(
      true,
    );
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

describe('★ the tag filter in the address', () => {
  it('one id, safe characters only', () => {
    expect(tagParam('t1,t2')).toBe('t1');
    expect(tagParam(undefined)).toBeNull();
    expect(tagParam('a b')).toBeNull();
    expect(tagParam('../x')).toBeNull();
  });

  it('narrows each view’s query with tagIds + tagMode any, and leaves a refused view refused', () => {
    const base = (view: InboxView) => (view === 'mine' ? null : { view });
    expect(withTag(base, 't1')('queue', null)).toStrictEqual({
      view: 'queue',
      tagIds: 't1',
      tagMode: 'any',
    });
    expect(withTag(base, 't1')('mine', null)).toBeNull();
    expect(withTag(base, null)).toBe(base);
  });
});
