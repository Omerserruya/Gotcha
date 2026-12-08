import { describe, expect, it } from 'vitest';

import {
  STUDIO_SECTIONS,
  isCurrentHrefChild,
  permissionForPath,
  PRIMARY_NAVIGATION,
  SETTINGS_NAVIGATION,
  SETTINGS_SECTIONS,
} from './navigation';

const current = (pathname: string, id: string) => {
  const parent = [...PRIMARY_NAVIGATION, SETTINGS_NAVIGATION].find((item) => item.id === id)!;
  const children = parent.children ?? [];
  return children.filter((c) => isCurrentHrefChild(pathname, c, children)).map((c) => c.id);
};

describe('★★ the rail marks one place, not two', () => {
  it.each([
    ['/outreach', ['campaigns']],
    ['/outreach/campaigns/b1', ['campaigns']],
    ['/outreach/calls', ['calls']],
    ['/outreach/templates', ['templates']],
  ])('%s → %j', (pathname, ids) => {
    expect(current(pathname, 'outreach')).toEqual(ids);
  });

  // Every destination, so a nesting added later is held to the same rule.
  const pages = [...PRIMARY_NAVIGATION, SETTINGS_NAVIGATION].flatMap((item) =>
    (item.children ?? []).filter((c) => c.href).map((c) => [c.href!, item.id] as const),
  );
  it.each(pages)('%s marks exactly itself', (href, id) => {
    const parent = [...PRIMARY_NAVIGATION, SETTINGS_NAVIGATION].find((item) => item.id === id)!;
    const marked = current(href, id);
    expect(marked).toHaveLength(1);
    expect(parent.children!.find((c) => c.id === marked[0])!.href).toBe(href);
  });
});

describe('★★ the inbox rail has one view for what GOTCHA handles, not two (Omer, 2026-10-11)', () => {
  it('★★ "AI managed" and "Flow managed" are gone, "Handled by GOTCHA" is in their place', () => {
    /*
     * The same ids as `INBOX_VIEW_IDS` (less `all`, reached by links): a rail
     * view the page does not know falls back to the queue under its own name.
     */
    const inbox = PRIMARY_NAVIGATION.find((item) => item.id === 'inbox')!;
    expect(inbox.children!.map((child) => [child.view, child.labelKey])).toEqual([
      ['queue', 'inbox.queue'],
      ['mine', 'inbox.mine'],
      ['active', 'inbox.active'],
      ['gotcha', 'inbox.gotcha'],
      // Drawn only with INBOX_RELEVANCE on (`childrenFor`, solo-rail.test.tsx).
      ['irrelevant', 'inbox.irrelevant'],
      ['resolved', 'inbox.resolved'],
    ]);
    expect(inbox.children!.filter((child) => child.relevance).map((c) => c.view)).toEqual([
      'irrelevant',
    ]);
  });
});

describe('★★ a bare /inbox is "Assigned to me" (Omer, 2026-10-11)', () => {
  it('the rail lights "Assigned to me" when no view is named', () => {
    const inbox = PRIMARY_NAVIGATION.find((item) => item.id === 'inbox');
    expect(inbox?.href).toBe('/inbox');
    // Mirrors inbox-views' DEFAULT_INBOX_VIEW, which the shell may not import.
    expect(inbox?.defaultView).toBe('mine');
  });
});

describe('★★ the key a page needs by its path - the rail’s gate for a typed URL (dev 06.12)', () => {
  it('★ the two AGENT opened: Channels and Knowledge, by their own keys', () => {
    expect(permissionForPath('/settings/channels')).toBe('channels:manage:read');
    expect(permissionForPath('/studio/knowledge')).toBe('ai:knowledge:read');
    expect(permissionForPath('/studio/knowledge/doc-1')).toBe('ai:knowledge:read');
    // No menu entry since 08.12, and still read through knowledge, not Studio's employees permission.
    expect(permissionForPath('/studio/learning')).toBe('ai:knowledge:read');
    expect(STUDIO_SECTIONS.map((section) => section.id)).not.toContain('learning');
  });

  it('★ every destination the rail names, by itself and below it: the rail’s own key', () => {
    for (const item of PRIMARY_NAVIGATION) {
      expect(permissionForPath(item.href), item.href).toBe(item.permission);
      expect(permissionForPath(`${item.href}/x`), item.href).toBe(item.permission);
      for (const child of item.children ?? []) {
        if (!child.href) continue;
        expect(permissionForPath(child.href), child.href).toBe(child.permission ?? item.permission);
      }
    }
    for (const section of SETTINGS_SECTIONS) {
      expect(permissionForPath(section.href!), section.href).toBe(
        section.permission ?? SETTINGS_NAVIGATION.permission,
      );
    }
  });

  it('nothing gates Home, the console, or a path no destination names', () => {
    expect(permissionForPath('/home')).toBeUndefined();
    expect(permissionForPath('/system/tenants')).toBeUndefined();
    expect(permissionForPath('/nowhere')).toBeUndefined();
  });

  it('a prefix of a name is not under it', () => {
    expect(permissionForPath('/settings/channelsx')).toBe(SETTINGS_NAVIGATION.permission);
  });
});
