import { readFileSync } from 'node:fs';

import { render, screen } from '@testing-library/react';
import { createTranslator } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import { commerceContextSchema } from '@/api/contracts/customer-orders';
import { conversationRowSchema } from '@/api/contracts/inbox';
import channels from '@/i18n/messages/en/channels.json';
import customers from '@/i18n/messages/en/customers.json';
import inbox from '@/i18n/messages/en/inbox.json';

import { OrdersChip } from './ConversationDetail';
import { ConversationHeader } from './ConversationHeader';
import { initials } from './initials';

/**
 * Screen 02's header - the three facts that were nowhere on the screen.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * THE CONVERSATION COLUMN BEGAN AT THE VERBS AND WENT STRAIGHT INTO MESSAGES
 * ════════════════════════════════════════════════════════════════════════════
 * So an agent arriving from the queue, or from a link, read a wall of text with
 * no statement of who it is with, on what channel, or how long they have been
 * waiting. Every field was already loaded for the queue row beside it - the
 * screen simply said none of it once the row was opened.
 */

vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: 'inbox' | 'channels' | 'customers') =>
    createTranslator({ locale: 'en', messages: { inbox, channels, customers }, namespace }),
}));

const NOW = new Date('2026-09-27T12:00:00.000Z');

const row = (over: Record<string, unknown> = {}) =>
  conversationRowSchema.parse({
    id: 'c1',
    status: 'OPEN',
    customerName: 'Avery Stone',
    customerExternalId: '+972525401686',
    channel: 'WHATSAPP',
    lastMessageAt: '2026-09-27T11:30:00.000Z',
    ...over,
  });

const show = async (over: Record<string, unknown> = {}) =>
  render(await ConversationHeader({ conversation: row(over), now: NOW }));

describe('★★ who this is, on what channel, and how long they have waited', () => {
  it('★★ names the customer and isolates the name', async () => {
    /*
     * A Hebrew name in an English page reorders the line around it without
     * `bdi` - the defect that shipped on five other surfaces and was found only
     * by a person looking at a screenshot.
     */
    await show({ customerName: 'דנה כהן' });
    const who = screen.getByTestId('conversation-who');
    expect(who).toHaveTextContent('דנה כהן');
    expect(who.querySelector('bdi')).toHaveAttribute('dir', 'auto');
  });

  it('★★ no name: the heading is the number, as a person reads it, and the facts do not repeat it', async () => {
    /*
     * The same chain as the list (customer-label.ts, 2026-11-17): a first
     * message from a number nobody has met is headed by that number.
     */
    await show({ customerName: null });
    const who = screen.getByTestId('conversation-who');
    expect(who).toHaveTextContent('052-540-1686');
    expect(who.querySelector('bdi')).toHaveAttribute('dir', 'ltr');
    const facts = screen.getByTestId('conversation-facts');
    expect(facts).not.toHaveTextContent('+972525401686');
    expect(facts).not.toHaveTextContent('052-540-1686');
    expect(facts).toHaveTextContent('Open');
  });

  it('★ a name: the handle stays in the facts', async () => {
    await show();
    expect(screen.getByTestId('conversation-facts')).toHaveTextContent('+972525401686');
  });

  it('★★ a website visitor: never the session id, in the heading or the facts (dev walk 2, 14.12)', async () => {
    for (const channel of ['WEBCHAT', 'SHOPIFY_LIVE_CHAT']) {
      const { unmount } = await show({
        customerName: null,
        customerExternalId: 'sess_2fca81b0e9',
        channel,
      });
      expect(screen.getByTestId('conversation-header').textContent).not.toMatch(/sess_/);
      expect(screen.getByTestId('conversation-who')).toHaveTextContent(
        channel === 'WEBCHAT' ? 'Website visitor' : customers.list.generic.SHOPIFY_LIVE_CHAT,
      );
      unmount();
    }
  });

  it('★★ Backend’s old "Visitor from <host>" is no name: the visitor word, and no "VF"', async () => {
    await show({
      customerName: 'Visitor from 127.0.0.1',
      customerExternalId: 'sess_2fca81b0e9',
      channel: 'WEBCHAT',
    });
    const header = screen.getByTestId('conversation-header');
    expect(header.textContent).not.toMatch(/Visitor from|sess_|VF/);
    expect(screen.getByTestId('conversation-who')).toHaveTextContent('Website visitor');
  });

  it('★ neither a name nor a handle: "Someone", the same word as the list', async () => {
    await show({ customerName: null, customerExternalId: null });
    expect(screen.getByTestId('conversation-who')).toHaveTextContent(inbox.queue.unnamed);
  });

  it('★★ names the channel, never its enum', async () => {
    await show({ channel: 'SHOPIFY_LIVE_CHAT' });
    const facts = screen.getByTestId('conversation-facts');
    expect(facts).toHaveTextContent('Shopify live chat');
    expect(facts).not.toHaveTextContent('SHOPIFY_LIVE_CHAT');
  });

  it('★★ the channel’s own mark before its name - the shared component (Omer, 2026-10-11)', async () => {
    await show({ channel: 'INSTAGRAM' });
    const facts = screen.getByTestId('conversation-facts');
    const mark = facts.querySelector('svg');
    expect(mark).toHaveAttribute('data-channel-mark');
    expect(mark).toHaveAttribute('data-glyph', 'instagram');
    // Decorative: the name is written right after it, so it is said once.
    expect(mark).toHaveAttribute('aria-hidden', 'true');
    expect(facts.textContent!.startsWith('Instagram')).toBe(true);
  });

  it('⚠ an unknown channel still gets a mark - the neutral one', async () => {
    await show({ channel: 'SOMETHING_NEW' });
    const facts = screen.getByTestId('conversation-facts');
    expect(facts.querySelector('svg')).toHaveAttribute('data-glyph', 'unknown');
    expect(facts).toHaveTextContent('Another channel');
  });

  it('carries the handle, which is what tells two unnamed people apart: in the heading now', async () => {
    await show({ customerName: null });
    expect(screen.getByTestId('conversation-header')).toHaveTextContent('052-540-1686');
  });

  it('★ names the status rather than showing it', async () => {
    await show({ status: 'WAITING' });
    const facts = screen.getByTestId('conversation-facts');
    expect(facts).toHaveTextContent('Waiting on them');
    expect(facts).not.toHaveTextContent('WAITING');
  });

  it('says how long they have waited', async () => {
    await show({ lastMessageAt: '2026-09-27T11:30:00.000Z' });
    expect(screen.getByTestId('conversation-waiting')).toHaveTextContent('30m');
  });

  it('★★ changes unit rather than counting hours past a day', async () => {
    /*
     * The third screen to need this. A scale that ends at the largest unit
     * somebody happened to need produced `47061m`, `1444h` and a three-digit
     * hour count on three different screens.
     */
    await show({ lastMessageAt: '2026-07-27T12:00:00.000Z' });
    const waiting = screen.getByTestId('conversation-waiting');
    expect(waiting).toHaveTextContent(/62 days/);
    expect(waiting.textContent).not.toMatch(/\d{4,}/);
  });

  it('★★ says we cannot tell, rather than showing 0m, when there is no last message', async () => {
    /*
     * `lastMessageAt` is a denormalised cache maintained by convention, so its
     * absence is real and common. "0m" would sort it as the freshest thing on
     * the screen and read as just-arrived - the reassuring direction.
     */
    await show({ lastMessageAt: null });
    expect(screen.queryByTestId('conversation-waiting')).toBeNull();
    // One line in 02's subline, so the line says the fact and the reason is
    // the tooltip - still there, and still not "0m".
    const unknown = screen.getByTestId('conversation-waiting-unknown');
    expect(unknown).toHaveTextContent(/wait unknown/i);
    expect(unknown).toHaveAttribute('title', expect.stringMatching(/can’t say how long/i));
  });
});

describe('★★ 02’s chip - "Returning · 6 orders" - from the count we already had', () => {
  const ctx = (raw: unknown) => commerceContextSchema.parse(raw);
  /*
   * The chip streams in beside the name (`OrdersChip`, in a `<Suspense>` the
   * header carries as its `chip` slot), so it is rendered the way the page
   * does: the header with the chip in it.
   */
  const showWith = async (orders: ReturnType<typeof ctx> | null) =>
    render(
      await ConversationHeader({
        conversation: row(),
        now: NOW,
        chip: await OrdersChip({
          detail: Promise.resolve({
            messages: null,
            timeline: null,
            orders,
            copilot: { state: 'unavailable' },
          }),
        }),
      }),
    );

  it('★★ more than one order is "Returning", with the count', async () => {
    await showWith(ctx({ state: 'ok', data: { summary: { orderCount: 6 } } }));
    expect(screen.getByTestId('conversation-orders')).toHaveTextContent('Returning · 6 orders');
  });

  it('★ one order is a count, not "Returning"', async () => {
    await showWith(ctx({ state: 'ok', summary: { orderCount: 1 } }));
    const chip = screen.getByTestId('conversation-orders');
    expect(chip).toHaveTextContent('1 order');
    expect(chip).not.toHaveTextContent(/returning/i);
  });

  it('⚠⚠ no chip for 0 - the contract defaults the count to 0, so 0 may mean "not sent"', async () => {
    await showWith(ctx({ state: 'ok', data: { summary: {} } }));
    expect(screen.queryByTestId('conversation-orders')).toBeNull();
  });

  it('⚠ and none when the read was not `ok`, or did not happen', async () => {
    await showWith(ctx({ state: 'no_orders', summary: { orderCount: 3 } }));
    expect(screen.queryByTestId('conversation-orders')).toBeNull();
    await showWith(null);
    expect(screen.queryByTestId('conversation-orders')).toBeNull();
  });

  it('★ the avatar carries the initials, as 02’s 34px disc does', async () => {
    const { container } = await showWith(null);
    expect(container.querySelector('header [aria-hidden="true"]')?.textContent).toBe(
      initials(row().customerName),
    );
  });
});

describe('★★ Wave 3 geometry, read from the stylesheet', () => {
  const css = readFileSync('src/features/inbox/Inbox.module.css', 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  // A rule of its OWN - not a selector list's second entry, which shares the
  // first one's declarations and would answer for a rule that may not exist.
  const rule = (selector: string) =>
    new RegExp(`(?<!,\\s*)\\.${selector}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? '';

  it('★★ the header is ONE row across the panel, on the panel - not a card', () => {
    const bar = rule('openBar');
    expect(bar).toMatch(/padding:\s*var\(--space-16\) 22px/);
    expect(bar).toMatch(/border-block-end:\s*1px solid var\(--border-subtle\)/);
    expect(bar).toMatch(/align-items:\s*center/);
    expect(bar).not.toMatch(/background-color|border-radius|flex-direction:\s*column/);
    expect(bar).toMatch(/line-height:\s*normal/);
  });

  it('⚠ the name row is reserved at the chip’s 18 - it streams in later, and must not move anything', () => {
    expect(rule('openNameRow')).toMatch(/min-block-size:\s*18px/);
  });

  it('★ the verbs sit at the row’s end, and only Resolve is filled', () => {
    expect(rule('verbs')).toMatch(/margin-inline-start:\s*auto/);
    expect(rule('verbButton')).toMatch(/border:\s*1px solid var\(--border-default\)/);
    expect(rule('verbButtonPrimary')).toMatch(/background-color:\s*var\(--action-base\)/);
  });

  it('★★ the composer is a white card that grows with what is typed', () => {
    const card = rule('composer');
    expect(card).toMatch(/background-color:\s*var\(--panel-field\)/);
    expect(card).toMatch(/border-radius:\s*var\(--radius-card\)/);
    expect(rule('composerInput')).toMatch(/field-sizing:\s*content/);
    expect(rule('composerSend')).toMatch(/background-color:\s*var\(--action-send\)/);
  });
});

describe('★★ which number, when the workspace has two (Omer, 2026-11-16)', () => {
  it('★★ "WhatsApp · Gotcha", the account isolated as the workspace’s own text', async () => {
    await show({
      channelAccount: {
        id: 'ch1',
        channel: 'WHATSAPP',
        displayName: 'Gotcha',
        multipleOfChannel: true,
      },
    });
    const facts = screen.getByTestId('conversation-facts');
    expect(facts).toHaveTextContent(/^WhatsApp · Gotcha · /);
    expect(screen.getByTestId('conversation-account').tagName).toBe('BDI');
  });

  it('★ one number: the subline exactly as before', async () => {
    await show({
      channelAccount: {
        id: 'ch9',
        channel: 'WHATSAPP',
        displayName: 'Only',
        multipleOfChannel: false,
      },
    });
    expect(screen.queryByTestId('conversation-account')).toBeNull();
    expect(screen.getByTestId('conversation-facts')).toHaveTextContent(/^WhatsApp · /);
    expect(screen.getByTestId('conversation-facts').textContent!.replace(/\s+/g, ' ')).not.toMatch(
      /· ·/,
    );
  });
});

describe('★ W1 (2026-11-22) - the header shows where a moved conversation started', () => {
  it('the website mark before WhatsApp’s, only when it moved', async () => {
    await show({
      channel: 'WHATSAPP',
      continuedFrom: { channel: 'WEBCHAT', conversationId: 'web1', at: null },
    });
    expect(screen.getByTestId('conversation-continued-from')).toBeInTheDocument();
  });

  it('not when it did not', async () => {
    await show({ channel: 'WHATSAPP' });
    expect(screen.queryByTestId('conversation-continued-from')).toBeNull();
  });
});
