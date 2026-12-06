import { render } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import en from '@/i18n/messages/en/templates.json';
import he from '@/i18n/messages/he/templates.json';

import { MetaReason } from './MetaReason';
import {
  META_CATEGORIES,
  META_HELD_STATES,
  META_REJECTION_CODES,
  metaReasonText,
  parseMetaReason,
} from './meta-reason';

const say = (catalogue: typeof en) => (key: string, values?: Record<string, string>) => {
  const words = key
    .split('.')
    .reduce<unknown>((node, k) => (node as Record<string, unknown>)[k], catalogue.metaReason);
  if (typeof words !== 'string') throw new Error(`no words for ${key}`);
  return words.replace(/\{(\w+)\}/g, (_, name: string) => values?.[name] ?? `{${name}}`);
};

describe('★★ the four shapes the platform stores (conversation sync, the webhook)', () => {
  it('a bare code, in any case', () => {
    expect(parseMetaReason('INCORRECT_CATEGORY')).toEqual([
      { kind: 'code', code: 'INCORRECT_CATEGORY' },
    ]);
    expect(parseMetaReason(' scam ')).toEqual([{ kind: 'code', code: 'SCAM' }]);
  });

  it('a bracketed Meta state, then its reason: a code, Meta’s text, or nothing', () => {
    expect(parseMetaReason('[PAUSED] Low quality')).toEqual([
      { kind: 'state', state: 'PAUSED' },
      { kind: 'raw', text: 'Low quality' },
    ]);
    expect(parseMetaReason('[DISABLED] ABUSIVE_CONTENT')).toEqual([
      { kind: 'state', state: 'DISABLED' },
      { kind: 'code', code: 'ABUSIVE_CONTENT' },
    ]);
    expect(parseMetaReason('[FLAGGED]')).toEqual([{ kind: 'state', state: 'FLAGGED' }]);
  });

  it('a bracket this list does not know is Meta’s text, whole', () => {
    expect(parseMetaReason('[LIMITED] x')).toEqual([{ kind: 'raw', text: '[LIMITED] x' }]);
  });

  it('Meta’s suggested category, known or not', () => {
    expect(parseMetaReason('Meta suggested category: MARKETING')).toEqual([
      { kind: 'suggested', category: 'MARKETING' },
    ]);
    expect(parseMetaReason('Meta suggested category: OTHER')).toEqual([
      { kind: 'suggestedRaw', category: 'OTHER' },
    ]);
  });

  it('none at all: nothing', () => {
    for (const none of [null, undefined, '', '   ']) expect(parseMetaReason(none)).toEqual([]);
  });
});

describe('★★ every known value has words in both catalogues', () => {
  it.each([
    ['en', en],
    ['he', he],
  ] as const)('%s', (_locale, catalogue) => {
    const s = say(catalogue);
    for (const code of META_REJECTION_CODES) expect(s(`code.${code}`)).toBeTruthy();
    for (const state of META_HELD_STATES) expect(s(`state.${state}`)).toBeTruthy();
    for (const category of META_CATEGORIES) expect(s(`category.${category}`)).toBeTruthy();
    expect(s('suggested', { category: 'X' })).toContain('X');
  });
});

describe('★ as one string (a catalogue value): words, and the rest isolated LTR', () => {
  it('known parts in words', () => {
    expect(metaReasonText('[PAUSED] INVALID_FORMAT', say(en))).toBe(
      'Meta paused the template. The template’s format isn’t valid, for example its variables or buttons.',
    );
    expect(metaReasonText('Meta suggested category: UTILITY', say(he))).toBe(
      'Meta מציעה את הקטגוריה שירות.',
    );
  });

  it('an unknown code between LRI and PDI', () => {
    expect(metaReasonText('NEW_CODE', say(he))).toBe('⁦NEW_CODE⁩');
  });
});

describe('★★ <MetaReason>', () => {
  const show = (reason: string | null, locale: 'en' | 'he' = 'he') =>
    render(
      <NextIntlClientProvider locale={locale} messages={{ templates: locale === 'en' ? en : he }}>
        <p data-testid="r">
          <MetaReason reason={reason} />
        </p>
      </NextIntlClientProvider>,
    ).getByTestId('r');

  it('a known code: the Hebrew words, no code, no bdi', () => {
    const r = show('INCORRECT_CATEGORY');
    expect(r).toHaveTextContent('הקטגוריה לא מתאימה לתוכן של התבנית.');
    expect(r).not.toHaveTextContent('INCORRECT_CATEGORY');
    expect(r.querySelector('bdi')).toBeNull();
  });

  it('Meta’s own text: as written, in a bdi dir=ltr, after the state’s words', () => {
    const r = show('[PAUSED] Low quality');
    expect(r).toHaveTextContent('Meta השהתה את התבנית. Low quality');
    expect(r.querySelector('bdi')).toHaveAttribute('dir', 'ltr');
    expect(r.querySelector('bdi')).toHaveTextContent('Low quality');
  });

  it('no reason: nothing', () => {
    expect(show(null)).toBeEmptyDOMElement();
  });
});
