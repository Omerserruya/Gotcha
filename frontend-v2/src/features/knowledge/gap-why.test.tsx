import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { gapOf, pageName, unansweredQuestionSchema, webAddress } from '@/api/contracts/knowledge';
import knowledge from '@/i18n/messages/en/knowledge.json';
import heKnowledge from '@/i18n/messages/he/knowledge.json';

/**
 * ★★ Why GOTCHA did not know (Omer, 30.11; ai dev/ai-next-1201): one line
 * under each unanswered question, and the way to fix it. Hidden when the
 * server does not say, or says something this build cannot act on.
 */

vi.mock('./gap-actions', () => ({
  answerGap: vi.fn(async () => {
    throw new Error('a test must never teach GOTCHA for real');
  }),
}));
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: unknown; children: ReactNode }) => (
    <a href={JSON.stringify(href)} {...rest}>
      {children}
    </a>
  ),
}));

import { GapRow } from './GapRow';

const question = (over: Record<string, unknown> = {}) =>
  unansweredQuestionSchema.parse({
    id: 'q1',
    question: 'Do you ship to Eilat?',
    timesAsked: 3,
    distinctAskers: 2,
    ...over,
  });

const show = (
  q: ReturnType<typeof question>,
  { importId = 'imp1', locale = 'en' }: { importId?: string | null; locale?: 'en' | 'he' } = {},
) =>
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ knowledge: locale === 'en' ? knowledge : heKnowledge }}
    >
      <ul>
        <GapRow question={q} asked="Asked 3 times by 2 people" importId={importId} />
      </ul>
    </NextIntlClientProvider>,
  );
const href = () => JSON.parse(screen.getByTestId('gap-why-action-q1').getAttribute('href')!);

describe('★★ the contract', () => {
  it('★ an older backend, an unknown reason, a broken detail: no gap, the row still reads', () => {
    expect(gapOf(question())).toBeNull();
    expect(gapOf(question({ gapReason: 'later_reason' }))).toBeNull();
    expect(question({ gapReason: 'later_reason' }).question).toBe('Do you ship to Eilat?');
    expect(gapOf(question({ gapReason: 'nowhere', gapReasonDetail: 'junk' }))).toEqual({
      kind: 'nowhere',
    });
  });

  it.each([
    ['person with no count', 'answered_by_person_not_learned', null],
    ['person with 0', 'answered_by_person_not_learned', { count: 0 }],
    ['person with 1.5', 'answered_by_person_not_learned', { count: 1.5 }],
    ['site with no url', 'on_site_not_scanned', null],
    ['site with a javascript: url', 'on_site_not_scanned', { url: 'javascript:alert(1)' }],
    ['site with words', 'on_site_not_scanned', { url: 'our shipping page' }],
  ])('★★ %s: no line, never a wrong action', (_, gapReason, gapReasonDetail) => {
    expect(gapOf(question({ gapReason, gapReasonDetail }))).toBeNull();
  });

  it('web addresses and page names', () => {
    expect(webAddress(' https://shop.example/he/shipping ')).toBe(
      'https://shop.example/he/shipping',
    );
    expect(webAddress('ftp://x')).toBeNull();
    expect(pageName('https://www.shop.example/he/%D7%9E%D7%A9%D7%9C%D7%95%D7%97/')).toBe(
      'shop.example/he/משלוח',
    );
    expect(pageName('https://shop.example/')).toBe('shop.example');
    expect(pageName(`https://shop.example/${'a'.repeat(80)}`)).toHaveLength(60);
  });
});

describe('★★ the line and its fix', () => {
  it('★ no gapReason: nothing drawn', () => {
    show(question());
    expect(screen.queryByTestId('gap-why-q1')).toBeNull();
  });

  it('★★ in an import: says so with its topic, and opens that import’s review', () => {
    show(
      question({
        gapReason: 'in_import_not_approved',
        gapReasonDetail: { candidateId: 'cand1', topic: 'Shipping' },
      }),
    );
    expect(screen.getByTestId('gap-why-q1')).toHaveTextContent(
      'The answer is in an import waiting for your approval, under Shipping.Review the import',
    );
    expect(href()).toEqual({
      pathname: '/settings/channels',
      query: { panel: 'whatsapp', import: 'imp1', view: 'report' },
    });
  });

  it('★ in an import, no topic and no import to open: the line alone', () => {
    show(question({ gapReason: 'in_import_not_approved', gapReasonDetail: { candidateId: 'c' } }), {
      importId: null,
    });
    expect(screen.getByTestId('gap-why-q1')).toHaveTextContent(
      /^The answer is in an import waiting for your approval\.$/,
    );
    expect(screen.queryByTestId('gap-why-action-q1')).toBeNull();
  });

  it.each([
    [1, 'Your team answered this once in the last 90 days, but GOTCHA hasn’t learned it.'],
    [4, 'Your team answered this 4 times in the last 90 days, but GOTCHA hasn’t learned it.'],
  ])('★★ answered by the team %i: said; the row’s Answer is the fix', (count, words) => {
    show(question({ gapReason: 'answered_by_person_not_learned', gapReasonDetail: { count } }));
    expect(screen.getByTestId('gap-why-q1')).toHaveTextContent(words);
    expect(screen.queryByTestId('gap-why-action-q1')).toBeNull();
    expect(screen.getByTestId('gap-answer-q1')).toBeInTheDocument();
  });

  it('★★ on the site: names the page, and "Add this page" opens Add knowledge with it', () => {
    show(
      question({
        gapReason: 'on_site_not_scanned',
        gapReasonDetail: { url: 'https://www.shop.example/shipping/' },
      }),
    );
    expect(screen.getByTestId('gap-why-q1')).toHaveTextContent(
      'It’s on your site, at shop.example/shipping, but that page isn’t in what GOTCHA knows yet.Add this page',
    );
    expect(screen.getByTestId('gap-why-q1').querySelector('bdi')).toHaveAttribute('dir', 'ltr');
    expect(href()).toEqual({
      pathname: '/studio/knowledge',
      query: { add: '1', way: 'page', url: 'https://www.shop.example/shipping/' },
    });
  });

  it('★ nowhere: said; the row’s Answer is the fix', () => {
    show(question({ gapReason: 'nowhere' }));
    expect(screen.getByTestId('gap-why-q1')).toHaveTextContent(
      'It isn’t in anything GOTCHA can read yet.',
    );
    expect(screen.queryByTestId('gap-why-action-q1')).toBeNull();
  });

  it('★ in Hebrew', () => {
    show(question({ gapReason: 'answered_by_person_not_learned', gapReasonDetail: { count: 3 } }), {
      locale: 'he',
    });
    expect(screen.getByTestId('gap-why-q1')).toHaveTextContent(
      'הצוות שלכם ענה על זה 3 פעמים ב‑90 הימים האחרונים, אבל GOTCHA עוד לא למדה את זה.',
    );
  });
});
