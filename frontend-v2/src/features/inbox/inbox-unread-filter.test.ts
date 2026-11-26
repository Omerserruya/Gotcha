import { describe, expect, it } from 'vitest';

import { inboxQuery, parseUnreadFilter, viewQuery, withUnread } from './inbox-views';

describe('★★ "לא נקראו": the route’s own per-person filter (Omer, 2026-11-26)', () => {
  it('only `?unread=1` turns it on', () => {
    expect(parseUnreadFilter('1')).toBe(true);
    for (const raw of [undefined, '', '0', 'true', 'yes'])
      expect(parseUnreadFilter(raw)).toBe(false);
  });

  it('on: every view’s query asks the route for unread=true, the rest kept', () => {
    const q = withUnread(viewQuery, true);
    expect(q('gotcha', 'me')).toEqual({ ...viewQuery('gotcha', 'me'), unread: 'true' });
    expect(q('resolved', 'me')).toEqual({ ...viewQuery('resolved', 'me'), unread: 'true' });
  });

  it('a view with no query (mine, nobody known) stays without one', () => {
    expect(viewQuery('mine', null)).toBeNull();
    expect(withUnread(viewQuery, true)('mine', null)).toBeNull();
  });

  it('off: the view’s query exactly as before', () => {
    expect(withUnread(viewQuery, false)).toBe(viewQuery);
  });

  it('every inbox link keeps it, as it keeps the channel; off adds nothing', () => {
    expect(inboxQuery({ view: 'gotcha', channel: 'WHATSAPP', unread: true })).toMatchObject({
      view: 'gotcha',
      channel: 'WHATSAPP',
      unread: '1',
    });
    expect(inboxQuery({ view: 'gotcha', channel: null, unread: false })).not.toHaveProperty(
      'unread',
    );
    expect(inboxQuery({ view: 'gotcha', channel: null })).not.toHaveProperty('unread');
  });
});
