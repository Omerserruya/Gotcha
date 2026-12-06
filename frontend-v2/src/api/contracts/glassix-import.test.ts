import { describe, expect, it } from 'vitest';

import { glassixOptionsSchema, glassixViewSchema, isGlassixMoving } from './glassix-import';

/** History from Glassix (Backend fe80f343b): the View read tolerantly, and never its `reason`. */
const view = (over: Record<string, unknown> = {}) =>
  glassixViewSchema.parse({
    id: 'gx1',
    source: 'GLASSIX',
    status: 'RUNNING',
    stage: 'source_copy',
    percent: 40,
    phase: 'copying',
    workspace: 'acme',
    monthsBack: 6,
    since: '2026-06-06T00:00:00Z',
    until: '2026-12-06T00:00:00Z',
    windows: { total: 6, done: 2 },
    counts: { tickets: 120, conversations: 80, messages: 2400 },
    waitingUntil: null,
    failure: null,
    summary: null,
    startedAt: '2026-12-06T10:00:00Z',
    ...over,
  });

describe('★★ the Glassix View', () => {
  it('reads what the screen draws', () => {
    const read = view();
    expect(read).toMatchObject({
      id: 'gx1',
      phase: 'copying',
      percent: 40,
      windows: { total: 6, done: 2 },
      counts: { conversations: 80, messages: 2400, notes: null },
    });
    expect(isGlassixMoving(read)).toBe(true);
    expect(isGlassixMoving(view({ phase: 'analyzing', percent: null }))).toBe(true);
    expect(isGlassixMoving(view({ phase: 'ready', percent: 100 }))).toBe(false);
  });

  it('★★ the failure keeps its code and whether it resumes - its reason sentence is never read', () => {
    const read = view({
      phase: 'failed',
      failure: { code: 'auth_failed', reason: 'Backend draft sentence', resumable: true },
    });
    expect(read.failure).toEqual({ code: 'auth_failed', resumable: true });
    expect(JSON.stringify(read)).not.toContain('Backend draft sentence');
  });

  it('★ an unknown phase is "could not tell" (null); an unknown code is "unknown", never a guess', () => {
    expect(view({ phase: 'paused' }).phase).toBeNull();
    expect(view({ failure: { code: 'disk_full', resumable: true } }).failure).toEqual({
      code: 'unknown',
      resumable: true,
    });
    expect(view({ failure: { code: 'copy_failed' } }).failure?.resumable).toBe(false);
  });

  it('★ the summary: counts flat or under `counts`; manual keys ours only, in our order', () => {
    const flat = view({
      phase: 'ready',
      summary: {
        conversations: 80,
        messages: 2400,
        users: [{ name: 'Noa', email: 'noa@example.test', gotchaUserId: null }, { bad: 1 }],
        cannedReplies: { count: 31, imported: false },
        manual: ['invite_users', 'something_new', 'whatsapp_number'],
      },
    });
    expect(flat.summary).toEqual({
      counts: expect.objectContaining({ conversations: 80, messages: 2400, tags: null }),
      users: [
        { name: 'Noa', email: 'noa@example.test', gotchaUserId: null },
        { name: null, email: null, gotchaUserId: null },
      ],
      cannedReplies: { count: 31 },
      manual: ['whatsapp_number', 'invite_users'],
    });
    const nested = view({ phase: 'ready', summary: { counts: { conversations: 5 }, users: [] } });
    expect(nested.summary?.counts.conversations).toBe(5);
  });

  it('a percent outside 0-100 is no percent', () => {
    expect(view({ percent: 140 }).percent).toBeNull();
  });
});

describe('the options', () => {
  it('defaults when the route says less', () => {
    expect(glassixOptionsSchema.parse({})).toEqual({
      defaultMonths: 6,
      maxMonths: 24,
      running: null,
    });
    expect(glassixOptionsSchema.parse({ defaultMonths: 3, maxMonths: 12, running: 'gx1' })).toEqual(
      { defaultMonths: 3, maxMonths: 12, running: 'gx1' },
    );
  });
});
