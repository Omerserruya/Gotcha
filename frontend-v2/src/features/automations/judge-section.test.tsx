import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import automations from '@/i18n/messages/en/automations.json';
import heAutomations from '@/i18n/messages/he/automations.json';

import { JudgeSection } from './JudgeSection';

const show = (data: Record<string, unknown> = {}, messages: object = automations) => {
  const set = vi.fn();
  render(
    <NextIntlClientProvider locale="en" messages={{ automations: messages }}>
      <JudgeSection
        data={data}
        set={set}
        zone="Asia/Jerusalem"
        employeePicker={<span data-testid="employee-picker" />}
        postPicker={null}
      />
    </NextIntlClientProvider>,
  );
  return set;
};

const lastPatch = (set: ReturnType<typeof vi.fn>) =>
  set.mock.calls.at(-1)![0] as Record<string, unknown>;

describe('★★ the judge’s inspector (P4)', () => {
  it('★★ watch is the default and says it sends nothing; live is one click', async () => {
    const set = show();
    expect(screen.getByTestId('judge-mode-watch')).toBeChecked();
    expect(screen.getByText('Watch mode: proposes, sends nothing (default)')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('judge-mode-live'));
    expect(lastPatch(set)).toStrictEqual({ mode: 'live' });
  });

  it('★ no prices in public is on unless it was turned off', async () => {
    const set = show();
    expect(screen.getByTestId('judge-no-prices')).toBeChecked();
    await userEvent.click(screen.getByTestId('judge-no-prices'));
    expect(lastPatch(set)).toStrictEqual({ noPricesInPublic: false });
    show({ noPricesInPublic: false });
    expect(screen.getAllByTestId('judge-no-prices')[1]).not.toBeChecked();
  });

  it('★ the instruction is bounded as the route bounds it', () => {
    show();
    expect(screen.getByTestId('judge-instruction')).toHaveAttribute('maxLength', '1000');
  });

  it('★★ "Add a rule" adds one that already chooses: a person', async () => {
    const set = show();
    await userEvent.click(screen.getByTestId('judge-add-rule'));
    const rules = lastPatch(set).rules as { then: unknown; when: unknown }[];
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ when: {}, then: { outcome: 'person' } });
  });

  it('★★ order: the first rule cannot go up, the last cannot go down; down swaps', async () => {
    const set = show({
      rules: [
        { id: 'a', when: {}, then: { outcome: 'dm' } },
        { id: 'b', when: {}, then: { outcome: 'hide' } },
      ],
    });
    expect(screen.getByTestId('judge-rule-up-a')).toBeDisabled();
    expect(screen.getByTestId('judge-rule-down-b')).toBeDisabled();
    await userEvent.click(screen.getByTestId('judge-rule-down-a'));
    expect((lastPatch(set).rules as { id: string }[]).map((r) => r.id)).toStrictEqual(['b', 'a']);
  });

  it('★★ a DM-to-AI rule with nobody picked says where it goes instead', () => {
    show({ rules: [{ id: 'a', when: {}, then: { action: 'dm_to_ai' } }] });
    expect(screen.getByTestId('judge-needs-employee')).toHaveTextContent(
      'No AI employee chosen: it goes to a person',
    );
  });

  it('★ what a rule does: an action replaces the outcome; the outcome is picked from the branches', async () => {
    const set = show({ rules: [{ id: 'a', when: {}, then: { outcome: 'dm' } }] });
    expect(screen.getByTestId('judge-rule-outcome-a')).toHaveValue('dm');
    await userEvent.selectOptions(screen.getByTestId('judge-rule-then-a'), 'never_public');
    expect((lastPatch(set).rules as { then: unknown }[])[0]!.then).toStrictEqual({
      action: 'never_public',
    });
  });

  it('★ hours: a rule with hours fixes the step’s zone, once', async () => {
    const set = show({ rules: [{ id: 'a', when: {}, then: { outcome: 'dm' } }] });
    await userEvent.click(screen.getByTestId('judge-rule-hours-a'));
    expect(lastPatch(set)).toMatchObject({
      timeZone: 'Asia/Jerusalem',
      rules: [{ when: { hours: { from: '09:00', to: '18:00' } } }],
    });
  });

  it('★ keywords are read when the field is left, not on every key', () => {
    const set = show({ rules: [{ id: 'a', when: {}, then: { outcome: 'dm' } }] });
    const field = screen.getByTestId('judge-rule-keywords-a');
    fireEvent.change(field, { target: { value: 'price, מחיר' } });
    expect(set).not.toHaveBeenCalled();
    fireEvent.blur(field);
    expect((lastPatch(set).rules as { when: unknown }[])[0]!.when).toStrictEqual({
      keywords: ['price', 'מחיר'],
    });
  });

  it('every key it uses exists in Hebrew', () => {
    show(
      {
        rules: [
          { id: 'a', when: { hours: { from: '09:00', to: '18:00' } }, then: { outcome: 'dm' } },
        ],
      },
      heAutomations,
    );
    // Omer's approved text, with its plain space (Supervisor 14.12).
    expect(screen.getByText('כללים (נבדקים לפני שה AI מחליט)')).toBeInTheDocument();
    expect(screen.getByText('השעות לפי Asia/Jerusalem')).toBeInTheDocument();
  });
});
