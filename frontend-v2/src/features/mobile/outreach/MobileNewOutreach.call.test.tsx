import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { Sheet } from '@/design-system/primitives/overlay/Dialog';
import calls from '@/i18n/messages/he/calls.json';
import mobile from '@/i18n/messages/he/mobile.json';

/**
 * The phone's call confirmation and the line's mode (Omer, 13.12). The
 * server action and the browser phone are stand-ins: nothing dials.
 */
const startCall = vi.hoisted(() => vi.fn());
vi.mock('@/features/calls/actions', () => ({ startCall }));
const callLine = vi.hoisted(() => vi.fn());
vi.mock('./new-outreach-actions', () => ({
  callLine,
  findPeople: vi.fn(),
  newestConversationOf: vi.fn(),
}));

type Phone = {
  state: { phase: string };
  place: ReturnType<typeof vi.fn>;
};
const phoneRef = vi.hoisted(() => ({ current: null as Phone | null }));
vi.mock('@/features/calls/phone/BrowserPhone', () => ({
  useBrowserPhone: () => phoneRef.current,
}));

vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

import { Confirm } from './MobileNewOutreach';

const TO = '+972500000000';

function renderConfirm(onDone = vi.fn()) {
  render(
    <NextIntlClientProvider locale="he" messages={{ calls, mobile }}>
      <Sheet open>
        <Confirm to={TO} name="דנה" onBack={vi.fn()} onDone={onDone} />
      </Sheet>
    </NextIntlClientProvider>,
  );
  return onDone;
}

const press = () => userEvent.click(screen.getByTestId('mobile-outreach-call'));

describe('the phone call confirmation', () => {
  beforeEach(() => {
    startCall.mockReset();
    callLine.mockReset();
    callLine.mockResolvedValue('ok');
    phoneRef.current = { state: { phase: 'idle' }, place: vi.fn(async () => ({ ok: true })) };
  });

  it('★★ IN_PLATFORM: the app phone dials the number, and the sheet closes', async () => {
    startCall.mockResolvedValue({ ok: true, mode: 'IN_PLATFORM' });
    const onDone = renderConfirm();
    await press();
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(phoneRef.current?.place).toHaveBeenCalledWith(TO, { name: 'דנה' });
    // The removed calls.dialer.inPlatform is never asked for.
    expect(screen.queryByTestId('mobile-outreach-call-result')).toBeNull();
  });

  it("★★ IN_PLATFORM without the microphone: said in the phone's words, the sheet stays", async () => {
    startCall.mockResolvedValue({ ok: true, mode: 'IN_PLATFORM' });
    phoneRef.current!.place = vi.fn(async () => ({ ok: false, reason: 'microphone' }));
    const onDone = renderConfirm();
    await press();
    expect(await screen.findByTestId('mobile-outreach-call-result')).toHaveTextContent(
      calls.phone.error.microphone,
    );
    expect(onDone).not.toHaveBeenCalled();
  });

  it('★ IN_PLATFORM with no phone mounted: failed, nothing dialled', async () => {
    startCall.mockResolvedValue({ ok: true, mode: 'IN_PLATFORM' });
    phoneRef.current = null;
    renderConfirm();
    await press();
    expect(await screen.findByTestId('mobile-outreach-call-result')).toHaveTextContent(
      calls.phone.error.failed,
    );
  });

  it('★★ AGENT_FIRST: the line rings its agent; the app phone is not used', async () => {
    startCall.mockResolvedValue({ ok: true, mode: 'AGENT_FIRST', sessionId: 's1' });
    renderConfirm();
    await press();
    expect(await screen.findByTestId('mobile-outreach-call-result')).toHaveTextContent(
      calls.dialer.ringing,
    );
    expect(phoneRef.current?.place).not.toHaveBeenCalled();
  });

  it('★ a call already on: the button waits', () => {
    phoneRef.current = { state: { phase: 'active' }, place: vi.fn() };
    renderConfirm();
    expect(screen.getByTestId('mobile-outreach-call')).toBeDisabled();
  });
});

describe('★★ no line to call from: said as the sheet opens, Call off (Supervisor, 14.12)', () => {
  beforeEach(() => {
    startCall.mockReset();
    callLine.mockReset();
    phoneRef.current = { state: { phase: 'idle' }, place: vi.fn(async () => ({ ok: true })) };
  });

  it('★★ none: the reason up front and Call disabled - no tap that fails', async () => {
    callLine.mockResolvedValue('none');
    renderConfirm();
    expect(await screen.findByTestId('mobile-outreach-no-line')).toHaveTextContent(
      calls.dialer.error.no_active_voice_channel,
    );
    expect(screen.getByTestId('mobile-outreach-call')).toBeDisabled();
    expect(startCall).not.toHaveBeenCalled();
  });

  it('★ a line: nothing said, Call on', async () => {
    callLine.mockResolvedValue('ok');
    renderConfirm();
    await waitFor(() => expect(callLine).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('mobile-outreach-no-line')).toBeNull();
    expect(screen.getByTestId('mobile-outreach-call')).toBeEnabled();
  });

  it('★ the read failed: Call stays on, and the tap says what happened', async () => {
    callLine.mockResolvedValue('unknown');
    startCall.mockResolvedValue({ ok: false, error: 'no_active_voice_channel' });
    renderConfirm();
    await waitFor(() => expect(callLine).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('mobile-outreach-no-line')).toBeNull();
    expect(screen.getByTestId('mobile-outreach-call')).toBeEnabled();
  });
});
