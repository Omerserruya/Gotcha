import { describe, expect, it } from 'vitest';

import { translate } from './events';

/** The frames Backend's tag.service emits to `tenant:{id}` (feat/tags 444420654), with the tenant added. */
const ref = { id: 'g1', name: 'VIP', color: '#1A7F5A', archived: false };

describe('★ tag frames (Backend feat/tags)', () => {
  it('conversation:tags carries the conversation and its whole set', () => {
    expect(
      translate('conversation:tags', { tenantId: 't1', conversationId: 'c1', tags: [ref] }),
    ).toMatchObject({
      type: 'conversation.tags',
      tenantId: 't1',
      conversationId: 'c1',
      tags: [ref],
    });
  });

  it('an emptied set is news too', () => {
    expect(
      translate('conversation:tags', { tenantId: 't1', conversationId: 'c1', tags: [] }),
    ).toMatchObject({ type: 'conversation.tags', tags: [] });
  });

  it('tag:updated carries the tag; the tenant may sit on the frame or on the tag', () => {
    expect(translate('tag:updated', { tenantId: 't1', tag: ref })).toMatchObject({
      type: 'tag.updated',
      tenantId: 't1',
      tag: ref,
    });
    expect(translate('tag:updated', { tag: { ...ref, tenantId: 't1' } })).toMatchObject({
      type: 'tag.updated',
      tenantId: 't1',
    });
  });

  it.each([
    [
      'no tenant (the frame as first emitted)',
      'conversation:tags',
      { conversationId: 'c1', tags: [ref] },
    ],
    ['no conversation', 'conversation:tags', { tenantId: 't1', tags: [ref] }],
    ['tags not a list', 'conversation:tags', { tenantId: 't1', conversationId: 'c1', tags: 'VIP' }],
    ['no tenant on a tag change', 'tag:updated', { tag: ref }],
    ['no tag', 'tag:updated', { tenantId: 't1' }],
  ])('dropped as unattributable: %s', (_why, wire, payload) => {
    expect(translate(wire, payload)).toBeNull();
  });
});
