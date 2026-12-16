import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { lineMemberSchema, voiceRoutingSchema } from '@/api/contracts/voice-routing';
import channels from '@/i18n/messages/en/channels.json';
import he from '@/i18n/messages/he/channels.json';

/** The line's routing form. The two writes are spies: nothing is saved. */
const saveLineRouting = vi.hoisted(() => vi.fn());
const saveMemberPhone = vi.hoisted(() => vi.fn());
vi.mock('./line-actions', () => ({ saveLineRouting, saveMemberPhone }));
const refresh = vi.hoisted(() => vi.fn());
vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({ refresh }) }));

import { LineRouting } from './LineRouting';

const members = [
  { id: 'u1', name: 'Owner', phoneNumber: null, legacyRole: 'ADMIN' },
  { id: 'u2', name: 'Dana Cohen', phoneNumber: '+972501110000', legacyRole: 'AGENT' },
  { id: 'u3', name: 'Yossi Levi', phoneNumber: null, legacyRole: 'AGENT' },
].map((m) => lineMemberSchema.parse(m));
const teams = [{ id: 'd1', name: 'Support' }];

function renderForm(
  over: Record<string, unknown> = {},
  messages: unknown = channels,
  locale = 'en',
) {
  return render(
    <NextIntlClientProvider locale={locale} messages={{ channels: messages }}>
      <LineRouting
        lineId="vc1"
        initial={voiceRoutingSchema.parse(over)}
        members={members}
        teams={teams}
        meId="u1"
      />
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  saveLineRouting.mockReset();
  saveMemberPhone.mockReset();
  refresh.mockReset();
});

describe('★★ a phone line’s call routing (Omer, 13.12)', () => {
  it('draws what the line holds, and writes nothing on its own', () => {
    renderForm({ ringTimeoutSeconds: 25, fallbackDepartmentId: 'd1' });
    expect(screen.getByTestId('inbound-mode-IN_PLATFORM')).toHaveAttribute('data-current', 'yes');
    expect(screen.getByTestId('outbound-mode-IN_PLATFORM')).toHaveAttribute('data-current', 'yes');
    expect(screen.getByTestId('line-ring-timeout')).toHaveValue(25);
    expect(screen.getByTestId('line-fallback-team')).toHaveValue('d1');
    // Agent first's own fields wait for agent first.
    expect(screen.queryByTestId('line-outbound-agent')).toBeNull();
    expect(saveLineRouting).not.toHaveBeenCalled();
    expect(saveMemberPhone).not.toHaveBeenCalled();
  });

  it('★★ every field the old page set is saved, from the press of Save', async () => {
    saveLineRouting.mockImplementation(async (_id, r) => ({ ok: true, routing: r }));
    renderForm();
    await userEvent.click(screen.getByTestId('outbound-mode-AGENT_FIRST'));
    await userEvent.selectOptions(screen.getByTestId('line-inbound-agent'), 'u2');
    await userEvent.selectOptions(screen.getByTestId('line-outbound-agent'), 'u3');
    await userEvent.click(within(screen.getByTestId('line-open-workspace')).getByRole('checkbox'));
    await userEvent.clear(screen.getByTestId('line-ring-timeout'));
    await userEvent.type(screen.getByTestId('line-ring-timeout'), '30');
    await userEvent.selectOptions(screen.getByTestId('line-fallback-team'), 'd1');
    await userEvent.click(screen.getByTestId('line-auto-hangup'));
    expect(screen.getByTestId('line-auto-hangup-seconds')).toHaveValue(60);
    expect(saveLineRouting).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('line-save'));
    expect(saveLineRouting).toHaveBeenCalledTimes(1);
    expect(saveLineRouting.mock.calls[0]![0]).toBe('vc1');
    expect(saveLineRouting.mock.calls[0]![1]).toMatchObject({
      inboundMode: 'IN_PLATFORM',
      outboundMode: 'AGENT_FIRST',
      defaultAgentId: 'u2',
      agentFirstAgentId: 'u3',
      openWorkspaceOnAgentFirst: false,
      ringTimeoutSeconds: 30,
      fallbackDepartmentId: 'd1',
      autoHangupSeconds: 60,
    });
    expect(await screen.findByTestId('line-saved')).toHaveTextContent('Saved');
  });

  it('★ forward with nobody to forward to, or someone without a mobile, is said before Save', async () => {
    renderForm({ inboundMode: 'FORWARD_TO_AGENT' });
    expect(screen.getByTestId('line-inbound-warning')).toHaveTextContent(
      'Pick a person to forward to.',
    );
    // Forwarding hides what only answering in the app uses.
    expect(screen.queryByTestId('line-ring-timeout')).toBeNull();
    await userEvent.selectOptions(screen.getByTestId('line-inbound-agent'), 'u3');
    expect(screen.getByTestId('line-inbound-warning')).toHaveTextContent('has no phone number yet');
    await userEvent.selectOptions(screen.getByTestId('line-inbound-agent'), 'u2');
    expect(screen.queryByTestId('line-inbound-warning')).toBeNull();
  });

  it('★ agent first rings the inbound person when no one else is picked, and says so', () => {
    renderForm({ outboundMode: 'AGENT_FIRST', defaultAgentId: 'u2' });
    const pick = screen.getByTestId('line-outbound-agent');
    expect(within(pick).getAllByRole('option')[0]).toHaveTextContent(
      'Same as incoming calls (Dana Cohen)',
    );
    expect(screen.queryByTestId('line-outbound-warning')).toBeNull();
    // The person rung, with their mobile, right there.
    expect(screen.getByTestId('member-phone-input')).toHaveValue('+972501110000');
  });

  it('★★ the mobile agent first rings is set under their name', async () => {
    saveMemberPhone.mockResolvedValue({ ok: true, phone: '+972521234567' });
    renderForm({ outboundMode: 'AGENT_FIRST', agentFirstAgentId: 'u3' });
    expect(screen.getByTestId('line-outbound-warning')).toHaveTextContent(
      'has no phone number yet',
    );
    expect(screen.getByText('Mobile for Yossi Levi')).toBeInTheDocument();
    expect(screen.getByTestId('member-phone-save')).toBeDisabled();
    await userEvent.type(screen.getByTestId('member-phone-input'), '+972 52 123 4567');
    await userEvent.click(screen.getByTestId('member-phone-save'));
    expect(saveMemberPhone).toHaveBeenCalledWith('u3', '+972 52 123 4567');
    expect(await screen.findByTestId('member-phone-note')).toHaveTextContent('Mobile saved');
    expect(screen.getByTestId('member-phone-input')).toHaveValue('+972521234567');
    // The page reads the members again, so the warning goes with the fresh list.
    expect(refresh).toHaveBeenCalledTimes(1);
    // Saving a mobile is not saving the routing.
    expect(saveLineRouting).not.toHaveBeenCalled();
  });

  it('your own mobile is yours; an Owner not you is named, not failed', async () => {
    saveMemberPhone.mockResolvedValue({ ok: false, reason: 'notHere' });
    renderForm({ outboundMode: 'AGENT_FIRST', agentFirstAgentId: 'u1' });
    expect(screen.getByText('Your mobile')).toBeInTheDocument();
    await userEvent.type(screen.getByTestId('member-phone-input'), '+972521234567');
    await userEvent.click(screen.getByTestId('member-phone-save'));
    expect(await screen.findByTestId('member-phone-note')).toHaveTextContent(
      'Only Owner can set their mobile, from their own account.',
    );
  });

  it('a refused save names why; the form keeps what was typed', async () => {
    saveLineRouting.mockResolvedValue({ ok: false, reason: 'invalid_default_agent' });
    renderForm();
    await userEvent.selectOptions(screen.getByTestId('line-inbound-agent'), 'u2');
    await userEvent.click(screen.getByTestId('line-save'));
    const note = await screen.findByTestId('line-saved');
    expect(note).toHaveAttribute('data-kind', 'problem');
    expect(note).toHaveTextContent('is no longer in this workspace');
    expect(screen.getByTestId('line-inbound-agent')).toHaveValue('u2');
  });

  it('a saved person no longer listed stays selected, not silently dropped', () => {
    renderForm({ defaultAgentId: 'gone-1' });
    expect(screen.getByTestId('line-inbound-agent')).toHaveValue('gone-1');
  });

  it('in Hebrew, plural address and no dashes', () => {
    renderForm({ outboundMode: 'AGENT_FIRST' }, he, 'he');
    const text = document.body.textContent ?? '';
    expect(text).toContain('כשאתם מחייגים ללקוחות');
    const dashes = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]| - `);
    expect(text).not.toMatch(dashes);
  });
});
