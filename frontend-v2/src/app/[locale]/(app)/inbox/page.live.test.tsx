import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { Carried } from '@/features/inbox/Carried';
import { InboxLive, type LiveAnswer } from '@/features/inbox/InboxLive';
import { ConversationList } from '@/features/inbox/ConversationList';

/**
 * ★★ THE PAGE'S LIVE RE-READ (prod 09.12). The full render reads everything once and hands
 * `InboxLive` a re-read closed over the address and what it read; the re-read draws the same body from
 * the list and the open conversation alone, or answers "full" when it cannot vouch for itself.
 * Walked, not rendered, like page.test.tsx: jsdom cannot render async components.
 */
const loadInbox = vi.hoisted(() => vi.fn());
const loadInboxLive = vi.hoisted(() => vi.fn());
vi.mock('@/features/inbox/load-inbox', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  loadInbox,
  loadInboxLive,
}));
const setRequestLocale = vi.hoisted(() => vi.fn());
vi.mock('next-intl/server', () => ({
  getTranslations: async () => (key: string) => key,
  getFormatter: async () => ({}),
  getLocale: async () => 'he',
  setRequestLocale,
}));
vi.mock('server-only', () => ({}));
vi.mock('@/api/client/inbox-relevance', () => ({ inboxRelevanceOn: () => false }));
const loadClearQueue = vi.hoisted(() => vi.fn(async () => ({ overview: null, inFlight: null })));
vi.mock('@/features/inbox/load-clear-queue', () => ({ loadClearQueue }));
const chips = vi.hoisted(() => vi.fn(async () => [{ id: 'all' }]));
vi.mock('@/features/inbox/load-filter-chips', () => ({ loadFilterChips: chips }));
const tags = vi.hoisted(() =>
  vi.fn(async () => [{ id: 'tg1', name: 'VIP', color: null, count: null, archived: false }]),
);
vi.mock('@/features/tags/load-tags', () => ({ loadConversationTags: tags }));
const slaClock = vi.hoisted(() => vi.fn());
const slaSettings = vi.hoisted(() => vi.fn());
vi.mock('@/features/inbox/load-sla', () => ({
  loadSlaSettings: slaSettings,
  loadSlaClock: slaClock,
}));
vi.mock('@/i18n/navigation', () => ({ Link: 'a', redirect: vi.fn() }));

const row = (over: Record<string, unknown> = {}) => ({
  id: 'conv1',
  status: 'OPEN' as const,
  channel: 'WHATSAPP',
  handledBy: 'human' as const,
  assignedAgentId: 'me',
  assignedAiAgentId: null,
  isHandedOver: true,
  lastMessageAt: '2026-12-09T08:00:00.000Z',
  customerName: 'Noa',
  customerExternalId: '+972500000000',
  lastMessageBody: 'Where is my order?',
  lastMessageDirection: 'INBOUND' as const,
  departmentId: null as string | null,
  ...over,
});
const data = (over: Record<string, unknown> = {}) => ({
  rows: [row()],
  hasMore: false,
  nextCursor: null,
  undatedCount: 0,
  viewTotal: 1,
  open: row() as ReturnType<typeof row> | null,
  missing: null,
  detail: Promise.resolve({ messages: [], timeline: null, orders: null }),
  meId: 'me',
  role: 'ADMIN',
  soleHuman: false,
  colleagues: [{ id: 'u2', name: 'Dana' }],
  greeting: true,
  ...over,
});

function find(node: ReactNode, test: (e: ReactElement) => boolean, out: ReactElement[] = []) {
  if (Array.isArray(node)) {
    for (const child of node) find(child, test, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  if (test(node)) out.push(node);
  const props = node.props as Record<string, unknown>;
  for (const value of Object.values(props)) {
    if (isValidElement(value) || Array.isArray(value)) find(value as ReactNode, test, out);
  }
  return out;
}

const fullRender = async (
  query: Record<string, string> = { c: 'conv1' },
  first: ReturnType<typeof data> = data(),
) => {
  loadInbox.mockResolvedValue(first);
  const { default: Page } = await import('./page');
  const tree = await Page({ searchParams: Promise.resolve(query) });
  const [live] = find(tree, (e) => e.type === InboxLive);
  return { tree, reread: (live!.props as { reread: () => Promise<LiveAnswer> }).reread };
};

beforeEach(() => {
  loadInbox.mockReset();
  loadInboxLive.mockReset();
  setRequestLocale.mockReset();
  chips.mockClear();
  tags.mockClear();
  slaSettings
    .mockReset()
    .mockResolvedValue({ enabled: true, slaMinutes: 30, warningThreshold: 80 });
  slaClock
    .mockReset()
    .mockResolvedValue({ minutes: 30, warningPercent: 80, departments: { d1: 'workspace' } });
});

describe('★★ the full render hands InboxLive its re-read', () => {
  it('the body is inside InboxLive; the panels drawn once are in Carried, with their content', async () => {
    const { tree } = await fullRender();
    expect(find(tree, (e) => e.type === InboxLive)).toHaveLength(1);
    const carried = find(tree, (e) => e.type === Carried);
    expect(carried.map((e) => (e.props as { name: string }).name).sort()).toEqual([
      'orders:conv1',
      'wall:conv1',
    ]);
    for (const e of carried)
      expect((e.props as { children?: unknown }).children).not.toBeUndefined();
  });
});

describe('★★ the re-read: the list and the open conversation, the rest carried', () => {
  it('reads only the live loader, with the viewer carried; draws the body with Carried asking back', async () => {
    const { reread } = await fullRender();
    const reads = {
      inbox: loadInbox.mock.calls.length,
      chips: chips.mock.calls.length,
      tags: tags.mock.calls.length,
      sla: slaSettings.mock.calls.length,
    };
    loadInboxLive.mockResolvedValue(data({ rows: [row({ lastMessageBody: 'new!' })] }));
    const answer = await reread();
    expect(answer.kind).toBe('partial');
    expect(setRequestLocale).toHaveBeenCalledWith('he');
    // Nothing the full render read is read again.
    expect(loadInbox.mock.calls.length).toBe(reads.inbox);
    expect(chips.mock.calls.length).toBe(reads.chips);
    expect(tags.mock.calls.length).toBe(reads.tags);
    expect(slaSettings.mock.calls.length).toBe(reads.sla);
    // The address and the viewer, as the full render had them.
    const call = loadInboxLive.mock.calls[0]!;
    expect(call[0]).toBe('conv1');
    expect(call[7]).toEqual({
      meId: 'me',
      role: 'ADMIN',
      soleHuman: false,
      colleagues: [{ id: 'u2', name: 'Dana' }],
      greeting: true,
    });
    const node = (answer as { node: ReactNode }).node;
    // The rows are the re-read's; the chips, the tags and the clock are carried.
    const [list] = find(node, (e) => e.type === ConversationList);
    const props = list!.props as Record<string, unknown>;
    expect((props.rows as { lastMessageBody: string }[])[0]!.lastMessageBody).toBe('new!');
    expect(props.chips).toEqual([{ id: 'all' }]);
    expect(props.tags).toEqual([
      { id: 'tg1', name: 'VIP', color: null, count: null, archived: false },
    ]);
    expect(props.sla).toEqual({
      minutes: 30,
      warningPercent: 80,
      departments: { d1: 'workspace' },
    });
    // The carried panels are asked for back, not drawn.
    const carried = find(node, (e) => e.type === Carried);
    expect(carried).toHaveLength(2);
    for (const e of carried) expect((e.props as { children?: unknown }).children).toBeUndefined();
  });

  it('assignment, status and the reply window come from the re-read row, never carried', async () => {
    const { reread } = await fullRender();
    loadInboxLive.mockResolvedValue(
      data({
        open: row({ status: 'CLOSED', assignedAgentId: 'u2' }),
        rows: [row({ status: 'CLOSED', assignedAgentId: 'u2' })],
      }),
    );
    const answer = await reread();
    const node = (answer as { node: ReactNode }).node;
    const verbs = find(
      node,
      (e) =>
        typeof e.props === 'object' &&
        e.props !== null &&
        'resolved' in (e.props as object) &&
        'mine' in (e.props as object),
    );
    expect(verbs).toHaveLength(1);
    expect(verbs[0]!.props as { resolved: boolean; mine: boolean }).toMatchObject({
      resolved: true,
      mine: false,
    });
  });

  it.each([
    ['the open conversation is another one', () => data({ open: row({ id: 'conv2' }) })],
    ['nothing is open any more', () => data({ open: null, detail: null })],
    [
      'a department the carried clock has no target for',
      () => data({ rows: [row({ departmentId: 'd9' })] }),
    ],
  ])('★ %s: "full"', async (_, next) => {
    const { reread } = await fullRender();
    loadInboxLive.mockResolvedValue(next());
    await expect(reread()).resolves.toEqual({ kind: 'full' });
  });

  it('★ the queue went clear (02b reads its own): "full"; with rows still: partial', async () => {
    const nothingOpen = data({ open: null, detail: null });
    const { reread } = await fullRender({ view: 'queue' }, nothingOpen);
    loadInboxLive.mockResolvedValue(data({ rows: [], open: null, detail: null }));
    await expect(reread()).resolves.toEqual({ kind: 'full' });
    loadInboxLive.mockResolvedValue(nothingOpen);
    await expect(reread()).resolves.toMatchObject({ kind: 'partial' });
  });

  it('a known department: still partial', async () => {
    const { reread } = await fullRender();
    loadInboxLive.mockResolvedValue(data({ rows: [row({ departmentId: 'd1' })] }));
    await expect(reread()).resolves.toMatchObject({ kind: 'partial' });
  });
});
