import { describe, expect, it } from 'vitest';

import type { CannedReply } from '@/api/contracts/canned-replies';

import { filterCanned, insertCanned, SLASH_QUERY_MAX, slashQueryAt } from './slash';

const at = (text: string) => slashQueryAt(text, text.length);

describe('slashQueryAt: where "/" opens the list', () => {
  it('at the start, after a space and after a new line', () => {
    expect(at('/')).toEqual({ start: 0, query: '' });
    expect(at('/ship')).toEqual({ start: 0, query: 'ship' });
    expect(at('Hi /than')).toEqual({ start: 3, query: 'than' });
    expect(at('Hi\n/than')).toEqual({ start: 3, query: 'than' });
  });

  it('★ a query may hold a space ("/thank you")', () => {
    expect(at('/thank you')).toEqual({ start: 0, query: 'thank you' });
  });

  it('★ never inside a word, a fraction or an address', () => {
    expect(at('a/b')).toBeNull();
    expect(at('1/2')).toBeNull();
    expect(at('https://gotcha.co.il/')).toBeNull();
  });

  it('★ not "and / or", not across a new line, not past the cap', () => {
    expect(at('and / or')).toBeNull();
    expect(at('/ship\nmore')).toBeNull();
    expect(at(`/${'x'.repeat(SLASH_QUERY_MAX)}`)).not.toBeNull();
    expect(at(`/${'x'.repeat(SLASH_QUERY_MAX + 1)}`)).toBeNull();
  });

  it('reads up to the caret, not the end of the text', () => {
    expect(slashQueryAt('/ship and more', 5)).toEqual({ start: 0, query: 'ship' });
    expect(slashQueryAt('no slash /here', 3)).toBeNull();
  });
});

const r = (id: string, title: string, body = ''): CannedReply => ({ id, title, body });

describe('filterCanned: titles that begin with it, then titles, then text', () => {
  const items = [
    r('1', 'Returns policy', 'Within 14 days'),
    r('2', 'Shipping times', 'We ship in 3 days'),
    r('3', 'Ship abroad', 'Yes, worldwide'),
    r('4', 'Thanks', 'Thank you for writing'),
  ];

  it('★ the order is the rule, not the list', () => {
    expect(filterCanned(items, 'ship').map((x) => x.id)).toEqual(['2', '3']);
    expect(filterCanned(items, 'days').map((x) => x.id)).toEqual(['1', '2']);
    expect(filterCanned(items, 'ab').map((x) => x.id)).toEqual(['3']);
    expect(filterCanned(items, 'times').map((x) => x.id)).toEqual(['2']);
    expect(filterCanned(items, 'th').map((x) => x.id)).toEqual(['4', '1']);
    expect(filterCanned(items, 'polic').map((x) => x.id)).toEqual(['1']);
  });

  it('a title match beats a text match even when listed later', () => {
    const list = [r('a', 'Hello', 'shipping info'), r('b', 'Shipping', 'x')];
    expect(filterCanned(list, 'ship').map((x) => x.id)).toEqual(['b', 'a']);
    const begins = [r('a', 'Free returns'), r('b', 'Returns')];
    expect(filterCanned(begins, 'returns').map((x) => x.id)).toEqual(['b', 'a']);
    const inTitle = [r('a', 'Hello', 'about returns'), r('b', 'Free returns', 'x')];
    expect(filterCanned(inTitle, 'returns').map((x) => x.id)).toEqual(['b', 'a']);
  });

  it('case is ignored, Hebrew matches, empty is all, the cap holds', () => {
    expect(filterCanned(items, 'SHIP').map((x) => x.id)).toEqual(['2', '3']);
    expect(filterCanned([r('h', 'משלוחים', 'עד 3 ימים')], 'משל').map((x) => x.id)).toEqual(['h']);
    expect(filterCanned(items, '').map((x) => x.id)).toEqual(['1', '2', '3', '4']);
    expect(filterCanned(items, '', 2)).toHaveLength(2);
    expect(filterCanned(items, 'zzz')).toEqual([]);
  });
});

describe('insertCanned: the "/query" becomes the reply', () => {
  it('at the start, in the middle, and keeps what follows', () => {
    expect(insertCanned('/ship', { start: 0, query: 'ship' }, 'We ship in 3 days')).toEqual({
      text: 'We ship in 3 days',
      caret: 17,
    });
    expect(insertCanned('Hi /th', { start: 3, query: 'th' }, 'Thanks!')).toEqual({
      text: 'Hi Thanks!',
      caret: 10,
    });
    expect(insertCanned('Hi /th more', { start: 3, query: 'th' }, 'Thanks!')).toEqual({
      text: 'Hi Thanks! more',
      caret: 10,
    });
  });
});
