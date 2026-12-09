import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import inbox from '@/i18n/messages/he/inbox.json';
import mobile from '@/i18n/messages/he/mobile.json';

vi.mock('@/i18n/navigation', () => ({
  Link: ({
    href,
    children,
    ...rest
  }: {
    href: { query: Record<string, string> };
    children: React.ReactNode;
  }) => (
    <a data-query={JSON.stringify(href.query)} {...rest}>
      {children}
    </a>
  ),
}));

import { MobileTagChips } from './MobileTagChips';
import { MobileTagSheet } from './MobileTagSheet';

const TAGS = [
  { id: 't1', name: 'VIP', color: '#1a7f5a', count: 4, archived: false },
  { id: 't2', name: 'משלוח', color: null, count: null, archived: false },
  { id: 't3', name: 'ישן', color: '#777777', count: null, archived: true },
];
const he = (ui: React.ReactNode) =>
  render(
    <NextIntlClientProvider locale="he" messages={{ mobile, inbox }}>
      {ui}
    </NextIntlClientProvider>,
  );

describe('★★ tag chips, as WhatsApp Business labels', () => {
  it('tags not read: no row, and no "+" promising what cannot be kept', () => {
    const { container } = he(<MobileTagChips tags={null} current={null} keep={{}} label="x" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('none made yet: the row is the "+" alone - it is how the first one is made', () => {
    he(<MobileTagChips tags={[TAGS[2]!]} current={null} keep={{}} label="x" />);
    const row = screen.getByTestId('mobile-tag-chips');
    expect(row.querySelectorAll('a')).toHaveLength(0);
    expect(screen.getByTestId('mobile-tag-add')).toHaveAccessibleName('הוספת תגית לשיחות');
  });

  it('a tag narrows what is in force; the tag in force clears itself', () => {
    he(
      <MobileTagChips
        tags={TAGS}
        current="t1"
        keep={{ view: 'queue', tagIds: 't1', tagMode: 'any' }}
        label="x"
      />,
    );
    const vip = screen.getByTestId('mobile-tag-t1');
    expect(vip).toHaveAttribute('aria-pressed', 'true');
    expect(JSON.parse(vip.getAttribute('data-query')!)).toStrictEqual({ view: 'queue' });
    expect(
      JSON.parse(screen.getByTestId('mobile-tag-t2').getAttribute('data-query')!),
    ).toStrictEqual({
      view: 'queue',
      tagIds: 't2',
      tagMode: 'any',
    });
    expect(screen.queryByTestId('mobile-tag-t3')).toBeNull();
    expect(vip).toHaveTextContent('4');
  });
});

describe('★★ the conversation’s tag sheet: tick at once, or make one', () => {
  it('ticks report the change; a new name is made once and not twice', async () => {
    const onToggle = vi.fn();
    const onCreate = vi.fn();
    he(
      <MobileTagSheet
        tags={TAGS}
        applied={new Set(['t2'])}
        onToggle={onToggle}
        onCreate={onCreate}
      />,
    );
    await userEvent.click(screen.getByTestId('mobile-tags-open'));
    expect(screen.getByTestId('mobile-tags-row-t2')).toHaveAttribute('aria-checked', 'true');
    // Archived and not on this conversation: not offered.
    expect(screen.queryByTestId('mobile-tags-row-t3')).toBeNull();
    await userEvent.click(screen.getByTestId('mobile-tags-row-t1'));
    expect(onToggle).toHaveBeenCalledWith(TAGS[0], true);
    await userEvent.type(screen.getByTestId('mobile-tags-new'), ' vip ');
    expect(screen.getByTestId('mobile-tags-create')).toBeDisabled();
    await userEvent.clear(screen.getByTestId('mobile-tags-new'));
    await userEvent.type(screen.getByTestId('mobile-tags-new'), '  לקוח   חוזר ');
    await userEvent.click(screen.getByTestId('mobile-tags-create'));
    expect(onCreate).toHaveBeenCalledWith('לקוח חוזר');
  });

  it('an archived tag still on the conversation shows, greyed, and can only come off', async () => {
    const onToggle = vi.fn();
    he(
      <MobileTagSheet
        tags={TAGS}
        applied={new Set(['t3'])}
        onToggle={onToggle}
        onCreate={() => {}}
      />,
    );
    await userEvent.click(screen.getByTestId('mobile-tags-open'));
    const old = screen.getByTestId('mobile-tags-row-t3');
    expect(old).toHaveAttribute('data-archived');
    expect(old).toBeEnabled();
    await userEvent.click(old);
    expect(onToggle).toHaveBeenCalledWith(TAGS[2], false);
  });

  it('a failed write is said', async () => {
    he(
      <MobileTagSheet
        tags={TAGS}
        applied={new Set()}
        onToggle={() => {}}
        onCreate={() => {}}
        problem={mobile.tags.failed}
      />,
    );
    await userEvent.click(screen.getByTestId('mobile-tags-open'));
    expect(screen.getByTestId('mobile-tags-problem')).toHaveTextContent('לא הצלחנו לשמור את התגית');
  });
});
