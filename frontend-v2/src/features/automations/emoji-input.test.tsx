import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { automationSchema, catalogSchema, type Automation } from '@/api/contracts/automations';
import automationsMessages from '@/i18n/messages/en/automations.json';
import commonMessages from '@/i18n/messages/en/common.json';

/**
 * A3 (Omer, 01.12): an emoji from the macOS picker (Ctrl+Cmd+Space) must land
 * in every text field of the builder. The picker sends no key presses: an
 * `input` event of inputType "insertText" carrying the emoji, or an IME
 * composition that commits it. Both, on every text box of every step that
 * has words, and what is published carries them.
 * ⚠ The platform is mocked: nothing is saved.
 */
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: unknown; children: ReactNode }) => (
    <a href={typeof href === 'string' ? href : JSON.stringify(href)} {...rest}>
      {children}
    </a>
  ),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
const actions = vi.hoisted(() => ({
  setLive: vi.fn(),
  readCatalog: vi.fn(),
  createAutomation: vi.fn(),
  publishAutomation: vi.fn(),
  readRuns: vi.fn(),
  readRun: vi.fn(),
  provisionWebhook: vi.fn(),
  deleteAutomation: vi.fn(),
  checkGraph: vi.fn(),
}));
vi.mock('./automation-actions', () => actions);

import { Builder } from './Builder';

const NOW = new Date('2026-12-01T10:00:00Z');

const STEPS = [
  { id: 'text', type: 'send_message_text', data: { text: 'Hi' } },
  {
    id: 'buttons',
    type: 'send_buttons',
    data: { text: 'Pick', buttons: [{ id: 'b1', title: 'Yes' }] },
  },
  {
    id: 'list',
    type: 'send_list',
    data: { text: 'Choose', buttonText: 'Open', options: [{ id: 'o1', title: 'One' }] },
  },
  { id: 'reply', type: 'send_comment_reply', data: { mode: 'text', text: 'Thanks' } },
] as const;

const automation = (): Automation =>
  automationSchema.parse({
    id: 'r1',
    name: 'Welcome',
    description: null,
    status: 'live',
    trigger: { type: 'conversation_started', config: { channels: ['WHATSAPP'] } },
    nodes: [{ id: 't', type: 'automation_trigger', data: {} }, ...STEPS],
    edges: STEPS.map((s, i) => ({
      id: `e${i}`,
      source: i === 0 ? 't' : STEPS[i - 1]!.id,
      target: s.id,
      sourceHandle: null,
    })),
    stats: { runsThisWeek: 0, lastRunAt: null, lastRunStatus: null },
    updatedAt: '2026-12-01T09:00:00Z',
  });

const catalog = catalogSchema.parse({
  data: {
    context: { channel: null, firstStep: false, hasCustomer: true, afterNodeType: null },
    groups: [],
    variables: [],
  },
}).data;

const choices = {
  employees: [],
  teams: [],
  members: [],
  activeMembers: [],
  activeTeams: [],
  skills: [],
  hours: { configured: true, aiSilent: false },
};

const show = () =>
  render(
    <NextIntlClientProvider
      locale="en"
      timeZone="Asia/Jerusalem"
      now={NOW}
      messages={{ automations: automationsMessages, common: commonMessages }}
    >
      <Builder
        automation={automation()}
        catalog={catalog}
        stats={{}}
        webhook={null}
        choices={choices}
      />
    </NextIntlClientProvider>,
  );

/** The value as the browser would hold it, set past React's own setter. */
const setNative = (box: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = box instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(box, value);
};

/** What the macOS picker sends: insertText, no key events. */
const pickerInsert = (box: HTMLInputElement | HTMLTextAreaElement, emoji: string) => {
  setNative(box, box.value + emoji);
  box.dispatchEvent(
    new InputEvent('input', { bubbles: true, inputType: 'insertText', data: emoji }),
  );
};

/** An IME composition that commits the emoji. */
const composeInsert = (box: HTMLInputElement | HTMLTextAreaElement, emoji: string) => {
  fireEvent.compositionStart(box, { data: '' });
  setNative(box, box.value + emoji);
  box.dispatchEvent(
    new InputEvent('input', {
      bubbles: true,
      inputType: 'insertCompositionText',
      data: emoji,
      isComposing: true,
    }),
  );
  fireEvent.compositionEnd(box, { data: emoji });
};

const textBoxes = () =>
  within(screen.getByTestId('inspector')).getAllByRole('textbox') as (
    HTMLInputElement | HTMLTextAreaElement
  )[];

beforeEach(() => {
  actions.publishAutomation.mockReset().mockResolvedValue({ ok: false, reason: 'failed' });
});

describe('★★ A3: an emoji from the picker lands in every builder text field', () => {
  for (const step of STEPS) {
    it(`★★ ${step.type}: insertText and a composition, on each of its text boxes`, () => {
      show();
      fireEvent.click(screen.getByTestId(`node-${step.id}`));
      const count = textBoxes().length;
      expect(count).toBeGreaterThan(0);
      for (let i = 0; i < count; i++) {
        const before = textBoxes()[i]!.value;
        act(() => pickerInsert(textBoxes()[i]!, '😀'));
        act(() => composeInsert(textBoxes()[i]!, '🎉'));
        // A controlled field that dropped the change would be reset by React.
        expect(textBoxes()[i]!.value).toBe(`${before}😀🎉`);
      }
    });
  }

  it('★★ and what is published carries them', async () => {
    show();
    fireEvent.click(screen.getByTestId('node-buttons'));
    act(() => pickerInsert(screen.getByTestId('inspector-text') as HTMLTextAreaElement, '😀'));
    act(() => composeInsert(screen.getByTestId('inspector-option-0') as HTMLInputElement, '👍'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('builder-publish'));
    });
    const body = actions.publishAutomation.mock.calls.at(-1)![1] as {
      nodes: { id: string; data: { text?: string; buttons?: { title: string }[] } }[];
    };
    const sent = body.nodes.find((n) => n.id === 'buttons')!.data;
    expect(sent.text).toBe('Pick😀');
    expect(sent.buttons?.[0]?.title).toBe('Yes👍');
  });
});
