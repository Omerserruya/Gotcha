import type { ReactElement, ReactNode } from 'react';
import { isValidElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { AddKnowledge } from '@/features/knowledge/add/AddKnowledge';
import { FocusSection } from '@/features/knowledge/FocusSection';
import { KnowledgeScreen } from '@/features/knowledge/KnowledgeScreen';
import { ScanPanel } from '@/features/knowledge/ScanPanel';
import { DocumentActions } from '@/features/knowledge/DocumentActions';
import { DocumentDrawer, DocumentTypeLead } from '@/features/knowledge/DocumentDrawer';
import { Drawer } from '@/shell/Drawer';
import { NotPermitted } from '@/shell/NotPermitted';
import { discoverJobSchema } from '@/api/contracts/onboarding-v2';
import { FillMissingOnKnowledge } from '@/features/onboarding/FillMissingOnKnowledge';

const sources = vi.hoisted(() => ({ value: [] as unknown[] | null }));
const review = vi.hoisted(() => ({ value: null as { importId: string; pending: number } | null }));
const forbid = vi.hoisted(() => ({ value: false }));
vi.mock('@/features/knowledge/load-knowledge', () => ({
  loadKnowledge: async () => ({
    sources: sources.value,
    forbidden: forbid.value,
    unanswered: [],
    conflicts: [],
    everImported: false,
    importReview: review.value,
  }),
}));
vi.mock('next-intl/server', () => ({
  getTranslations: async () => (key: string) => key,
  getFormatter: async () => ({ list: (items: string[]) => items.join(', ') }),
}));
/* The workspace read the rescan needs: answered, or failed (`null`). */
const facts = vi.hoisted(() => ({ value: { websiteDomain: 'urban-supply.example' } as unknown }));
vi.mock('@/features/workspace/load-workspace', () => ({
  loadWorkspaceFacts: async () => facts.value,
}));
vi.mock('@/features/knowledge/ScanPanel', () => ({ ScanPanel: () => null }));
/* The last rescan, read with the page (2026-10-14). */
const lastScan = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('@/features/knowledge/load-scan-run', () => ({ loadScanRun: async () => lastScan.value }));
/* K6: the item's read is a spy - its own outcomes have their own tests. */
const loadDoc = vi.hoisted(() => vi.fn());
vi.mock('@/features/knowledge/load-document', () => ({ loadKnowledgeDocument: loadDoc }));
vi.mock('server-only', () => ({}));
const searched = vi.hoisted(() => vi.fn());
vi.mock('@/features/knowledge/search-knowledge', () => ({ searchKnowledge: searched }));
vi.mock('@/i18n/navigation', () => ({ Link: 'a', useRouter: () => ({ push: vi.fn() }) }));
/* Home's complete_business_details: the latest scan's gaps. Mocked: nothing is read or written. */
const scanRead = vi.hoisted(() => ({ readScan: vi.fn() }));
vi.mock('@/features/onboarding/scan-actions', () => scanRead);
vi.mock('@/features/onboarding/learned-actions', () => ({
  addPolicy: vi.fn(),
  editLearned: vi.fn(),
}));

function find<P>(node: ReactNode, type: unknown): P | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find<P>(child, type);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const element = node as ReactElement<Record<string, ReactNode>>;
  if (element.type === type) return element.props as P;
  for (const value of Object.values(element.props ?? {})) {
    const hit = find<P>(value as ReactNode, type);
    if (hit) return hit;
  }
  return null;
}

const page = async (query: Record<string, string> = {}) => {
  const { default: Page } = await import('./page');
  return Page({ searchParams: Promise.resolve(query) });
};

describe('★ 08b - Add knowledge opens by query', () => {
  it('not without ?add=1', async () => {
    expect(find(await page(), AddKnowledge)).toBeNull();
  });

  it('?add=1&way=drive opens on Drive; an unknown way falls back to the first', async () => {
    expect(
      find<{ initialWay?: string }>(await page({ add: '1', way: 'drive' }), AddKnowledge)
        ?.initialWay,
    ).toBe('drive');
    const fallback = find<{ initialWay?: string }>(
      await page({ add: '1', way: 'catalogue' }),
      AddKnowledge,
    );
    expect(fallback).not.toBeNull();
    expect(fallback?.initialWay).toBeUndefined();
  });

  it('the header action is a link to it', async () => {
    const tree = await page();
    const actions = find<{ actions: ReactElement<{ href?: unknown; 'data-testid'?: string }> }>(
      tree,
      (await import('@/shell/PageContainer')).PageContainer,
    )?.actions;
    expect(actions?.props['data-testid']).toBe('add-knowledge');
    expect(actions?.props.href).toEqual({ pathname: '/studio/knowledge', query: { add: '1' } });
  });
});

describe('★★ where an added source goes', () => {
  const base = async () => find<{ base: unknown }>(await page({ add: '1' }), AddKnowledge)?.base;

  it('the newest active base (the route lists newest first)', async () => {
    sources.value = [
      { id: 'kb-old-off', isActive: false, documents: [] },
      { id: 'kb-new', isActive: true, documents: [] },
      { id: 'kb-older', isActive: true, documents: [] },
    ];
    expect(await base()).toEqual({ id: 'kb-new' });
  });

  it('none yet: one is made when something is added', async () => {
    sources.value = [];
    expect(await base()).toBe('none');
  });

  it('★★ the read failed: unknown - never "none", which would make a second base', async () => {
    sources.value = null;
    expect(await base()).toBe('unknown');
    sources.value = [];
  });
});

describe('★★ the way back from Google or Atlassian opens the sheet on its card', () => {
  const props = async (query: Record<string, string>) =>
    find<{ initialWay?: string; landing: unknown }>(
      await page({ add: '1', ...query }),
      AddKnowledge,
    );

  it.each([
    [
      { way: 'drive', connected: '1' },
      'drive',
      { connector: 'google_drive', outcome: 'connected' },
    ],
    [
      { way: 'confluence', error: 'denied' },
      'drive',
      { connector: 'confluence', outcome: 'denied' },
    ],
    [
      { way: 'confluence', error: 'made_up' },
      'drive',
      { connector: 'confluence', outcome: 'other' },
    ],
    [{ way: 'drive' }, 'drive', null],
    [{ way: 'page', connected: '1' }, 'page', null],
  ])('%o', async (query, way, landing) => {
    const p = await props(query);
    expect(p?.initialWay).toBe(way);
    expect(p?.landing).toEqual(landing);
  });
});

describe('★ /studio/knowledge?section=gaps - the assistant links to the unanswered questions', () => {
  it('focuses the gaps section; without it, nothing moves', async () => {
    expect(find<{ testid: string }>(await page({ section: 'gaps' }), FocusSection)?.testid).toBe(
      'gaps-section',
    );
    expect(find(await page(), FocusSection)).toBeNull();
    expect(find(await page({ section: 'other' }), FocusSection)).toBeNull();
  });
});

describe('★ "Scan again" lives here now - moved from Settings · Workspace (Omer, 2026-10-11)', () => {
  const rescanOf = async () =>
    find<{ rescan: ReactNode }>(await page(), KnowledgeScreen)?.rescan ?? null;

  it('handed to the screen with the website the workspace read names', async () => {
    facts.value = { websiteDomain: 'urban-supply.example' };
    const rescan = await rescanOf();
    expect(isValidElement(rescan)).toBe(true);
    expect((rescan as ReactElement).type).toBe(ScanPanel);
    expect((rescan as ReactElement<{ domain: string | null }>).props.domain).toBe(
      'urban-supply.example',
    );
  });

  it('no website on file: still drawn, naming none', async () => {
    facts.value = { websiteDomain: null };
    expect((await rescanOf()) as ReactElement<{ domain: string | null }>).toHaveProperty(
      'props.domain',
      null,
    );
  });

  it('★★ a rescan still running when the page opens is handed on, to be followed; an ended one is not', async () => {
    const running = { status: 'running', offer: [], applied: [] };
    lastScan.value = running;
    expect(await rescanOf()).toHaveProperty('props.running', running);
    // An ended run's offers may be stale: the panel waits for a press.
    lastScan.value = { status: 'done', offer: [], applied: [] };
    expect(await rescanOf()).toHaveProperty('props.running', null);
    lastScan.value = null;
    expect(await rescanOf()).toHaveProperty('props.running', null);
  });

  it('★ the gate it had on Workspace: the workspace read failed, no rescan', async () => {
    facts.value = null;
    expect(await rescanOf()).toBeNull();
    facts.value = { websiteDomain: 'urban-supply.example' };
  });
});

describe('★★ K6 - ?doc=<id> opens that item’s drawer', () => {
  const listed = [{ id: 'kb-1', isActive: true, documents: [{ id: 'd1' }] }];

  it('reads the item from the list just read, and draws its title as the user’s text', async () => {
    sources.value = listed;
    loadDoc.mockReset();
    loadDoc.mockResolvedValueOnce({ state: 'ok', document: { id: 'd1', title: 'Terms' } });
    const tree = await page({ doc: 'd1' });
    expect(loadDoc).toHaveBeenCalledWith(listed, 'd1');
    const drawer = find<{ title: string; userTitle?: boolean; closeHref: string; testId: string }>(
      tree,
      Drawer,
    );
    expect(drawer).toMatchObject({
      title: 'Terms',
      userTitle: true,
      closeHref: '/studio/knowledge',
      testId: 'knowledge-doc-drawer',
    });
    expect(find<{ read: unknown }>(tree, DocumentDrawer)?.read).toEqual({
      state: 'ok',
      document: { id: 'd1', title: 'Terms' },
    });
    sources.value = [];
  });

  it('★ a refusal still opens the drawer - with our title and its sentence', async () => {
    loadDoc.mockReset();
    loadDoc.mockResolvedValueOnce({ state: 'forbidden' });
    const tree = await page({ doc: 'd1' });
    expect(find<{ title: string; userTitle?: boolean }>(tree, Drawer)).toMatchObject({
      title: 'doc.title',
      userTitle: false,
    });
    expect(find<{ read: unknown }>(tree, DocumentDrawer)?.read).toEqual({ state: 'forbidden' });
  });

  it('★ K8: the head starts with the item’s kind - its own type; a refusal, none', async () => {
    sources.value = listed;
    loadDoc.mockReset();
    loadDoc.mockResolvedValueOnce({
      state: 'ok',
      document: { id: 'd1', title: 'Terms', type: 'google_drive' },
    });
    const lead = find<{ lead?: ReactElement<{ type?: string }> }>(
      await page({ doc: 'd1' }),
      Drawer,
    )?.lead;
    expect(lead?.type).toBe(DocumentTypeLead);
    expect(lead?.props.type).toBe('google_drive');
    loadDoc.mockResolvedValueOnce({ state: 'forbidden' });
    expect(find(await page({ doc: 'd1' }), DocumentTypeLead)).toBeNull();
    sources.value = [];
  });

  it('★★ K11: an item that was read gets Edit and Delete around its body; a refusal, neither', async () => {
    sources.value = listed;
    loadDoc.mockReset();
    loadDoc.mockResolvedValueOnce({
      state: 'ok',
      document: {
        id: 'd1',
        knowledgeBaseId: 'kb-1',
        title: 'Terms',
        type: 'text',
        content: 'We ship in 2 days.',
        truncated: false,
        metadata: null,
        ai: { sectionCount: 0, sections: [], sectionsTruncated: false },
      },
    });
    const actions = find<{ document: unknown; children: ReactNode }>(
      await page({ doc: 'd1' }),
      DocumentActions,
    );
    // Only what editing needs crosses to the browser - not the sections.
    expect(actions?.document).toEqual({
      id: 'd1',
      knowledgeBaseId: 'kb-1',
      title: 'Terms',
      type: 'text',
      content: 'We ship in 2 days.',
      truncated: false,
      metadata: null,
    });
    expect(find(actions?.children, DocumentDrawer)).not.toBeNull();
    loadDoc.mockResolvedValueOnce({ state: 'forbidden' });
    const refused = await page({ doc: 'd1' });
    expect(find(refused, DocumentActions)).toBeNull();
    expect(find(refused, DocumentDrawer)).not.toBeNull();
    sources.value = [];
  });

  it('no ?doc, or the Add sheet open: no drawer, and nothing is read', async () => {
    loadDoc.mockReset();
    expect(find(await page(), Drawer)).toBeNull();
    expect(find(await page({ add: '1', doc: 'd1' }), Drawer)).toBeNull();
    expect(loadDoc).not.toHaveBeenCalled();
  });
});

describe('★ K1: ?kind= narrows the list - one of the eight, else all', () => {
  const kindOf = async (query: Record<string, string>) =>
    find<{ kind: string | null }>(await page(query), KnowledgeScreen)?.kind ?? null;

  it('a known kind is handed to the screen; anything else is all of it', async () => {
    expect(await kindOf({ kind: 'answers' })).toBe('answers');
    expect(await kindOf({ kind: 'drafts' })).toBeNull();
    expect(await kindOf({})).toBeNull();
  });
});

describe('★ K1: ?q= searches, and the answer goes to the screen', () => {
  it('searched with the words asked; none asked, no search', async () => {
    searched.mockResolvedValue({ state: 'ok', q: 'cancel', hits: [], hasMore: false });
    const got = find<{ search: unknown }>(await page({ q: 'cancel' }), KnowledgeScreen)?.search;
    expect(searched).toHaveBeenCalledWith('cancel');
    expect(got).toEqual({ state: 'ok', q: 'cancel', hits: [], hasMore: false });
    searched.mockClear();
    expect(find<{ search: unknown }>(await page({}), KnowledgeScreen)?.search).toBeNull();
    expect(searched).not.toHaveBeenCalled();
  });
});

describe('★ why GOTCHA did not know: the page’s two hops (Omer, 30.11)', () => {
  it.each([
    [
      { add: '1', way: 'page', url: 'https://shop.example/shipping' },
      'https://shop.example/shipping',
    ],
    [{ add: '1', way: 'page', url: 'javascript:alert(1)' }, undefined],
    [{ add: '1', way: 'page' }, undefined],
    [{ add: '1', way: 'text', url: 'https://shop.example/shipping' }, undefined],
  ])(
    '"Add this page" %o fills in %s, and only an http(s) page on the page way',
    async (query, url) => {
      expect(find<{ initialUrl?: string }>(await page(query), AddKnowledge)?.initialUrl).toBe(url);
    },
  );

  it('the import waiting for review reaches the rows; none, none', async () => {
    review.value = { importId: 'imp7', pending: 3 };
    expect(find<{ importReviewId: unknown }>(await page(), KnowledgeScreen)?.importReviewId).toBe(
      'imp7',
    );
    review.value = null;
    expect(
      find<{ importReviewId: unknown }>(await page(), KnowledgeScreen)?.importReviewId,
    ).toBeNull();
  });
});

describe('★★ a role that may not see knowledge (403, dev 06.12)', () => {
  it('says so, and draws no screen and no "could not read"', async () => {
    forbid.value = true;
    sources.value = null;
    const node = await page();
    expect(find(node, NotPermitted)).not.toBeNull();
    expect(find(node, KnowledgeScreen)).toBeNull();
    expect(JSON.stringify(node)).not.toContain('knowledge-unavailable');
    forbid.value = false;
    sources.value = [];
  });
});

describe("★★ ?fill=business: Home's to-do after a PARTIAL scan", () => {
  const gapsOn = async (query: Record<string, string>) =>
    find<{ gaps: unknown }>(await page(query), FillMissingOnKnowledge)?.gaps;
  const BOTH = [
    { field: 'policies', reason: 'not_found' },
    { field: 'contact', reason: 'not_found' },
  ];

  it('without it: no form, and the scan is not read', async () => {
    scanRead.readScan.mockClear();
    expect(await gapsOn({})).toBeUndefined();
    expect(scanRead.readScan).not.toHaveBeenCalled();
  });

  it("the latest PARTIAL scan's own gaps, with their reasons", async () => {
    scanRead.readScan.mockResolvedValueOnce({
      ok: true,
      job: discoverJobSchema.parse({
        jobId: 'j',
        status: 'PARTIAL',
        gaps: [{ field: 'contact', reason: 'site_blocked' }],
      }),
    });
    expect(await gapsOn({ fill: 'business' })).toEqual([
      { field: 'contact', reason: 'site_blocked' },
    ]);
  });

  it.each([
    [
      'a scan that is not PARTIAL',
      { ok: true, job: discoverJobSchema.parse({ jobId: 'j', status: 'COMPLETE' }) },
    ],
    ['a failed read', { ok: false, reason: 'unread' }],
  ])('%s: asks for both, never nothing', async (_, read) => {
    scanRead.readScan.mockResolvedValueOnce(read);
    expect(await gapsOn({ fill: 'business' })).toEqual(BOTH);
  });
});
