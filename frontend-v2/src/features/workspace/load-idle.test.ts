import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/client/api-error';
import { idleAutomationSchema } from '@/api/contracts/idle-automation';

const { get, warn } = vi.hoisted(() => ({ get: vi.fn(), warn: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/api/client/server-api', () => ({ serverApi: () => ({ get }) }));
vi.mock('@/observability/logger', () => ({ logger: { warn } }));

const { loadBotIdleSetup, loadIdleSetup } = await import('./load-idle');

beforeEach(() => {
  get.mockReset();
  warn.mockReset();
});

describe('★★ S3 - who may see follow-up and auto-close', () => {
  it('an Owner: the settings, as the read gives them', async () => {
    const settings = idleAutomationSchema.parse({
      reminderEnabled: true,
      reminderDelayMinutes: 60,
      reminderMessage: 'Hi',
      autoCloseEnabled: false,
      autoCloseDelayMinutes: 1440,
      autoCloseMessage: null,
    });
    get.mockResolvedValueOnce(settings);
    expect(await loadIdleSetup()).toEqual({ kind: 'owner', settings });
    expect(get.mock.calls[0]![0].endpoint.path).toBe('/api/agents/settings/idle-automation');
  });

  it('★ the contract: a value the route would not write reads as absent, per field', () => {
    expect(
      idleAutomationSchema.parse({
        reminderEnabled: 'yes',
        reminderDelayMinutes: 99999,
        reminderMessage: 'x'.repeat(1001),
        autoCloseDelayMinutes: 1440,
      }),
    ).toEqual({
      reminderEnabled: false,
      reminderDelayMinutes: null,
      reminderMessage: null,
      autoCloseEnabled: false,
      autoCloseDelayMinutes: 1440,
      autoCloseMessage: null,
      closeMessages: 'both',
      surveyEnabled: false,
      surveyMessage: null,
    });
  });

  it('★ closeMessages: the three the route writes; anything else is "both", as before it existed', () => {
    for (const mode of ['both', 'closing_only', 'none'] as const) {
      expect(idleAutomationSchema.parse({ closeMessages: mode }).closeMessages).toBe(mode);
    }
    expect(idleAutomationSchema.parse({ closeMessages: 'silent' }).closeMessages).toBe('both');
    expect(
      idleAutomationSchema.parse({ surveyEnabled: true, surveyMessage: 'How did we do?' }),
    ).toMatchObject({ surveyEnabled: true, surveyMessage: 'How did we do?' });
  });

  it('★★ a 403 is "not yours", not logged', async () => {
    get.mockRejectedValueOnce(new ApiError({ status: 403, kind: 'authorization' }));
    expect(await loadIdleSetup()).toEqual({ kind: 'forbidden' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('anything else is a failed read', async () => {
    get.mockRejectedValueOnce(new Error('down'));
    expect(await loadIdleSetup()).toEqual({ kind: 'failed' });
  });
});

describe('★★ the AI employee’s groups', () => {
  const group = {
    enabled: true,
    reminderAfterMinutes: 10,
    closeAfterReminderMinutes: 10,
    reminderText: 'x',
    closeText: '',
    source: 'default',
  };

  it('reads its own route, each group', async () => {
    get.mockResolvedValue({ liveChat: group, messaging: group });
    const got = await loadBotIdleSetup();
    expect(get.mock.calls[0]![0].endpoint.path).toBe('/api/agents/settings/bot-idle-automation');
    expect(got.kind === 'read' && got.groups.messaging?.reminderAfterMinutes).toBe(10);
  });

  it('★★ today’s flat route names no group: absent - not released, never "unread"', async () => {
    get.mockResolvedValue({ reminderEnabled: true, channels: ['WEBCHAT'] });
    expect(await loadBotIdleSetup()).toEqual({ kind: 'absent' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('★ groups named and none parsing: a failed read', async () => {
    get.mockResolvedValue({ liveChat: { enabled: 'yes' }, messaging: {} });
    expect(await loadBotIdleSetup()).toEqual({ kind: 'unread' });
  });

  it('a 403 is unread and not logged; anything else is logged', async () => {
    get.mockRejectedValueOnce(new ApiError({ status: 403, kind: 'authorization' }));
    expect(await loadBotIdleSetup()).toEqual({ kind: 'unread' });
    expect(warn).not.toHaveBeenCalled();
    get.mockRejectedValueOnce(new Error('down'));
    expect(await loadBotIdleSetup()).toEqual({ kind: 'unread' });
    expect(warn).toHaveBeenCalledWith('workspace.bot_idle_failed', expect.anything());
  });
});
