import { act, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { discoverJobSchema, jobGapsSchema, isLiveJob } from '@/api/contracts/onboarding-v2';
import onboardingEn from '@/i18n/messages/en/onboarding.json';
import onboardingHe from '@/i18n/messages/he/onboarding.json';
import homeEn from '@/i18n/messages/en/home.json';
import homeHe from '@/i18n/messages/he/home.json';

/** Mocked: nothing is written. */
const learned = vi.hoisted(() => ({ addPolicy: vi.fn(), editLearned: vi.fn() }));
vi.mock('./learned-actions', () => learned);

import { contactEdit, FillMissing } from './FillMissing';

const gaps = (raw: unknown) => jobGapsSchema.parse(raw);
const BOTH = gaps([
  { field: 'policies', reason: 'site_blocked' },
  { field: 'contact', reason: 'not_found' },
]);
const OK = { ok: true, learned: {} };

const show = (props: Partial<Parameters<typeof FillMissing>[0]> = {}) => {
  const onFinished = vi.fn();
  render(
    <NextIntlClientProvider locale="en" messages={{ onboarding: onboardingEn }}>
      <FillMissing gaps={BOTH} onFinished={onFinished} {...props} />
    </NextIntlClientProvider>,
  );
  return onFinished;
};
const type = (id: string, value: string) =>
  fireEvent.change(screen.getByTestId(id), { target: { value } });
const save = async () => {
  await act(async () => {
    fireEvent.click(screen.getByTestId('fill-save'));
  });
};

beforeEach(() => {
  learned.addPolicy.mockReset();
  learned.editLearned.mockReset();
});

describe('★★ the contract: PARTIAL and its gaps', () => {
  it('PARTIAL is known and terminal: the screen stops polling', () => {
    const job = discoverJobSchema.parse({ jobId: 'j', status: 'PARTIAL', gaps: BOTH });
    expect(job.status).toBe('PARTIAL');
    expect(isLiveJob(job)).toBe(false);
    expect(job.gaps).toEqual(BOTH);
  });

  it('one odd gap is dropped alone; an unknown reason is "not found", never "blocked"; one per field', () => {
    expect(
      gaps([
        { field: 'hours', reason: 'not_found' },
        { field: 'contact', reason: 'robots_txt' },
        { field: 'contact', reason: 'site_blocked' },
        'nonsense',
        { field: 'policies', reason: 'site_blocked' },
      ]),
    ).toEqual([
      { field: 'contact', reason: 'not_found' },
      { field: 'policies', reason: 'site_blocked' },
    ]);
  });

  it('a job from before gaps (or a broken list) has none', () => {
    expect(discoverJobSchema.parse({ jobId: 'j', status: 'COMPLETE' }).gaps).toEqual([]);
    expect(discoverJobSchema.parse({ jobId: 'j', status: 'PARTIAL', gaps: 'x' }).gaps).toEqual([]);
  });
});

describe('★★ what a PARTIAL scan could not read, given in place', () => {
  it("each gap in its reason's words: a blocked site says so plainly", () => {
    show();
    expect(screen.getByTestId('fill-gap-policies')).toHaveTextContent(
      "Your site blocked our automatic reading, so we couldn't read your returns and shipping policy.",
    );
    expect(screen.getByTestId('fill-gap-contact')).toHaveTextContent(
      "We didn't find contact details on your site.",
    );
  });

  it('only the fields that are missing are asked for', () => {
    show({ gaps: gaps([{ field: 'contact', reason: 'not_found' }]) });
    expect(screen.queryByTestId('fill-returns')).toBeNull();
    expect(screen.getByTestId('fill-phone')).toBeInTheDocument();
  });

  it('★★ saves what was filled, through /learned, then moves on', async () => {
    learned.addPolicy.mockResolvedValue(OK);
    learned.editLearned.mockResolvedValue(OK);
    const onFinished = show();
    type('fill-returns', '  30 days, unworn.  ');
    type('fill-phone', ' 03-555-1234 ');
    type('fill-email', 'shop@example.test');
    await save();
    // Shipping left empty: not sent.
    expect(learned.addPolicy.mock.calls).toEqual([['returns', '30 days, unworn.']]);
    expect(learned.editLearned).toHaveBeenCalledWith({
      section: 'contact',
      value: { phones: ['03-555-1234'], emails: ['shop@example.test'] },
    });
    expect(onFinished).toHaveBeenCalledTimes(1);
  });

  it('★ a refusal says why beside its field and stays; what saved is never sent twice', async () => {
    learned.addPolicy.mockImplementation(async (kind: string) =>
      kind === 'returns' ? OK : { ok: false, reason: 'text_too_long' },
    );
    learned.editLearned.mockResolvedValue({ ok: false, reason: 'failed' });
    const onFinished = show();
    type('fill-returns', 'Returns text');
    type('fill-shipping', 'Shipping text');
    type('fill-address', 'Herzl 1');
    await save();
    expect(onFinished).not.toHaveBeenCalled();
    expect(screen.getByTestId('fill-shipping-refused')).toHaveTextContent(
      onboardingEn.review.add.refused.text_too_long,
    );
    expect(screen.queryByTestId('fill-returns-refused')).toBeNull();
    expect(screen.getByTestId('fill-contact-failed')).toHaveTextContent(
      "We couldn't save it. Try again.",
    );

    learned.addPolicy.mockResolvedValue(OK);
    learned.editLearned.mockResolvedValue(OK);
    await save();
    // Returns saved the first time: only shipping goes again.
    expect(learned.addPolicy.mock.calls.map(([kind]) => kind)).toEqual([
      'returns',
      'shipping',
      'shipping',
    ]);
    expect(learned.editLearned).toHaveBeenCalledTimes(2);
    expect(onFinished).toHaveBeenCalledTimes(1);
  });

  it('nothing filled: nothing sent, and the way on still works', async () => {
    const onFinished = show();
    await save();
    expect(learned.addPolicy).not.toHaveBeenCalled();
    expect(learned.editLearned).not.toHaveBeenCalled();
    expect(onFinished).toHaveBeenCalledTimes(1);
  });

  it('preview: drawn, never sent', () => {
    show({ disabled: true });
    expect(screen.getByTestId('fill-save')).toBeDisabled();
  });

  it('the Home reminder is promised only where there is a Skip', () => {
    show({ skip: <a data-testid="fill-skip">Skip</a> });
    expect(screen.getByTestId('fill-skip-note')).toHaveTextContent("We'll remind you on Home");
  });

  it('contactEdit carries only what was typed', () => {
    expect(contactEdit('', '  ', '')).toBeNull();
    expect(contactEdit('', '', ' Herzl 1 ')).toEqual({ address: 'Herzl 1' });
  });
});

describe('the words read as Omer approved them (2026-12-15)', () => {
  it('Hebrew, word for word', () => {
    expect(onboardingHe.scan.partial).toEqual({
      title: 'כמעט סיימנו. חסרים לנו כמה פרטים',
      blocked: {
        policies:
          'האתר שלכם חסם את הקריאה האוטומטית שלנו, ולכן לא קראנו את מדיניות ההחזרות והמשלוחים.',
        contact: 'האתר שלכם חסם את הקריאה האוטומטית שלנו, ולכן לא קראנו את פרטי הקשר.',
      },
      notFound: {
        policies: 'לא מצאנו באתר מדיניות החזרות ומשלוחים.',
        contact: 'לא מצאנו באתר פרטי קשר.',
      },
      why: 'GOTCHA צריכה אותם כדי לענות ללקוחות על החזרות, משלוחים ודרכי יצירת קשר.',
      returns: 'מדיניות החזרות',
      shipping: 'מדיניות משלוחים',
      pasteHint: 'הדביקו כאן את הנוסח מהאתר או מהתקנון',
      phone: 'טלפון',
      email: 'אימייל',
      address: 'כתובת',
      save: 'שמירה והמשך',
      saving: `שומרים${String.fromCharCode(0x2026)}`,
      skip: 'דילוג בינתיים',
      skipNote: 'נזכיר לכם בדף הבית',
      saveFailed: 'לא הצלחנו לשמור. נסו שוב.',
    });
    expect(homeHe.firstSteps.step.complete_business_details).toEqual({
      title: 'השלימו מדיניות ופרטי קשר',
      body: 'GOTCHA לא מצאה אותם באתר, ובלעדיהם היא לא יכולה לענות על החזרות, משלוחים ויצירת קשר.',
      action: 'להשלמה',
    });
  });

  it('every key in both languages', () => {
    const keys = (o: object): string[] =>
      Object.entries(o)
        .flatMap(([k, v]) => (typeof v === 'object' ? keys(v).map((x) => `${k}.${x}`) : [k]))
        .sort();
    expect(keys(onboardingEn.scan.partial)).toEqual(keys(onboardingHe.scan.partial));
    expect(keys(homeEn.firstSteps.step.complete_business_details)).toEqual(
      keys(homeHe.firstSteps.step.complete_business_details),
    );
  });
});
