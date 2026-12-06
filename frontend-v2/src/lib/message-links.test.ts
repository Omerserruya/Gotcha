import { describe, expect, it } from 'vitest';

import { MAX_LINK_LABEL, linkHref, readableUrl, splitLinks } from './message-links';

/** Links in a message (Omer, 29.11): only http(s), readable, the href exactly as sent. */
describe('★★ what becomes a link', () => {
  it.each([
    ['https://smoovee-ltd.com/a', 'https://smoovee-ltd.com/a'],
    ['http://smoovee-ltd.com', 'http://smoovee-ltd.com'],
    ['www.smoovee-ltd.com', 'https://www.smoovee-ltd.com'],
    ['javascript:alert(1)', null],
    ['data:text/html,x', null],
    ['ftp://x.co.il', null],
    ['/he/inbox', null],
  ])('linkHref(%s) = %s', (raw, href) => {
    expect(linkHref(raw)).toBe(href);
  });

  it('★★ a markdown link to javascript: is its label alone; ftp stays text', () => {
    expect(splitLinks('[click](javascript:alert(1)) or ftp://x.co.il')).toEqual([
      { kind: 'text', text: 'click or ftp://x.co.il' },
    ]);
  });
});

describe('★★ how a link reads', () => {
  it('host and path, no www., no query, no trailing slash; the href keeps them all', () => {
    expect(splitLinks('see https://www.smoovee-ltd.com/mattress/king/?ref=x.')).toEqual([
      { kind: 'text', text: 'see ' },
      {
        kind: 'link',
        href: 'https://www.smoovee-ltd.com/mattress/king/?ref=x',
        label: 'smoovee-ltd.com/mattress/king',
        given: false,
      },
      { kind: 'text', text: '.' },
    ]);
  });

  it('★ percent-encoded Hebrew reads decoded', () => {
    expect(readableUrl(`https://example.co.il/${encodeURIComponent('הזמנות')}/12`)).toBe(
      'example.co.il/הזמנות/12',
    );
  });

  it('★ a long one is cut with an ellipsis', () => {
    const label = readableUrl(
      'https://smoovee-ltd.com/collections/mattresses/king-size/orthopedic-memory-foam',
    );
    expect(label.length).toBeLessThanOrEqual(MAX_LINK_LABEL);
    expect(label.endsWith('…')).toBe(true);
  });

  it('★ a markdown link reads as its label; one whose label is a URL reads as the short form', () => {
    const parts = splitLinks('[our store](https://a.co/x) and [https://a.co/y](https://a.co/y)');
    expect(parts.filter((p) => p.kind === 'link')).toEqual([
      { kind: 'link', href: 'https://a.co/x', label: 'our store', given: true },
      { kind: 'link', href: 'https://a.co/y', label: 'a.co/y', given: false },
    ]);
  });

  it('a closing bracket that belongs to the sentence stays outside', () => {
    expect(
      splitLinks('(https://a.co/x)').map((p) => (p.kind === 'link' ? p.href : p.text)),
    ).toEqual(['(', 'https://a.co/x', ')']);
  });

  it('text with no link is one text part', () => {
    expect(splitLinks('שלום, איך אפשר לעזור?')).toEqual([
      { kind: 'text', text: 'שלום, איך אפשר לעזור?' },
    ]);
  });
});
