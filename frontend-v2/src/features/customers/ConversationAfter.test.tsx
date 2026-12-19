import { render, screen, within } from '@testing-library/react';
import { createFormatter, createTranslator } from 'next-intl';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import customers from '@/i18n/messages/en/customers.json';
import common from '@/i18n/messages/en/common.json';
import inbox from '@/i18n/messages/en/inbox.json';
import heCustomers from '@/i18n/messages/he/customers.json';

vi.mock('@/i18n/navigation', () => ({
  Link: ({
    href,
    children,
    ...rest
  }: {
    href: { pathname: string; query?: Record<string, string> };
    children: ReactNode;
  }) => (
    <a href={`${href.pathname}?${new URLSearchParams(href.query ?? {})}`} {...rest}>
      {children}
    </a>
  ),
}));

import {
  conversationActionsSchema,
  type ConversationAfter as After,
} from '@/api/contracts/conversation-actions';

import {
  ACTIVITY_NAMESPACE,
  AFTER_NAMESPACE,
  AFTER_VISIBLE,
  ConversationAfter,
  KNOWN_REASONS,
  SUMMARY_REASONS,
  type AfterWords,
} from './ConversationAfter';

const afterT = createTranslator({
  locale: 'en',
  messages: { customers },
  namespace: AFTER_NAMESPACE as never,
});
const activityT = createTranslator({
  locale: 'en',
  messages: { inbox },
  namespace: ACTIVITY_NAMESPACE as never,
});
const words: AfterWords = {
  t: (key, values) => (afterT as (k: string, v?: unknown) => string)(key, values),
  activity: (key) => (activityT as (k: string) => string)(key),
  approval: (key, values) => customers.card.approval[key].replace('{name}', values.name),
  returnedToAi: inbox.stream.system.returned_to_ai,
  handedOver: customers.card.handover,
  fix: common.integrationAlert.fix,
  format: createFormatter({ locale: 'en', timeZone: 'UTC' }),
};

/** Through the contract, as the route's answer arrives - never a hand-built parsed object. */
const parse = (entry: unknown): After => conversationActionsSchema.parse({ c1: entry }).c1!;

const action = (over: Record<string, unknown>) => ({
  id: 'a1',
  phase: 'after',
  kind: 'note',
  status: 'done',
  integration: 'internal',
  labelKey: 'adding_note',
  tool: 'add_note',
  detail: {},
  at: '2026-12-13T10:00:00Z',
  ...over,
});

const draw = async (entry: unknown) =>
  render(<ConversationAfter conversationId="c1" after={parse(entry)} words={words} />);

describe('★★ what happened after a conversation', () => {
  it('nothing to show keeps the card as it was', async () => {
    const { container } = await draw({ summary: null, actions: [] });
    expect(container).toBeEmptyDOMElement();
    expect(ConversationAfter({ conversationId: 'c1', after: undefined, words })).toBeNull();
  });

  it('the summary first, then each action oldest first, then the live ones marked live', async () => {
    await draw({
      summary: {
        status: 'done',
        text: 'Wants the blue sofa delivered before Friday.',
        at: '2026-12-13T09:59:00Z',
      },
      actions: [
        action({
          id: 'live1',
          phase: 'live',
          kind: 'tool',
          labelKey: 'checking_delivery',
          detail: {},
          at: '2026-12-13T09:00:00Z',
        }),
        action({
          id: 'f1',
          kind: 'followup_scheduled',
          detail: { scheduledAt: '2026-12-15T08:00:00Z' },
          at: '2026-12-13T10:02:00Z',
        }),
        action({
          id: 'crm',
          kind: 'crm_update',
          integration: 'hubspot',
          detail: {
            fields: [
              { key: 'lead_status', label: 'Lead status' },
              { key: 'budget' },
              'not-a-field',
            ],
          },
          at: '2026-12-13T10:01:00Z',
        }),
      ],
    });
    const lines = within(screen.getByTestId('after-c1')).getAllByRole('listitem');
    // Raw textContent keeps the bidi isolates; this compares the words.
    const isolates = new RegExp(
      `[${String.fromCharCode(0x2066)}-${String.fromCharCode(0x2069)}]`,
      'g',
    );
    expect(lines.map((l) => l.textContent?.replace(isolates, ''))).toEqual([
      'Wants the blue sofa delivered before Friday.',
      'Lead updated: Lead status and 1 more',
      'Follow-up message scheduled for 12/15 at 08:00',
      'Delivery checkDuring the conversation',
    ]);
    expect(screen.getByTestId('after-action-live1')).toHaveAttribute('data-phase', 'live');
    // The vendor's mark for HubSpot; GOTCHA's own actions draw the kind's icon.
    expect(
      screen.getByTestId('after-action-crm').querySelector('img')?.getAttribute('src'),
    ).toMatch(/\/integrations\/hubspot\.png$/);
    expect(screen.getByTestId('after-action-f1').querySelector('img')).toBeNull();
  });

  it('★ a state word only when the action is not simply done; awaiting approval opens that request', async () => {
    await draw({
      summary: null,
      actions: [
        action({ id: 'done', kind: 'note' }),
        action({
          id: 'wait',
          kind: 'meeting_scheduled',
          status: 'awaiting_approval',
          approvalId: 'ap9',
          reason: 'requires_approval',
          detail: { scheduledAt: '2026-12-14T12:30:00Z' },
        }),
        action({
          id: 'fail',
          kind: 'crm_update',
          status: 'failed',
          reason: 'crm_auth_failed',
          integration: 'monday',
        }),
        action({
          id: 'review',
          kind: 'crm_update',
          status: 'awaiting_approval',
          reason: 'requires_approval',
        }),
        action({
          id: 'order',
          phase: 'live',
          kind: 'order_action',
          labelKey: 'cancelling_order',
          integration: 'shopify',
        }),
        action({
          id: 'skip',
          kind: 'task',
          status: 'skipped',
          reason: 'no_crm_connected',
          detail: { title: 'Send the quote' },
        }),
      ],
    });
    expect(screen.getByTestId('after-action-done')).toHaveTextContent(/^Note recorded$/);
    const approval = screen.getByTestId('after-approval');
    expect(approval).toHaveTextContent('Awaiting approval');
    expect(approval).toHaveAttribute('href', '/approvals?id=ap9');
    expect(screen.getByTestId('after-action-wait')).toHaveTextContent(
      /^Call booking for 12\/14 at 12:30Awaiting approval$/,
    );
    expect(screen.getByTestId('after-action-fail')).toHaveTextContent(
      'Lead updateFailed: The CRM needs to be connected again',
    );
    // After close, "awaiting" is Intelligence review's queue: the state, no link, no repeated reason.
    expect(screen.getByTestId('after-action-review')).toHaveTextContent(
      /^Lead updateAwaiting approval$/,
    );
    expect(screen.getAllByTestId('after-approval')).toHaveLength(1);
    expect(screen.getByTestId('after-action-order')).toHaveTextContent(
      'Order cancellationDuring the conversation',
    );
    expect(screen.getByTestId('after-action-skip')).toHaveTextContent(
      'Task: Send the quoteNot done: No CRM connected',
    );
  });

  it('★ the tenant’s own words keep their direction inside a translated line', async () => {
    await draw({
      summary: { status: 'done', text: 'מתעניינת בספה, תקציב 6,000.' },
      actions: [action({ id: 's', kind: 'status_change', detail: { statusTo: 'ליד חם' } })],
    });
    expect(screen.getByTestId('after-summary').querySelector('bdi')).toHaveAttribute('dir', 'auto');
    // The isolate is in the DOM's own text (the matchers strip it).
    expect(screen.getByTestId('after-action-s').textContent).toContain(
      `${String.fromCharCode(0x2068)}ליד חם${String.fromCharCode(0x2069)}`,
    );
  });

  it('the summary running or failed says so, with no text invented', async () => {
    await draw({ summary: { status: 'running' }, actions: [] });
    expect(screen.getByTestId('after-summary')).toHaveTextContent('Summarising the conversation…');
  });

  it('a failed summary names a known reason and never a raw code', async () => {
    await draw({ summary: { status: 'failed', reason: 'some_internal_code' }, actions: [] });
    expect(screen.getByTestId('after-summary')).toHaveTextContent(/^The summary failed$/);
  });

  it('a failed summary with a known reason says which', async () => {
    await draw({ summary: { status: 'failed', reason: 'pipeline_failed' }, actions: [] });
    expect(screen.getByTestId('after-summary')).toHaveTextContent(
      'The summary failedProcessing the conversation failed',
    );
  });

  it('★ an unknown kind, status or integration is one quiet line; a broken row is dropped alone', async () => {
    await draw({
      summary: null,
      actions: [
        action({
          id: 'odd',
          kind: 'teleport',
          status: 'pondering',
          integration: 'acme',
          labelKey: 'nope',
        }),
        { id: 'broken' },
        action({ id: 'ok', kind: 'handover' }),
      ],
    });
    expect(screen.getByTestId('after-action-odd')).toHaveTextContent(/^A step$/);
    expect(screen.getByTestId('after-action-odd')).toHaveAttribute('data-status', 'unknown');
    expect(screen.queryByTestId('after-action-broken')).toBeNull();
    expect(screen.getByTestId('after-action-ok')).toHaveTextContent('Handed over to the team');
  });

  it('fields with only a key are counted, never printed raw; past the fold, the rest wait behind "N more actions"', async () => {
    const many = Array.from({ length: AFTER_VISIBLE + 2 }, (_, i) =>
      action({ id: `n${i}`, at: `2026-12-13T10:0${i}:00Z` }),
    );
    await draw({
      summary: { status: 'done', text: 'Short.' },
      actions: [
        action({
          id: 'crm',
          kind: 'crm_update',
          detail: { fields: ['a', 'b', 'c', 'd', 'e'].map((key) => ({ key })) },
          at: '2026-12-13T09:00:00Z',
        }),
        ...many,
      ],
    });
    expect(screen.getByTestId('after-action-crm')).toHaveTextContent(/^Lead updated: 5 fields$/);
    // Summary + 3 visible actions; the other 4 behind the fold.
    expect(screen.getByTestId('after-more')).toHaveTextContent('4 more actions');
  });

  it('every reason, state and kind has words in Hebrew too, with no dash', () => {
    const after = heCustomers.card.after;
    for (const r of KNOWN_REASONS) expect(after.reason[r]).toBeTruthy();
    for (const r of KNOWN_REASONS) expect(customers.card.after.reason[r]).toBeTruthy();
    for (const r of SUMMARY_REASONS) expect(after.summaryReason[r]).toBeTruthy();
    expect(Object.keys(after.status).sort()).toEqual(
      Object.keys(customers.card.after.status).sort(),
    );
    expect(Object.keys(after.kind).sort()).toEqual(Object.keys(customers.card.after.kind).sort());
    /*
     * Every past-tense line has its not-done form, in both languages - except
     * these, named one by one: a question, a hand-over and a sent card only
     * ever arrive done, and a tag that is not done reads as the live step.
     */
    const doneOnly = new Set([
      'team_question',
      'team_question_bare',
      'handoverTo',
      'tag_added',
      'tag_addedBy',
      'card_sent',
    ]);
    const needsIntent = Object.keys(after.kind)
      .filter((k) => !doneOnly.has(k))
      .sort();
    expect(Object.keys(after.intent).sort()).toEqual(needsIntent);
    expect(Object.keys(customers.card.after.intent).sort()).toEqual(needsIntent);
    const dash = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]| - `);
    expect(JSON.stringify(after)).not.toMatch(dash);
    expect(JSON.stringify(customers.card.after)).not.toMatch(dash);
  });
});

/* Built ahead of Backend (2026-12-15), on fixtures in the shape proposed to them. */
describe('★★ the team and GOTCHA after the conversation: questions, hand-overs, tags, cards', () => {
  const FSI = String.fromCharCode(0x2068);
  const PDI = String.fromCharCode(0x2069);
  const text = (id: string) =>
    screen.getByTestId(`after-action-${id}`).querySelector('[class*="afterText"]')?.textContent;

  it('a team question reads with its question, isolated; without one, the line alone', async () => {
    await draw({
      summary: null,
      actions: [
        action({
          id: 'q',
          phase: 'live',
          kind: 'team_question',
          labelKey: null,
          detail: { question: '  Does it come in 44?  ' },
        }),
        action({
          id: 'bare',
          phase: 'live',
          kind: 'team_question',
          labelKey: null,
          detail: { question: '   ' },
        }),
      ],
    });
    expect(text('q')).toBe(`An open question for the team: ${FSI}Does it come in 44?${PDI}`);
    expect(text('bare')).toBe('An open question for the team');
  });

  it.each([
    [{ handoverTo: 'human', toName: 'Dana' }, `Handed to ${FSI}Dana${PDI}`],
    [{ handoverTo: 'human', toName: '  ' }, 'Handed over to the team'],
    [{ handoverTo: 'ai_agent' }, 'Handed back to the AI'],
    [{ handoverTo: 'flow' }, 'Handed over'],
    [{ handoverTo: 'somewhere_new' }, 'Handed over to the team'],
    [{}, 'Handed over to the team'],
  ])('a hand-over to %o reads "%s", never a raw handler', async (detail, words) => {
    await draw({
      summary: null,
      actions: [action({ id: 'h', phase: 'live', kind: 'handover', labelKey: null, detail })],
    });
    expect(text('h')).toBe(words);
  });

  it('a tag: by GOTCHA, by a person, and a tag that failed never reads "Tagged"', async () => {
    await draw({
      summary: null,
      actions: [
        action({ id: 'ai', kind: 'tag_added', labelKey: null, detail: { tag: 'VIP' } }),
        action({
          id: 'person',
          kind: 'tag_added',
          labelKey: null,
          detail: { tag: 'VIP', byName: 'Dana' },
        }),
        action({
          id: 'failed',
          kind: 'tag_added',
          status: 'failed',
          labelKey: 'tagging_customer',
          detail: { tag: 'VIP' },
        }),
      ],
    });
    expect(text('ai')).toBe(`Tagged: ${FSI}VIP${PDI}`);
    expect(text('person')).toBe(`Tagged by ${FSI}Dana${PDI}: ${FSI}VIP${PDI}`);
    expect(text('failed')).not.toMatch(/^Tagged/);
    expect(text('failed')).toBe(activityT('tagging_customer' as never));
  });

  it('a product card sent', async () => {
    await draw({
      summary: null,
      actions: [action({ id: 'card', phase: 'live', kind: 'card_sent', labelKey: null })],
    });
    expect(text('card')).toBe('Product card sent');
  });

  it('★ who decided: approved and rejected by name; a pending one shows only its link', async () => {
    await draw({
      summary: null,
      actions: [
        action({
          id: 'ok',
          phase: 'live',
          kind: 'order_action',
          labelKey: 'processing_refund',
          status: 'done',
          decidedByName: 'Dana',
        }),
        action({
          id: 'run',
          phase: 'live',
          kind: 'order_action',
          labelKey: 'processing_refund',
          status: 'running',
          decidedByName: 'Dana',
        }),
        action({
          id: 'no',
          phase: 'live',
          kind: 'order_action',
          labelKey: 'cancelling_order',
          status: 'denied',
          reason: 'denied',
          decidedByName: 'Avi',
        }),
        action({
          id: 'wait',
          phase: 'live',
          kind: 'order_action',
          labelKey: 'processing_refund',
          status: 'awaiting_approval',
          approvalId: 'ap1',
          decidedByName: 'Dana',
        }),
        action({
          id: 'plain',
          phase: 'live',
          kind: 'order_action',
          labelKey: 'processing_refund',
          status: 'done',
        }),
      ],
    });
    const chip = (id: string) =>
      within(screen.getByTestId(`after-action-${id}`)).queryByTestId('after-decided');
    expect(chip('ok')).toHaveTextContent(/^Approved by Dana$/);
    expect(chip('run')).toHaveTextContent(/^Approved by Dana$/);
    expect(chip('no')).toHaveTextContent(/^Rejected by Avi$/);
    expect(chip('wait')).toBeNull();
    expect(
      within(screen.getByTestId('after-action-wait')).getByTestId('after-approval'),
    ).toHaveAttribute('href', '/approvals?id=ap1');
    expect(chip('plain')).toBeNull();
  });

  it('★★ never a dead end: a line a person can fix links to that system; any other failure does not', async () => {
    await draw({
      summary: null,
      actions: [
        action({
          id: 'auth',
          kind: 'crm_update',
          status: 'failed',
          reason: 'crm_auth_failed',
          integration: 'monday',
        }),
        action({
          id: 'none',
          kind: 'task',
          status: 'skipped',
          reason: 'no_crm_connected',
          integration: 'internal',
        }),
        action({
          id: 'rate',
          kind: 'crm_update',
          status: 'failed',
          reason: 'rate_limited',
          integration: 'hubspot',
        }),
        action({
          id: 'other',
          kind: 'crm_update',
          status: 'failed',
          reason: 'no_contact',
          integration: 'hubspot',
        }),
        action({
          id: 'done',
          kind: 'crm_update',
          status: 'done',
          reason: 'crm_auth_failed',
          integration: 'hubspot',
        }),
      ],
    });
    const fix = (id: string) =>
      within(screen.getByTestId(`after-action-${id}`)).queryByTestId('after-fix');
    expect(fix('auth')).toHaveAttribute('href', '/studio/capabilities?system=monday');
    expect(fix('auth')).toHaveTextContent(/^Fix it$/);
    expect(fix('none')).toHaveAttribute('href', '/studio/capabilities?');
    expect(fix('rate')).toHaveAttribute('href', '/studio/capabilities?system=hubspot');
    expect(fix('other')).toBeNull();
    expect(fix('done')).toBeNull();
  });

  it('★ a viewer who may not reconnect systems: the reason, no link', async () => {
    const { container } = render(
      <ConversationAfter
        conversationId="c1"
        after={parse({
          summary: null,
          actions: [
            action({
              id: 'auth',
              kind: 'crm_update',
              status: 'failed',
              reason: 'crm_auth_failed',
              integration: 'monday',
            }),
          ],
        })}
        words={{ ...words, fix: null }}
      />,
    );
    expect(within(container).queryByTestId('after-fix')).toBeNull();
    expect(container.textContent).toContain(customers.card.after.reason.crm_auth_failed);
  });

  it('a row from before these fields parses as it did', () => {
    const parsed = parse({
      summary: null,
      actions: [action({ id: 'old', kind: 'handover', labelKey: 'handing_to_team' })],
    });
    expect(parsed.actions[0]).toMatchObject({
      kind: 'handover',
      decidedByName: null,
      detail: {
        question: null,
        tag: null,
        byName: null,
        handoverTo: null,
        toName: null,
        fields: [],
      },
    });
  });

  it('the Hebrew reads as Omer approved it (2026-12-15)', () => {
    const kind = heCustomers.card.after.kind as Record<string, string>;
    expect(kind.handoverTo).toBe('הועבר אל {name}');
    expect(kind.tag_added).toBe('תויג: {tag}');
    expect(kind.card_sent).toBe('נשלח כרטיס מוצר');
    // The inbox's approved line, under its own key here.
    expect(kind.team_question).toBe('שאלה פתוחה לצוות: {question}');
    expect(kind.team_question_bare).toBe('שאלה פתוחה לצוות');
    // tag_addedBy: a PLACEHOLDER until Omer answers; it only has to exist in both.
    expect(typeof kind.tag_addedBy).toBe('string');
    expect(typeof (customers.card.after.kind as Record<string, string>).tag_addedBy).toBe('string');
  });
});
